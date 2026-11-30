import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { ensureGameWallet, type GameWalletState } from "../player/embedded-wallets.server.ts";
import type { GameWalletProvider } from "../player/privy.server.ts";
import {
  buildAndSponsorSplTransfer,
  buildSelfCustodyExternalTransfer,
  buildSplSplitTransaction,
  computeBpsSplits,
  createEmbeddedWalletAdapter,
  createOpenfortEmbeddedSignerAdapter,
  createPrivyEmbeddedSignerAdapter,
  createTurnkeyEmbeddedSignerAdapter,
  EmbeddedSignerError,
  ESTIMATED_SOL_BASE_FEE_LAMPORTS,
  formatEconomyActionMemo,
  NON_CUSTODIAL_BOUNDARY,
  parseEconomyActionMemo,
  provisionPlayerEmbeddedWallet,
  readGasRelayerConfig,
  resolveGasPayerPolicy,
  resolvePlayerEmbeddedWallet,
  shouldSponsorGas,
  signEmbeddedSplitTransaction,
  signEmbeddedSplitTransactionWithPrivy,
  type EmbeddedWalletSignerAdapter,
} from "./embedded-signer.server.ts";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  deriveAssociatedTokenAddress,
  encodeBase58,
  MAINNET_USDC_MINT,
  MEMO_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
} from "./spl-transfer.ts";

function sqlFor(db: { query: PGlite["query"] }): Pick<Sql, "query"> {
  return {
    query: async <T>(text: string, params: unknown[] = []) => (await db.query<T>(text, params)).rows,
  };
}

async function setupEmbeddedWalletDb() {
  const db = new PGlite();
  for (const file of [
    "0001_auth.sql",
    "0002_rave.sql",
    "0009_wallet_proof.sql",
    "0021_player_identity.sql",
    "0022_embedded_wallets.sql",
    "0035_non_custodial_final_architecture.sql",
  ]) {
    const sqlText = await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8").catch(async () => {
      return await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8");
    });
    await db.exec(sqlText);
  }
  const sql = sqlFor(db);
  const tx = <T>(work: (s: Pick<Sql, "query">) => Promise<T>) => db.transaction((t) => work(sqlFor(t)));
  return { db, sql, tx };
}

test("1. Non-custodial custody invariant and PGLite player_embedded_wallets resolution", async () => {
  assert.equal(NON_CUSTODIAL_BOUNDARY.idleFundsCustody, "player_embedded_wallet");
  assert.deepEqual(NON_CUSTODIAL_BOUNDARY.inflightEscrowScopes, [
    "room_escrow",
    "backing_escrow",
    "exchange_bid_escrow",
  ]);

  const db = new PGlite();
  try {
    for (const file of [
      "0001_auth.sql",
      "0002_rave.sql",
      "0009_wallet_proof.sql",
      "0021_player_identity.sql",
      "0022_embedded_wallets.sql",
    ]) {
      await db.exec(await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
    }
    const sql = sqlFor(db);
    const tx = <T>(work: (s: Pick<Sql, "query">) => Promise<T>) => db.transaction((t) => work(sqlFor(t)));

    await sql.query(`INSERT INTO "user"(id,name,email,"emailVerified") VALUES('alice','Alice','alice@example.test',true)`);
    await sql.query(`INSERT INTO "user"(id,name,email,"emailVerified") VALUES('bob','Bob','bob@example.test',true)`);

    // Pending embedded wallet fails closed
    await assert.rejects(
      () => resolvePlayerEmbeddedWallet(sql, "alice"),
      (err: unknown) => err instanceof EmbeddedSignerError && err.code === "EMBEDDED_WALLET_NOT_READY",
    );

    const aliceAddress = Keypair.generate().publicKey.toBase58();
    const bobAddress = Keypair.generate().publicKey.toBase58();
    const externalAddress = Keypair.generate().publicKey.toBase58();

    const provider: GameWalletProvider = {
      ensureWallet: async (playerId) => ({
        appId: "privy-app",
        userId: `did:privy:${playerId}`,
        walletId: `wallet-${playerId}`,
        address: playerId === "alice" ? aliceAddress : bobAddress,
      }),
    };

    const aliceState: GameWalletState = await ensureGameWallet(sql, tx, "alice", provider);
    assert.equal(aliceState.status, "ready");

    const resolved = await resolvePlayerEmbeddedWallet(sql, "alice");
    assert.deepEqual(resolved, {
      playerId: "alice",
      provider: "privy",
      providerWalletId: "wallet-alice",
      address: aliceAddress,
      status: "ready",
    });

    // External wallet separation trigger blocks linking an embedded address into verified_wallets
    await assert.rejects(
      () => sql.query("INSERT INTO verified_wallets(user_id, pubkey) VALUES('bob', $1)", [aliceAddress]),
      /must stay separate/,
    );
    await sql.query("INSERT INTO verified_wallets(user_id, pubkey) VALUES('bob', $1)", [externalAddress]);

    // Revoked or suspended accounts fail closed
    await sql.query("UPDATE player_embedded_wallets SET status = 'revoked' WHERE player_id = 'alice'");
    await assert.rejects(
      () => resolvePlayerEmbeddedWallet(sql, "alice"),
      (err: unknown) => err instanceof EmbeddedSignerError && err.code === "EMBEDDED_WALLET_NOT_READY",
    );

    await ensureGameWallet(sql, tx, "bob", provider);
    await sql.query("UPDATE player_accounts SET status = 'suspended' WHERE player_id = 'bob'");
    await assert.rejects(
      () => resolvePlayerEmbeddedWallet(sql, "bob"),
      (err: unknown) => err instanceof EmbeddedSignerError && err.code === "EMBEDDED_WALLET_NOT_READY",
    );
  } finally {
    await db.close();
  }
});

test("2. shouldSponsorGas sponsors ONLY protocol-clearing/revenue flows and blocks external exits & bid cancels", () => {
  const sponsored = [
    "match_payout",
    "backing_payout",
    "exchange_instant_buy",
    "exchange_bid_accept",
    "foreclosure",
    "epoch_claim",
  ] as const;
  for (const action of sponsored) {
    assert.equal(shouldSponsorGas(action), true, `Expected ${action} to be sponsored`);
  }

  const userPaid = [
    "external_wallet_withdrawal",
    "send_to_external_wallet",
    "exchange_bid_cancel",
    "exchange_bid_escrow",
    "room_escrow_entry",
    "backing_escrow_entry",
    "mortgage_disburse",
    "unknown_future_action",
  ];
  for (const action of userPaid) {
    assert.equal(shouldSponsorGas(action), false, `Expected ${action} NOT to be sponsored`);
  }
});

test("3. buildSplSplitTransaction builds 98% Seller / 2% Epoch Treasury TransferChecked + Memo v2 with relayer sponsorship", () => {
  const buyer = Keypair.generate().publicKey.toBase58();
  const seller = Keypair.generate().publicKey.toBase58();
  const epochTreasury = Keypair.generate().publicKey.toBase58();
  const relayer = Keypair.generate().publicKey.toBase58();
  const recentBlockhash = Keypair.generate().publicKey.toBase58();

  const splits = computeBpsSplits(10_000_000n, [
    { recipientOwner: seller, bps: 9800, label: "seller" },
    { recipientOwner: epochTreasury, bps: 200, label: "epoch_treasury" },
  ]);
  assert.equal(splits[0]!.amountAtoms, 9_800_000n);
  assert.equal(splits[1]!.amountAtoms, 200_000n);

  const built = buildSplSplitTransaction({
    actionType: "exchange_instant_buy",
    idempotencyKey: "trade:order-42:fill-1",
    sourceOwner: buyer,
    mint: MAINNET_USDC_MINT,
    decimals: 6,
    splits,
    expectedTotalAtoms: 10_000_000n,
    recentBlockhash,
    protocolRelayerPubkey: relayer,
    memoExtra: { asset: "bank_right_apex" },
  });

  assert.equal(built.feePayer, relayer);
  assert.equal(built.gasPolicy.sponsored, true);
  assert.equal(built.gasPolicy.mode, "protocol_sponsored");
  assert.equal(built.totalTransferredAtoms, 10_000_000n);
  assert.equal(built.estimatedSolFeeLamports, ESTIMATED_SOL_BASE_FEE_LAMPORTS);
  assert.equal(built.transaction.feePayer?.toBase58(), relayer);

  // 2 idempotent ATA creations + 2 TransferChecked + 1 Memo = 5 instructions
  assert.equal(built.transaction.instructions.length, 5);
  assert.equal(built.transaction.instructions[0]!.programId.toBase58(), ASSOCIATED_TOKEN_PROGRAM_ID);
  assert.equal(built.transaction.instructions[1]!.programId.toBase58(), ASSOCIATED_TOKEN_PROGRAM_ID);
  assert.equal(built.transaction.instructions[2]!.programId.toBase58(), SPL_TOKEN_PROGRAM_ID);
  assert.equal(built.transaction.instructions[3]!.programId.toBase58(), SPL_TOKEN_PROGRAM_ID);
  assert.equal(built.transaction.instructions[4]!.programId.toBase58(), MEMO_PROGRAM_ID);

  // Verify TransferChecked discriminators (12) and little-endian u64 amounts
  const ixSeller = built.transaction.instructions[2]!;
  assert.equal(ixSeller.data[0], 12);
  assert.equal(
    new DataView(ixSeller.data.buffer, ixSeller.data.byteOffset, ixSeller.data.byteLength).getBigUint64(1, true),
    9_800_000n,
  );
  assert.equal(ixSeller.keys[2]?.pubkey.toBase58(), deriveAssociatedTokenAddress(seller, MAINNET_USDC_MINT));

  const ixTreasury = built.transaction.instructions[3]!;
  assert.equal(ixTreasury.data[0], 12);
  assert.equal(
    new DataView(ixTreasury.data.buffer, ixTreasury.data.byteOffset, ixTreasury.data.byteLength).getBigUint64(1, true),
    200_000n,
  );
  assert.equal(ixTreasury.keys[2]?.pubkey.toBase58(), deriveAssociatedTokenAddress(epochTreasury, MAINNET_USDC_MINT));

  const memoText = new TextDecoder().decode(built.transaction.instructions[4]!.data);
  const parsedMemo = parseEconomyActionMemo(memoText);
  assert.deepEqual(parsedMemo, {
    version: "v1",
    actionType: "exchange_instant_buy",
    idempotencyKey: "trade:order-42:fill-1",
    extra: { asset: "bank_right_apex" },
  });

  // Expected total mismatch & self-transfer rejection
  assert.throws(
    () =>
      buildSplSplitTransaction({
        actionType: "exchange_instant_buy",
        idempotencyKey: "bad-total",
        sourceOwner: buyer,
        mint: MAINNET_USDC_MINT,
        decimals: 6,
        splits,
        expectedTotalAtoms: 9_999_999n,
        recentBlockhash,
        protocolRelayerPubkey: relayer,
      }),
    (err: unknown) => err instanceof EmbeddedSignerError && err.code === "INVALID_SPLIT_PARAMS",
  );
});

test("4. Relayer Drain Guardrails block sponsored feePayer on external withdrawals & bid cancels and support SPL fee offset", () => {
  const userEmbedded = Keypair.generate().publicKey.toBase58();
  const phantomExternal = Keypair.generate().publicKey.toBase58();
  const relayer = Keypair.generate().publicKey.toBase58();
  const splFeeCollector = Keypair.generate().publicKey.toBase58();
  const recentBlockhash = Keypair.generate().publicKey.toBase58();

  // Attempting to force relayer sponsorship on external withdrawal without SPL fee offset MUST fail closed
  assert.throws(
    () =>
      resolveGasPayerPolicy({
        actionType: "external_wallet_withdrawal",
        userEmbeddedPubkey: userEmbedded,
        protocolRelayerPubkey: relayer,
        requestedFeePayer: relayer,
      }),
    (err: unknown) => err instanceof EmbeddedSignerError && err.code === "GAS_SPONSORSHIP_FORBIDDEN",
  );

  // Attempting to force relayer sponsorship on cancelling an open Exchange bid MUST fail closed
  assert.throws(
    () =>
      resolveGasPayerPolicy({
        actionType: "exchange_bid_cancel",
        userEmbeddedPubkey: userEmbedded,
        protocolRelayerPubkey: relayer,
        requestedFeePayer: relayer,
      }),
    (err: unknown) => err instanceof EmbeddedSignerError && err.code === "GAS_SPONSORSHIP_FORBIDDEN",
  );

  // Insufficient SOL in user embedded wallet for self-paid withdrawal gas fails with explicit error
  assert.throws(
    () =>
      buildSplSplitTransaction({
        actionType: "send_to_external_wallet",
        idempotencyKey: "withdraw:user-1:tx-1",
        sourceOwner: userEmbedded,
        mint: MAINNET_USDC_MINT,
        decimals: 6,
        splits: [{ recipientOwner: phantomExternal, amountAtoms: 25_000_000n }],
        recentBlockhash,
        protocolRelayerPubkey: relayer,
        userSolBalanceLamports: 1_500n,
      }),
    (err: unknown) => err instanceof EmbeddedSignerError && err.code === "INSUFFICIENT_USER_SOL_FOR_GAS",
  );

  // Direct user SOL gas payment sets feePayer === userEmbeddedPubkey (ignoring protocolRelayerPubkey)
  const selfPaid = buildSplSplitTransaction({
    actionType: "external_wallet_withdrawal",
    idempotencyKey: "withdraw:user-1:tx-2",
    sourceOwner: userEmbedded,
    mint: MAINNET_USDC_MINT,
    decimals: 6,
    splits: [{ recipientOwner: phantomExternal, amountAtoms: 25_000_000n }],
    recentBlockhash,
    protocolRelayerPubkey: relayer,
    userSolBalanceLamports: 25_000n,
  });
  assert.equal(selfPaid.feePayer, userEmbedded);
  assert.equal(selfPaid.gasPolicy.sponsored, false);
  assert.equal(selfPaid.gasPolicy.mode, "user_sol");
  assert.equal(selfPaid.transaction.feePayer?.toBase58(), userEmbedded);

  // Alternative: relayer pays SOL gas ONLY when user pays atomic SPL fee offset
  const offsetPaid = buildSplSplitTransaction({
    actionType: "external_wallet_withdrawal",
    idempotencyKey: "withdraw:user-1:tx-3",
    sourceOwner: userEmbedded,
    mint: MAINNET_USDC_MINT,
    decimals: 6,
    splits: [{ recipientOwner: phantomExternal, amountAtoms: 24_950_000n, label: "external_dest" }],
    recentBlockhash,
    protocolRelayerPubkey: relayer,
    splFeeOffset: { recipientOwner: splFeeCollector, amountAtoms: 50_000n },
  });
  assert.equal(offsetPaid.feePayer, relayer);
  assert.equal(offsetPaid.gasPolicy.sponsored, false);
  assert.equal(offsetPaid.gasPolicy.mode, "user_spl_fee_offset");
  assert.equal(offsetPaid.transfers.length, 2);
  assert.equal(offsetPaid.transfers[1]!.label, "spl_gas_offset");
  assert.equal(offsetPaid.transfers[1]!.amountAtoms, 50_000n);
  assert.equal(offsetPaid.totalTransferredAtoms, 25_000_000n);
});

test("5. signEmbeddedSplitTransactionWithPrivy co-signs sponsored trades, avoids relayer on user exits, and sanitizes Privy errors", async () => {
  const userKeypair = Keypair.generate();
  const relayerKeypair = Keypair.generate();
  const seller = Keypair.generate().publicKey.toBase58();
  const treasury = Keypair.generate().publicKey.toBase58();
  const phantom = Keypair.generate().publicKey.toBase58();
  const recentBlockhash = Keypair.generate().publicKey.toBase58();

  const cfgFromEnv = readGasRelayerConfig({
    SOLANA_GAS_RELAYER_SECRET_KEY: encodeBase58(relayerKeypair.secretKey),
  });
  assert.equal(cfgFromEnv?.pubkey, relayerKeypair.publicKey.toBase58());
  assert.equal(readGasRelayerConfig({}), null);

  const wallet = {
    playerId: "alice",
    provider: "privy" as const,
    providerWalletId: "wallet-alice",
    address: userKeypair.publicKey.toBase58(),
    status: "ready" as const,
  };

  // Sponsored exchange_bid_accept co-signs with relayerKeypair before Privy RPC call
  const sponsoredBuild = buildSplSplitTransaction({
    actionType: "exchange_bid_accept",
    idempotencyKey: "bid-accept:99",
    sourceOwner: wallet.address,
    mint: MAINNET_USDC_MINT,
    decimals: 6,
    splits: computeBpsSplits(5_000_000n, [
      { recipientOwner: seller, bps: 9800, label: "seller" },
      { recipientOwner: treasury, bps: 200, label: "treasury" },
    ]),
    recentBlockhash,
    protocolRelayerPubkey: relayerKeypair.publicKey.toBase58(),
  });

  let capturedUrl = "";
  let capturedHeaders: Record<string, string> = {};
  let capturedBody: { method?: string; caip2?: string; params?: { transaction?: string; encoding?: string } } = {};

  const signedRes = await signEmbeddedSplitTransactionWithPrivy({
    wallet,
    built: sponsoredBuild,
    relayerKeypair,
    privyConfig: { appId: "app-id", appSecret: "super-secret-value" },
    idempotencyKey: "idem-privy-1",
    fetcher: async (url, init) => {
      capturedUrl = String(url);
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = JSON.parse(String(init?.body ?? "{}"));
      // Verify relayer signature was already applied cleanly before Privy signs user key
      const decodedTx = Transaction.from(Buffer.from(capturedBody.params?.transaction ?? "", "base64"));
      const relayerSig = decodedTx.signatures.find((s) => s.publicKey.equals(relayerKeypair.publicKey));
      assert.ok(relayerSig?.signature && relayerSig.signature.length === 64, "Relayer co-signature must be present");
      decodedTx.partialSign(userKeypair);
      return new Response(
        JSON.stringify({
          data: {
            signed_transaction: Buffer.from(decodedTx.serialize()).toString("base64"),
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  assert.equal(capturedUrl, "https://api.privy.io/v1/wallets/wallet-alice/rpc");
  assert.equal(capturedHeaders["privy-idempotency-key"], "idem-privy-1");
  assert.equal(capturedBody.method, "signTransaction");
  assert.equal(capturedBody.caip2, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
  assert.equal(signedRes.sponsored, true);
  assert.equal(signedRes.mode, "protocol_sponsored");
  assert.equal(
    signedRes.memo,
    formatEconomyActionMemo({ actionType: "exchange_bid_accept", idempotencyKey: "bid-accept:99" }),
  );

  // User-paid external_wallet_withdrawal signs WITHOUT relayerKeypair
  const exitBuild = buildSplSplitTransaction({
    actionType: "external_wallet_withdrawal",
    idempotencyKey: "exit:77",
    sourceOwner: wallet.address,
    mint: MAINNET_USDC_MINT,
    decimals: 6,
    splits: [{ recipientOwner: phantom, amountAtoms: 1_000_000n }],
    recentBlockhash,
    userSolBalanceLamports: 10_000n,
  });

  const exitSigned = await signEmbeddedSplitTransactionWithPrivy({
    wallet,
    built: exitBuild,
    relayerKeypair: null,
    privyConfig: { appId: "app-id", appSecret: "super-secret-value" },
    idempotencyKey: "idem-privy-2",
    fetcher: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}"));
      const decodedTx = Transaction.from(Buffer.from(body.params.transaction, "base64"));
      decodedTx.partialSign(userKeypair);
      return new Response(
        JSON.stringify({ data: { signed_transaction: Buffer.from(decodedTx.serialize()).toString("base64") } }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });
  assert.equal(exitSigned.sponsored, false);
  assert.equal(exitSigned.feePayer, wallet.address);

  // Sanitized Privy failure never leaks response body or secrets
  await assert.rejects(
    () =>
      signEmbeddedSplitTransactionWithPrivy({
        wallet,
        built: exitBuild,
        privyConfig: { appId: "app-id", appSecret: "super-secret-value" },
        idempotencyKey: "idem-privy-3",
        fetcher: async () => new Response("SENSITIVE_PROVIDER_BODY_SECRET", { status: 502 }),
      }),
    (err: unknown) =>
      err instanceof EmbeddedSignerError &&
      err.code === "PRIVY_SIGNING_UNAVAILABLE" &&
      !err.message.includes("SENSITIVE_PROVIDER_BODY_SECRET") &&
      !err.message.includes("super-secret-value"),
  );

  // Verify unused PublicKey reference doesn't affect import check
  assert.ok(new PublicKey(wallet.address).equals(userKeypair.publicKey));
});

test("6. provisionPlayerEmbeddedWallet wires provision_player_identity() -> player_embedded_wallets and enforces separation", async () => {
  const db = new PGlite();
  try {
    for (const file of [
      "0001_auth.sql",
      "0002_rave.sql",
      "0009_wallet_proof.sql",
      "0021_player_identity.sql",
      "0022_embedded_wallets.sql",
    ]) {
      await db.exec(await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
    }
    const sql = sqlFor(db);
    let inTx = 0;
    const tx = async <T>(work: (s: Pick<Sql, "query">) => Promise<T>) => {
      inTx++;
      try {
        return await db.transaction((t) => work(sqlFor(t)));
      } finally {
        inTx--;
      }
    };

    // Inserting into "user" fires provision_player_identity() (0021) + queue_player_embedded_wallet() (0022)
    await sql.query(`INSERT INTO "user"(id,name,email,"emailVerified") VALUES('carol','Carol','carol@example.test',true)`);
    await sql.query(`INSERT INTO "user"(id,name,email,"emailVerified") VALUES('dave','Dave','dave@example.test',true)`);

    const carolKey = Keypair.generate().publicKey.toBase58();
    const collidingExternalKey = Keypair.generate().publicKey.toBase58();
    await sql.query("INSERT INTO verified_wallets(user_id, pubkey) VALUES('dave', $1)", [collidingExternalKey]);

    let providerCalls = 0;
    const adapter: EmbeddedWalletSignerAdapter = {
      provider: "privy",
      describeCustodyCapabilities: () => ({
        custody: "non_custodial_ed25519",
        keyExportable: true,
        externalTransferGate: "none",
        provider: "privy",
      }),
      provisionWallet: async (playerId) => {
        assert.equal(inTx, 0, "Provider provisioning HTTP must run outside DB transaction");
        providerCalls++;
        return {
          provider: "privy",
          appId: "app-noncustodial",
          providerUserId: `did:privy:${playerId}`,
          providerWalletId: `wal-${playerId}`,
          address: playerId === "carol" ? carolKey : collidingExternalKey,
          keyExportSupported: true,
          zeroWithdrawalGate: true,
        };
      },
      signTransaction: async () => ({ signedTransactionBase64: "" }),
    };

    assert.deepEqual(adapter.describeCustodyCapabilities(), {
      custody: "non_custodial_ed25519",
      keyExportable: true,
      externalTransferGate: "none",
      provider: "privy",
    });

    const carolWallet = await provisionPlayerEmbeddedWallet(sql, tx, "carol", adapter);
    assert.deepEqual(carolWallet, {
      playerId: "carol",
      provider: "privy",
      providerWalletId: "wal-carol",
      address: carolKey,
      status: "ready",
    });
    assert.equal(providerCalls, 1);

    // Second call is idempotent without hitting provider again
    const carolAgain = await provisionPlayerEmbeddedWallet(sql, tx, "carol", adapter);
    assert.deepEqual(carolAgain, carolWallet);
    assert.equal(providerCalls, 1);

    // Colliding external verified_wallets address is rejected with WALLET_SEPARATION_VIOLATION
    await assert.rejects(
      () => provisionPlayerEmbeddedWallet(sql, tx, "dave", adapter),
      (err: unknown) => err instanceof EmbeddedSignerError && err.code === "WALLET_SEPARATION_VIOLATION",
    );
  } finally {
    await db.close();
  }
});

test("7. buildAndSponsorSplTransfer and buildSelfCustodyExternalTransfer support single, 98/2 splits, relayer co-signing, and 0-SOL SPL fee offset", () => {
  const userEmbedded = Keypair.generate().publicKey.toBase58();
  const seller = Keypair.generate().publicKey.toBase58();
  const treasury = Keypair.generate().publicKey.toBase58();
  const phantom = Keypair.generate().publicKey.toBase58();
  const relayerKeypair = Keypair.generate();
  const recentBlockhash = Keypair.generate().publicKey.toBase58();

  // Multi-instruction 98% Seller / 2% Epoch Treasury sponsored trade with automatic relayer partial co-signature
  const sponsoredTrade = buildAndSponsorSplTransfer({
    actionType: "exchange_instant_buy",
    idempotencyKey: "trade:sponsored:1",
    sourceOwner: userEmbedded,
    mint: MAINNET_USDC_MINT,
    decimals: 6,
    splits: computeBpsSplits(10_000_000n, [
      { recipientOwner: seller, bps: 9800, label: "seller" },
      { recipientOwner: treasury, bps: 200, label: "epoch_treasury" },
    ]),
    expectedTotalAtoms: 10_000_000n,
    recentBlockhash,
    relayerKeypair,
  });
  assert.equal(sponsoredTrade.gasPolicy.sponsored, true);
  assert.equal(sponsoredTrade.relayerCoSigned, true);
  assert.equal(sponsoredTrade.feePayer, relayerKeypair.publicKey.toBase58());
  const parsedTx = Transaction.from(Buffer.from(sponsoredTrade.serializedTransactionBase64, "base64"));
  const relayerSig = parsedTx.signatures.find((s) => s.publicKey.equals(relayerKeypair.publicKey));
  assert.ok(relayerSig?.signature && relayerSig.signature.length === 64 && relayerSig.signature.some((b) => b !== 0));
  const memoIx = parsedTx.instructions.find((ix) => ix.programId.toBase58() === MEMO_PROGRAM_ID);
  assert.ok(memoIx);
  assert.deepEqual(parseEconomyActionMemo(new TextDecoder().decode(memoIx.data)), {
    version: "v1",
    actionType: "exchange_instant_buy",
    idempotencyKey: "trade:sponsored:1",
    extra: {},
  });

  // Explicit sponsorGas: false forces user SOL feePayer even on a normally sponsored action
  const selfPaidMatchPayout = buildAndSponsorSplTransfer({
    actionType: "match_payout",
    idempotencyKey: "payout:self-paid:1",
    sourceOwner: userEmbedded,
    destinationOwner: seller,
    amountAtoms: 2_000_000n,
    mint: MAINNET_USDC_MINT,
    decimals: 6,
    recentBlockhash,
    sponsorGas: false,
    relayerKeypair,
    userSolBalanceLamports: 10_000n,
  });
  assert.equal(selfPaidMatchPayout.feePayer, userEmbedded);
  assert.equal(selfPaidMatchPayout.gasPolicy.sponsored, false);
  assert.equal(selfPaidMatchPayout.relayerCoSigned, false);

  // Zero-withdrawal-gate external transfer for a 0-SOL user holding USDC via atomic SPL fee offset
  const externalExit0Sol = buildSelfCustodyExternalTransfer({
    sourceEmbeddedPubkey: userEmbedded,
    externalDestinationPubkey: phantom,
    mint: MAINNET_USDC_MINT,
    decimals: 6,
    amountAtoms: 4_950_000n,
    idempotencyKey: "self-custody-exit:1",
    recentBlockhash,
    relayerKeypair,
    splFeeOffset: { recipientOwner: treasury, amountAtoms: 50_000n },
  });
  assert.equal(externalExit0Sol.feePayer, relayerKeypair.publicKey.toBase58());
  assert.equal(externalExit0Sol.gasPolicy.mode, "user_spl_fee_offset");
  assert.equal(externalExit0Sol.relayerCoSigned, true);
  assert.equal(externalExit0Sol.transfers.length, 2);
  assert.equal(externalExit0Sol.totalTransferredAtoms, 5_000_000n);
});

test("8. Provider-agnostic signEmbeddedSplitTransaction works across Privy, Turnkey, and Openfort adapters", async () => {
  const userKeypair = Keypair.generate();
  const relayerKeypair = Keypair.generate();
  const seller = Keypair.generate().publicKey.toBase58();
  const treasury = Keypair.generate().publicKey.toBase58();
  const recentBlockhash = Keypair.generate().publicKey.toBase58();

  const built = buildAndSponsorSplTransfer({
    actionType: "exchange_bid_accept",
    idempotencyKey: "bid:multi-provider:1",
    sourceOwner: userKeypair.publicKey.toBase58(),
    mint: MAINNET_USDC_MINT,
    decimals: 6,
    splits: computeBpsSplits(1_000_000n, [
      { recipientOwner: seller, bps: 9800 },
      { recipientOwner: treasury, bps: 200 },
    ]),
    recentBlockhash,
    relayerKeypair,
  });

  // Privy adapter
  const privyAdapter = createPrivyEmbeddedSignerAdapter({
    appId: "privy-app",
    appSecret: "privy-secret",
    fetcher: async (url, init) => {
      assert.ok(String(url).includes("/v1/wallets/wal-privy/rpc"));
      const body = JSON.parse(String(init?.body ?? "{}"));
      const tx = Transaction.from(Buffer.from(body.params.transaction, "base64"));
      tx.partialSign(userKeypair);
      return new Response(JSON.stringify({ data: { signed_transaction: Buffer.from(tx.serialize()).toString("base64") } }));
    },
  });
  const privySigned = await signEmbeddedSplitTransaction({
    wallet: { playerId: "p1", provider: "privy", providerWalletId: "wal-privy", address: userKeypair.publicKey.toBase58(), status: "ready" },
    built,
    adapter: privyAdapter,
    idempotencyKey: "idem-privy",
  });
  assert.equal(privySigned.provider, "privy");
  assert.equal(privySigned.sponsored, true);

  // Turnkey adapter
  const turnkeyAdapter = createTurnkeyEmbeddedSignerAdapter({
    organizationId: "org-turnkey-1",
    stampHeader: "X-Stamp",
    stampValue: "turnkey-stamp-secret",
    fetcher: async (url, init) => {
      assert.ok(String(url).endsWith("/public/v1/submit/sign_transaction"));
      const body = JSON.parse(String(init?.body ?? "{}"));
      assert.equal(body.parameters.type, "TRANSACTION_TYPE_SOLANA");
      const tx = Transaction.from(Buffer.from(body.parameters.unsignedTransaction, "base64"));
      tx.partialSign(userKeypair);
      return new Response(
        JSON.stringify({ activity: { result: { signTransactionResult: { signedTransaction: Buffer.from(tx.serialize()).toString("base64") } } } }),
      );
    },
  });
  const turnkeySigned = await signEmbeddedSplitTransaction({
    wallet: { playerId: "p1", provider: "turnkey", providerWalletId: "wal-tk", address: userKeypair.publicKey.toBase58(), status: "ready" },
    built,
    adapter: turnkeyAdapter,
    idempotencyKey: "idem-turnkey",
    sessionToken: "session-stamp",
  });
  assert.equal(turnkeySigned.provider, "turnkey");
  assert.equal(turnkeySigned.sponsored, true);

  // Openfort adapter + factory + sanitized error test
  const openfortAdapter = createOpenfortEmbeddedSignerAdapter({
    apiKey: "of-secret-key",
    fetcher: async (url, init) => {
      assert.ok(String(url).includes("/v1/accounts/wal-of/sign"));
      const headers = (init?.headers ?? {}) as Record<string, string>;
      assert.equal(headers["x-openfort-session-token"], "of-session-jwt");
      const body = JSON.parse(String(init?.body ?? "{}"));
      const tx = Transaction.from(Buffer.from(body.transaction, "base64"));
      tx.partialSign(userKeypair);
      return new Response(JSON.stringify({ signedTransaction: Buffer.from(tx.serialize()).toString("base64") }));
    },
  });
  const openfortSigned = await signEmbeddedSplitTransaction({
    wallet: { playerId: "p1", provider: "openfort", providerWalletId: "wal-of", address: userKeypair.publicKey.toBase58(), status: "ready" },
    built,
    adapter: openfortAdapter,
    idempotencyKey: "idem-openfort",
    sessionToken: "of-session-jwt",
  });
  assert.equal(openfortSigned.provider, "openfort");
  assert.equal(openfortSigned.sponsored, true);

  // Factory selection + fail-closed checks
  assert.equal(createEmbeddedWalletAdapter({ env: {} }), null);
  assert.equal(createEmbeddedWalletAdapter({ env: { EMBEDDED_WALLET_PROVIDER: "openfort", OPENFORT_API_KEY: "k" } })?.provider, "openfort");
  assert.equal(
    createEmbeddedWalletAdapter({
      env: { EMBEDDED_WALLET_PROVIDER: "turnkey", TURNKEY_ORGANIZATION_ID: "org", TURNKEY_API_STAMP: "stamp" },
    })?.provider,
    "turnkey",
  );

  const failingTurnkey = createTurnkeyEmbeddedSignerAdapter({
    organizationId: "org",
    stampHeader: "X-Stamp",
    stampValue: "TOP_SECRET_STAMP",
    fetcher: async () => new Response("RAW_TURNKEY_INTERNAL_SECRET", { status: 502 }),
  });
  await assert.rejects(
    () =>
      signEmbeddedSplitTransaction({
        wallet: { playerId: "p1", provider: "turnkey", providerWalletId: "wal-tk", address: userKeypair.publicKey.toBase58(), status: "ready" },
        built,
        adapter: failingTurnkey,
        idempotencyKey: "idem-fail",
      }),
    (err: unknown) =>
      err instanceof EmbeddedSignerError &&
      err.code === "SIGNER_PROVIDER_UNAVAILABLE" &&
      !err.message.includes("RAW_TURNKEY_INTERNAL_SECRET") &&
      !err.message.includes("TOP_SECRET_STAMP"),
  );
});
