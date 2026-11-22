import * as anchor from "@coral-xyz/anchor";
import { Program } from "@coral-xyz/anchor";
import type { RaveEscrow } from "../target/types/rave_escrow";

const BN = (anchor as any).default?.BN ?? (anchor as any).BN;
import {
  createMint,
  getAccount,
  getOrCreateAssociatedTokenAccount,
  mintTo,
} from "@solana/spl-token";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { expect } from "chai";

const ROOM_ID = "ROOM1";
const VERSION = "usd-exact-v1";
const ENTRY = 1_000_000; // 1.00 with 6 decimals

describe("rave_escrow", () => {
  const provider = anchor.AnchorProvider.env();
  provider.opts.commitment = "confirmed";
  provider.opts.preflightCommitment = "confirmed";
  anchor.setProvider(provider);
  const program = anchor.workspace.RaveEscrow as Program<RaveEscrow>;
  const connection = provider.connection;
  const admin = (provider.wallet as anchor.Wallet).payer;
  const player1 = Keypair.generate();
  const player2 = Keypair.generate();

  let mint: PublicKey;
  let p1Ata: PublicKey;
  let p2Ata: PublicKey;
  let room: PublicKey;
  let vault: PublicKey;

  const pda = (seeds: Array<Buffer | Uint8Array>) =>
    PublicKey.findProgramAddressSync(seeds, program.programId)[0];

  const roomPda = (mintKey: PublicKey) =>
    pda([Buffer.from("room"), Buffer.from(ROOM_ID), mintKey.toBuffer()]);

  const vaultPda = (roomKey: PublicKey) =>
    pda([Buffer.from("vault"), roomKey.toBuffer()]);

  const depositPda = (roomKey: PublicKey, player: PublicKey, op: Buffer) =>
    pda([Buffer.from("deposit"), roomKey.toBuffer(), player.toBuffer(), op]);

  async function airdrop(key: PublicKey, sol = 5) {
    // Anchor seeds the provider wallet in local genesis. Avoid the Agave 3.0
    // faucet's 0.0.0.0 connection bug on macOS.
    if (!key.equals(admin.publicKey)) await provider.sendAndConfirm(new Transaction().add(
      SystemProgram.transfer({ fromPubkey: admin.publicKey, toPubkey: key, lamports: sol * anchor.web3.LAMPORTS_PER_SOL }),
    ));
  }

  async function deposit(player: Keypair, ata: PublicKey, op: Buffer) {
    return program.methods
      .deposit([...op], new BN(ENTRY))
      .accountsPartial({
        player: player.publicKey,
        room,
        mint,
        vault,
        source: ata,
        deposit: depositPda(room, player.publicKey, op),
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
      })
      .signers([player])
      .rpc();
  }

  before(async () => {
    if (!["localhost", "127.0.0.1"].includes(new URL(connection.rpcEndpoint).hostname)) throw new Error("Tests require localnet");
    await airdrop(admin.publicKey, 20);
    await airdrop(player1.publicKey);
    await airdrop(player2.publicKey);

    mint = await createMint(connection, admin, admin.publicKey, null, 6);
    const p1 = await getOrCreateAssociatedTokenAccount(connection, admin, mint, player1.publicKey);
    const p2 = await getOrCreateAssociatedTokenAccount(connection, admin, mint, player2.publicKey);
    p1Ata = p1.address;
    p2Ata = p2.address;
    await mintTo(connection, admin, mint, p1Ata, admin, 10 * ENTRY);
    await mintTo(connection, admin, mint, p2Ata, admin, 10 * ENTRY);

    room = roomPda(mint);
    vault = vaultPda(room);

    await program.methods
      .initializeConfig()
      .accountsPartial({ admin: admin.publicKey, config: pda([Buffer.from("config")]), systemProgram: SystemProgram.programId })
      .rpc();

    await program.methods
      .createRoom(ROOM_ID, VERSION, new BN(ENTRY))
      .accountsPartial({ creator: admin.publicKey, config: pda([Buffer.from("config")]), mint, room, systemProgram: SystemProgram.programId })
      .rpc();

    await program.methods
      .openVault()
      .accountsPartial({ creator: admin.publicKey, config: pda([Buffer.from("config")]), room, mint, vault, tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId })
      .rpc();
  });

  it("records immutable room terms", async () => {
    const account = await program.account.room.fetch(room);
    expect(account.roomId).to.equal(ROOM_ID);
    expect(account.version).to.equal(VERSION);
    expect(account.mint.toBase58()).to.equal(mint.toBase58());
    expect(account.entryAtoms.toString()).to.equal(String(ENTRY));
    expect(account.vault.toBase58()).to.equal(vault.toBase58());
    expect(account.state).to.equal(0);
  });

  it("accepts an exact-asset deposit into the vault", async () => {
    const op = Buffer.alloc(16, 1);
    await deposit(player1, p1Ata, op);
    const vaultAccount = await getAccount(connection, vault);
    expect(Number(vaultAccount.amount)).to.equal(ENTRY);
    const record = await program.account.deposit.fetch(depositPda(room, player1.publicKey, op));
    expect(record.player.toBase58()).to.equal(player1.publicKey.toBase58());
    expect(record.atoms.toString()).to.equal(String(ENTRY));
    expect(record.state).to.equal(0);
  });

  it("rejects replaying the same operation id", async () => {
    const op = Buffer.alloc(16, 1);
    let failed = false;
    try {
      await deposit(player1, p1Ata, op);
    } catch {
      failed = true;
    }
    expect(failed, "duplicate deposit must be rejected").to.equal(true);
  });

  it("rejects an amount that is not the exact entry", async () => {
    let failed = false;
    try {
      await program.methods
        .deposit([...Buffer.alloc(16, 9)], new BN(ENTRY - 1))
        .accountsPartial({
          player: player1.publicKey,
          room,
          mint,
          vault,
          source: p1Ata,
          deposit: depositPda(room, player1.publicKey, Buffer.alloc(16, 9)),
          tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([player1])
        .rpc();
    } catch {
      failed = true;
    }
    expect(failed, "wrong entry amount must be rejected").to.equal(true);
  });

  it("only the depositor can self-refund, and only once", async () => {
    const op = Buffer.alloc(16, 1);
    let failed = false;
    try {
      await program.methods
        .refund([...op])
        .accountsPartial({
          signer: player2.publicKey,
          room,
          mint,
          vault,
          player: player1.publicKey,
          deposit: depositPda(room, player1.publicKey, op),
          destination: p1Ata,
          tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        })
        .signers([player2])
        .rpc();
    } catch {
      failed = true;
    }
    expect(failed, "a stranger must not refund someone else's deposit").to.equal(true);

    await program.methods
      .refund([...op])
      .accountsPartial({
        signer: player1.publicKey,
        room,
        mint,
        vault,
        player: player1.publicKey,
        deposit: depositPda(room, player1.publicKey, op),
        destination: p1Ata,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
      })
      .signers([player1])
      .rpc();

    expect(Number((await getAccount(connection, p1Ata)).amount)).to.equal(10 * ENTRY);
    expect(Number((await getAccount(connection, vault)).amount)).to.equal(0);

    let second = false;
    try {
      await program.methods
        .refund([...op])
        .accountsPartial({
          signer: player1.publicKey,
          room,
          mint,
          vault,
          player: player1.publicKey,
          deposit: depositPda(room, player1.publicKey, op),
          destination: p1Ata,
          tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
        })
        .signers([player1])
        .rpc();
    } catch {
      second = true;
    }
    expect(second, "double refund must be rejected").to.equal(true);
  });

  it("locks the room, then settles winner and refunds the loser", async () => {
    const op1 = Buffer.alloc(16, 2);
    const op2 = Buffer.alloc(16, 3);
    await deposit(player1, p1Ata, op1);
    await deposit(player2, p2Ata, op2);

    await program.methods
      .lockRoom()
      .accounts({ admin: admin.publicKey, room })
      .rpc();

    let late = false;
    try {
      await deposit(player1, p1Ata, Buffer.alloc(16, 4));
    } catch {
      late = true;
    }
    expect(late, "deposits must stop once locked").to.equal(true);

    let stranger = false;
    try {
      await program.methods
        .release(new BN(ENTRY))
        .accountsPartial({ admin: player2.publicKey, room, mint, vault, destination: p2Ata, tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID })
        .signers([player2])
        .rpc();
    } catch {
      stranger = true;
    }
    expect(stranger, "only the settlement authority may release").to.equal(true);

    await program.methods
      .release(new BN(ENTRY))
      .accountsPartial({ admin: admin.publicKey, room, mint, vault, destination: p2Ata, tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID })
      .rpc();
    await program.methods
      .markDeposit([...op2])
      .accounts({ admin: admin.publicKey, room, deposit: depositPda(room, player2.publicKey, op2) })
      .rpc();
    await program.methods
      .refund([...op1])
      .accountsPartial({
        signer: admin.publicKey,
        room,
        mint,
        vault,
        player: player1.publicKey,
        deposit: depositPda(room, player1.publicKey, op1),
        destination: p1Ata,
        tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID,
      })
      .rpc();

    expect(Number((await getAccount(connection, vault)).amount)).to.equal(0);

    const before = await connection.getBalance(admin.publicKey);
    await program.methods
      .closeRoom()
      .accountsPartial({ admin: admin.publicKey, room, vault, tokenProgram: anchor.utils.token.TOKEN_PROGRAM_ID })
      .rpc();
    expect((await connection.getBalance(admin.publicKey)) > before).to.equal(true);

    let closed = false;
    try {
      await program.methods
        .lockRoom()
        .accounts({ admin: admin.publicKey, room })
        .rpc();
    } catch {
      closed = true;
    }
    expect(closed, "room account must be gone after close").to.equal(true);
  });
});
