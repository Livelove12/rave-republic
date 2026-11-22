import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import type { RaveEscrow } from "../target/types/rave_escrow";
import { createMint, getAccount as getTokenAccount, getOrCreateAssociatedTokenAccount, mintTo, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, transfer } from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { expect } from "chai";

const BN = (anchor as any).default?.BN ?? (anchor as any).BN;
const UNIT = 1_000_000;

for (const tokenProgram of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
describe(`game-wallet overdraft custody / ${tokenProgram.equals(TOKEN_PROGRAM_ID) ? "classic" : "Token-2022"}`, () => {
  const provider = anchor.AnchorProvider.env();
  provider.opts.commitment = "confirmed";
  provider.opts.preflightCommitment = "confirmed";
  anchor.setProvider(provider);
  const program = anchor.workspace.RaveEscrow as Program<RaveEscrow>;
  const connection = provider.connection;
  const confirmed = { commitment: "confirmed", preflightCommitment: "confirmed" } as const;
  const getAccount = (rpc: typeof connection, key: PublicKey) => getTokenAccount(rpc, key, "confirmed", tokenProgram);
  const admin = (provider.wallet as anchor.Wallet).payer;
  const player = Keypair.generate();
  const stranger = Keypair.generate();
  const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
  const config = pda(Buffer.from("config"));
  let mint: PublicKey, playerAta: PublicKey, adminAta: PublicKey, strangerAta: PublicKey;
  let gameWallet: PublicKey, gameVault: PublicKey, bank: PublicKey, bankVault: PublicKey;
  let room: PublicKey, vault: PublicKey, deposit: PublicKey;
  let feeVault: PublicKey;
  const loanOp = Buffer.alloc(16, 61);
  const loanAddress = (op: Buffer) => pda(Buffer.from("overdraft"), gameWallet.toBuffer(), op);
  const tokens = {
    get mint() { return mint; },
    tokenProgram,
    systemProgram: SystemProgram.programId,
  };

  async function rejects(work: Promise<unknown>, message: string) {
    let rejected = false;
    try { await work; } catch { rejected = true; }
    expect(rejected, message).to.equal(true);
  }

  async function newRoom(id: string, entry = UNIT) {
    const r = pda(Buffer.from("room"), Buffer.from(id), mint.toBuffer());
    const v = pda(Buffer.from("vault"), r.toBuffer());
    await program.methods.createRoom(id, "credit-test-v1", new BN(entry)).accountsPartial({ creator: admin.publicKey, config, room: r, ...tokens }).rpc();
    await program.methods.openVault().accountsPartial({ creator: admin.publicKey, config, room: r, vault: v, ...tokens }).rpc();
    const op = Buffer.alloc(16, 71);
    const d = pda(Buffer.from("deposit"), r.toBuffer(), player.publicKey.toBuffer(), op);
    await program.methods.deposit([...op], new BN(entry)).accountsPartial({ player: player.publicKey, config, room: r, vault: v, source: playerAta, deposit: d, ...tokens }).signers([player]).rpc();
    return { room: r, vault: v, deposit: d };
  }

  function open(principal: number, op = loanOp, overrides: Record<string, PublicKey> = {}) {
    return program.methods.openGameOverdraft([...op], new BN(principal)).accountsPartial({
      player: player.publicKey, admin: admin.publicKey, config, room, vault, deposit,
      gameWallet, gameVault, bank, bankVault, loan: loanAddress(op), ...tokens, ...overrides,
    });
  }
  function repay(op = loanOp, overrides: Record<string, PublicKey> = {}) {
    return program.methods.repayGameOverdraft().accountsPartial({ admin: admin.publicKey, config, gameWallet, gameVault, bank, bankVault, loan: loanAddress(op), ...tokens, ...overrides });
  }
  function cancel(op = loanOp) {
    return program.methods.cancelGameOverdraft().accountsPartial({ admin: admin.publicKey, config, room, vault, gameWallet, bank, bankVault, loan: loanAddress(op), ...tokens });
  }

  function withdraw(atoms: number, id: number) {
    const op = Buffer.alloc(16, id);
    return program.methods.withdrawGameWallet([...op], new BN(atoms)).accountsPartial({
      player: player.publicKey, config, gameWallet, gameVault, destination: playerAta, feeVault,
      receipt: pda(Buffer.from("payout"), gameWallet.toBuffer(), op), ...tokens,
    }).signers([player]);
  }

  before(async () => {
    if (!["localhost", "127.0.0.1"].includes(new URL(connection.rpcEndpoint).hostname)) throw new Error("Tests require localnet");
    for (const key of [player.publicKey, stranger.publicKey]) {
      await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({
        fromPubkey: admin.publicKey, toPubkey: key, lamports: 3 * anchor.web3.LAMPORTS_PER_SOL,
      })));
    }
    if (!(await connection.getAccountInfo(config))) await program.methods.initializeConfig().accountsPartial({ admin: admin.publicKey, config }).rpc();
    mint = await createMint(connection, admin, admin.publicKey, null, 6, Keypair.generate(), confirmed, tokenProgram);
    playerAta = (await getOrCreateAssociatedTokenAccount(connection, admin, mint, player.publicKey, false, "confirmed", confirmed, tokenProgram)).address;
    adminAta = (await getOrCreateAssociatedTokenAccount(connection, admin, mint, admin.publicKey, false, "confirmed", confirmed, tokenProgram)).address;
    strangerAta = (await getOrCreateAssociatedTokenAccount(connection, admin, mint, stranger.publicKey, false, "confirmed", confirmed, tokenProgram)).address;
    await mintTo(connection, admin, mint, playerAta, admin, 1000 * UNIT, [], confirmed, tokenProgram);
    await mintTo(connection, admin, mint, adminAta, admin, 1000 * UNIT, [], confirmed, tokenProgram);
    gameWallet = pda(Buffer.from("game-wallet"), player.publicKey.toBuffer(), mint.toBuffer());
    gameVault = pda(Buffer.from("game-vault"), gameWallet.toBuffer());
    bank = pda(Buffer.from("credit-bank"), mint.toBuffer());
    bankVault = pda(Buffer.from("credit-bank-vault"), bank.toBuffer());
    feeVault = pda(Buffer.from("fee-vault"), mint.toBuffer());
    await program.methods.openFeeVault().accountsPartial({ admin: admin.publicKey, config, feeVault,
      feeRoutes: pda(Buffer.from("fee-routes"), mint.toBuffer()),
      bankDestination: adminAta, buybackDestination: strangerAta, teamDestination: playerAta, ...tokens }).rpc();
    await program.methods.initializeGameWallet().accountsPartial({ player: player.publicKey, gameWallet, gameVault, ...tokens }).signers([player]).rpc();
    await program.methods.initializeCreditBank().accountsPartial({ admin: admin.publicKey, config, bank, bankVault, ...tokens }).rpc();
    ({ room, vault, deposit } = await newRoom("LOAN1"));
  });

  it("normal-wallet balances and direct vault donations never qualify as winnings", async () => {
    await transfer(connection, player, playerAta, gameVault, player, 100 * UNIT, [], confirmed, tokenProgram);
    expect((await program.account.gameWallet.fetch(gameWallet)).eligible.toString()).to.equal("0");
    await rejects(open(UNIT).signers([player]).rpc(), "unseasoned donation cannot collateralize a loan");
    await rejects(withdraw(UNIT, 81).rpc(), "donation does not become withdrawable eligibility");
  });

  it("only a locked-game payout credits eligibility, with durable replay protection", async () => {
    const seed = await newRoom("PAYSEED", 100 * UNIT);
    const op = Buffer.alloc(16, 72);
    const receipt = pda(Buffer.from("game-payout"), seed.room.toBuffer(), op);
    const payout = () => program.methods.creditGamePayout([...op], new BN(100 * UNIT)).accountsPartial({ admin: admin.publicKey, config, room: seed.room, vault: seed.vault, gameWallet, gameVault, receipt, ...tokens });
    await rejects(payout().rpc(), "open-room deposits cannot be seasoned");
    await program.methods.lockRoom().accounts({ admin: admin.publicKey, config, room: seed.room }).rpc();
    await rejects(program.methods.creditGamePayout([...op], new BN(100 * UNIT)).accountsPartial({ admin: stranger.publicKey, config, room: seed.room, vault: seed.vault, gameWallet, gameVault, receipt, ...tokens }).signers([stranger]).rpc(), "stranger cannot certify a payout");
    await payout().rpc();
    await rejects(payout().rpc(), "same payout operation cannot credit twice");
    expect((await program.account.gameWallet.fetch(gameWallet)).eligible.toString()).to.equal(String(100 * UNIT));
    expect((await getAccount(connection, gameVault)).amount.toString()).to.equal(String(200 * UNIT));
  });

  it("enforces the 20% cap, actual Bank funding, admin approval, pause and exact vault binding", async () => {
    await rejects(open(20 * UNIT + 1).signers([player]).rpc(), "20% cap excludes the donated 100 tokens");
    await rejects(open(20 * UNIT).signers([player]).rpc(), "Bank must actually have principal to lend");
    expect((await program.account.gameWallet.fetch(gameWallet)).reserved.toString()).to.equal("0");
    await program.methods.fundCreditBank(new BN(500 * UNIT)).accountsPartial({ admin: admin.publicKey, config, bank, bankVault, source: adminAta, ...tokens }).rpc();
    await rejects(open(20 * UNIT, loanOp, { admin: stranger.publicKey }).signers([player, stranger]).rpc(), "stranger cannot approve Bank lending");
    await rejects(open(20 * UNIT, loanOp, { vault: playerAta }).signers([player]).rpc(), "principal must go to the selected room vault");
    await program.methods.setPaused(true).accounts({ admin: admin.publicKey, config }).rpc();
    await rejects(open(20 * UNIT).signers([player]).rpc(), "pause blocks new loans");
    await program.methods.setPaused(false).accounts({ admin: admin.publicKey, config }).rpc();
  });

  it("atomically funds gameplay and reserves principal plus 2%, blocking replay and collateral spending", async () => {
    const normalBefore = (await getAccount(connection, playerAta)).amount;
    await open(20 * UNIT).signers([player]).rpc();
    const wallet = await program.account.gameWallet.fetch(gameWallet);
    expect(wallet.eligible.toString()).to.equal("79600000");
    expect(wallet.reserved.toString()).to.equal("20400000");
    expect((await getAccount(connection, bankVault)).amount.toString()).to.equal(String(480 * UNIT));
    expect((await getAccount(connection, vault)).amount.toString()).to.equal(String(21 * UNIT));
    expect((await getAccount(connection, playerAta)).amount).to.equal(normalBefore);
    const loan = await program.account.gameOverdraft.fetch(loanAddress(loanOp));
    expect(loan.interest.toString()).to.equal("400000");
    await rejects(open(20 * UNIT).signers([player]).rpc(), "funding replay rejected");
    await rejects(open(UNIT, Buffer.alloc(16, 62)).signers([player]).rpc(), "only one active loan per wallet");
    await rejects(withdraw(80 * UNIT, 82).rpc(), "cannot spend reserved collateral");
    const before = (await getAccount(connection, playerAta)).amount;
    await withdraw(UNIT, 83).rpc();
    expect((await getAccount(connection, playerAta)).amount - before).to.equal(997000n);
    expect((await getAccount(connection, feeVault)).amount).to.equal(3000n);
    await rejects(withdraw(UNIT, 83).rpc(), "withdrawal replay cannot debit twice");
  });

  it("rejects post-start cancellation and unauthorized repayment; failed payout rolls back repayment", async () => {
    await program.methods.lockRoom().accounts({ admin: admin.publicKey, config, room }).rpc();
    await rejects(cancel().rpc(), "played loan cannot use ordinary cancellation");
    await rejects(repay(loanOp, { admin: stranger.publicKey }).signers([stranger]).rpc(), "only settlement authority repays");
    const badPayout = await program.methods.release(new BN(30 * UNIT)).accountsPartial({ admin: admin.publicKey, config, room, vault, destination: strangerAta, ...tokens }).instruction();
    await rejects(provider.sendAndConfirm(new Transaction().add(await repay().instruction(), badPayout)), "repayment and payout must roll back together");
    expect((await program.account.gameWallet.fetch(gameWallet)).reserved.toString()).to.equal("20400000");
    expect((await program.account.gameOverdraft.fetch(loanAddress(loanOp))).state).to.equal(0);
    expect((await getAccount(connection, bankVault)).amount.toString()).to.equal(String(480 * UNIT));
  });

  it("repays from reserve with zero borrower payout, in the same transaction as the winner payout", async () => {
    const payout = await program.methods.release(new BN(21 * UNIT)).accountsPartial({ admin: admin.publicKey, config, room, vault, destination: strangerAta, ...tokens }).instruction();
    await provider.sendAndConfirm(new Transaction().add(await repay().instruction(), payout));
    const wallet = await program.account.gameWallet.fetch(gameWallet);
    expect(wallet.eligible.toString()).to.equal("78600000");
    expect(wallet.reserved.toString()).to.equal("0");
    expect(wallet.activeLoan.toBase58()).to.equal(PublicKey.default.toBase58());
    expect((await getAccount(connection, bankVault)).amount.toString()).to.equal("500400000");
    expect((await getAccount(connection, strangerAta)).amount.toString()).to.equal(String(21 * UNIT));
    expect((await getAccount(connection, vault)).amount.toString()).to.equal("0");
    expect((await program.account.gameOverdraft.fetch(loanAddress(loanOp))).state).to.equal(1);
    await rejects(repay().rpc(), "repayment cannot debit twice");
    await program.methods.closeRoom().accountsPartial({ admin: admin.publicKey, config, room, vault, ...tokens }).rpc();
  });

  it("pre-game cancellation returns actual principal and releases the full reserve without interest", async () => {
    ({ room, vault, deposit } = await newRoom("LOAN2"));
    const op = Buffer.alloc(16, 63);
    await open(10 * UNIT, op).signers([player]).rpc();
    expect((await getAccount(connection, bankVault)).amount.toString()).to.equal("490400000");
    await cancel(op).rpc();
    const wallet = await program.account.gameWallet.fetch(gameWallet);
    expect(wallet.eligible.toString()).to.equal("78600000");
    expect(wallet.reserved.toString()).to.equal("0");
    expect((await getAccount(connection, bankVault)).amount.toString()).to.equal("500400000");
    expect((await getAccount(connection, vault)).amount.toString()).to.equal(String(UNIT));
    expect((await program.account.gameOverdraft.fetch(loanAddress(op))).state).to.equal(2);
    await rejects(cancel(op).rpc(), "cancellation cannot return collateral twice");
    await rejects(open(10 * UNIT, op).signers([player]).rpc(), "cancelled IDs remain consumed");
  });
});
}
