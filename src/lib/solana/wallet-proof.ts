import { createPublicKey, verify } from "node:crypto";

export const WALLET_PROOF_TTL_MS = 5 * 60 * 1000;
export interface WalletChallenge {
  id: string;
  userId: string;
  sessionId: string;
  pubkey: string;
  domain: string;
  uri: string;
  network: "devnet" | "mainnet-beta";
  nonce: string;
  issuedAt: string;
  expiresAt: string;
  message: string;
  usedAt: string | null;
}

/** Decode canonical base58, preserving leading zero bytes. No address-shaped hashes. */
export function decodeWalletPublicKey(value: string): Buffer {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) throw new Error("Invalid wallet public key");
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const char of value) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new Error("Invalid wallet public key");
    n = n * 58n + BigInt(digit);
  }
  const bytes: number[] = [];
  while (n > 0n) { bytes.unshift(Number(n & 255n)); n >>= 8n; }
  const leadingZeros = value.match(/^1*/)?.[0].length ?? 0;
  const decoded = Buffer.concat([Buffer.alloc(leadingZeros), Buffer.from(bytes)]);
  if (decoded.length !== 32) throw new Error("Invalid wallet public key");
  return decoded;
}

export function decodeWalletSignature(value: string): Buffer {
  // 64 bytes have exactly 88 standard-base64 characters and two padding bytes.
  if (typeof value !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(value)) throw new Error("Invalid wallet signature");
  const bytes = Buffer.from(value, "base64");
  if (bytes.length !== 64 || bytes.toString("base64") !== value) throw new Error("Invalid wallet signature");
  return bytes;
}

export function walletChallengeMessage(c: Omit<WalletChallenge, "message" | "usedAt">): string {
  return [
    `${c.domain} requests proof of your Solana wallet ownership.`,
    "This message signature does not authorize a transfer or transaction.",
    `Wallet: ${c.pubkey}`, `URI: ${c.uri}`, `Network: solana:${c.network}`,
    `User: ${c.userId}`, `Session: ${c.sessionId}`, `Challenge: ${c.id}`,
    `Nonce: ${c.nonce}`, `Issued At: ${c.issuedAt}`, `Expires At: ${c.expiresAt}`,
  ].join("\n");
}

export type WalletProofBinding = Pick<WalletChallenge, "userId" | "sessionId" | "domain" | "uri" | "network">;

/** Pure verification: database consumption must still be atomic with the account link. */
export function verifyWalletProof(c: WalletChallenge, signature: string, expected: WalletProofBinding, now = Date.now()): void {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid verification time");
  if (c.usedAt !== null) throw new Error("Wallet challenge already used");
  for (const key of ["userId", "sessionId", "domain", "uri", "network"] as const) {
    if (c[key] !== expected[key]) throw new Error("Wallet challenge binding mismatch");
  }
  const issued = Date.parse(c.issuedAt);
  const expires = Date.parse(c.expiresAt);
  if (!Number.isFinite(issued) || !Number.isFinite(expires) || issued > now || expires <= now || expires - issued !== WALLET_PROOF_TTL_MS) throw new Error("Wallet challenge expired or invalid");
  if (!/^[a-f0-9]{64}$/.test(c.nonce) || c.message !== walletChallengeMessage(c)) throw new Error("Invalid wallet challenge message");
  const publicKey = createPublicKey({
    key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), decodeWalletPublicKey(c.pubkey)]),
    format: "der", type: "spki",
  });
  if (!verify(null, Buffer.from(c.message, "utf8"), publicKey, decodeWalletSignature(signature))) throw new Error("Wallet signature verification failed");
}

/** Immutable single-use model for callers/tests; persistence uses a conditional UPDATE. */
export function consumeWalletProof(c: WalletChallenge, signature: string, expected: WalletProofBinding, now = Date.now()): WalletChallenge {
  verifyWalletProof(c, signature, expected, now);
  return { ...c, usedAt: new Date(now).toISOString() };
}
