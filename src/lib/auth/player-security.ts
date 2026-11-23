import { createHash, createPublicKey, verify } from "node:crypto";
import { decodeWalletPublicKey, decodeWalletSignature } from "../solana/wallet-proof.ts";

export const FRESH_AUTH_MS = 5 * 60_000;
export const authBinding = (value: string): string => createHash("sha256").update(value).digest("hex");

export function assertFreshAuthentication(createdAt: Date | string, now = Date.now()): void {
  const created = new Date(createdAt).getTime();
  if (!Number.isFinite(created) || created > now || now - created >= FRESH_AUTH_MS) throw new Error("Sign in again before changing sign-in methods");
}

export type WalletLoginChallenge = {
  id: string; pubkey: string; bindingHash: string; origin: string; nonce: string;
  issuedAt: string; expiresAt: string;
};
export function walletLoginMessage(c: WalletLoginChallenge): string {
  return [
    "Sign in to Rave Republic with your previously linked wallet.",
    "Purpose: wallet-login. This does not authorize a transfer or transaction.",
    `Origin: ${c.origin}`, `Wallet: ${c.pubkey}`, `Challenge: ${c.id}`,
    `Browser: ${c.bindingHash}`, `Nonce: ${c.nonce}`,
    `Issued At: ${c.issuedAt}`, `Expires At: ${c.expiresAt}`,
  ].join("\n");
}

export function verifyWalletLogin(c: WalletLoginChallenge, signature: string, expected: { origin: string; bindingHash: string }, now = Date.now()): void {
  const issued = Date.parse(c.issuedAt), expires = Date.parse(c.expiresAt);
  if (c.origin !== expected.origin || c.bindingHash !== expected.bindingHash || !/^[a-f0-9]{64}$/.test(c.nonce)
    || !Number.isSafeInteger(now) || issued > now || expires <= now || expires - issued !== FRESH_AUTH_MS) throw new Error("Wallet sign-in challenge expired or does not match this browser");
  const publicKey = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), decodeWalletPublicKey(c.pubkey)]), format: "der", type: "spki" });
  if (!verify(null, Buffer.from(walletLoginMessage(c), "utf8"), publicKey, decodeWalletSignature(signature))) throw new Error("Wallet sign-in proof is invalid");
}
