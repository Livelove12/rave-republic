import { PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { isSolanaAddress } from "./network.ts";

export const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const ASSOCIATED_TOKEN_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const MEMO_PROGRAM_ID = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";

export const MAINNET_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const MAINNET_USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const TEXT_ENCODER = new TextEncoder();

function toInstructionBuffer(bytes: Uint8Array): Buffer {
  return typeof Buffer !== "undefined" ? Buffer.from(bytes) : (bytes as Buffer);
}

/** Decode a Base58 string into raw bytes without requiring Node Buffer polyfills. */
export function decodeBase58(input: string): Uint8Array {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("Empty base58 input");
  let num = 0n;
  for (const ch of trimmed) {
    const digit = BASE58_ALPHABET.indexOf(ch);
    if (digit < 0) throw new Error("Invalid base58 character");
    num = num * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (num > 0n) {
    bytes.push(Number(num & 0xffn));
    num >>= 8n;
  }
  bytes.reverse();
  let leadingZeros = 0;
  for (const ch of trimmed) {
    if (ch !== "1") break;
    leadingZeros++;
  }
  const out = new Uint8Array(leadingZeros + bytes.length);
  out.set(bytes, leadingZeros);
  return out;
}

/** Encode raw bytes into a canonical Base58 string. */
export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let num = 0n;
  for (const b of bytes) {
    num = (num << 8n) | BigInt(b);
  }
  const chars: string[] = [];
  while (num > 0n) {
    chars.push(BASE58_ALPHABET[Number(num % 58n)]!);
    num /= 58n;
  }
  let leadingZeros = 0;
  for (const b of bytes) {
    if (b !== 0) break;
    leadingZeros++;
  }
  return "1".repeat(leadingZeros) + chars.reverse().join("");
}

/**
 * Parse a 64-byte Solana secret key from either a JSON byte array string
 * (e.g. from solana-keygen) or a Base58 string (e.g. Phantom export).
 */
export function parseSolanaSecretKey(raw: string): Uint8Array {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Empty Solana secret key");

  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("Invalid JSON Solana secret key");
    }
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 64 ||
      !parsed.every((v) => Number.isInteger(v) && v >= 0 && v <= 255)
    ) {
      throw new Error("Solana JSON secret key must be a 64-byte array");
    }
    return Uint8Array.from(parsed as number[]);
  }

  const decoded = decodeBase58(trimmed);
  if (decoded.length !== 64) {
    throw new Error("Solana base58 secret key must decode to 64 bytes");
  }
  return decoded;
}

/** Deterministically derive a canonical Solana Associated Token Account (ATA). */
export function deriveAssociatedTokenAddress(
  owner: string,
  mint: string,
  tokenProgram: string = SPL_TOKEN_PROGRAM_ID,
): string {
  if (!isSolanaAddress(owner) || !isSolanaAddress(mint) || !isSolanaAddress(tokenProgram)) {
    throw new Error("Invalid Solana address for ATA derivation");
  }
  const [ata] = PublicKey.findProgramAddressSync(
    [new PublicKey(owner).toBytes(), new PublicKey(tokenProgram).toBytes(), new PublicKey(mint).toBytes()],
    new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID),
  );
  return ata.toBase58();
}

/** Build an idempotent Associated Token Account creation instruction (discriminator 1). */
export function createAssociatedTokenAccountIdempotentIx(params: {
  payer: string;
  owner: string;
  mint: string;
  tokenProgram?: string;
}): TransactionInstruction {
  const tokenProgram = params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID;
  const ata = deriveAssociatedTokenAddress(params.owner, params.mint, tokenProgram);
  return new TransactionInstruction({
    programId: new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID),
    keys: [
      { pubkey: new PublicKey(params.payer), isSigner: true, isWritable: true },
      { pubkey: new PublicKey(ata), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(params.owner), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(params.mint), isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: new PublicKey(tokenProgram), isSigner: false, isWritable: false },
    ],
    // CreateIdempotent instruction discriminator = 1
    data: toInstructionBuffer(Uint8Array.from([1])),
  });
}

/** Build an SPL Token / Token-2022 `TransferChecked` instruction (discriminator 12). */
export function createTransferCheckedIx(params: {
  source: string;
  mint: string;
  destination: string;
  owner: string;
  amount: bigint | string | number;
  decimals: number;
  tokenProgram?: string;
}): TransactionInstruction {
  const tokenProgram = params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID;
  const amount = typeof params.amount === "bigint" ? params.amount : BigInt(params.amount);
  if (amount <= 0n || amount > 0xffff_ffff_ffff_ffffn) {
    throw new Error("Invalid SPL transfer amount");
  }
  if (!Number.isInteger(params.decimals) || params.decimals < 0 || params.decimals > 255) {
    throw new Error("Invalid SPL token decimals");
  }
  const data = new Uint8Array(10);
  data[0] = 12; // TransferChecked
  new DataView(data.buffer).setBigUint64(1, amount, true);
  data[9] = params.decimals;

  return new TransactionInstruction({
    programId: new PublicKey(tokenProgram),
    keys: [
      { pubkey: new PublicKey(params.source), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(params.mint), isSigner: false, isWritable: false },
      { pubkey: new PublicKey(params.destination), isSigner: false, isWritable: true },
      { pubkey: new PublicKey(params.owner), isSigner: true, isWritable: false },
    ],
    data: toInstructionBuffer(data),
  });
}

/** Build a UTF-8 Memo instruction targeting Solana's canonical Memo v2 program. */
export function createMemoIx(memo: string, signer?: string): TransactionInstruction {
  return new TransactionInstruction({
    programId: new PublicKey(MEMO_PROGRAM_ID),
    keys: signer ? [{ pubkey: new PublicKey(signer), isSigner: true, isWritable: false }] : [],
    data: toInstructionBuffer(TEXT_ENCODER.encode(memo)),
  });
}

/** Assemble a one-click wager entry SPL transfer transaction ready for wallet signing. */
export function buildSplEntryTransaction(params: {
  payer: string;
  owner: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  amountAtoms: bigint | string;
  vaultOwner: string;
  memo: string;
  recentBlockhash: string;
}): Transaction {
  const tokenProgram = params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID;
  const sourceAta = deriveAssociatedTokenAddress(params.owner, params.mint, tokenProgram);
  const vaultAta = deriveAssociatedTokenAddress(params.vaultOwner, params.mint, tokenProgram);

  const tx = new Transaction({
    feePayer: new PublicKey(params.payer),
    recentBlockhash: params.recentBlockhash,
  });
  tx.add(
    createAssociatedTokenAccountIdempotentIx({
      payer: params.payer,
      owner: params.vaultOwner,
      mint: params.mint,
      tokenProgram,
    }),
    createTransferCheckedIx({
      source: sourceAta,
      mint: params.mint,
      destination: vaultAta,
      owner: params.owner,
      amount: params.amountAtoms,
      decimals: params.decimals,
      tokenProgram,
    }),
    createMemoIx(params.memo, params.owner),
  );
  return tx;
}
