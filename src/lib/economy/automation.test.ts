import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import {
  ingestVerifiedSettlement,
  requestWithdrawal,
  readEconomyAccount,
  runEconomyAutomation,
  snapshotRewardEntitlements,
  approveEconomyBankExpense,
  configureEconomyAsset,
} from "./automation.server.ts";
import type { AutomationAdapters, VerifiedMatchSettlement } from "./automation.server.ts";
import { ECONOMY_POLICY } from "./policy.ts";
import { reserveFeaturePurchase } from "./feature-purchases.server.ts";

const EPOCH = ECONOMY_POLICY.rewardEpochMs;
const asset = { network: "devnet" as const, mint: "So11111111111111111111111111111111111111112", escrowProgram: "11111111111111111111111111111111" };
function sqlFor(db: { query: PGlite["query"] }): Sql {
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    let query = strings[0];
    for (let i = 0; i < values.length; i++) query += `$${i + 1}${strings[i + 1]}`;
    return (await db.query(query, values)).rows;
  }) as Sql;
  sql.query = async <T>(query: string, params: unknown[] = []) =>
    (await db.query<T>(query, params)).rows;
  return sql;
}
const proof = (id = "m1"): VerifiedMatchSettlement => ({
  asset,
  source: "solana-escrow",
  finalized: true,
  payoutDisposition: "retained-in-escrow",
  matchId: id,
  receiptSignature: `receipt-${id}`,
  winnerId: "alice",
  entries: [
    { playerId: "alice", amount: "1000" },
    { playerId: "bob", amount: "1000" },
  ],
  feeBps: 1000,
});
async function setup() {
  const db = new PGlite();
  await db.exec(
    await readFile(
      new URL("../../../migrations/0008_economy_automation.sql", import.meta.url),
      "utf8",
    ),
  );
  await db.exec("create table verified_wallets(user_id text primary key,pubkey text unique);");
  const sql = sqlFor(db);
  const transaction: NonNullable<AutomationAdapters["transaction"]> = (work) =>
    db.transaction((tx) => work(sqlFor(tx)));
  const adapters: AutomationAdapters = {
    asset,
    enabled: true,
    onchainIdempotency: true,
    transaction,
    verifySettlement: async (p) => p as VerifiedMatchSettlement,
    submitWithdrawal: async () => ({ signature: "chain-final-receipt" }),
    confirmWithdrawal: async () => "pending",
  };
  await sql`insert into verified_wallets values ('alice','wallet-alice')`;
  await db.exec("create table rooms(id text primary key); create table matches(id text primary key,room_id text);");
  await db.exec(await readFile(new URL("../../../migrations/0011_multi_token_wagers.sql", import.meta.url), "utf8"));
  await transaction((s) => configureEconomyAsset(s, asset));
  return { db, sql, transaction, adapters };
}

test("mixed-token outcomes cannot be credited into the single-mint winnings ledger", async () => {
  const { db, transaction: tx, adapters } = await setup();
  try {
    await db.exec("insert into rooms values ('MIXED'); insert into matches values ('m-mixed','MIXED'); insert into room_wager_terms values ('MIXED','devnet','11111111111111111111111111111111',10000000,'v1',1)");
    await assert.rejects(tx(s => ingestVerifiedSettlement(s, adapters, proof("m-mixed"), 2)), /Multi-token/);
    assert.equal((await db.query("select * from economy_accounts")).rows.length, 0);
  } finally { await db.close(); }
});

test("finalized escrow only, durable deduplication and bigint-safe account strings", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await assert.rejects(
      tx((s) => ingestVerifiedSettlement(s, { ...adapters, enabled: false }, proof(), 1)),
      /disabled/,
    );
    await assert.rejects(
      tx((s) => ingestVerifiedSettlement(s, adapters, { ...proof(), source: "practice-gc" }, 1)),
      /escrow/,
    );
    await assert.rejects(
      tx((s) => ingestVerifiedSettlement(s, adapters, { ...proof(), finalized: false }, 1)),
      /escrow/,
    );
    assert.equal(
      (await tx((s) => ingestVerifiedSettlement(s, adapters, proof(), 1))).credited,
      true,
    );
    await assert.rejects(
      tx((s) => ingestVerifiedSettlement(s, adapters, { ...proof("already-paid"), payoutDisposition: "paid-to-wallet" }, 1)),
      /escrow/,
    );
    assert.equal(
      (await tx((s) => ingestVerifiedSettlement(s, adapters, proof(), 1))).credited,
      false,
    );
    await assert.rejects(
      tx((s) => ingestVerifiedSettlement(s, adapters, { ...proof(), winnerId: "bob" }, 1)),
      /conflict/,
    );
    await assert.rejects(
      tx((s) =>
        ingestVerifiedSettlement(
          s,
          adapters,
          { ...proof("m2"), receiptSignature: proof().receiptSignature },
          1,
        ),
      ),
      /conflict/,
    );
    let state = await readEconomyAccount(sql, "alice");
    assert.equal(state.available, "1800");
    assert.equal(state.eligibleWinnings, "800");
    const huge = "900719925474099312345";
    await tx((s) =>
      ingestVerifiedSettlement(
        s,
        adapters,
        {
          ...proof("huge"),
          feeBps: 0,
          entries: [
            { playerId: "alice", amount: huge },
            { playerId: "bob", amount: huge },
          ],
        },
        2,
      ),
    );
    state = await readEconomyAccount(sql, "alice");
    assert.equal(state.available, (1800n + BigInt(huge) * 2n).toString());
    assert.equal(state.eligibleWinnings, (800n + BigInt(huge)).toString());
  } finally {
    await db.close();
  }
});

test("withdrawal reservation, payload idempotency, verified destination and finality", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await tx((s) => ingestVerifiedSettlement(s, adapters, proof(), 1));
    const input = { requestId: "request1", amount: "1000", destination: "wallet-alice" };
    await assert.rejects(
      tx((s) => requestWithdrawal(s, "alice", { ...input, destination: "unverified" }, 2)),
      /Verified/,
    );
    const first = await tx((s) => requestWithdrawal(s, "alice", input, 2));
    assert.deepEqual(await tx((s) => requestWithdrawal(s, "alice", input, 3)), first);
    await assert.rejects(
      tx((s) => requestWithdrawal(s, "alice", { ...input, amount: "999" }, 3)),
      /conflict/,
    );
    await assert.rejects(
      tx((s) => requestWithdrawal(s, "alice", { ...input, requestId: "overdraw" }, 3)),
      /Insufficient/,
    );
    assert.equal((await readEconomyAccount(sql, "alice")).eligibleWinnings, "0");
    let submits = 0;
    adapters.submitWithdrawal = async () => {
      submits++;
      return { signature: "receipt1" };
    };
    await runEconomyAutomation(sql, adapters, 4);
    let state = await readEconomyAccount(sql, "alice");
    assert.equal(state.reserved, "1000");
    assert.equal(state.withdrawals[0]!.status, "submitted");
    await runEconomyAutomation(sql, adapters, 5);
    assert.equal(submits, 1);
    adapters.confirmWithdrawal = async () => "confirmed";
    await runEconomyAutomation(sql, adapters, 6);
    await runEconomyAutomation(sql, adapters, 7);
    state = await readEconomyAccount(sql, "alice");
    assert.equal(state.reserved, "0");
    assert.equal(state.available, "800");
    assert.equal(state.withdrawals[0]!.status, "confirmed");
    assert.equal(submits, 1);
  } finally {
    await db.close();
  }
});

test("ambiguous dispatch never resends; terminal failure refunds without laundering eligibility", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await tx((s) => ingestVerifiedSettlement(s, adapters, proof(), 1));
    await tx((s) =>
      requestWithdrawal(
        s,
        "alice",
        { requestId: "r", amount: "500", destination: "wallet-alice" },
        2,
      ),
    );
    let submits = 0;
    adapters.submitWithdrawal = async () => {
      submits++;
      throw new Error("timeout after broadcast");
    };
    await runEconomyAutomation(sql, adapters, 3);
    await runEconomyAutomation(sql, adapters, 4);
    assert.equal(submits, 1);
    let state = await readEconomyAccount(sql, "alice");
    assert.equal(state.reserved, "500");
    assert.equal(state.withdrawals[0]!.status, "dispatching");
    adapters.confirmWithdrawal = async () => "failed";
    await runEconomyAutomation(sql, adapters, 5);
    state = await readEconomyAccount(sql, "alice");
    assert.equal(state.available, "1800");
    assert.equal(state.reserved, "0");
    assert.equal(state.eligibleWinnings, "300");
  } finally {
    await db.close();
  }
});

test("five-hour funded epochs deduct expenses first, preserve reserves, snapshot rewards do not create winnings", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await tx((s) =>
      snapshotRewardEntitlements(
        s,
        {
          cards: [
            {
              id: "apex:1",
              kind: "apex",
              serial: 1,
              owner: "holder",
              tier: null,
              revision: 0,
              positionId: "stake1",
              retired: false,
            },
          ],
        },
        {
          epochStart: EPOCH,
          configurationVersion: "approved1",
          stakes: [{ cardId: "apex:1" }],
        },
        1,
      ),
    );
    await tx((s) => ingestVerifiedSettlement(s, adapters, proof("first"), 2));
    await runEconomyAutomation(sql, adapters, EPOCH - 1);
    assert.equal((await sql`select * from economy_epochs`).length, 0);
    await runEconomyAutomation(sql, adapters, EPOCH);
    assert.equal((await readEconomyAccount(sql, "holder")).available, "0"); // no retroactive rewards
    await tx((s) =>
      approveEconomyBankExpense(s, { id: "authorized-invoice", amount: "30" }, EPOCH + 1),
    );
    await tx((s) => ingestVerifiedSettlement(s, adapters, {
      ...proof("second"), entries: [{ playerId: "alice", amount: "10000" }, { playerId: "bob", amount: "10000" }],
    }, EPOCH + 2));
    const run = await runEconomyAutomation(sql, adapters, 2 * EPOCH);
    assert.equal(run.epochs, 1);
    let state = await readEconomyAccount(sql, "holder");
    assert.equal(state.available, "10"); // net Bank 770; Apex 308 / lifetime supply 30
    assert.equal(state.eligibleWinnings, "0");
    await runEconomyAutomation(sql, adapters, 3 * EPOCH);
    state = await readEconomyAccount(sql, "holder");
    assert.equal(state.available, "10");
    const expenses = await sql<{
      amount: string;
    }>`select amount::text from economy_pools where pool='bank-expenses'`;
    assert.equal(expenses[0]!.amount, "30");
    const bank = await sql<{
      amount: string;
    }>`select amount::text from economy_pools where pool='bank'`;
    assert.equal(bank[0]!.amount, "840"); // prior 80 + net 770 - assigned 10
    assert.equal(
      (await tx((s) => ingestVerifiedSettlement(s, adapters, proof("first"), 2))).credited,
      false,
    );
  } finally {
    await db.close();
  }
});

test("crashed broadcast reconciles finalized operation ID without another submission", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await tx((s) => ingestVerifiedSettlement(s, adapters, proof(), 1));
    await tx((s) =>
      requestWithdrawal(
        s,
        "alice",
        { requestId: "crash", amount: "500", destination: "wallet-alice" },
        2,
      ),
    );
    let submits = 0;
    adapters.submitWithdrawal = async () => {
      submits++;
      throw new Error("lost receipt");
    };
    await runEconomyAutomation(sql, adapters, 3);
    adapters.confirmWithdrawal = async (op) => {
      assert.equal(op.signature, null);
      assert.ok(op.operationId);
      return "confirmed";
    };
    await runEconomyAutomation(sql, adapters, 4);
    const state = await readEconomyAccount(sql, "alice");
    assert.equal(submits, 1);
    assert.equal(state.available, "1300");
    assert.equal(state.reserved, "0");
    assert.equal(state.withdrawals[0]!.status, "confirmed");
  } finally {
    await db.close();
  }
});

test("caller transaction rolls back reservation and intent together", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await tx((s) => ingestVerifiedSettlement(s, adapters, proof(), 1));
    await assert.rejects(
      tx(async (s) => {
        await requestWithdrawal(
          s,
          "alice",
          { requestId: "rollback", amount: "500", destination: "wallet-alice" },
          2,
        );
        throw new Error("abort");
      }),
      /abort/,
    );
    const state = await readEconomyAccount(sql, "alice");
    assert.equal(state.available, "1800");
    assert.equal(state.eligibleWinnings, "800");
    assert.equal(state.reserved, "0");
    assert.equal(state.withdrawals.length, 0);
  } finally {
    await db.close();
  }
});

test("disabled or missing idempotency capability never dispatches", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await tx((s) => ingestVerifiedSettlement(s, adapters, proof(), 1));
    await tx((s) =>
      requestWithdrawal(
        s,
        "alice",
        { requestId: "r", amount: "500", destination: "wallet-alice" },
        2,
      ),
    );
    adapters.submitWithdrawal = async () => {
      assert.fail("must not submit");
    };
    await runEconomyAutomation(sql, { ...adapters, enabled: false }, 3);
    await runEconomyAutomation(sql, { ...adapters, onchainIdempotency: false }, 4);
    assert.equal((await readEconomyAccount(sql, "alice")).withdrawals[0]!.status, "queued");
  } finally {
    await db.close();
  }
});

test("automatically discovers verified settlements once and binds all balances to one network/mint", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    adapters.discoverSettlements = async () => [proof("discovered")];
    await runEconomyAutomation(sql, adapters, 1);
    await runEconomyAutomation(sql, adapters, 2);
    assert.equal((await readEconomyAccount(sql, "alice")).available, "1800");
    assert.equal((await sql`select * from economy_settlements`).length, 1);
    await assert.rejects(tx((s) => configureEconomyAsset(s, { ...asset, network: "mainnet-beta" })), /mismatch/);
    await assert.rejects(tx((s) => ingestVerifiedSettlement(s, adapters, { ...proof("wrong-chain"), asset: { ...asset, network: "mainnet-beta" } }, 3)), /asset mismatch/);
    await assert.rejects(runEconomyAutomation(sql, { ...adapters, asset: { ...asset, network: "mainnet-beta" } }, 3), /mismatch/);
    assert.equal((await readEconomyAccount(sql, "alice")).available, "1800");
  } finally { await db.close(); }
});

test("an empty reward snapshot is still immutable; Bank percentages cannot be reassigned to one card", async () => {
  const { db, transaction: tx } = await setup();
  try {
    await tx((s) => snapshotRewardEntitlements(s, { cards: [] }, { epochStart: EPOCH, configurationVersion: "v1", stakes: [] }, 1));
    await assert.rejects(tx((s) => snapshotRewardEntitlements(s, { cards: [] }, { epochStart: EPOCH, configurationVersion: "v2", stakes: [] }, 2)), /already snapshotted/);
    const registry = { cards: [{ id: "apex:1", kind: "apex" as const, serial: 1, owner: "holder", tier: null, revision: 0, positionId: "stake", retired: false }] };
    await assert.rejects(tx((s) => snapshotRewardEntitlements(s, registry, { epochStart: 2 * EPOCH, configurationVersion: "v1", stakes: [{ cardId: "apex:1", shareBps: 10000 }] }, 2)), /fixed lifetime supply/);
  } finally { await db.close(); }
});

test("concurrent workers never submit the same withdrawal twice", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await tx((s) => ingestVerifiedSettlement(s, adapters, proof(), 1));
    await tx((s) => requestWithdrawal(s, "alice", { requestId: "concurrent", amount: "500", destination: "wallet-alice" }, 2));
    let submitted = 0;
    adapters.submitWithdrawal = async () => { submitted++; return { signature: "one-receipt" }; };
    await Promise.all([runEconomyAutomation(sql, adapters, 3), runEconomyAutomation(sql, adapters, 3)]);
    assert.equal(submitted, 1);
    adapters.confirmWithdrawal = async () => "confirmed";
    await Promise.all([runEconomyAutomation(sql, adapters, 4), runEconomyAutomation(sql, adapters, 4)]);
    const state = await readEconomyAccount(sql, "alice");
    assert.equal(state.available, "1300");
    assert.equal(state.reserved, "0");
  } finally { await db.close(); }
});

test("verified winnings fund versioned feature purchases once, never returned stake or caller-supplied prices", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await tx((s) => ingestVerifiedSettlement(s, adapters, proof(), 1));
    await sql`insert into economy_feature_catalog(feature_id,configuration_version,price,enabled) values ('apex','v1',500,true),('expensive','v1',900,true)`;
    await assert.rejects(tx((s) => reserveFeaturePurchase(s, "alice", { requestId: "overspend", featureId: "expensive", configurationVersion: "v1" }, 2)), /eligible net winnings/);
    await assert.rejects(tx((s) => reserveFeaturePurchase(s, "alice", { requestId: "wrong-terms", featureId: "apex", configurationVersion: "v0" }, 2)), /reviewed price/);
    const input = { requestId: "purchase", featureId: "apex", configurationVersion: "v1" };
    const first = await tx((s) => reserveFeaturePurchase(s, "alice", input, 2));
    assert.deepEqual(await tx((s) => reserveFeaturePurchase(s, "alice", input, 3)), first);
    await assert.rejects(tx((s) => reserveFeaturePurchase(s, "alice", { ...input, featureId: "expensive" }, 3)), /conflict/);
    let balance = await readEconomyAccount(sql, "alice");
    assert.equal(balance.available, "1300");
    assert.equal(balance.eligibleWinnings, "300");
    assert.equal(balance.reserved, "500");
    let submissions = 0;
    adapters.submitFeaturePurchase = async (operation) => { submissions++; assert.equal(operation.featureId, "apex"); assert.equal(operation.amount, "500"); return { signature: "feature-receipt" }; };
    adapters.confirmFeaturePurchase = async () => "pending";
    await runEconomyAutomation(sql, adapters, 4);
    await runEconomyAutomation(sql, adapters, 5);
    assert.equal(submissions, 1);
    adapters.confirmFeaturePurchase = async () => "confirmed";
    await runEconomyAutomation(sql, adapters, 6);
    await runEconomyAutomation(sql, adapters, 7);
    balance = await readEconomyAccount(sql, "alice");
    assert.equal(balance.reserved, "0");
    assert.equal(balance.available, "1300");
    assert.equal(balance.eligibleWinnings, "300");
    assert.equal((await sql`select status from economy_feature_orders`)[0]!.status, "confirmed");
  } finally { await db.close(); }
});

test("unknown feature fulfillment stays reserved; only proven terminal failure restores the original winnings", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await tx((s) => ingestVerifiedSettlement(s, adapters, proof(), 1));
    await sql`insert into economy_feature_catalog(feature_id,configuration_version,price,enabled) values ('card','v1',500,true)`;
    await tx((s) => reserveFeaturePurchase(s, "alice", { requestId: "uncertain", featureId: "card", configurationVersion: "v1" }, 2));
    let submissions = 0;
    adapters.submitFeaturePurchase = async () => { submissions++; throw new Error("broadcast timeout"); };
    adapters.confirmFeaturePurchase = async () => "pending";
    await runEconomyAutomation(sql, adapters, 3);
    await runEconomyAutomation(sql, adapters, 4);
    assert.equal(submissions, 1);
    assert.equal((await readEconomyAccount(sql, "alice")).reserved, "500");
    adapters.confirmFeaturePurchase = async () => "failed";
    await runEconomyAutomation(sql, adapters, 5);
    await runEconomyAutomation(sql, adapters, 6);
    const balance = await readEconomyAccount(sql, "alice");
    assert.equal(balance.available, "1800");
    assert.equal(balance.eligibleWinnings, "800");
    assert.equal(balance.reserved, "0");
  } finally { await db.close(); }
});
