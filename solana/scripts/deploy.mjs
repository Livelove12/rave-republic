#!/usr/bin/env node
/**
 * Deploy the rave_escrow program without the Solana CLI.
 *
 * The bundled 3.0.13 CLI on this machine cannot reach public RPC
 * ("HTTP status client error (400)" / "error sending request"), so this script
 * speaks JSON-RPC through @solana/web3.js directly.
 *
 * Fresh deploys only. Re-running after the program exists fails loudly instead
 * of silently upgrading an authority you might not expect.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
} from "@solana/web3.js";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const RPC = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const CHUNK = 800;

const readKey = (path) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, "utf8"))));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** Public devnet RPC throttles bursts; retry only failures that mean "not sent". */
async function send(connection, tx, signers) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await sendAndConfirmTransaction(connection, tx, signers, { commitment: "confirmed" });
    } catch (error) {
      const text = String(error?.message ?? error);
      const retryable = /429|Too Many Requests|503|502|fetch failed|timed out/i.test(text);
      if (!retryable || attempt >= 8) throw error;
      await wait(Math.min(1000 * attempt, 5000));
    }
  }
}
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };

async function main() {
  if (RPC.includes("mainnet") && process.env.CONFIRM_MAINNET !== "yes") {
    throw new Error("Refusing mainnet deploy without CONFIRM_MAINNET=yes");
  }
  const payer = readKey(join(repo, ".keys", "deploy.json"));
  const program = readKey(join(repo, ".keys", "rave-escrow-program.json"));
  const elf = readFileSync(join(here, "..", "target", "deploy", "rave_escrow.so"));

  const connection = new Connection(RPC, "confirmed");
  const programData = PublicKey.findProgramAddressSync([program.publicKey.toBuffer()], LOADER)[0];

  const existing = await connection.getAccountInfo(programData);
  if (existing) throw new Error(`Program already deployed at ${program.publicKey.toBase58()} (programdata ${programData.toBase58()})`);
  const programAccount = await connection.getAccountInfo(program.publicKey);
  if (programAccount) throw new Error(`Program account ${program.publicKey.toBase58()} already exists`);

  console.log("rpc", RPC.replace(/api-key=[^&]+/, "api-key=***"));
  console.log("payer", payer.publicKey.toBase58(), (await connection.getBalance(payer.publicKey)) / 1e9, "SOL");
  console.log("program", program.publicKey.toBase58());
  console.log("programdata", programData.toBase58());
  console.log("elf", elf.length, "bytes");

  const reuseBuffer = process.env.BUFFER_ADDRESS ? new PublicKey(process.env.BUFFER_ADDRESS) : null;
  const bufferSize = 37 + elf.length;
  const bufferRent = await connection.getMinimumBalanceForRentExemption(bufferSize);
  // Program account state is { enum u32 + programdata Pubkey } = 36 bytes.
  const programRent = await connection.getMinimumBalanceForRentExemption(36);
  const dataRent = await connection.getMinimumBalanceForRentExemption(45 + elf.length);
  const needed = (reuseBuffer ? 0 : bufferRent) + programRent + dataRent;
  const balance = await connection.getBalance(payer.publicKey);
  console.log("rent needed", (needed / 1e9).toFixed(4), "SOL (buffer comes back after deploy)");
  if (balance < needed + 5_000_000) throw new Error(`Not enough SOL: have ${balance}, need about ${needed + 5_000_000}`);

  const buffer = reuseBuffer ? { publicKey: reuseBuffer } : Keypair.generate();

  if (!reuseBuffer) {
    // InitializeBuffer MUST share a transaction with the CreateAccount that makes
    // the buffer, otherwise anyone could claim its authority. The loader decodes
    // with bincode, so the enum tag is a 4-byte u32 and the authority is read-only.
    await send(
      connection,
      new Transaction().add(
        SystemProgram.createAccount({
          fromPubkey: payer.publicKey,
          newAccountPubkey: buffer.publicKey,
          lamports: bufferRent,
          space: bufferSize,
          programId: LOADER,
        }),
        new TransactionInstruction({
          programId: LOADER,
          keys: [
            { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
            { pubkey: payer.publicKey, isSigner: false, isWritable: false },
          ],
          data: u32(0),
        }),
      ),
      [payer, buffer],
      { commitment: "confirmed" },
    );

    let offset = 0;
    let chunks = 0;
    while (offset < elf.length) {
      const slice = elf.subarray(offset, Math.min(offset + CHUNK, elf.length));
      const ix = new TransactionInstruction({
        programId: LOADER,
        keys: [
          { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
          { pubkey: payer.publicKey, isSigner: true, isWritable: false },
        ],
        // bincode: u32 variant, u32 offset, u64 byte length (serde_bytes Vec).
        data: Buffer.concat([u32(1), u32(offset), u64(slice.length), slice]),
      });
      await send(connection, new Transaction().add(ix), [payer]);
      offset += slice.length;
      chunks++;
      if (chunks % 25 === 0) console.log(`wrote ${offset}/${elf.length}`);
    }
    console.log("wrote all chunks", chunks);
  } else {
    console.log("reusing buffer", buffer.publicKey.toBase58());
  }
  console.log("buffer", buffer.publicKey.toBase58());

  const deploy = new TransactionInstruction({
    programId: LOADER,
    keys: [
      { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      { pubkey: programData, isSigner: false, isWritable: true },
      { pubkey: program.publicKey, isSigner: true, isWritable: true },
      { pubkey: buffer.publicKey, isSigner: false, isWritable: true },
      { pubkey: new PublicKey("SysvarRent111111111111111111111111111111111"), isSigner: false, isWritable: false },
      { pubkey: new PublicKey("SysvarC1ock11111111111111111111111111111111"), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: payer.publicKey, isSigner: true, isWritable: false },
    ],
    data: Buffer.concat([u32(2), u64(elf.length)]),
  });

  // Create and deploy atomically: an Uninitialized program account left alone
  // can be claimed by anyone.
  const signature = await send(
    connection,
    new Transaction().add(
      SystemProgram.createAccount({
        fromPubkey: payer.publicKey,
        newAccountPubkey: program.publicKey,
        lamports: programRent,
        space: 36,
        programId: LOADER,
      }),
      deploy,
    ),
    [payer, program],
  );
  console.log("deployed", signature);

  const info = await connection.getAccountInfo(programData);
  console.log("programdata size", info?.data.length, "owner", info?.owner.toBase58());
  console.log("explorer", `https://explorer.solana.com/address/${program.publicKey.toBase58()}?cluster=devnet`);
}

main().catch((err) => { console.error(err); process.exit(1); });
