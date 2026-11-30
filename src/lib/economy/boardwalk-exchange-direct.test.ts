import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { Keypair } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { pendingMigrations } from "../../../scripts/migration-plan.mjs";
import {
  EmbeddedSignerError,
  ESTIMATED_SOL_BASE_FEE_LAMPORTS,
  parseEconomyActionMemo,
} from "../solana/embedded-signer.server.ts";
import {
  deriveAssociatedTokenAddress,
  MAINNET_USDC_MINT,
  MEMO_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
} from "../solana/spl-transfer.ts";
import {
  acceptTopEscrowedBid,
  BoardwalkExchangeError,
  buildDirectExchangeSplitTransaction,
  buildExchangeBidAcceptReleaseTransaction,
  buildExchangeBidCancelRefundTransaction,
  buildExchangeBidEscrowDepositTransaction,
  cancelEscrowedFloorBid,
  exchangeEpochFor,
  executeInstantBuyNow,
  getBlindMarketSnapshot,
  listAssetForInstantBuy,
  placeDirectNonCustodialExchangeOrder,
  placeEscrowedFloorBid,
  readBoardwalkExchangeOverview,
  readExchangeTabletopMetrics,
  type DirectExchangeSettlementAdapter,
  type ExchangeBidEscrowAdapter,
} from "./boardwalk-exchange.server.ts";
import { EconomyFundsError } from "./feature-purchases.server.ts";
import { JAIL_CARD_ASSET_KEY, JailCardError } from "./jail-card.server.ts";
import { creditClearedInflow } from "./provenance-allowance.server.ts";

const NOW = 1_885_000_000_000;
const EPOCH_TREASURY = Keypair.generate().publicKey.toBase58();
const RELAYER = Keypair.generate();

const sig = (n: number) =>
  "1".repeat(63) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[n % 58];

async function setupDb() {
  const db = new PGlite();
  const entries = await readdir(new URL("../../../migrations", import.meta.url));
  for (const { name } of pendingMigrations(entries, [])) {
    await db.exec(await readFile(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  }

  let inTransactionDepth = 0;
  const assertOutsideTx = (label: string) => {
    assert.equal(inTransactionDepth, 0, `${label} must never run inside a SQL transaction`);
  };

  const sqlFor = (conn: { query: PGlite["query"] }): Sql => {
    const fn = (async (strings: TemplateStringsArray, ...params: unknown[]) => {
      let q = strings[0]!;
      for (let i = 0; i < params.length; i++) q += `$${i + 1}${strings[i + 1]!}`;
      return (await conn.query(q, params)).rows;
    }) as Sql;
    fn.query = async <T>(q: string, params: unknown[] = []) => (await conn.query<T>(q, params)).rows;
    return fn;
  };

  const sql = sqlFor(db);
  const tx = async <T>(work: (s: Sql) => Promise<T>): Promise<T> => {
    inTransactionDepth += 1;
    try {
      return await db.transaction((conn) => work(sqlFor(conn)));
    } finally {
      inTransactionDepth -= 1;
    }
  };

  return { db, sql, tx, assertOutsideTx };
}

test("1. Direct Bank Right trade enforces cleared provenance gate, broadcasts 98/2 SPL TransferChecked split, transfers entitlement, logs receipt, and updates buyer & seller provenance allowance", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    const sellerEmb = Keypair.generate().publicKey.toBase58();
    const buyerClearedEmb = Keypair.generate().publicKey.toBase58();
    const buyerUnclearedEmb = Keypair.generate().publicKey.toBase58();

    for (const [uid, emb] of [
      ["seller", sellerEmb],
      ["buyer-cleared", buyerClearedEmb],
      ["buyer-uncleared", buyerUnclearedEmb],
    ] as const) {
      await sql.query(
        `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, true)`,
        [uid, `${uid}@rave.test`],
      );
      await sql.query("INSERT INTO wallets(user_id, display_name) VALUES ($1, $1)", [uid]);
      await sql.query(
        `UPDATE player_embedded_wallets
            SET provider_app_id = 'privy-app',
                provider_user_id = $2,
                provider_wallet_id = $3,
                address = $4,
                status = 'ready'
          WHERE player_id = $1`,
        [uid, `did:privy:${uid}`, `wal-${uid}`, emb],
      );
    }

    // Seed seller with 1 unclosed Apex Bank Right card row (open epoch >= NOW)
    const openEpoch = exchangeEpochFor(NOW);
    await sql.query(
      `INSERT INTO economy_reward_snapshots (epoch_start, configuration_version, snapshotted_at, reward_basis)
       VALUES ($1, 'v1', $2, 'active-equal-v1')`,
      [openEpoch, openEpoch - 1],
    );
    await sql.query(
      `INSERT INTO economy_reward_entitlements (epoch_start, card_id, user_id, category, share_bps, configuration_version, snapshotted_at)
       VALUES ($1, 'apex:1', 'seller', 'apex', 0, 'v1', $2)`,
      [openEpoch, openEpoch - 1],
    );

    // buyer-cleared has 200M USDC match provenance; buyer-uncleared has 0 provenance (raw external deposit only)
    await tx((s) =>
      creditClearedInflow(s, {
        userId: "buyer-cleared",
        embeddedPubkey: buyerClearedEmb,
        mint: MAINNET_USDC_MINT,
        amountAtoms: 200_000_000n,
        now: NOW - 100,
      }),
    );

    let broadcastCount = 0;
    let shouldFailBroadcast = false;
    const liveBalances = new Map<string, bigint>([
      [sellerEmb, 0n],
      [buyerClearedEmb, 200_000_000n],
      [buyerUnclearedEmb, 500_000_000n],
    ]);

    const adapter: DirectExchangeSettlementAdapter = {
      enabled: true,
      network: "mainnet-beta",
      epochTreasuryPubkey: EPOCH_TREASURY,
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
      transaction: tx,
      readLiveSplBalance: async (pubkey) => {
        assertOutsideTx("readLiveSplBalance");
        return liveBalances.get(pubkey) ?? 0n;
      },
      broadcastAndConfirmDirectSplit: async (req) => {
        assertOutsideTx("broadcastAndConfirmDirectSplit");
        if (shouldFailBroadcast) throw new Error("Simulated Solana RPC broadcast error");
        broadcastCount += 1;

        const built = buildDirectExchangeSplitTransaction({
          actionType: req.actionType,
          idempotencyKey: req.idempotencyKey,
          buyerEmbeddedPubkey: req.buyerWallet.address,
          sellerEmbeddedPubkey: req.sellerEmbeddedPubkey,
          epochTreasuryPubkey: req.epochTreasuryPubkey,
          mint: req.mint,
          decimals: req.decimals,
          tokenProgram: req.tokenProgram,
          executionTotalAtoms: req.executionPriceAtoms,
          assetKey: req.assetKey,
          quantity: req.quantity,
          recentBlockhash: Keypair.generate().publicKey.toBase58(),
          relayerKeypair: RELAYER,
        });

        // Verify exact 98% seller / 2% 5h Epoch Treasury split + relayer sponsorship + Memo v2
        assert.equal(built.gasPolicy.sponsored, true);
        assert.equal(built.feePayer, RELAYER.publicKey.toBase58());
        assert.equal(built.relayerCoSigned, true);
        assert.equal(built.transfers.length, 2);
        assert.equal(built.transfers[0]!.amountAtoms, 98_000_000n);
        assert.equal(
          built.transfers[0]!.destinationAta,
          deriveAssociatedTokenAddress(sellerEmb, MAINNET_USDC_MINT),
        );
        assert.equal(built.transfers[1]!.amountAtoms, 2_000_000n);
        assert.equal(
          built.transfers[1]!.destinationAta,
          deriveAssociatedTokenAddress(EPOCH_TREASURY, MAINNET_USDC_MINT),
        );
        const memoIx = built.transaction.instructions.find(
          (ix) => ix.programId.toBase58() === MEMO_PROGRAM_ID,
        );
        assert.ok(memoIx);
        const parsedMemo = parseEconomyActionMemo(new TextDecoder().decode(memoIx.data));
        assert.equal(parsedMemo?.actionType, "exchange_instant_buy");
        assert.equal(parsedMemo?.idempotencyKey, req.idempotencyKey);

        return { txSignature: sig(10 + broadcastCount), slot: 910_000 + broadcastCount };
      },
    };

    // 1a. Seller lists Apex Bank Right at 100,000,000 atoms (zero custodial balances needed)
    const sellOrder = await placeDirectNonCustodialExchangeOrder(
      sql,
      adapter,
      {
        userId: "seller",
        assetKey: "bank_right_apex",
        side: "sell",
        limitPriceAtoms: "100000000",
        quantity: 1,
      },
      NOW,
    );
    assert.equal(sellOrder.order.status, "open");
    assert.equal(sellOrder.fills.length, 0);

    // 1b. Uncleared buyer (even with 500M raw USDC in embedded wallet) is blocked BEFORE matching
    await assert.rejects(
      () =>
        placeDirectNonCustodialExchangeOrder(
          sql,
          adapter,
          {
            userId: "buyer-uncleared",
            assetKey: "bank_right_apex",
            side: "buy",
            limitPriceAtoms: "100000000",
            quantity: 1,
          },
          NOW + 10,
        ),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );
    assert.equal(broadcastCount, 0);

    // 1c. Cleared buyer matches seller via atomic direct 98/2 Solana split
    const buyResult = await placeDirectNonCustodialExchangeOrder(
      sql,
      adapter,
      {
        userId: "buyer-cleared",
        assetKey: "bank_right_apex",
        side: "buy",
        limitPriceAtoms: "100000000",
        quantity: 1,
      },
      NOW + 20,
    );
    assert.equal(broadcastCount, 1);
    assert.equal(buyResult.order.status, "filled");
    assert.equal(buyResult.custodialDeltaAtoms, "0");
    assert.equal(buyResult.totalTaxRoutedAtoms, "2000000");
    assert.equal(buyResult.fills.length, 1);
    assert.equal(buyResult.fills[0]!.sellerNetAtoms, "98000000");
    assert.equal(buyResult.fills[0]!.taxAtoms, "2000000");
    assert.equal(buyResult.fills[0]!.txSignature, sig(11));

    // Ownership transferred atomically in Postgres after confirmation
    const [cardOwner] = await sql.query<{ user_id: string }>(
      "SELECT user_id FROM economy_reward_entitlements WHERE card_id = 'apex:1'",
    );
    assert.equal(cardOwner?.user_id, "buyer-cleared");

    // On-chain receipt recorded
    const receipts = await sql.query<{
      action_type: string;
      user_id: string;
      amount_atoms: string;
      tx_signature: string;
      slot: string;
    }>("SELECT action_type, user_id, amount_atoms::text, tx_signature, slot::text FROM onchain_economy_receipts");
    assert.deepEqual(receipts, [
      {
        action_type: "exchange_instant_buy",
        user_id: "buyer-cleared",
        amount_atoms: "100000000",
        tx_signature: sig(11),
        slot: "910001",
      },
    ]);

    // Provenance allowance updated for BOTH buyer (spent 100M) and seller (credited 98M cleared inflow)
    const allowances = await sql.query<{
      user_id: string;
      total_cleared_in_atoms: string;
      total_spent_in_economy_atoms: string;
    }>(
      `SELECT user_id, total_cleared_in_atoms::text, total_spent_in_economy_atoms::text
         FROM cleared_provenance_allowance
        ORDER BY user_id`,
    );
    assert.deepEqual(allowances, [
      { user_id: "buyer-cleared", total_cleared_in_atoms: "200000000", total_spent_in_economy_atoms: "100000000" },
      { user_id: "seller", total_cleared_in_atoms: "98000000", total_spent_in_economy_atoms: "0" },
    ]);

    // Zero custodial holding in economy_accounts
    assert.equal((await sql.query("SELECT * FROM economy_accounts")).length, 0);
  } finally {
    await db.close();
  }
});

test("2. Direct 10-cap Get Out of Jail Free trade preserves rollback safety on RPC failure and settles atomically after confirmation", async () => {
  const { db, sql, tx } = await setupDb();
  try {
    const sellerEmb = Keypair.generate().publicKey.toBase58();
    const buyerEmb = Keypair.generate().publicKey.toBase58();

    for (const [uid, emb] of [
      ["seller-jail", sellerEmb],
      ["buyer-jail", buyerEmb],
    ] as const) {
      await sql.query(
        `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, true)`,
        [uid, `${uid}@rave.test`],
      );
      await sql.query("INSERT INTO wallets(user_id, display_name) VALUES ($1, $1)", [uid]);
      await sql.query(
        `UPDATE player_embedded_wallets
            SET provider_app_id = 'privy-app',
                provider_user_id = $2,
                provider_wallet_id = $3,
                address = $4,
                status = 'ready'
          WHERE player_id = $1`,
        [uid, `did:privy:${uid}`, `wal-${uid}`, emb],
      );
    }

    await sql.query(
      `INSERT INTO jail_card_circulation(card_id, owner_user_id, status, acquired_at)
       VALUES ('jail-card-1', 'seller-jail', 'held', $1)`,
      [NOW - 10_000],
    );
    await tx((s) =>
      creditClearedInflow(s, {
        userId: "buyer-jail",
        embeddedPubkey: buyerEmb,
        mint: MAINNET_USDC_MINT,
        amountAtoms: 120_000_000n,
        now: NOW - 100,
      }),
    );

    let failBroadcast = true;
    const adapter: DirectExchangeSettlementAdapter = {
      enabled: true,
      network: "mainnet-beta",
      epochTreasuryPubkey: EPOCH_TREASURY,
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      transaction: tx,
      readLiveSplBalance: async () => 120_000_000n,
      broadcastAndConfirmDirectSplit: async () => {
        if (failBroadcast) throw new Error("RPC timeout");
        return { txSignature: sig(33), slot: 920_001 };
      },
    };

    // Seller lists Jail Card cleanly
    await placeDirectNonCustodialExchangeOrder(
      sql,
      adapter,
      {
        userId: "seller-jail",
        assetKey: JAIL_CARD_ASSET_KEY,
        side: "sell",
        limitPriceAtoms: "50000000",
        quantity: 1,
      },
      NOW,
    );

    // Failed RPC broadcast must NOT transfer Jail Card or touch receipts/allowance/trades
    await assert.rejects(
      () =>
        placeDirectNonCustodialExchangeOrder(
          sql,
          adapter,
          {
            userId: "buyer-jail",
            assetKey: JAIL_CARD_ASSET_KEY,
            side: "buy",
            limitPriceAtoms: "50000000",
            quantity: 1,
          },
          NOW + 10,
        ),
      /RPC timeout/,
    );
    const [stillListed] = await sql.query<{ owner_user_id: string; status: string }>(
      "SELECT owner_user_id, status FROM jail_card_circulation WHERE card_id = 'jail-card-1'",
    );
    assert.deepEqual(stillListed, { owner_user_id: "seller-jail", status: "listed" });
    assert.equal((await sql.query("SELECT * FROM exchange_trades")).length, 0);
    assert.equal((await sql.query("SELECT * FROM onchain_economy_receipts")).length, 0);

    // Successful broadcast settles atomically and awards card + updates buyer & seller provenance
    failBroadcast = false;
    const settled = await placeDirectNonCustodialExchangeOrder(
      sql,
      adapter,
      {
        userId: "buyer-jail",
        assetKey: JAIL_CARD_ASSET_KEY,
        side: "buy",
        limitPriceAtoms: "50000000",
        quantity: 1,
      },
      NOW + 20,
    );
    assert.equal(settled.order.status, "filled");
    assert.equal(settled.fills[0]!.transferredAssetId, "jail-card-1");

    const [ownedByBuyer] = await sql.query<{ owner_user_id: string; status: string }>(
      "SELECT owner_user_id, status FROM jail_card_circulation WHERE card_id = 'jail-card-1'",
    );
    assert.deepEqual(ownedByBuyer, { owner_user_id: "buyer-jail", status: "held" });

    // Attempting a second buy while holding a card hits anti-hoarding limit
    await assert.rejects(
      () =>
        placeDirectNonCustodialExchangeOrder(
          sql,
          adapter,
          {
            userId: "buyer-jail",
            assetKey: JAIL_CARD_ASSET_KEY,
            side: "buy",
            limitPriceAtoms: "50000000",
            quantity: 1,
          },
          NOW + 30,
        ),
      (err: unknown) => err instanceof JailCardError && err.code === "JAIL_CARD_ANTI_HOARDING_LIMIT",
    );

    // Even after burning the card, a second buy in the same 5h epoch hits EXCHANGE_EPOCH_BUY_LIMIT
    await sql.query(
      `UPDATE jail_card_circulation SET status = 'burned', burned_at = $1 WHERE card_id = 'jail-card-1'`,
      [NOW + 35],
    );
    await assert.rejects(
      () =>
        placeDirectNonCustodialExchangeOrder(
          sql,
          adapter,
          {
            userId: "buyer-jail",
            assetKey: JAIL_CARD_ASSET_KEY,
            side: "buy",
            limitPriceAtoms: "50000000",
            quantity: 1,
          },
          NOW + 40,
        ),
      (err: unknown) => err instanceof BoardwalkExchangeError && err.code === "EXCHANGE_EPOCH_BUY_LIMIT",
    );
  } finally {
    await db.close();
  }
});

test("3. Bank Right locked in model_b_mortgages cannot be listed on The Boardwalk Exchange", async () => {
  const { db, sql, tx } = await setupDb();
  try {
    const emb = Keypair.generate().publicKey.toBase58();
    await sql.query(
      `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ('mortgagor', 'mortgagor', 'm@rave.test', true)`,
    );
    await sql.query("INSERT INTO wallets(user_id, display_name) VALUES ('mortgagor', 'mortgagor')");
    await sql.query(
      `UPDATE player_embedded_wallets
          SET provider_app_id = 'privy-app',
              provider_user_id = 'did:privy:m',
              provider_wallet_id = 'wal-m',
              address = $1,
              status = 'ready'
        WHERE player_id = 'mortgagor'`,
      [emb],
    );
    const openEpoch = exchangeEpochFor(NOW);
    await sql.query(
      `INSERT INTO economy_reward_snapshots (epoch_start, configuration_version, snapshotted_at, reward_basis)
       VALUES ($1, 'v1', $2, 'active-equal-v1')`,
      [openEpoch, openEpoch - 1],
    );
    await sql.query(
      `INSERT INTO economy_reward_entitlements (epoch_start, card_id, user_id, category, share_bps, configuration_version, snapshotted_at)
       VALUES ($1, 'apex:99', 'mortgagor', 'apex', 0, 'v1', $2)`,
      [openEpoch, openEpoch - 1],
    );
    await sql.query(
      `INSERT INTO model_b_mortgages (
         user_id, banker_tier_at_open, collateral_type, collateral_asset_id,
         principal_atoms, accrued_fee_atoms, fee_bps_per_epoch, grace_epochs,
         foreclosure_discount_bps, due_epoch_id, status, created_at
       )
       VALUES ('mortgagor', 3, 'bank_right_apex', 'apex:99', 5000000, 0, 250, 2, 1500, 1, 'active', $1)`,
      [NOW - 1_000],
    );

    const adapter: DirectExchangeSettlementAdapter = {
      enabled: true,
      network: "mainnet-beta",
      epochTreasuryPubkey: EPOCH_TREASURY,
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      transaction: tx,
      readLiveSplBalance: async () => 0n,
      broadcastAndConfirmDirectSplit: async () => ({ txSignature: sig(1), slot: 1 }),
    };

    await assert.rejects(
      () =>
        placeDirectNonCustodialExchangeOrder(
          sql,
          adapter,
          {
            userId: "mortgagor",
            assetKey: "bank_right_apex",
            side: "sell",
            limitPriceAtoms: "100000000",
            quantity: 1,
          },
          NOW,
        ),
      (err: unknown) => err instanceof BoardwalkExchangeError && err.code === "EXCHANGE_COLLATERAL_LOCKED",
    );
  } finally {
    await db.close();
  }
});

test("4. Instant Buy Now lists fixed-price Bank Right or 'held' Jail Card and settles 98/2 directly on Solana", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    const sellerEmb = Keypair.generate().publicKey.toBase58();
    const buyerEmb = Keypair.generate().publicKey.toBase58();
    for (const [uid, emb] of [
      ["ib-seller", sellerEmb],
      ["ib-buyer", buyerEmb],
    ] as const) {
      await sql.query(
        `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, true)`,
        [uid, `${uid}@rave.test`],
      );
      await sql.query("INSERT INTO wallets(user_id, display_name) VALUES ($1, $1)", [uid]);
      await sql.query(
        `UPDATE player_embedded_wallets
            SET provider_app_id = 'privy-app',
                provider_user_id = $2,
                provider_wallet_id = $3,
                address = $4,
                status = 'ready'
          WHERE player_id = $1`,
        [uid, `did:privy:${uid}`, `wal-${uid}`, emb],
      );
    }

    await sql.query(
      "INSERT INTO jail_card_circulation(card_id, owner_user_id, status, acquired_at) VALUES ('jail-ib-1', 'ib-seller', 'held', $1)",
      [NOW - 1_000],
    );
    await tx((s) =>
      creditClearedInflow(s, {
        userId: "ib-buyer",
        embeddedPubkey: buyerEmb,
        mint: MAINNET_USDC_MINT,
        amountAtoms: 100_000_000n,
        now: NOW - 100,
      }),
    );

    const adapter: DirectExchangeSettlementAdapter = {
      enabled: true,
      network: "mainnet-beta",
      epochTreasuryPubkey: EPOCH_TREASURY,
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      transaction: tx,
      readLiveSplBalance: async () => 100_000_000n,
      broadcastAndConfirmDirectSplit: async (req) => {
        assertOutsideTx("instantBuySplit");
        const built = buildDirectExchangeSplitTransaction({
          actionType: req.actionType,
          idempotencyKey: req.idempotencyKey,
          buyerEmbeddedPubkey: req.buyerWallet.address,
          sellerEmbeddedPubkey: req.sellerEmbeddedPubkey,
          epochTreasuryPubkey: req.epochTreasuryPubkey,
          mint: req.mint,
          decimals: req.decimals,
          executionTotalAtoms: req.executionPriceAtoms,
          assetKey: req.assetKey,
          quantity: req.quantity,
          recentBlockhash: Keypair.generate().publicKey.toBase58(),
          relayerKeypair: RELAYER,
        });
        assert.equal(built.gasPolicy.sponsored, true);
        assert.equal(built.transfers[0]!.amountAtoms, 49_000_000n);
        assert.equal(built.transfers[1]!.amountAtoms, 1_000_000n);
        return { txSignature: sig(71), slot: 940_071 };
      },
    };

    const listed = await listAssetForInstantBuy(
      sql,
      adapter,
      { userId: "ib-seller", assetKey: JAIL_CARD_ASSET_KEY, priceAtoms: "50000000" },
      NOW,
    );
    assert.equal(listed.order.status, "open");

    const [listedCard] = await sql.query<{ status: string }>(
      "SELECT status FROM jail_card_circulation WHERE card_id = 'jail-ib-1'",
    );
    assert.equal(listedCard?.status, "listed");

    const bought = await executeInstantBuyNow(
      sql,
      adapter,
      { userId: "ib-buyer", assetKey: JAIL_CARD_ASSET_KEY, maxPriceAtoms: "50000000" },
      NOW + 10,
    );
    assert.equal(bought.order.status, "filled");
    assert.equal(bought.fills[0]!.txSignature, sig(71));
    assert.equal(bought.fills[0]!.transferredAssetId, "jail-ib-1");

    const [buyerCard] = await sql.query<{ owner_user_id: string; status: string }>(
      "SELECT owner_user_id, status FROM jail_card_circulation WHERE card_id = 'jail-ib-1'",
    );
    assert.deepEqual(buyerCard, { owner_user_id: "ib-buyer", status: "held" });
  } finally {
    await db.close();
  }
});

test("5. Escrowed Floor Bids: place bid -> Accept Top Bid (98/2 sponsored release, zero offline signer) & user-paid cancel refund", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    const bidEscrowPubkey = Keypair.generate().publicKey.toBase58();
    const buyer1Emb = Keypair.generate().publicKey.toBase58();
    const buyer2Emb = Keypair.generate().publicKey.toBase58();
    const sellerEmb = Keypair.generate().publicKey.toBase58();

    for (const [uid, emb] of [
      ["bidder-1", buyer1Emb],
      ["bidder-2", buyer2Emb],
      ["bid-seller", sellerEmb],
    ] as const) {
      await sql.query(
        `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, true)`,
        [uid, `${uid}@rave.test`],
      );
      await sql.query("INSERT INTO wallets(user_id, display_name) VALUES ($1, $1)", [uid]);
      await sql.query(
        `UPDATE player_embedded_wallets
            SET provider_app_id = 'privy-app',
                provider_user_id = $2,
                provider_wallet_id = $3,
                address = $4,
                status = 'ready'
          WHERE player_id = $1`,
        [uid, `did:privy:${uid}`, `wal-${uid}`, emb],
      );
      await tx((s) =>
        creditClearedInflow(s, {
          userId: uid,
          embeddedPubkey: emb,
          mint: MAINNET_USDC_MINT,
          amountAtoms: 300_000_000n,
          now: NOW - 200,
        }),
      );
    }

    const openEpoch = exchangeEpochFor(NOW);
    await sql.query(
      "INSERT INTO economy_reward_snapshots(epoch_start, configuration_version, snapshotted_at, reward_basis) VALUES ($1, 'v1', $2, 'active-equal-v1')",
      [openEpoch, openEpoch - 1],
    );
    await sql.query(
      `INSERT INTO economy_reward_entitlements(epoch_start, card_id, user_id, category, share_bps, configuration_version, snapshotted_at)
       VALUES ($1, 'executive:7', 'bid-seller', 'executive', 0, 'v1', $2)`,
      [openEpoch, openEpoch - 1],
    );

    let seqNo = 80;
    const recentBlockhash = Keypair.generate().publicKey.toBase58();
    const adapter: ExchangeBidEscrowAdapter = {
      enabled: true,
      network: "mainnet-beta",
      bidEscrowPubkey,
      epochTreasuryPubkey: EPOCH_TREASURY,
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      transaction: tx,
      readLiveSplBalance: async () => 300_000_000n,
      broadcastAndConfirmBidEscrowDeposit: async (req) => {
        assertOutsideTx("broadcastAndConfirmBidEscrowDeposit");
        const built = buildExchangeBidEscrowDepositTransaction({
          idempotencyKey: req.idempotencyKey,
          buyerEmbeddedPubkey: req.buyerWallet.address,
          bidEscrowPubkey: req.bidEscrowPubkey,
          mint: req.mint,
          decimals: req.decimals,
          bidPriceAtoms: req.bidPriceAtoms,
          assetKey: req.assetKey,
          recentBlockhash,
          userSolBalanceLamports: req.userSolBalanceLamports ?? 20_000n,
          splFeeOffset: req.splFeeOffset,
        });
        assert.equal(built.gasPolicy.sponsored, false);
        assert.equal(built.transfers[0]!.amountAtoms, req.bidPriceAtoms);
        seqNo += 1;
        return { txSignature: sig(seqNo), slot: 950_000 + seqNo };
      },
      releaseBidEscrowSplit: async (req) => {
        assertOutsideTx("releaseBidEscrowSplit");
        const built = buildExchangeBidAcceptReleaseTransaction({
          idempotencyKey: req.idempotencyKey,
          bidId: req.bidId,
          bidEscrowPubkey: req.bidEscrowPubkey,
          sellerEmbeddedPubkey: req.sellerEmbeddedPubkey,
          epochTreasuryPubkey: req.epochTreasuryPubkey,
          mint: req.mint,
          decimals: req.decimals,
          bidPriceAtoms: req.bidPriceAtoms,
          assetKey: req.assetKey,
          recentBlockhash,
          relayerKeypair: RELAYER,
        });
        assert.equal(built.gasPolicy.sponsored, true);
        assert.equal(built.relayerCoSigned, true);
        assert.equal(built.transfers[0]!.amountAtoms, req.sellerNetAtoms);
        assert.equal(built.transfers[1]!.amountAtoms, req.epochTaxAtoms);
        const memoIx = built.transaction.instructions.find((ix) => ix.programId.toBase58() === MEMO_PROGRAM_ID);
        assert.equal(
          parseEconomyActionMemo(new TextDecoder().decode(memoIx!.data))?.actionType,
          "exchange_bid_accept",
        );
        seqNo += 1;
        return { txSignature: sig(seqNo), slot: 950_000 + seqNo };
      },
      refundCancelledBidEscrow: async (req) => {
        assertOutsideTx("refundCancelledBidEscrow");
        // Verify gas-sponsorship refusal for bid cancellation
        assert.throws(
          () =>
            buildExchangeBidCancelRefundTransaction({
              idempotencyKey: req.idempotencyKey,
              bidId: req.bidId,
              bidEscrowPubkey: req.bidEscrowPubkey,
              buyerEmbeddedPubkey: req.buyerEmbeddedPubkey,
              mint: req.mint,
              decimals: req.decimals,
              bidPriceAtoms: req.bidPriceAtoms,
              assetKey: req.assetKey,
              recentBlockhash,
              protocolRelayerPubkey: RELAYER.publicKey.toBase58(),
              requestedFeePayer: RELAYER.publicKey.toBase58(),
            }),
          (err: unknown) => err instanceof EmbeddedSignerError && err.code === "GAS_SPONSORSHIP_FORBIDDEN",
        );

        const built = buildExchangeBidCancelRefundTransaction({
          idempotencyKey: req.idempotencyKey,
          bidId: req.bidId,
          bidEscrowPubkey: req.bidEscrowPubkey,
          buyerEmbeddedPubkey: req.buyerEmbeddedPubkey,
          mint: req.mint,
          decimals: req.decimals,
          bidPriceAtoms: req.bidPriceAtoms,
          assetKey: req.assetKey,
          recentBlockhash,
          protocolRelayerPubkey: RELAYER.publicKey.toBase58(),
          userSolBalanceLamports: req.userSolBalanceLamports,
          splFeeOffset: req.splFeeOffset,
        });
        assert.equal(built.gasPolicy.sponsored, false);
        assert.equal(built.estimatedSolFeeLamports, ESTIMATED_SOL_BASE_FEE_LAMPORTS);
        seqNo += 1;
        return { txSignature: sig(seqNo), slot: 950_000 + seqNo, gasSponsored: false };
      },
    };

    // Place two escrowed bids: bidder-1 @ 180M, bidder-2 @ 200M
    const b1 = await placeEscrowedFloorBid(
      sql,
      adapter,
      { buyerUserId: "bidder-1", assetKey: "bank_right_executive", bidPriceAtoms: "180000000" },
      NOW,
    );
    const b2 = await placeEscrowedFloorBid(
      sql,
      adapter,
      { buyerUserId: "bidder-2", assetKey: "bank_right_executive", bidPriceAtoms: "200000000" },
      NOW + 5,
    );
    assert.equal(b1.bid.status, "open");
    assert.equal(b2.bid.status, "open");

    // Verify OSRS Tabletop Metrics expose ONLY Guide Price, Lowest Buy Now, and Top Instant Bid (no depth)
    const tabletopBefore = await readExchangeTabletopMetrics(sql, "bank_right_executive");
    assert.equal(tabletopBefore.topInstantBidAtoms, "200000000");
    assert.equal(tabletopBefore.lowestBuyNowAtoms, null);
    assert.equal("bids" in (tabletopBefore as unknown as Record<string, unknown>), false);
    assert.equal("asks" in (tabletopBefore as unknown as Record<string, unknown>), false);

    // Seller clicks "Accept Top Bid" -> fills bidder-2 (200M): 196M seller / 4M Epoch Treasury
    const accepted = await acceptTopEscrowedBid(
      sql,
      adapter,
      { sellerUserId: "bid-seller", assetKey: "bank_right_executive" },
      NOW + 10,
    );
    assert.equal(accepted.bid.bidId, b2.bid.bidId);
    assert.equal(accepted.bid.status, "accepted");
    assert.equal(accepted.executionPriceAtoms, "200000000");
    assert.equal(accepted.sellerNetAtoms, "196000000");
    assert.equal(accepted.taxAtoms, "4000000");
    assert.equal(accepted.transferredAssetId, "executive:7");

    const [rightOwner] = await sql.query<{ user_id: string }>(
      "SELECT user_id FROM economy_reward_entitlements WHERE card_id = 'executive:7'",
    );
    assert.equal(rightOwner?.user_id, "bidder-2");

    // Insufficient SOL fails closed on cancel, while sufficient SOL cancels and refunds without gas sponsorship
    await assert.rejects(
      () =>
        cancelEscrowedFloorBid(
          sql,
          adapter,
          { buyerUserId: "bidder-1", bidId: b1.bid.bidId, userSolBalanceLamports: 1_000n },
          NOW + 15,
        ),
      (err: unknown) => err instanceof EmbeddedSignerError && err.code === "INSUFFICIENT_USER_SOL_FOR_GAS",
    );

    const cancelled = await cancelEscrowedFloorBid(
      sql,
      adapter,
      { buyerUserId: "bidder-1", bidId: b1.bid.bidId, userSolBalanceLamports: 25_000n },
      NOW + 20,
    );
    assert.equal(cancelled.bid.status, "cancelled");
    assert.equal(cancelled.refundedAtoms, "180000000");
    assert.equal(cancelled.gasSponsored, false);

    // Overview + Blind snapshot include tabletop metrics and omit raw depth
    const blind = await getBlindMarketSnapshot(sql, "bank_right_executive", "bidder-2", NOW + 25);
    assert.equal(blind.topInstantBidAtoms, null);
    assert.equal(blind.lowestBuyNowAtoms, null);
    assert.equal("bids" in (blind as unknown as Record<string, unknown>), false);
    assert.equal("asks" in (blind as unknown as Record<string, unknown>), false);

    const overview = await readBoardwalkExchangeOverview(sql, "bidder-2", NOW + 25);
    const execOverview = overview.assets.find((a) => a.assetKey === "bank_right_executive")!;
    assert.equal(execOverview.lowestBuyNowAtoms, null);
    assert.equal(execOverview.topInstantBidAtoms, null);
    assert.equal(execOverview.lastExecutionPriceAtoms, "200000000");
  } finally {
    await db.close();
  }
});
