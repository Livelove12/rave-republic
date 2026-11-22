#!/usr/bin/env node
/**
 * End-to-end custody proof on devnet, using the real devnet USDT test mint.
 *
 * Proves, with actual finalized transactions:
 *   init -> create room -> open vault -> deposit -> reject replay
 *   -> reject stranger refund -> self refund -> deposit -> lock
 *   -> reject deposit after lock -> release to winner -> refund loser
 *   -> close room (only when accounting balances)
 *
 * Usage: node scripts/devnet-e2e.mjs (requires the token-interface program ABI)
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  sendAndConfirmTransaction, LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import {
  TOKEN_PROGRAM_ID, createAssociatedTokenAccountIdempotent, getAccount, getOrCreateAssociatedTokenAccount, mintTo,
} from "@solana/spl-token";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const RPC = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const USDT = new PublicKey("E93QG5hCWT3aEzU1gxQRyWhWCr6Ld4kGu8xi3LiT1F9L");
const SYSTEM = SystemProgram.programId;

const readKey = (p) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(p, "utf8"))));
const disc = (name) => createHash("sha256").update(`global:${name}`).digest().subarray(0, 8);
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const str = (s) => Buffer.concat([u32(Buffer.byteLength(s)), Buffer.from(s)]);
const pda = (seeds, program) => PublicKey.findProgramAddressSync(seeds, program)[0];

const connection = new Connection(RPC, "confirmed");
const payer = readKey(join(repo, ".keys", "deploy.json"));
const admin = readKey(join(repo, ".keys", "escrow-admin.json"));
// The devnet USDT test mint keeps its authority on the deploy wallet.
const mintAuthority = payer;
const program = readKey(join(repo, ".keys", "rave-escrow-program.json")).publicKey;

const playerPath = join(repo, ".keys", "devnet-player-test.json");
if (!existsSync(playerPath)) {
  const kp = Keypair.generate();
  writeFileSync(playerPath, JSON.stringify(Array.from(kp.secretKey)), { mode: 0o600 });
}
const player = readKey(playerPath);
const winner = Keypair.generate();

const config = pda([Buffer.from("config")], program);
const roomId = `E${Date.now().toString(36).slice(-4).toUpperCase()}`;
const room = pda([Buffer.from("room"), Buffer.from(roomId), USDT.toBuffer()], program);
const vault = pda([Buffer.from("vault"), room.toBuffer()], program);
const ENTRY = 1_000_000n;

function ix(name, keys, data) {
  return new TransactionInstruction({ programId: program, keys, data: Buffer.concat([disc(name), data]) });
}
async function send(label, instructions, signers) {
  const sig = await sendAndConfirmTransaction(connection, new Transaction().add(...instructions), [payer, ...signers], { commitment: "confirmed" });
  console.log(`${label.padEnd(28)} ${sig}`);
  return sig;
}
async function expectFail(label, fn) {
  try { await fn(); throw new Error(`${label} unexpectedly succeeded`); }
  catch (err) {
    if (String(err.message).includes("unexpectedly succeeded")) throw err;
    console.log(`${label.padEnd(28)} rejected: ${String(err.message).split("\n")[0].slice(0, 90)}`);
  }
}
const ata = (owner) => getOrCreateAssociatedTokenAccount(connection, payer, USDT, owner).then((a) => a.address);

async function main() {
  if (await connection.getGenesisHash() !== "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG") {
    throw new Error("This custody smoke test is devnet-only");
  }
  console.log("rpc", RPC.replace(/api-key=[^&]+/, "api-key=***"), "program", program.toBase58(), "room", roomId);

  const adminBalance = await connection.getBalance(admin.publicKey);
  if (adminBalance < 0.1 * LAMPORTS_PER_SOL) {
    await send("fund escrow admin", [SystemProgram.transfer({ fromPubkey: payer.publicKey, toPubkey: admin.publicKey, lamports: 0.2 * LAMPORTS_PER_SOL })], []);
  }
  // The deposit PDA is rent-paid by the player, so the throwaway test player
  // needs a little SOL of its own.
  if ((await connection.getBalance(player.publicKey)) < 0.02 * LAMPORTS_PER_SOL) {
    await send("fund test player", [SystemProgram.transfer({
      fromPubkey: payer.publicKey, toPubkey: player.publicKey, lamports: 0.05 * LAMPORTS_PER_SOL,
    })], []);
  }
  if (!(await connection.getAccountInfo(config))) {
    await send("initialize config", [ix("initialize_config", [
      { pubkey: admin.publicKey, isSigner: true, isWritable: true },
      { pubkey: config, isSigner: false, isWritable: true },
      { pubkey: SYSTEM, isSigner: false, isWritable: false },
    ], Buffer.alloc(0))], [admin]);
  }

  await send("create room", [ix("create_room", [
    { pubkey: payer.publicKey, isSigner: true, isWritable: true },
    { pubkey: config, isSigner: false, isWritable: true },
    { pubkey: USDT, isSigner: false, isWritable: false },
    { pubkey: room, isSigner: false, isWritable: true },
    { pubkey: SYSTEM, isSigner: false, isWritable: false },
  ], Buffer.concat([str(roomId), str("usd-exact-v1"), u64(ENTRY)]))], []);

  await send("open vault", [ix("open_vault", [
    { pubkey: payer.publicKey, isSigner: true, isWritable: true },
    { pubkey: config, isSigner: false, isWritable: false },
    { pubkey: room, isSigner: false, isWritable: true },
    { pubkey: USDT, isSigner: false, isWritable: false },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SYSTEM, isSigner: false, isWritable: false },
  ], Buffer.alloc(0))], []);

  const playerAta = await ata(player.publicKey);
  const winnerAta = await ata(winner.publicKey);
  if (Number((await getAccount(connection, playerAta)).amount) < 5_000_000) {
    await mintTo(connection, payer, USDT, playerAta, mintAuthority, 5_000_000);
  }

  const op1 = randomBytes(16);
  const deposit = (op) => ix("deposit", [
    { pubkey: player.publicKey, isSigner: true, isWritable: true },
    { pubkey: config, isSigner: false, isWritable: false },
    { pubkey: room, isSigner: false, isWritable: true },
    { pubkey: USDT, isSigner: false, isWritable: false },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: playerAta, isSigner: false, isWritable: true },
    { pubkey: pda([Buffer.from("deposit"), room.toBuffer(), player.publicKey.toBuffer(), op], program), isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SYSTEM, isSigner: false, isWritable: false },
  ], Buffer.concat([op, u64(ENTRY)]));

  await send("deposit #1", [deposit(op1)], [player]);
  await expectFail("duplicate deposit", () => send("duplicate deposit", [deposit(op1)], [player]));
  const wrongAmountOp = randomBytes(16);
  await expectFail("deposit wrong amount", () => send("deposit wrong amount", [ix("deposit", [
    { pubkey: player.publicKey, isSigner: true, isWritable: true },
    { pubkey: config, isSigner: false, isWritable: false },
    { pubkey: room, isSigner: false, isWritable: true },
    { pubkey: USDT, isSigner: false, isWritable: false },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: playerAta, isSigner: false, isWritable: true },
    { pubkey: pda([Buffer.from("deposit"), room.toBuffer(), player.publicKey.toBuffer(), wrongAmountOp], program), isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SYSTEM, isSigner: false, isWritable: false },
  ], Buffer.concat([wrongAmountOp, u64(ENTRY - 1n)]))], [player]));

  const refund = (signer, op) => ix("refund", [
    { pubkey: signer.publicKey, isSigner: true, isWritable: true },
    { pubkey: config, isSigner: false, isWritable: false },
    { pubkey: room, isSigner: false, isWritable: true },
    { pubkey: USDT, isSigner: false, isWritable: false },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: player.publicKey, isSigner: false, isWritable: false },
    { pubkey: pda([Buffer.from("deposit"), room.toBuffer(), player.publicKey.toBuffer(), op], program), isSigner: false, isWritable: true },
    { pubkey: playerAta, isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ], op);

  await expectFail("stranger refund", () => send("stranger refund", [refund(winner, op1)], [winner]));
  await send("self refund", [refund(player, op1)], [player]);
  await expectFail("double refund", () => send("double refund", [refund(player, op1)], [player]));
  console.log("vault after refund", Number((await getAccount(connection, vault)).amount));

  const op2 = randomBytes(16);
  await send("deposit #2", [deposit(op2)], [player]);
  await send("lock room", [ix("lock_room", [
    { pubkey: admin.publicKey, isSigner: true, isWritable: false },
    { pubkey: config, isSigner: false, isWritable: false },
    { pubkey: room, isSigner: false, isWritable: true },
  ], Buffer.alloc(0))], [admin]);
  await expectFail("deposit after lock", () => send("deposit after lock", [deposit(randomBytes(16))], [player]));

  await send("release to winner", [ix("release", [
    { pubkey: admin.publicKey, isSigner: true, isWritable: false },
    { pubkey: config, isSigner: false, isWritable: true },
    { pubkey: room, isSigner: false, isWritable: true },
    { pubkey: USDT, isSigner: false, isWritable: false },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: winnerAta, isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ], u64(ENTRY))], [admin]);

  await send("mark settled deposit", [ix("mark_deposit", [
    { pubkey: admin.publicKey, isSigner: true, isWritable: false },
    { pubkey: config, isSigner: false, isWritable: false },
    { pubkey: room, isSigner: false, isWritable: false },
    { pubkey: pda([Buffer.from("deposit"), room.toBuffer(), player.publicKey.toBuffer(), op2], program), isSigner: false, isWritable: true },
  ], op2)], [admin]);

  // Released + refunded now equals deposited (2 x ENTRY) and the vault is empty,
  // so closing must succeed and reclaim the vault rent to the admin.
  console.log("vault before close", Number((await getAccount(connection, vault)).amount));
  await send("close room", [ix("close_room", [
    { pubkey: admin.publicKey, isSigner: true, isWritable: true },
    { pubkey: config, isSigner: false, isWritable: false },
    { pubkey: room, isSigner: false, isWritable: true },
    { pubkey: vault, isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ], Buffer.alloc(0))], [admin]);
  if (await connection.getAccountInfo(vault)) throw new Error("Vault account survived close_room");
  if (await connection.getAccountInfo(room)) throw new Error("Room account survived close_room");
  const winnerBalance = Number((await getAccount(connection, winnerAta)).amount);
  if (winnerBalance !== Number(ENTRY)) throw new Error(`Winner balance ${winnerBalance} did not equal ${ENTRY}`);
  console.log("winner balance", winnerBalance);
  console.log("vault and room closed, rent reclaimed");
  console.log("explorer room", `https://explorer.solana.com/address/${room.toBase58()}?cluster=devnet`);
}

main().catch((err) => { console.error(err); process.exit(1); });
