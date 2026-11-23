import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import type { RaveEscrow } from "../target/types/rave_escrow";
import { strict as assert } from "node:assert";
import {
  TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID, ExtensionType, getMintLen,
  createInitializeMintInstruction, createInitializeTransferFeeConfigInstruction,
  createInitializePermanentDelegateInstruction, createInitializeMetadataPointerInstruction,
  createInitializeTransferHookInstruction, createReallocateInstruction, createEnableRequiredMemoTransfersInstruction,
  createMint, getAccount, getOrCreateAssociatedTokenAccount, mintTo,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";

const BN = (anchor as any).default?.BN ?? (anchor as any).BN;
const UNIT = 1_000_000;

for (const tokenProgram of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
  describe(`exact custody and payout-fee-v1 / ${tokenProgram.equals(TOKEN_PROGRAM_ID) ? "classic" : "Token-2022"}`, () => {
    const provider = anchor.AnchorProvider.env();
    provider.opts.commitment = "confirmed";
    provider.opts.preflightCommitment = "confirmed";
    anchor.setProvider(provider);
    const program = anchor.workspace.RaveEscrow as Program<RaveEscrow>;
    const connection = provider.connection;
    const admin = (provider.wallet as anchor.Wallet).payer;
    const player = Keypair.generate();
    const stranger = Keypair.generate();
    const pda = (...seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, program.programId)[0];
    const config = pda(Buffer.from("config"));
    let mint: PublicKey, room: PublicKey, vault: PublicKey, source: PublicKey;
    let gameWallet: PublicKey, gameVault: PublicKey, feeVault: PublicKey, feeRoutes: PublicKey;
    let bankDestination: PublicKey, buybackDestination: PublicKey, teamDestination: PublicKey;
    const op = (id: number) => Buffer.alloc(16, id);
    const tokens = () => ({ mint, tokenProgram, systemProgram: SystemProgram.programId });
    const confirmed = { commitment: "confirmed", preflightCommitment: "confirmed" } as const;
    const balance = async (account: PublicKey) => (await getAccount(connection, account, "confirmed", tokenProgram)).amount;
    const ata = async (owner: PublicKey) => (await getOrCreateAssociatedTokenAccount(connection, admin, mint, owner, false, "confirmed", confirmed, tokenProgram)).address;
    const depositAddress = (id: number) => pda(Buffer.from("deposit"), room.toBuffer(), player.publicKey.toBuffer(), op(id));
    const receipt = (scope: PublicKey, id: number) => pda(Buffer.from("payout"), scope.toBuffer(), op(id));
    const deposit = (id: number, overrides = {}) => program.methods.deposit([...op(id)], new BN(UNIT)).accountsPartial({
      player: player.publicKey, config, room, vault, source, deposit: depositAddress(id), ...tokens(), ...overrides,
    }).signers([player]);
    const refund = (id: number, signer = player) => program.methods.refund([...op(id)]).accountsPartial({
      signer: signer.publicKey, config, room, vault, player: player.publicKey,
      deposit: depositAddress(id), destination: source, ...tokens(),
    }).signers([signer]);
    const release = (id: number, gross = UNIT, overrides = {}) => program.methods.releaseWithFee([...op(id)], new BN(gross)).accountsPartial({
      admin: admin.publicKey, config, room, vault, destination: source, feeVault,
      receipt: receipt(room, id), ...tokens(), ...overrides,
    });
    const withdraw = (id: number, overrides = {}) => program.methods.withdrawGameWallet([...op(id)], new BN(UNIT)).accountsPartial({
      player: player.publicKey, config, gameWallet, gameVault, destination: source, feeVault,
      receipt: receipt(gameWallet, id), ...tokens(), ...overrides,
    }).signers([player]);
    const sweep = (id: number, amount = 6000, overrides = {}) => program.methods.sweepFees([...op(id)], new BN(amount)).accountsPartial({
      admin: admin.publicKey, config, feeRoutes, feeVault, bankDestination, buybackDestination, teamDestination,
      receipt: pda(Buffer.from("fee-sweep"), mint.toBuffer(), op(id)), ...tokens(), ...overrides,
    });

    before(async () => {
      if (!["localhost", "127.0.0.1"].includes(new URL(connection.rpcEndpoint).hostname)) throw new Error("Tests require localnet");
      for (const key of [player.publicKey, stranger.publicKey]) {
        await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({
          fromPubkey: admin.publicKey, toPubkey: key, lamports: 2 * anchor.web3.LAMPORTS_PER_SOL,
        })));
      }
      if (!(await connection.getAccountInfo(config))) await program.methods.initializeConfig().accountsPartial({ admin: admin.publicKey, config }).rpc();
      mint = await createMint(connection, admin, admin.publicKey, null, 6, Keypair.generate(), confirmed, tokenProgram);
      source = await ata(player.publicKey);
      bankDestination = await ata(Keypair.generate().publicKey);
      buybackDestination = await ata(Keypair.generate().publicKey);
      teamDestination = await ata(Keypair.generate().publicKey);
      await mintTo(connection, admin, mint, source, admin, 5 * UNIT, [], confirmed, tokenProgram);
      room = pda(Buffer.from("room"), Buffer.from("TOKENFEE"), mint.toBuffer());
      vault = pda(Buffer.from("vault"), room.toBuffer());
      feeVault = pda(Buffer.from("fee-vault"), mint.toBuffer());
      feeRoutes = pda(Buffer.from("fee-routes"), mint.toBuffer());
      gameWallet = pda(Buffer.from("game-wallet"), player.publicKey.toBuffer(), mint.toBuffer());
      gameVault = pda(Buffer.from("game-vault"), gameWallet.toBuffer());
      await program.methods.createRoom("TOKENFEE", "payout-fee-v1", new BN(UNIT)).accountsPartial({ creator: admin.publicKey, config, room, ...tokens() }).rpc();
      await program.methods.openVault().accountsPartial({ creator: admin.publicKey, config, room, vault, ...tokens() }).rpc();
      await program.methods.initializeGameWallet().accountsPartial({ player: player.publicKey, gameWallet, gameVault, ...tokens() }).signers([player]).rpc();
      await program.methods.openFeeVault().accountsPartial({ admin: admin.publicKey, config, feeRoutes, feeVault,
        bankDestination, buybackDestination, teamDestination, ...tokens() }).rpc();
    });

    it("uses the mint's token program and credits the full entry", async () => {
      assert((await connection.getAccountInfo(vault))!.owner.equals(tokenProgram));
      await assert.rejects(deposit(1, { tokenProgram: tokenProgram.equals(TOKEN_PROGRAM_ID) ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID }).rpc(), /TokenProgramMismatch/);
      assert.equal(await connection.getAccountInfo(depositAddress(1)), null);
      await deposit(1).rpc();
      assert.equal(await balance(vault), BigInt(UNIT));
      assert.equal(await balance(feeVault), 0n);
      await assert.rejects(deposit(1).rpc(), /already in use/);
    });

    it("refunds the full entry once, only to the depositor", async () => {
      await assert.rejects(refund(1, stranger).rpc(), /UnauthorizedRefund/);
      await refund(1).rpc();
      assert.equal(await balance(source), BigInt(5 * UNIT));
      await assert.rejects(refund(1).rpc(), /AlreadySpent/);
      await deposit(2).rpc();
      await deposit(3).rpc();
      await program.methods.lockRoom().accounts({ admin: admin.publicKey, config, room }).rpc();
      await assert.rejects(deposit(4).rpc(), /RoomNotOpen/);
      await assert.rejects(refund(2).rpc(), /RoomLocked/);
    });

    it("credits winnings to the game wallet in full before charging any withdrawal fee", async () => {
      const payoutReceipt = pda(Buffer.from("game-payout"), room.toBuffer(), op(5));
      await program.methods.creditGamePayout([...op(5)], new BN(UNIT)).accountsPartial({ admin: admin.publicKey, config,
        room, vault, gameWallet, gameVault, receipt: payoutReceipt, ...tokens() }).rpc();
      assert.equal(await balance(gameVault), BigInt(UNIT));
      assert.equal((await program.account.gameWallet.fetch(gameWallet)).eligible.toString(), String(UNIT));
      assert.equal(await balance(feeVault), 0n);
      const before = await balance(source);
      await assert.rejects(withdraw(6, { feeVault: source }).rpc(), /ConstraintSeeds/);
      await withdraw(6).rpc();
      assert.equal(await balance(source) - before, 997000n);
      assert.equal(await balance(feeVault), 3000n);
      assert.equal(await balance(gameVault), 0n);
      assert.equal((await program.account.gameWallet.fetch(gameWallet)).eligible.toString(), "0");
      await assert.rejects(withdraw(6).rpc(), /already in use/);
    });

    it("binds withdrawal receipts, enforces 30 bps, and rolls back a failed gross debit", async () => {
      await assert.rejects(release(7, UNIT, { admin: stranger.publicKey }).signers([stranger]).rpc(), /Unauthorized/);
      await assert.rejects(release(7, UNIT, { destination: feeVault }).rpc(), /CustodyLoop/);
      await assert.rejects(release(7, UNIT + 1).rpc(), /insufficient funds|AccountingOverflow/i);
      assert.equal(await balance(vault), BigInt(UNIT));
      assert.equal(await balance(feeVault), 3000n);
      assert.equal(await connection.getAccountInfo(receipt(room, 7)), null);
      const before = await balance(source);
      await release(7).rpc();
      assert.equal(await balance(source) - before, 997000n);
      assert.equal(await balance(vault), 0n);
      assert.equal(await balance(feeVault), 6000n);
      const paid = await program.account.payoutReceipt.fetch(receipt(room, 7));
      assert.equal(paid.gross.toString(), String(UNIT));
      assert.equal(paid.feeAtoms.toString(), "3000");
      await assert.rejects(release(7, 10).rpc(), /already in use/);
      await program.methods.closeRoom().accountsPartial({ admin: admin.publicKey, config, room, vault, ...tokens() }).rpc();
      assert.equal(await connection.getAccountInfo(vault), null);
      assert(await connection.getAccountInfo(receipt(room, 7)));
    });

    it("sweeps only to fixed destinations, exactly 20/20/60, with durable replay protection", async () => {
      await assert.rejects(sweep(8, 6000, { teamDestination: source }).rpc(), /ConstraintAddress/);
      await assert.rejects(sweep(8, 6000, { admin: stranger.publicKey }).signers([stranger]).rpc(), /Unauthorized/);
      await assert.rejects(sweep(8, 6001).rpc(), /InsufficientFees/);
      assert.equal(await balance(feeVault), 6000n);
      await sweep(8).rpc();
      assert.equal(await balance(bankDestination), 1200n);
      assert.equal(await balance(buybackDestination), 1200n);
      assert.equal(await balance(teamDestination), 3600n);
      assert.equal(await balance(feeVault), 0n);
      await assert.rejects(sweep(8).rpc(), /already in use/);
      // Indivisible fee atoms follow the documented per-sweep rounding rule.
      await mintTo(connection, admin, mint, feeVault, admin, 99, [], confirmed, tokenProgram);
      await assert.rejects(sweep(8, 99).rpc(), /already in use/);
      await sweep(9, 99).rpc();
      assert.equal(await balance(bankDestination), 1219n);
      assert.equal(await balance(buybackDestination), 1219n);
      assert.equal(await balance(teamDestination), 3661n);
    });

    if (tokenProgram.equals(TOKEN_2022_PROGRAM_ID)) {
      it("accepts metadata-only deposits and rejects unsafe mint/account extensions on chain", async () => {
        for (const extension of [ExtensionType.TransferFeeConfig, ExtensionType.PermanentDelegate, ExtensionType.TransferHook, ExtensionType.MetadataPointer]) {
          const key = Keypair.generate();
          const space = getMintLen([extension]);
          const init = extension === ExtensionType.TransferFeeConfig
            ? createInitializeTransferFeeConfigInstruction(key.publicKey, admin.publicKey, admin.publicKey, 30, 10000n, tokenProgram)
            : extension === ExtensionType.PermanentDelegate
              ? createInitializePermanentDelegateInstruction(key.publicKey, admin.publicKey, tokenProgram)
              : extension === ExtensionType.TransferHook
                ? createInitializeTransferHookInstruction(key.publicKey, admin.publicKey, program.programId, tokenProgram)
                : createInitializeMetadataPointerInstruction(key.publicKey, admin.publicKey, key.publicKey, tokenProgram);
          await provider.sendAndConfirm(new Transaction().add(
            SystemProgram.createAccount({ fromPubkey: admin.publicKey, newAccountPubkey: key.publicKey, space,
              lamports: await connection.getMinimumBalanceForRentExemption(space), programId: tokenProgram }),
            init, createInitializeMintInstruction(key.publicKey, 6, admin.publicKey, null, tokenProgram),
          ), [key]);
          const extraRoom = pda(Buffer.from("room"), Buffer.from("EXTTEST"), key.publicKey.toBuffer());
          const create = () => program.methods.createRoom("EXTTEST", "payout-fee-v1", new BN(UNIT)).accountsPartial({
            creator: admin.publicKey, config, room: extraRoom, mint: key.publicKey, systemProgram: SystemProgram.programId,
          }).rpc();
          if (extension === ExtensionType.MetadataPointer) {
            await create();
            const extraVault = pda(Buffer.from("vault"), extraRoom.toBuffer());
            const extraSource = (await getOrCreateAssociatedTokenAccount(connection, admin, key.publicKey, player.publicKey, false, "confirmed", confirmed, tokenProgram)).address;
            await mintTo(connection, admin, key.publicKey, extraSource, admin, 2 * UNIT, [], confirmed, tokenProgram);
            await program.methods.openVault().accountsPartial({ creator: admin.publicKey, config, room: extraRoom, mint: key.publicKey,
              vault: extraVault, tokenProgram, systemProgram: SystemProgram.programId }).rpc();
            const put = (id: number) => program.methods.deposit([...op(id)], new BN(UNIT)).accountsPartial({
              player: player.publicKey, config, room: extraRoom, mint: key.publicKey, vault: extraVault, source: extraSource,
              deposit: pda(Buffer.from("deposit"), extraRoom.toBuffer(), player.publicKey.toBuffer(), op(id)), tokenProgram,
            }).signers([player]).rpc();
            await put(20);
            assert.equal(await balance(extraVault), BigInt(UNIT));
            await provider.sendAndConfirm(new Transaction().add(
              createReallocateInstruction(extraSource, admin.publicKey, [ExtensionType.ImmutableOwner, ExtensionType.MemoTransfer], player.publicKey, [], tokenProgram),
              createEnableRequiredMemoTransfersInstruction(extraSource, player.publicKey, [], tokenProgram),
            ), [player]);
            await assert.rejects(put(21), /UnsupportedTokenExtension/);
            assert.equal(await balance(extraVault), BigInt(UNIT));
          }
          else {
            await assert.rejects(create(), /UnsupportedTokenExtension/);
            assert.equal(await connection.getAccountInfo(extraRoom), null);
          }
        }
      });
    }
  });
}
