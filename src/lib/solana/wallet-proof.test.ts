import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { consumeWalletProof, decodeWalletPublicKey, decodeWalletSignature, verifyWalletProof, walletChallengeMessage, WALLET_PROOF_TTL_MS, type WalletChallenge } from "./wallet-proof.ts";

function base58(bytes: Buffer): string {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt(`0x${bytes.toString("hex")}`);
  let encoded = "";
  while (n) { encoded = alphabet[Number(n % 58n)] + encoded; n /= 58n; }
  for (const byte of bytes) { if (byte !== 0) break; encoded = "1" + encoded; }
  return encoded;
}

function fixture() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubkey = base58(publicKey.export({ type: "spki", format: "der" }).subarray(-32));
  const now = Date.parse("2026-11-04T12:00:00.000Z");
  const fields = {
    id: "9071c9f1-9229-4344-8f69-a9d4cf27f997", userId: "user-a", sessionId: "verified-session-hash",
    pubkey, domain: "example.com", uri: "https://example.com/", network: "devnet" as const,
    nonce: randomBytes(32).toString("hex"), issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + WALLET_PROOF_TTL_MS).toISOString(),
  };
  const challenge: WalletChallenge = { ...fields, message: walletChallengeMessage(fields), usedAt: null };
  const signature = sign(null, Buffer.from(challenge.message, "utf8"), privateKey).toString("base64");
  return { challenge, signature, now, privateKey };
}

test("real Ed25519 proof verifies exact UTF-8 bytes and immutable single use", () => {
  const { challenge, signature, now } = fixture();
  assert.doesNotThrow(() => verifyWalletProof(challenge, signature, challenge, now));
  const consumed = consumeWalletProof(challenge, signature, challenge, now);
  assert.equal(consumed.usedAt, new Date(now).toISOString());
  assert.equal(challenge.usedAt, null);
  assert.throws(() => consumeWalletProof(consumed, signature, challenge, now), /already used/);
});

test("rejects expired, future-issued and mismatched user/session/domain/URI/network", () => {
  const { challenge, signature, now } = fixture();
  assert.throws(() => verifyWalletProof(challenge, signature, challenge, now + WALLET_PROOF_TTL_MS), /expired/);
  assert.throws(() => verifyWalletProof(challenge, signature, challenge, now - 1), /invalid/);
  for (const key of ["userId", "sessionId", "domain", "uri"] as const) {
    assert.throws(() => verifyWalletProof(challenge, signature, { ...challenge, [key]: "wrong" }, now), /binding mismatch/);
  }
  assert.throws(() => verifyWalletProof(challenge, signature, { ...challenge, network: "mainnet-beta" }, now), /binding mismatch/);
});

test("rejects tampering, different signing key and non-exact messages", () => {
  const { challenge, signature, now } = fixture();
  for (const message of [challenge.message + "\n", challenge.message.replaceAll("\n", "\r\n")]) {
    assert.throws(() => verifyWalletProof({ ...challenge, message }, signature, challenge, now), /message/);
  }
  const other = fixture();
  const forged = sign(null, Buffer.from(challenge.message), other.privateKey).toString("base64");
  assert.throws(() => verifyWalletProof(challenge, forged, challenge, now), /verification failed/);
  assert.throws(() => verifyWalletProof({ ...challenge, nonce: "00" }, signature, challenge, now), /message/);
  const modified = { ...challenge, pubkey: other.challenge.pubkey };
  modified.message = walletChallengeMessage(modified);
  assert.throws(() => verifyWalletProof(modified, signature, challenge, now), /verification failed/);
});

test("strict 32-byte base58 decoding preserves zeroes and rejects invalid keys", () => {
  assert.deepEqual(decodeWalletPublicKey("1".repeat(32)), Buffer.alloc(32));
  const bytes = Buffer.concat([Buffer.alloc(3), randomBytes(29)]);
  assert.deepEqual(decodeWalletPublicKey(base58(bytes)), bytes);
  for (const bad of ["", "1".repeat(31), "1".repeat(33), "0".repeat(32), "O".repeat(44), "z".repeat(44), " ".repeat(32)]) {
    assert.throws(() => decodeWalletPublicKey(bad), /public key/);
  }
});

test("strict canonical standard base64 signatures only", () => {
  const { signature, challenge, now } = fixture();
  assert.equal(decodeWalletSignature(signature).length, 64);
  for (const bad of [signature.trimEnd() + "\n", signature.slice(0, -2), "A".repeat(88), Buffer.alloc(63).toString("base64"), Buffer.alloc(65).toString("base64"), "A".repeat(85) + "B=="]) {
    assert.throws(() => decodeWalletSignature(bad), /signature/);
    assert.throws(() => verifyWalletProof(challenge, bad, challenge, now));
  }
});
