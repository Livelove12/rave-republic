import assert from "node:assert/strict";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  buildSplEntryTransaction,
  createAssociatedTokenAccountIdempotentIx,
  createMemoIx,
  createTransferCheckedIx,
  decodeBase58,
  deriveAssociatedTokenAddress,
  encodeBase58,
  MAINNET_USDC_MINT,
  MEMO_PROGRAM_ID,
  parseSolanaSecretKey,
  SPL_TOKEN_PROGRAM_ID,
} from "./spl-transfer.ts";

test("encodeBase58 and decodeBase58 round-trip bytes with leading zeros", () => {
  const raw = Uint8Array.from([0, 0, 1, 2, 3, 255, 128, 42]);
  const encoded = encodeBase58(raw);
  assert.ok(encoded.startsWith("11"));
  assert.deepEqual(decodeBase58(encoded), raw);
});

test("parseSolanaSecretKey accepts both JSON byte arrays and base58 strings", () => {
  const kp = Keypair.generate();
  const fromJson = parseSolanaSecretKey(JSON.stringify(Array.from(kp.secretKey)));
  const fromB58 = parseSolanaSecretKey(encodeBase58(kp.secretKey));
  assert.deepEqual(fromJson, kp.secretKey);
  assert.deepEqual(fromB58, kp.secretKey);
  assert.throws(() => parseSolanaSecretKey("[1,2,3]"), /64-byte/);
  assert.throws(() => parseSolanaSecretKey("abc"), /64 bytes/);
});

test("deriveAssociatedTokenAddress matches canonical Solana ATA PDA", () => {
  const owner = Keypair.generate().publicKey.toBase58();
  const actual = deriveAssociatedTokenAddress(owner, MAINNET_USDC_MINT);
  const [expected] = PublicKey.findProgramAddressSync(
    [
      new PublicKey(owner).toBytes(),
      new PublicKey(SPL_TOKEN_PROGRAM_ID).toBytes(),
      new PublicKey(MAINNET_USDC_MINT).toBytes(),
    ],
    new PublicKey(ASSOCIATED_TOKEN_PROGRAM_ID),
  );
  assert.equal(actual, expected.toBase58());
});

test("createTransferCheckedIx encodes discriminator 12, u64 little-endian amount, and decimals", () => {
  const owner = Keypair.generate().publicKey.toBase58();
  const source = deriveAssociatedTokenAddress(owner, MAINNET_USDC_MINT);
  const destOwner = Keypair.generate().publicKey.toBase58();
  const destination = deriveAssociatedTokenAddress(destOwner, MAINNET_USDC_MINT);

  const ix = createTransferCheckedIx({
    source,
    mint: MAINNET_USDC_MINT,
    destination,
    owner,
    amount: 5_000_000n,
    decimals: 6,
  });

  assert.equal(ix.programId.toBase58(), SPL_TOKEN_PROGRAM_ID);
  assert.equal(ix.data.length, 10);
  assert.equal(ix.data[0], 12);
  const view = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
  assert.equal(view.getBigUint64(1, true), 5_000_000n);
  assert.equal(ix.data[9], 6);
  assert.equal(ix.keys[3]?.isSigner, true);
});

test("createAssociatedTokenAccountIdempotentIx and createMemoIx build canonical metas and payloads", () => {
  const payer = Keypair.generate().publicKey.toBase58();
  const owner = Keypair.generate().publicKey.toBase58();
  const ataIx = createAssociatedTokenAccountIdempotentIx({
    payer,
    owner,
    mint: MAINNET_USDC_MINT,
  });
  assert.equal(ataIx.programId.toBase58(), ASSOCIATED_TOKEN_PROGRAM_ID);
  assert.deepEqual(Array.from(ataIx.data), [1]);
  assert.equal(ataIx.keys[4]?.pubkey.toBase58(), SystemProgram.programId.toBase58());

  const memoIx = createMemoIx("rave:entry:123", owner);
  assert.equal(memoIx.programId.toBase58(), MEMO_PROGRAM_ID);
  assert.equal(new TextDecoder().decode(memoIx.data), "rave:entry:123");
  assert.equal(memoIx.keys[0]?.pubkey.toBase58(), owner);

  const tx = buildSplEntryTransaction({
    payer,
    owner,
    mint: MAINNET_USDC_MINT,
    decimals: 6,
    amountAtoms: 1_000_000n,
    vaultOwner: Keypair.generate().publicKey.toBase58(),
    memo: "rave:entry:abc",
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
  });
  assert.equal(tx.instructions.length, 3);
  assert.ok(tx.serializeMessage().length > 0);
});
