import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { pendingMigrations } from "../../../scripts/migration-plan.mjs";
import { EconomyFundsError } from "./feature-purchases.server.ts";
import {
  readEconomyAccount,
  readEconomyLiveState,
  runEconomyAutomation,
  snapshotRewardEntitlements,
  type AutomationAdapters,
} from "./automation.server.ts";
import type { Card } from "./cards.ts";
import { SPL_TOKEN_PROGRAM } from "../solana/helius-wagers.server.ts";
import {
  BoardwalkExchangeError,
  buildExchangeCancelReceipt,
  buildExchangeOrderReceipt,
  cancelExchangeOrder,
  cancelExchangeOrderSchema,
  exchangeEpochFor,
  getAssetGuidePrice,
  getBlindMarketSnapshot,
  getUserSellableBankRightCount,
  normalizeExchangeFundingSource,
  placeExchangeOrder,
  readBoardwalkExchangeOverview,
  readUserExchangePortfolio,
  submitExchangeOrderSchema,
} from "./boardwalk-exchange.server.ts";
import { JAIL_CARD_ASSET_KEY, releaseJailCardToExchange, burnJailCardInMatch, getJailCardSupplySnapshot, JailCardError } from "./jail-card.server.ts";
import { emptyLobby, reduce } from "../game/engine.ts";
import { releasePlayerWithExchangeJailCard } from "../rave/clearing-settlement.server.ts";
import { wagerTerms } from "./wagers.server.ts";
import { ECONOMY_POLICY } from "./policy.ts";

const NOW = 1_850_000_000_000;
const EPOCH = ECONOMY_POLICY.rewardEpochMs;

async function setupExchangeDb() {
  const db = new PGlite();
  const entries = await readdir(new URL("../../../migrations", import.meta.url));
  for (const { name } of pendingMigrations(entries, [])) {
    await db.exec(await readFile(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  }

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
  const tx = async <T>(work: (s: Sql) => Promise<T>) => db.transaction((conn) => work(sqlFor(conn)));

  return { db, sql, tx };
}

test("getAssetGuidePrice uses seed fallback under 3 trades and rolling 20-trade VWAP at >= 3 trades", async () => {
  const { db, sql } = await setupExchangeDb();
  try {
    const seedGuide = await getAssetGuidePrice(sql, "bank_right_apex");
    assert.equal(seedGuide.source, "default_seed");
    assert.equal(seedGuide.guidePriceAtoms, "500000000");

    // Seed 24 trades across two orders; first 4 (1000) should roll off outside last 20 (3000 each).
    const buyId = randomUUID();
    const sellId = randomUUID();
    await sql.query(
      "INSERT INTO exchange_orders(order_id,user_id,asset_key,side,limit_price_atoms,quantity,filled_quantity,escrowed_atoms,status,created_at) VALUES ($1,'u-b','bank_right_apex','buy',5000,24,24,0,'filled',$3),($2,'u-s','bank_right_apex','sell',1000,24,24,0,'filled',$3)",
      [buyId, sellId, NOW],
    );
    for (let i = 0; i < 4; i++) {
      await sql.query(
        "INSERT INTO exchange_trades(buy_order_id,sell_order_id,asset_key,execution_price_atoms,tax_atoms,epoch_id,executed_at) VALUES ($1,$2,'bank_right_apex',1000,20,0,$3)",
        [buyId, sellId, NOW + i],
      );
    }
    const underThree = await getAssetGuidePrice(sql, "bank_right_apex");
    // 4 >= 3 so 4 trades already triggers rolling_vwap_20!
    assert.equal(underThree.source, "rolling_vwap_20");
    assert.equal(underThree.sampleTradeCount, 4);

    for (let i = 0; i < 20; i++) {
      await sql.query(
        "INSERT INTO exchange_trades(buy_order_id,sell_order_id,asset_key,execution_price_atoms,tax_atoms,epoch_id,executed_at) VALUES ($1,$2,'bank_right_apex',3000,60,0,$3)",
        [buyId, sellId, NOW + 100 + i],
      );
    }
    const lastTwenty = await getAssetGuidePrice(sql, "bank_right_apex");
    assert.equal(lastTwenty.source, "rolling_vwap_20");
    assert.equal(lastTwenty.sampleTradeCount, 20);
    assert.equal(lastTwenty.guidePriceAtoms, "3000");
  } finally {
    await db.close();
  }
});

test("placeExchangeOrder enforces Cleared Funds Only gate, epoch buy limits, blind FIFO resting-price matching, 2% tax, and price-improvement refund", async () => {
  const { db, sql, tx } = await setupExchangeDb();
  try {
    // Give gc_player lots of Practice GC and 0 cleared SPL winnings; give seller & buyer cleared winnings.
    await sql.query(
      "INSERT INTO wallets(user_id, display_name, token, gc_balance) VALUES ('gc_player','GC Only','hat',999999), ('buyer','Cleared Buyer','car',0), ('seller','Rights Seller','dog',0)",
    );
    await sql.query(
      "INSERT INTO economy_accounts(user_id, available, eligible_winnings, reserved) VALUES ('gc_player', 0, 0, 0), ('buyer', 1000000000, 1000000000, 0), ('seller', 0, 0, 0)",
    );
    await sql.query(
      "INSERT INTO verified_wallets(user_id, pubkey) VALUES ('seller', '11111111111111111111111111111112')",
    );
    await sql.query(
      "INSERT INTO economy_feature_catalog(feature_id, configuration_version, price, enabled) VALUES ('apex', 'v1', 100000000, true)",
    );
    await sql.query(
      `INSERT INTO economy_feature_orders(id, user_id, request_id, feature_id, configuration_version, amount, destination, status, created_at, updated_at)
       VALUES ('ord-s1', 'seller', $1, 'apex', 'v1', 100000000, '11111111111111111111111111111112', 'confirmed', 10, 10),
              ('ord-s2', 'seller', $2, 'apex', 'v1', 100000000, '11111111111111111111111111111112', 'confirmed', 11, 11),
              ('ord-s3', 'seller', $3, 'apex', 'v1', 100000000, '11111111111111111111111111111112', 'confirmed', 12, 12),
              ('ord-s4', 'seller', $4, 'apex', 'v1', 100000000, '11111111111111111111111111111112', 'confirmed', 13, 13)`,
      [randomUUID(), randomUUID(), randomUUID(), randomUUID()],
    );

    // 1. Practice GC / uncleared rejections
    await assert.rejects(
      () =>
        tx((s) =>
          placeExchangeOrder(
            s,
            { userId: "gc_player", assetKey: "bank_right_apex", side: "buy", limitPriceAtoms: 1000n, quantity: 1, fundingSource: "gc_balance" },
            NOW,
          ),
        ),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );
    await assert.rejects(
      () =>
        tx((s) =>
          placeExchangeOrder(
            s,
            { userId: "gc_player", assetKey: "bank_right_apex", side: "buy", limitPriceAtoms: 1000n, quantity: 1 },
            NOW,
          ),
        ),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );

    // 2. Seller lists two separate resting asks: 1 unit at 100,000,000 first, then 2 units at 120,000,000; 5th sell fails inventory check.
    assert.equal(await getUserSellableBankRightCount(sql, "seller", "bank_right_apex"), 4);
    await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "seller", assetKey: "bank_right_apex", side: "sell", limitPriceAtoms: 100_000_000n, quantity: 1 },
        NOW + 1,
      ),
    );
    await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "seller", assetKey: "bank_right_apex", side: "sell", limitPriceAtoms: 120_000_000n, quantity: 3 },
        NOW + 2,
      ),
    );
    assert.equal(await getUserSellableBankRightCount(sql, "seller", "bank_right_apex"), 0);
    await assert.rejects(
      () =>
        tx((s) =>
          placeExchangeOrder(
            s,
            { userId: "seller", assetKey: "bank_right_apex", side: "sell", limitPriceAtoms: 120_000_000n, quantity: 1 },
            NOW + 3,
          ),
        ),
      (err: unknown) => err instanceof BoardwalkExchangeError && err.code === "EXCHANGE_INSUFFICIENT_INVENTORY",
    );

    // 3. Buyer bids for 2 Apex at limit 150,000,000 -> fills 1 @ 100M (tax 2M) + 1 @ 120M (tax 2.4M).
    // Buyer gets price improvement refund = (150-100) + (150-120) = 80,000,000!
    const matchRes = await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "buyer", assetKey: "bank_right_apex", side: "buy", limitPriceAtoms: 150_000_000n, quantity: 2 },
        NOW + 10,
      ),
    );
    assert.equal(matchRes.order.status, "filled");
    assert.equal(matchRes.fills.length, 2);
    assert.equal(matchRes.fills[0]?.executionPriceAtoms, "100000000");
    assert.equal(matchRes.fills[0]?.taxAtoms, "2000000");
    assert.equal(matchRes.fills[1]?.executionPriceAtoms, "120000000");
    assert.equal(matchRes.fills[1]?.taxAtoms, "2400000");
    assert.equal(matchRes.totalPriceImprovementRefundAtoms, "80000000");

    // Blind API check: response object never exposes counterparty IDs or resting order-book depth.
    const rawJson = JSON.stringify(matchRes);
    assert.equal(rawJson.includes("seller"), false);
    assert.equal("bids" in (matchRes as unknown as Record<string, unknown>), false);
    assert.equal("asks" in (matchRes as unknown as Record<string, unknown>), false);

    const [buyerAcct] = await sql.query<{ available: string; eligible_winnings: string; reserved: string }>(
      "SELECT available::text, eligible_winnings::text, reserved::text FROM economy_accounts WHERE user_id='buyer'",
    );
    // 1,000,000,000 - 220,000,000 = 780,000,000
    assert.equal(buyerAcct?.available, "780000000");
    assert.equal(buyerAcct?.eligible_winnings, "780000000");
    assert.equal(buyerAcct?.reserved, "0");

    const [sellerAcct] = await sql.query<{ available: string; eligible_winnings: string }>(
      "SELECT available::text, eligible_winnings::text FROM economy_accounts WHERE user_id='seller'",
    );
    // (100M - 2M) + (120M - 2.4M) = 215,600,000 credited to cleared funds
    assert.equal(sellerAcct?.available, "215600000");
    assert.equal(sellerAcct?.eligible_winnings, "215600000");

    // 4. Epoch Buy Limit: buyer has bought 2 Bank Rights in current 5h epoch; buying 2 more in same epoch exceeds limit of 3!
    await assert.rejects(
      () =>
        tx((s) =>
          placeExchangeOrder(
            s,
            { userId: "buyer", assetKey: "bank_right_executive", side: "buy", limitPriceAtoms: 50_000_000n, quantity: 2 },
            NOW + 20,
          ),
        ),
      (err: unknown) => err instanceof BoardwalkExchangeError && err.code === "EXCHANGE_EPOCH_BUY_LIMIT",
    );
    // Buying 1 more reaches limit (3/3), and crossing into next 5-hour epoch resets cleanly!
    const thirdBuy = await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "buyer", assetKey: "bank_right_executive", side: "buy", limitPriceAtoms: 50_000_000n, quantity: 1 },
        NOW + 25,
      ),
    );
    assert.equal(thirdBuy.order.status, "open");
    await cancelExchangeOrder(sql, "buyer", thirdBuy.order.orderId, NOW + 26);

    const nextEpochBuy = await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "buyer", assetKey: "bank_right_apex", side: "buy", limitPriceAtoms: 120_000_000n, quantity: 1 },
        NOW + EPOCH + 10,
      ),
    );
    assert.equal(nextEpochBuy.order.status, "filled");

    const blindSnap = await getBlindMarketSnapshot(sql, "bank_right_apex", "buyer", NOW + EPOCH + 15);
    assert.equal(blindSnap.lastExecutionPriceAtoms, "120000000");
    assert.equal(blindSnap.userEpochBoughtCount, 1);
    assert.equal("bids" in (blindSnap as unknown as Record<string, unknown>), false);
    assert.equal("asks" in (blindSnap as unknown as Record<string, unknown>), false);
  } finally {
    await db.close();
  }
});

test("Jail Free exchange trades transfer held custody from Central Bank, respect epoch cap 1, and unlock on cancel", async () => {
  const { db, sql, tx } = await setupExchangeDb();
  try {
    await sql.query(
      "INSERT INTO economy_accounts(user_id, available, eligible_winnings, reserved) VALUES ('alice', 200000000, 200000000, 0), ('bob', 200000000, 200000000, 0)",
    );
    await tx((s) =>
      releaseJailCardToExchange(s, NOW, { cardId: "jail-cb-1", guidePriceAtoms: "50000000" }),
    );

    // Alice overbids 75,000,000 against Central Bank ask of 50,000,000 -> executes at 50M (tax 1M) with 25M refunded!
    const aliceBuy = await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "alice", assetKey: JAIL_CARD_ASSET_KEY, side: "buy", limitPriceAtoms: 75_000_000n, quantity: 1 },
        NOW + 5,
      ),
    );
    assert.equal(aliceBuy.order.status, "filled");
    assert.equal(aliceBuy.fills[0]?.executionPriceAtoms, "50000000");
    assert.equal(aliceBuy.totalPriceImprovementRefundAtoms, "25000000");

    const [aliceCard] = await sql.query<{ owner_user_id: string; status: string }>(
      "SELECT owner_user_id, status FROM jail_card_circulation WHERE card_id='jail-cb-1'",
    );
    assert.equal(aliceCard?.owner_user_id, "alice");
    assert.equal(aliceCard?.status, "held");

    // Alice lists her Jail Free card for sale -> status locks to 'listed', then cancel returns it to 'held'.
    const aliceSell = await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "alice", assetKey: JAIL_CARD_ASSET_KEY, side: "sell", limitPriceAtoms: 60_000_000n, quantity: 1 },
        NOW + 10,
      ),
    );
    const [listedRow] = await sql.query<{ status: string }>(
      "SELECT status FROM jail_card_circulation WHERE card_id='jail-cb-1'",
    );
    assert.equal(listedRow?.status, "listed");

    const cancelSell = await tx((s) => cancelExchangeOrder(s, "alice", aliceSell.order.orderId, NOW + 15));
    assert.equal(cancelSell.releasedJailCardId, "jail-cb-1");
    const [reheldRow] = await sql.query<{ status: string }>(
      "SELECT status FROM jail_card_circulation WHERE card_id='jail-cb-1'",
    );
    assert.equal(reheldRow?.status, "held");

    // Bob places resting bid @ 65M, then Alice sells into Bob's resting bid -> executes @ 65M and transfers custody to Bob!
    await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "bob", assetKey: JAIL_CARD_ASSET_KEY, side: "buy", limitPriceAtoms: 65_000_000n, quantity: 1 },
        NOW + 20,
      ),
    );
    const sellIntoBid = await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "alice", assetKey: JAIL_CARD_ASSET_KEY, side: "sell", limitPriceAtoms: 60_000_000n, quantity: 1 },
        NOW + 25,
      ),
    );
    assert.equal(sellIntoBid.order.status, "filled");
    assert.equal(sellIntoBid.fills[0]?.executionPriceAtoms, "65000000");
    assert.equal(sellIntoBid.fills[0]?.taxAtoms, "1300000");

    const [bobCard] = await sql.query<{ owner_user_id: string; status: string }>(
      "SELECT owner_user_id, status FROM jail_card_circulation WHERE card_id='jail-cb-1'",
    );
    assert.equal(bobCard?.owner_user_id, "bob");
    assert.equal(bobCard?.status, "held");
  } finally {
    await db.close();
  }
});

test("2% Exchange Tax routes into economy_epochs.revenue (70/10/10/10 pools) and follows strict PostgreSQL lock ordering", async () => {
  const { db, sql, tx } = await setupExchangeDb();
  try {
    const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    const addr = (n: number) => "1".repeat(31) + alphabet[n]!;
    const mint = addr(1);
    const escrow = addr(2);
    await sql.query(
      "INSERT INTO economy_asset_config(id, network, mint, escrow_program) VALUES (1, 'mainnet-beta', $1, $2)",
      [mint, escrow],
    );
    await sql.query(
      "INSERT INTO wallets(user_id, display_name, token, gc_balance) VALUES ('alice','Alice','hat',0), ('bob','Bob','car',0), ('carol','Carol','dog',0), ('dave','Dave','shoe',0)",
    );
    await sql.query(
      "INSERT INTO economy_accounts(user_id, available, eligible_winnings, reserved) VALUES ('alice', 0, 0, 0), ('bob', 0, 0, 0), ('carol', 0, 0, 0), ('dave', 500000000, 500000000, 0)",
    );
    await sql.query(
      "INSERT INTO jail_card_circulation(card_id, owner_user_id, status, acquired_at) VALUES ('jail-tax-1', 'alice', 'held', 100)",
    );

    const epochStart = exchangeEpochFor(NOW + EPOCH);
    const cards: Card[] = [
      { id: "apex:1", kind: "apex", serial: 1, owner: "alice", tier: null, revision: 0, positionId: "pos-a", retired: false },
      { id: "executive:1", kind: "executive", serial: 1, owner: "bob", tier: null, revision: 0, positionId: "pos-b", retired: false },
      { id: "department:1", kind: "department", serial: 1, owner: "carol", tier: null, revision: 0, positionId: "pos-c", retired: false },
    ];
    await tx((s) =>
      snapshotRewardEntitlements(
        s,
        { cards },
        { epochStart, configurationVersion: "v1", stakes: [{ cardId: "apex:1" }, { cardId: "executive:1" }, { cardId: "department:1" }] },
        epochStart - 1,
      ),
    );

    // 1. Alice lists her Jail Free card at 100,000,000; spy lock sequence on sell + cancel + sell + buy match.
    const spyLocks = async (fn: (spy: Sql) => Promise<unknown>) => {
      const seq: string[] = [];
      await tx(async (inner) => {
        const spy = {
          query: async <T = Record<string, unknown>>(text: string, params?: unknown[]) => {
            if (/for\s+update/i.test(text)) seq.push(text.replace(/\s+/g, " ").trim());
            return inner.query<T>(text, params);
          },
        } as unknown as Sql;
        await fn(spy);
      });
      return seq;
    };

    let sellOrderId = "";
    const sellLocks = await spyLocks(async (spy) => {
      const r = await placeExchangeOrder(
        spy,
        { userId: "alice", assetKey: JAIL_CARD_ASSET_KEY, side: "sell", limitPriceAtoms: 100_000_000n, quantity: 1 },
        epochStart + 100,
      );
      sellOrderId = r.order.orderId;
    });
    const wS = sellLocks.findIndex((q) => /from wallets/i.test(q) && /order by user_id collate "C"/i.test(q));
    const eS = sellLocks.findIndex((q) => /from economy_accounts/i.test(q));
    const jS = sellLocks.findIndex((q) => /from jail_card_circulation/i.test(q));
    const epS = sellLocks.findIndex((q) => /from economy_epochs/i.test(q));
    assert.ok(wS >= 0 && eS > wS && jS > eS && epS > jS, `Unexpected sell lock order: ${JSON.stringify(sellLocks)}`);

    const cancelLocks = await spyLocks(async (spy) => {
      await cancelExchangeOrder(spy, "alice", sellOrderId, epochStart + 110);
    });
    const wC = cancelLocks.findIndex((q) => /from wallets/i.test(q) && /order by user_id collate "C"/i.test(q));
    const jC = cancelLocks.findIndex((q) => /from jail_card_circulation/i.test(q));
    const oC = cancelLocks.findIndex((q) => /from exchange_orders/i.test(q));
    assert.ok(wC >= 0 && jC > wC && oC > jC, `Unexpected cancel lock order: ${JSON.stringify(cancelLocks)}`);

    // Re-list and match Dave's 100,000,000 buy -> 2,000,000 tax (2%), 98,000,000 net cleared_funds to Alice.
    await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "alice", assetKey: JAIL_CARD_ASSET_KEY, side: "sell", limitPriceAtoms: 100_000_000n, quantity: 1 },
        epochStart + 120,
      ),
    );

    const buyLocks = await spyLocks(async (spy) => {
      const matched = await placeExchangeOrder(
        spy,
        { userId: "dave", assetKey: JAIL_CARD_ASSET_KEY, side: "buy", limitPriceAtoms: 100_000_000n, quantity: 1 },
        epochStart + 130,
      );
      assert.equal(matched.totalTaxRoutedAtoms, "2000000");
      assert.equal(matched.epochId, epochStart);
    });
    const wB = buyLocks.findIndex((q) => /from wallets/i.test(q) && /order by user_id collate "C"/i.test(q));
    const eB = buyLocks.findIndex((q) => /from economy_accounts/i.test(q));
    const jB = buyLocks.findIndex((q) => /from jail_card_circulation/i.test(q));
    const oB = buyLocks.findIndex((q) => /from exchange_orders/i.test(q));
    const epB = buyLocks.findIndex((q) => /from economy_epochs/i.test(q));
    assert.ok(
      wB >= 0 && eB > wB && jB > eB && oB > jB && epB > oB,
      `Unexpected buy-match lock order: ${JSON.stringify(buyLocks)}`,
    );

    // Verify seller received 98% into cleared_funds (`available` + `eligible_winnings`), and live epoch shows 2% tax revenue.
    const [aliceCleared] = await sql.query<{ available: string; eligible_winnings: string }>(
      "SELECT available::text, eligible_winnings::text FROM economy_accounts WHERE user_id='alice'",
    );
    assert.equal(aliceCleared?.available, "98000000");
    assert.equal(aliceCleared?.eligible_winnings, "98000000");

    const live = await readEconomyLiveState(sql, "alice", epochStart + 200);
    assert.equal(live.currentEpochPnl.revenueAtoms, "2000000");

    // 2. Close epoch -> 100% of 2,000,000 exchange tax flows into economy_epochs.revenue & 70/10/10/10 pools + Rights payouts.
    let inTx = 0;
    const adapters: AutomationAdapters = {
      enabled: true,
      asset: { network: "mainnet-beta", mint, escrowProgram: escrow },
      transaction: async (fn) => {
        inTx += 1;
        try {
          return await tx(fn);
        } finally {
          inTx -= 1;
        }
      },
      verifySettlement: async () => {
        assert.equal(inTx, 0);
        throw new Error("unused");
      },
      submitWithdrawal: async () => {
        assert.equal(inTx, 0);
        throw new Error("unused");
      },
      confirmWithdrawal: async () => {
        assert.equal(inTx, 0);
        throw new Error("unused");
      },
    };
    const auto = await runEconomyAutomation(sql, adapters, epochStart + EPOCH + 10);
    assert.equal(auto.epochs, 1);

    const [closedEpoch] = await sql.query<{ revenue: string; allocation: Record<string, string> }>(
      "SELECT revenue::text, allocation FROM economy_epochs WHERE start_at=$1",
      [epochStart],
    );
    assert.equal(closedEpoch?.revenue, "2000000");
    // 70% Bank = 1,400,000 | 10% Mayor = 200,000 | 10% Community = 200,000 | 10% House = 200,000
    assert.equal(closedEpoch?.allocation.bank, "1400000");
    assert.equal(closedEpoch?.allocation.mayor, "200000");
    assert.equal(closedEpoch?.allocation.community, "200000");
    assert.equal(closedEpoch?.allocation.house, "200000");

    // Bank Pool (1,400,000) distributes 40% to Apex (560,000 -> alice = 98M + 560k), 30% Exec (420k), 30% Dept (420k).
    assert.equal((await readEconomyAccount(sql, "alice")).available, "98560000");
    assert.equal((await readEconomyAccount(sql, "bob")).available, "420000");
    assert.equal((await readEconomyAccount(sql, "carol")).available, "420000");
  } finally {
    await db.close();
  }
});

test("Bank Right exchange trades transfer active entitlement ownership, prevent double-claiming at epoch close, and block selling when locked in economy_overdrafts", async () => {
  const { db, sql, tx } = await setupExchangeDb();
  try {
    const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    const addr = (n: number) => "1".repeat(31) + alphabet[n]!;
    const mint = addr(1);
    const escrow = addr(2);
    await sql.query(
      "INSERT INTO economy_asset_config(id, network, mint, escrow_program) VALUES (1, 'mainnet-beta', $1, $2)",
      [mint, escrow],
    );
    await sql.query(
      "INSERT INTO wallets(user_id, display_name, token, gc_balance) VALUES ('alice','Alice','hat',0), ('bob','Bob','car',0), ('carol','Carol','dog',0), ('dave','Dave','shoe',0)",
    );
    await sql.query(
      "INSERT INTO economy_accounts(user_id, available, eligible_winnings, reserved) VALUES ('alice', 0, 0, 0), ('bob', 500000000, 500000000, 0), ('carol', 500000000, 500000000, 0), ('dave', 0, 0, 0)",
    );

    const epochStart = exchangeEpochFor(NOW + EPOCH);
    const cards: Card[] = [
      { id: "apex:1", kind: "apex", serial: 1, owner: "alice", tier: null, revision: 0, positionId: "pos-a", retired: false },
      { id: "executive:1", kind: "executive", serial: 1, owner: "dave", tier: null, revision: 0, positionId: "pos-e", retired: false },
      { id: "department:1", kind: "department", serial: 1, owner: "dave", tier: null, revision: 0, positionId: "pos-d", retired: false },
    ];
    await tx((s) =>
      snapshotRewardEntitlements(
        s,
        { cards },
        { epochStart, configurationVersion: "v1", stakes: [{ cardId: "apex:1" }, { cardId: "executive:1" }, { cardId: "department:1" }] },
        epochStart - 1,
      ),
    );

    // 1. Overdraft collateral guard: active 'reserved' overdraft blocks selling Bank Rights.
    await sql.query(
      "INSERT INTO economy_overdrafts(id, user_id, match_id, principal, interest, status, created_at) VALUES ('od-lock-1', 'alice', 'match-od-1', 1000, 50, 'reserved', $1)",
      [epochStart + 10],
    );
    await assert.rejects(
      () =>
        tx((s) =>
          placeExchangeOrder(
            s,
            { userId: "alice", assetKey: "bank_right_apex", side: "sell", limitPriceAtoms: 100_000_000n, quantity: 1 },
            epochStart + 50,
          ),
        ),
      (err: unknown) => err instanceof BoardwalkExchangeError && err.code === "EXCHANGE_COLLATERAL_LOCKED",
    );

    // Repay overdraft -> Alice can now list her Apex Bank Right.
    await sql.query(
      "UPDATE economy_overdrafts SET status = 'repaid', settled_at = $1 WHERE id = 'od-lock-1'",
      [epochStart + 60],
    );

    const spyLocks = async (fn: (spy: Sql) => Promise<unknown>) => {
      const seq: string[] = [];
      await tx(async (inner) => {
        const spy = {
          query: async <T = Record<string, unknown>>(text: string, params?: unknown[]) => {
            if (/for\s+(update|share)/i.test(text)) seq.push(text.replace(/\s+/g, " ").trim());
            return inner.query<T>(text, params);
          },
        } as unknown as Sql;
        await fn(spy);
      });
      return seq;
    };

    // 2. Trade 1: Alice sells apex:1 to Bob (buy-initiated match).
    await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "alice", assetKey: "bank_right_apex", side: "sell", limitPriceAtoms: 100_000_000n, quantity: 1 },
        epochStart + 100,
      ),
    );
    assert.equal(await getUserSellableBankRightCount(sql, "alice", "bank_right_apex"), 0);

    const buyMatchLocks = await spyLocks((spy) =>
      placeExchangeOrder(
        spy,
        { userId: "bob", assetKey: "bank_right_apex", side: "buy", limitPriceAtoms: 100_000_000n, quantity: 1 },
        epochStart + 120,
      ),
    );
    const w1 = buyMatchLocks.findIndex((q) => /from wallets/i.test(q) && /order by user_id collate "C"/i.test(q));
    const e1 = buyMatchLocks.findIndex((q) => /from economy_accounts/i.test(q));
    const r1 = buyMatchLocks.findIndex((q) => /from economy_reward_entitlements/i.test(q));
    const o1 = buyMatchLocks.findIndex((q) => /from exchange_orders/i.test(q));
    const ep1 = buyMatchLocks.findIndex((q) => /from economy_epochs\s+where/i.test(q));
    assert.ok(
      w1 >= 0 && e1 > w1 && r1 > e1 && o1 > r1 && ep1 > o1,
      `Unexpected Bank Right buy-match lock order: ${JSON.stringify(buyMatchLocks)}`,
    );

    assert.equal(await getUserSellableBankRightCount(sql, "alice", "bank_right_apex"), 0);
    assert.equal(await getUserSellableBankRightCount(sql, "bob", "bank_right_apex"), 1);

    // 3. Trade 2: Carol rests a buy bid; Bob sells apex:1 into Carol (sell-initiated match).
    await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "carol", assetKey: "bank_right_apex", side: "buy", limitPriceAtoms: 100_000_000n, quantity: 1 },
        epochStart + 140,
      ),
    );
    const sellMatchLocks = await spyLocks((spy) =>
      placeExchangeOrder(
        spy,
        { userId: "bob", assetKey: "bank_right_apex", side: "sell", limitPriceAtoms: 100_000_000n, quantity: 1 },
        epochStart + 150,
      ),
    );
    const w2 = sellMatchLocks.findIndex((q) => /from wallets/i.test(q) && /order by user_id collate "C"/i.test(q));
    const e2 = sellMatchLocks.findIndex((q) => /from economy_accounts/i.test(q));
    const od2 = sellMatchLocks.findIndex((q) => /from economy_overdrafts/i.test(q));
    const r2 = sellMatchLocks.findIndex((q) => /from economy_reward_entitlements/i.test(q));
    const o2 = sellMatchLocks.findIndex((q) => /from exchange_orders/i.test(q));
    const ep2 = sellMatchLocks.findIndex((q) => /from economy_epochs\s+where/i.test(q));
    assert.ok(
      w2 >= 0 && e2 > w2 && od2 > e2 && r2 > od2 && o2 > r2 && ep2 > o2,
      `Unexpected Bank Right sell-match lock order: ${JSON.stringify(sellMatchLocks)}`,
    );

    // Inventory & live dashboard state reflect Carol as sole current owner without double-counting.
    assert.equal(await getUserSellableBankRightCount(sql, "alice", "bank_right_apex"), 0);
    assert.equal(await getUserSellableBankRightCount(sql, "bob", "bank_right_apex"), 0);
    assert.equal(await getUserSellableBankRightCount(sql, "carol", "bank_right_apex"), 1);

    const aliceLive = await readEconomyLiveState(sql, "alice", epochStart + 200);
    const bobLive = await readEconomyLiveState(sql, "bob", epochStart + 200);
    const carolLive = await readEconomyLiveState(sql, "carol", epochStart + 200);
    assert.equal(aliceLive.rightsPortfolio.ownedCounts.apex, 0);
    assert.equal(bobLive.rightsPortfolio.ownedCounts.apex, 0);
    assert.equal(carolLive.rightsPortfolio.ownedCounts.apex, 1);

    // 4. Close the 5h epoch -> 4,000,000 exchange tax -> 2,800,000 Bank Pool -> 1,120,000 Apex rent strictly to Carol only.
    const adapters: AutomationAdapters = {
      enabled: true,
      asset: { network: "mainnet-beta", mint, escrowProgram: escrow },
      transaction: (fn) => tx(fn),
      verifySettlement: async () => {
        throw new Error("unused");
      },
      submitWithdrawal: async () => {
        throw new Error("unused");
      },
      confirmWithdrawal: async () => {
        throw new Error("unused");
      },
    };
    const auto = await runEconomyAutomation(sql, adapters, epochStart + EPOCH + 10);
    assert.equal(auto.epochs, 1);

    const claims = await sql.query<{ card_id: string; user_id: string; amount: string }>(
      "SELECT card_id, user_id, amount::text FROM economy_reward_claims WHERE epoch_start = $1 ORDER BY card_id",
      [epochStart],
    );
    assert.deepEqual(
      claims.filter((c) => c.card_id === "apex:1"),
      [{ card_id: "apex:1", user_id: "carol", amount: "1120000" }],
    );

    assert.equal((await readEconomyAccount(sql, "alice")).available, "98000000");
    assert.equal((await readEconomyAccount(sql, "bob")).available, "498000000");
    assert.equal((await readEconomyAccount(sql, "carol")).available, "401120000");
    assert.equal((await readEconomyAccount(sql, "dave")).available, "1680000");
  } finally {
    await db.close();
  }
});

test("readBoardwalkExchangeOverview, readUserExchangePortfolio, Zod schemas, and receipt builders return blind market overview, 24h % change, limits, circulation, portfolio, and clean receipts", async () => {
  const { db, sql, tx } = await setupExchangeDb();
  try {
    // 1. Zod validation for order submit & cancel.
    const parsedSubmit = submitExchangeOrderSchema.parse({
      assetKey: "bank_right_apex",
      side: "buy",
      limitPriceAtoms: "500000000",
      quantity: 1,
      fundingSource: "cleared_funds",
    });
    assert.equal(parsedSubmit.assetKey, "bank_right_apex");
    assert.equal(normalizeExchangeFundingSource(parsedSubmit.fundingSource), "eligible_winnings");

    assert.equal(
      submitExchangeOrderSchema.safeParse({
        assetKey: "bank_right_apex",
        side: "buy",
        limitPriceAtoms: "0",
        quantity: 1,
      }).success,
      false,
    );
    assert.equal(
      submitExchangeOrderSchema.safeParse({
        assetKey: "mayor",
        side: "buy",
        limitPriceAtoms: "100",
        quantity: 1,
      }).success,
      false,
    );
    assert.equal(
      submitExchangeOrderSchema.safeParse({
        assetKey: "bank_right_apex",
        side: "buy",
        limitPriceAtoms: "100",
        quantity: 1,
        extraKey: true,
      }).success,
      false,
    );

    const sampleUuid = randomUUID();
    assert.equal(cancelExchangeOrderSchema.parse(sampleUuid), sampleUuid);
    assert.deepEqual(cancelExchangeOrderSchema.parse({ orderId: sampleUuid }), {
      orderId: sampleUuid,
    });
    assert.equal(cancelExchangeOrderSchema.safeParse("not-a-uuid").success, false);
    assert.equal(
      cancelExchangeOrderSchema.safeParse({ orderId: sampleUuid, extra: 1 }).success,
      false,
    );

    // 2. Seed balances, Bank Rights, and 10 Jail Free cards in circulation.
    await sql.query(
      "INSERT INTO wallets(user_id, display_name, token, gc_balance) VALUES ('alice','Alice','hat',9000), ('bob','Bob','dog',0), ('seller','Seller','car',0)",
    );
    await sql.query(
      "INSERT INTO economy_accounts(user_id, available, eligible_winnings, reserved) VALUES ('alice', 3000000000, 3000000000, 0), ('bob', 1000000000, 1000000000, 0), ('seller', 0, 0, 0)",
    );
    await sql.query(
      "INSERT INTO economy_feature_catalog(feature_id, configuration_version, price, enabled) VALUES ('bank_right_apex', 'v1', 500000000, true) ON CONFLICT DO NOTHING",
    );
    for (let i = 0; i < 4; i++) {
      await sql.query(
        "INSERT INTO economy_feature_orders(id,user_id,request_id,feature_id,configuration_version,amount,destination,status,created_at,updated_at) VALUES ($1,'seller',$2,'bank_right_apex','v1',500000000,'dest-s','confirmed',$3,$3)",
        [randomUUID(), `req-apex-${i}`, NOW - 100_000_000],
      );
    }
    for (let i = 1; i <= 10; i++) {
      await tx((s) =>
        releaseJailCardToExchange(s, NOW - 90_000_000 + i, {
          cardId: `jail-circ-${i}`,
          guidePriceAtoms: 50_000_000n,
        }),
      );
    }

    // 3. Seed >24h reference trade at 400,000,000 followed by 3 recent trades averaging 500,000,000 -> +25% 24h change.
    const epochNow = exchangeEpochFor(NOW);
    const oldTime = NOW - 90_000_000;
    const recentTime = NOW - 10_000;
    const oldBuy = randomUUID();
    const oldSell = randomUUID();
    await sql.query(
      `INSERT INTO exchange_orders(order_id,user_id,asset_key,side,limit_price_atoms,quantity,filled_quantity,escrowed_atoms,status,created_at)
       VALUES ($1,'seller','bank_right_apex','buy',400000000,1,1,0,'filled',$3),
              ($2,'seller','bank_right_apex','sell',400000000,1,1,0,'filled',$3)`,
      [oldBuy, oldSell, oldTime],
    );
    await sql.query(
      `INSERT INTO exchange_trades(buy_order_id,sell_order_id,asset_key,execution_price_atoms,tax_atoms,epoch_id,executed_at)
       VALUES ($1,$2,'bank_right_apex',400000000,8000000,0,$3)`,
      [oldBuy, oldSell, oldTime],
    );

    for (let i = 0; i < 3; i++) {
      const buyer = i === 0 ? "bob" : "alice";
      await tx((s) =>
        placeExchangeOrder(
          s,
          { userId: "seller", assetKey: "bank_right_apex", side: "sell", limitPriceAtoms: 500_000_000n, quantity: 1 },
          recentTime + i * 2,
        ),
      );
      const buyRes = await tx((s) =>
        placeExchangeOrder(
          s,
          {
            userId: buyer,
            assetKey: "bank_right_apex",
            side: "buy",
            limitPriceAtoms: 500_000_000n,
            quantity: 1,
            fundingSource: normalizeExchangeFundingSource("cleared_funds"),
          },
          recentTime + i * 2 + 1,
        ),
      );
      if (i === 1) {
        const receipt = buildExchangeOrderReceipt(buyRes);
        assert.equal(receipt.ok, true);
        assert.equal(receipt.receiptType, "exchange_order_submitted");
        assert.equal(receipt.status, "filled");
        assert.equal(receipt.filledQuantity, 1);
        assert.equal(receipt.totalTaxRoutedAtoms, "10000000");
      }
    }

    // 4. Reject gc_balance on exchange buy order strictly.
    await assert.rejects(
      () =>
        tx((s) =>
          placeExchangeOrder(
            s,
            {
              userId: "alice",
              assetKey: "get_out_of_jail_free",
              side: "buy",
              limitPriceAtoms: 50_000_000n,
              quantity: 1,
              fundingSource: normalizeExchangeFundingSource("gc_balance"),
            },
            NOW + 10,
          ),
        ),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );

    // Alice buys 1 Get Out of Jail Free card and posts an open Apex sell order (and open Dept buy order).
    await tx((s) =>
      placeExchangeOrder(
        s,
        {
          userId: "alice",
          assetKey: "get_out_of_jail_free",
          side: "buy",
          limitPriceAtoms: 50_000_000n,
          quantity: 1,
          fundingSource: normalizeExchangeFundingSource("cleared_funds"),
        },
        NOW + 20,
      ),
    );
    await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "alice", assetKey: "bank_right_apex", side: "sell", limitPriceAtoms: 520_000_000n, quantity: 1 },
        NOW + 30,
      ),
    );
    const deptOpenRes = await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "alice", assetKey: "bank_right_department", side: "buy", limitPriceAtoms: 100_000_000n, quantity: 1 },
        NOW + 40,
      ),
    );

    // 5. Inspect Overview before cancelling open Dept order (2 filled + 1 open buy -> 0 remaining).
    const overview = await readBoardwalkExchangeOverview(sql, "alice", NOW + 50);
    assert.equal(overview.epochId, epochNow);
    assert.equal(overview.assets.length, 4);
    assert.equal(overview.jailCardCirculation.activeCount, 10);
    assert.equal(overview.jailCardCirculation.label, "10 / 10 in circulation");

    const apexAsset = overview.assets.find((a) => a.assetKey === "bank_right_apex")!;
    assert.equal(apexAsset.guidePriceAtoms, "475000000");
    assert.equal(apexAsset.guidePriceSource, "rolling_vwap_20");
    assert.equal(apexAsset.change24hPercent, 18.75);
    assert.equal(apexAsset.epochBuyLimit, 3);
    assert.equal(apexAsset.epochBoughtCount, 2);
    assert.equal(apexAsset.openBuyCount, 1);
    assert.equal(apexAsset.remainingEpochBuyLimit, 0);

    const jailAsset = overview.assets.find((a) => a.assetKey === "get_out_of_jail_free")!;
    assert.equal(jailAsset.maxSupply, 10);
    assert.equal(jailAsset.maxPerUser, 1);
    assert.equal(jailAsset.remainingEpochBuyLimit, 0);
    assert.equal(jailAsset.circulation?.label, "10 / 10 in circulation");

    // 6. Inspect Alice's portfolio.
    const portfolio = await readUserExchangePortfolio(sql, "alice", NOW + 50);
    assert.equal(portfolio.openOrders.length, 2);
    assert.equal(portfolio.recentTrades.length, 3); // 2 Apex buys + 1 Jail Card buy
    assert.ok(portfolio.recentTrades.every((t) => t.side === "buy"));
    assert.equal("buy_order_id" in portfolio.recentTrades[0]!, false);

    const aliceApex = portfolio.heldBankRights.find((r) => r.assetKey === "bank_right_apex")!;
    assert.deepEqual(aliceApex, {
      assetKey: "bank_right_apex",
      sellableCount: 1,
      listedCount: 1,
      totalHeldCount: 2,
      hasActiveOverdraftCollateral: false,
      canSell: true,
    });
    assert.equal(portfolio.jailCard.holdsCard, true);
    assert.equal(portfolio.jailCard.hasAnyActiveCard, true);
    assert.equal(portfolio.jailCard.canAcquireMore, false);
    assert.equal(portfolio.balances.practiceGcBalance, "9000");

    // 7. Cancel open Dept buy order and verify clean cancel receipt + restored remaining epoch buy limit.
    const cancelRes = await tx((s) => cancelExchangeOrder(s, "alice", deptOpenRes.order.orderId, NOW + 60));
    const cancelReceipt = buildExchangeCancelReceipt(cancelRes, NOW + 60);
    assert.equal(cancelReceipt.ok, true);
    assert.equal(cancelReceipt.receiptType, "exchange_order_cancelled");
    assert.equal(cancelReceipt.status, "cancelled");
    assert.equal(cancelReceipt.cancelledQuantity, 1);
    assert.equal(cancelReceipt.refundedEscrowAtoms, "100000000");
    assert.equal(cancelReceipt.releasedJailCardId, null);

    const afterCancelOverview = await readBoardwalkExchangeOverview(sql, "alice", NOW + 70);
    const afterCancelApex = afterCancelOverview.assets.find((a) => a.assetKey === "bank_right_apex")!;
    assert.equal(afterCancelApex.remainingEpochBuyLimit, 1);
  } finally {
    await db.close();
  }
});

test("10-cap enforcement: DB constraints block an 11th active Jail Free card and block holding 2 cards on one account", async () => {
  const { db, sql, tx } = await setupExchangeDb();
  try {
    for (let i = 1; i <= 10; i++) {
      await tx((s) =>
        releaseJailCardToExchange(s, NOW + i, { cardId: `jail-cap-${i}` }),
      );
    }
    const snap = await getJailCardSupplySnapshot(sql);
    assert.equal(snap.activeCount, 10);
    assert.equal(snap.availableToRelease, 0);

    await assert.rejects(
      () => tx((s) => releaseJailCardToExchange(s, NOW + 20, { cardId: "jail-cap-11" })),
      (err: unknown) => err instanceof JailCardError && err.code === "JAIL_CARD_SUPPLY_FULL",
    );

    await assert.rejects(
      () =>
        sql.query(
          "INSERT INTO jail_card_circulation(card_id, owner_user_id, status, acquired_at) VALUES ('jail-cap-11', 'central_bank', 'listed', $1)",
          [NOW + 21],
        ),
      /JAIL_CARD_GLOBAL_SUPPLY_CAP/i,
    );

    await sql.query(
      "UPDATE jail_card_circulation SET owner_user_id='alice', status='held' WHERE card_id='jail-cap-1'",
    );
    await assert.rejects(
      () =>
        sql.query(
          "UPDATE jail_card_circulation SET owner_user_id='alice', status='held' WHERE card_id='jail-cap-2'",
        ),
      /JAIL_CARD_USER_CAP|jail_card_one_active_per_user|unique/i,
    );
  } finally {
    await db.close();
  }
});

test("blind matching & price improvement: buyer bidding 120 against seller at 100 executes at 100, refunds 20, routes 2% tax (2) into economy_epochs.revenue, and credits 98 to seller", async () => {
  const { db, sql, tx } = await setupExchangeDb();
  try {
    const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    const addr = (n: number) => "1".repeat(31) + alphabet[n]!;
    const mint = addr(1);
    const escrow = addr(2);
    await sql.query(
      "INSERT INTO economy_asset_config(id, network, mint, escrow_program) VALUES (1, 'mainnet-beta', $1, $2)",
      [mint, escrow],
    );
    await sql.query(
      "INSERT INTO wallets(user_id, display_name, token, gc_balance) VALUES ('buyer','Buyer','hat',0), ('seller','Seller','car',0)",
    );
    await sql.query(
      "INSERT INTO economy_accounts(user_id, available, eligible_winnings, reserved) VALUES ('buyer', 120, 120, 0), ('seller', 0, 0, 0)",
    );
    await sql.query(
      "INSERT INTO economy_feature_catalog(feature_id, configuration_version, price, enabled) VALUES ('bank_right_apex', 'v1', 100, true)",
    );
    await sql.query(
      "INSERT INTO economy_feature_orders(id, user_id, request_id, feature_id, configuration_version, amount, destination, status, created_at, updated_at) VALUES ($1, 'seller', $2, 'bank_right_apex', 'v1', 100, 'dest-s', 'confirmed', 10, 10)",
      [randomUUID(), randomUUID()],
    );

    const epochStart = exchangeEpochFor(NOW + EPOCH);
    await tx((s) =>
      snapshotRewardEntitlements(
        s,
        { cards: [] },
        { epochStart, configurationVersion: "v1", stakes: [] },
        epochStart - 1,
      ),
    );

    await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "seller", assetKey: "bank_right_apex", side: "sell", limitPriceAtoms: 100n, quantity: 1 },
        epochStart + 50,
      ),
    );
    const buyRes = await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "buyer", assetKey: "bank_right_apex", side: "buy", limitPriceAtoms: 120n, quantity: 1 },
        epochStart + 60,
      ),
    );

    assert.equal(buyRes.order.status, "filled");
    assert.equal(buyRes.fills.length, 1);
    assert.equal(buyRes.fills[0]?.executionPriceAtoms, "100");
    assert.equal(buyRes.fills[0]?.taxAtoms, "2");
    assert.equal(buyRes.totalPriceImprovementRefundAtoms, "20");
    assert.equal(buyRes.totalTaxRoutedAtoms, "2");

    const buyerAcct = await readEconomyAccount(sql, "buyer");
    const sellerAcct = await readEconomyAccount(sql, "seller");
    assert.equal(buyerAcct.available, "20");
    assert.equal(buyerAcct.eligibleWinnings, "20");
    assert.equal(buyerAcct.reserved, "0");
    assert.equal(sellerAcct.available, "98");
    assert.equal(sellerAcct.eligibleWinnings, "98");

    const adapters: AutomationAdapters = {
      enabled: true,
      asset: { network: "mainnet-beta", mint, escrowProgram: escrow },
      transaction: (fn) => tx(fn),
      verifySettlement: async () => {
        throw new Error("unused");
      },
      submitWithdrawal: async () => {
        throw new Error("unused");
      },
      confirmWithdrawal: async () => {
        throw new Error("unused");
      },
    };
    const auto = await runEconomyAutomation(sql, adapters, epochStart + EPOCH + 10);
    assert.equal(auto.epochs, 1);
    const [closedEpoch] = await sql.query<{ revenue: string }>(
      "SELECT revenue::text FROM economy_epochs WHERE start_at=$1",
      [epochStart],
    );
    assert.equal(closedEpoch?.revenue, "2");
  } finally {
    await db.close();
  }
});

test("funded match Jail Card burn releases jailed player, drops active circulation to 9/10, and lets Central Bank replenish 1 replacement card back to 10/10", async () => {
  const { db, sql, tx } = await setupExchangeDb();
  try {
    const expIso = new Date(NOW + 300_000).toISOString();
    await sql.query(
      "INSERT INTO rooms(id,creator_id,stake_tier,player_limit,status,expiry_at) VALUES ('RMBURN','alice','street',2,'live',$1)",
      [expIso],
    );
    await sql.query(
      "INSERT INTO room_wager_terms(room_id,network,escrow_program,entry_usd_micros,version,created_at,clearing_mode) VALUES ('RMBURN','mainnet-beta','escrow-prog',1000000,'v1',$1,'public_clearing')",
      [NOW],
    );
    await sql.query(
      "INSERT INTO wallets(user_id, display_name, token, gc_balance) VALUES ('alice','Alice','hat',0), ('bob','Bob','car',0)",
    );
    await sql.query(
      "INSERT INTO economy_accounts(user_id, available, eligible_winnings, reserved) VALUES ('alice', 100000000, 100000000, 0), ('bob', 0, 0, 0)",
    );

    const startState = reduce(
      emptyLobby({ hostId: "alice", roomCode: "RMBURN", now: NOW }),
      {
        type: "start",
        hostId: "alice",
        roomCode: "RMBURN",
        mode: "normal",
        players: [
          { id: "alice", name: "Alice", token: "hat", isBot: false, wallet: "w-alice" },
          { id: "bob", name: "Bob", token: "car", isBot: false, wallet: "w-bob" },
        ],
      },
      { actorId: "alice", now: NOW },
    ).state;
    const jailedState = structuredClone(startState);
    jailedState.phase = "jail_turn";
    jailedState.currentPlayerIndex = 0;
    jailedState.players[0]!.position = 10;
    jailedState.players[0]!.inJail = true;
    jailedState.players[0]!.jailTurns = 1;
    jailedState.players[0]!.cash = 1500;

    await sql.query(
      "INSERT INTO matches(id,room_id,status,state,seq,action_revision) VALUES ('MBURN','RMBURN','live',$1::jsonb,$2,0)",
      [JSON.stringify(jailedState), jailedState.seq],
    );

    for (let i = 1; i <= 10; i++) {
      await tx((s) =>
        releaseJailCardToExchange(s, NOW + i, { cardId: `jail-match-${i}`, guidePriceAtoms: 50_000_000n }),
      );
    }
    await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "alice", assetKey: JAIL_CARD_ASSET_KEY, side: "buy", limitPriceAtoms: 50_000_000n, quantity: 1 },
        NOW + 50,
      ),
    );
    assert.equal((await getJailCardSupplySnapshot(sql)).activeCount, 10);

    let afterBurnState = jailedState;
    await tx(async (s) => {
      assert.ok(await wagerTerms(s, "RMBURN"));
      const rel = releasePlayerWithExchangeJailCard(jailedState, "alice", NOW + 100);
      if (!rel.ok) throw new Error(rel.error);
      const burn = await burnJailCardInMatch(s, "alice", "MBURN", NOW + 100, {
        replenishmentMode: "next_epoch",
      });
      assert.equal(burn.burnedMatchId, "MBURN");
      assert.equal(burn.snapshot.activeCount, 9);
      afterBurnState = rel.state;
    });

    assert.equal(afterBurnState.phase, "awaiting_roll");
    assert.equal(afterBurnState.players[0]!.inJail, false);
    assert.equal(afterBurnState.players[0]!.cash, 1500);

    const midSnap = await getJailCardSupplySnapshot(sql);
    assert.equal(midSnap.activeCount, 9);
    assert.equal(midSnap.burnedCount, 1);
    assert.equal(midSnap.availableToRelease, 1);

    const replenished = await tx((s) =>
      releaseJailCardToExchange(s, NOW + 200, { cardId: "jail-match-11" }),
    );
    assert.equal(replenished.snapshot.activeCount, 10);
    assert.equal(replenished.snapshot.availableToRelease, 0);
    await assert.rejects(
      () => tx((s) => releaseJailCardToExchange(s, NOW + 201, { cardId: "jail-match-12" })),
      (err: unknown) => err instanceof JailCardError && err.code === "JAIL_CARD_SUPPLY_FULL",
    );
  } finally {
    await db.close();
  }
});
