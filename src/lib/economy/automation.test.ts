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
import { reserveGameOverdraft, cancelGameOverdraft } from "./overdraft.server.ts";
import type { Card } from "./cards.ts";
import { processOverdraftFunding, type OverdraftFundingAdapter, type VerifiedOverdraftFunding } from "./overdraft-funding.server.ts";

function fundingAdapter(transaction: OverdraftFundingAdapter["transaction"]): OverdraftFundingAdapter {
  return {
    enabled: true, asset, onchainIdempotency: true, transaction,
    submit: async op => ({ signature: `fund-${op.operationId}` }),
    confirm: async op => ({ source: "solana-escrow", finalized: true, disposition: "gameplay-only", asset,
      operationId: op.operationId, userId: op.userId, matchId: op.matchId, principal: op.principal, receiptSignature: `fund-${op.operationId}` }),
  };
}

test("lost loan broadcast reconciles by operation ID without resending or releasing collateral", async () => {
  const { db, sql, transaction: tx } = await setup();
  try {
    await sql`insert into economy_accounts(user_id,available,eligible_winnings) values ('borrower',10000,10000)`;
    await tx(s => reserveGameOverdraft(s, { id: "lost", userId: "borrower", matchId: "game", principal: 2000n }, 1));
    const adapter = fundingAdapter(tx);
    let submits = 0;
    adapter.submit = async () => { submits++; throw new Error("broadcast receipt lost"); };
    assert.equal((await processOverdraftFunding(sql, adapter, 2)).pending, 1);
    await assert.rejects(tx(s => cancelGameOverdraft(s, "lost", 3)), /collateral remains reserved/);
    adapter.confirm = async op => {
      assert.equal(op.signature, null);
      return { source: "solana-escrow", finalized: true, disposition: "gameplay-only", asset, operationId: op.operationId,
        userId: op.userId, matchId: op.matchId, principal: op.principal, receiptSignature: "recovered" };
    };
    assert.equal((await processOverdraftFunding(sql, adapter, 4)).confirmed, 1);
    await processOverdraftFunding(sql, adapter, 5);
    assert.equal(submits, 1);
    const state = await readEconomyAccount(sql, "borrower");
    assert.equal(state.available, "7960");
    assert.equal(state.eligibleWinnings, "7960");
    assert.equal(state.reserved, "2040");
    await assert.rejects(tx(s => cancelGameOverdraft(s, "lost", 6)), /collateral remains reserved/);
  } finally { await db.close(); }
});

test("funding migration is repeatable and old reservations reconcile without automatic redispatch", async () => {
  const { db, sql, transaction: tx } = await setup();
  try {
    await sql`insert into economy_accounts(user_id,available,eligible_winnings,reserved) values ('old',7960,7960,2040)`;
    await sql`insert into economy_overdrafts(id,user_id,match_id,principal,interest,status,created_at) values ('old','old','game',2000,40,'reserved',1)`;
    const migration = await readFile(new URL("../../../migrations/0018_overdraft_funding.sql", import.meta.url), "utf8");
    await db.exec(migration);
    await db.exec(migration);
    assert.equal((await sql`select status from economy_overdraft_funding where overdraft_id='old'`)[0]!.status, "dispatching");
    const adapter = fundingAdapter(tx);
    adapter.submit = async () => { assert.fail("Legacy reservations must never be resent"); };
    adapter.confirm = async op => { assert.equal(op.signature, null); return "pending"; };
    assert.equal((await processOverdraftFunding(sql, adapter, 3)).pending, 1);
    await assert.rejects(tx(s => cancelGameOverdraft(s, "old", 4)), /collateral remains reserved/);
  } finally { await db.close(); }
});

test("loan funding binds proof to exact asset, borrower, match, amount and gameplay-only finality", async () => {
  const { db, sql, transaction: tx } = await setup();
  try {
    await sql`insert into economy_accounts(user_id,available,eligible_winnings) values ('borrower',10000,10000)`;
    await tx(s => reserveGameOverdraft(s, { id: "bound", userId: "borrower", matchId: "game", principal: 2000n }, 1));
    const adapter = fundingAdapter(tx);
    const good: VerifiedOverdraftFunding = { source: "solana-escrow", finalized: true, disposition: "gameplay-only", asset,
      operationId: "bound", userId: "borrower", matchId: "game", principal: "2000", receiptSignature: "bound-receipt" };
    const corruptions = [
      { finalized: false }, { disposition: "paid-to-wallet" }, { userId: "stranger" }, { matchId: "another-game" },
      { principal: "2001" }, { operationId: "other-loan" }, { asset: { ...asset, network: "mainnet-beta" } },
      { asset: { ...asset, mint: asset.escrowProgram } }, { asset: { ...asset, escrowProgram: asset.mint } },
    ];
    for (const corruption of corruptions) {
      adapter.confirm = async () => ({ ...good, ...corruption } as VerifiedOverdraftFunding);
      await assert.rejects(processOverdraftFunding(sql, adapter, 2), /Invalid finalized overdraft funding proof/);
      assert.equal((await readEconomyAccount(sql, "borrower")).reserved, "2040");
    }
    adapter.confirm = async () => good;
    assert.equal((await processOverdraftFunding(sql, adapter, 3)).confirmed, 1);
  } finally { await db.close(); }
});

test("definitive non-funding permits cancellation, while disabled/misconfigured adapters never dispatch", async () => {
  const { db, sql, transaction: tx } = await setup();
  try {
    await sql`insert into economy_accounts(user_id,available,eligible_winnings) values ('borrower',10000,10000)`;
    await tx(s => reserveGameOverdraft(s, { id: "failed", userId: "borrower", matchId: "game", principal: 2000n }, 1));
    const adapter = fundingAdapter(tx);
    let submits = 0;
    adapter.submit = async () => { submits++; return { signature: "failed-funding" }; };
    adapter.confirm = async () => "failed";
    await processOverdraftFunding(sql, { ...adapter, enabled: false }, 2);
    await assert.rejects(processOverdraftFunding(sql, { ...adapter, onchainIdempotency: false }, 2), /idempotency/);
    await assert.rejects(processOverdraftFunding(sql, { ...adapter, asset: { ...asset, network: "mainnet-beta" } }, 2), /asset mismatch/);
    assert.equal(submits, 0);
    assert.equal((await processOverdraftFunding(sql, adapter, 3)).failed, 1);
    await tx(s => cancelGameOverdraft(s, "failed", 4));
    await tx(s => cancelGameOverdraft(s, "failed", 4));
    const state = await readEconomyAccount(sql, "borrower");
    assert.equal(state.available, "10000");
    assert.equal(state.eligibleWinnings, "10000");
    assert.equal(state.reserved, "0");
    assert.equal(submits, 1);
  } finally { await db.close(); }
});

test("concurrent loan workers submit once and one finalized receipt cannot fund two loans", async () => {
  const { db, sql, transaction: tx } = await setup();
  try {
    await sql`insert into economy_accounts(user_id,available,eligible_winnings) values ('a',10000,10000),('b',10000,10000)`;
    await tx(s => reserveGameOverdraft(s, { id: "a", userId: "a", matchId: "game", principal: 2000n }, 1));
    const adapter = fundingAdapter(tx);
    let submits = 0;
    adapter.submit = async op => { submits++; return { signature: `fund-${op.operationId}` }; };
    await Promise.all([processOverdraftFunding(sql, adapter, 2), processOverdraftFunding(sql, adapter, 2)]);
    assert.equal(submits, 1);
    await tx(s => reserveGameOverdraft(s, { id: "b", userId: "b", matchId: "game", principal: 2000n }, 3));
    adapter.confirm = async op => ({ source: "solana-escrow", finalized: true, disposition: "gameplay-only", asset,
      operationId: op.operationId, userId: op.userId, matchId: op.matchId, principal: op.principal, receiptSignature: "fund-a" });
    await assert.rejects(processOverdraftFunding(sql, adapter, 4), /unique|duplicate/i);
    assert.equal((await readEconomyAccount(sql, "b")).reserved, "2040");
    assert.equal((await sql`select status from economy_overdraft_funding where overdraft_id='b'`)[0]!.status, "submitted");
  } finally { await db.close(); }
});

test("overdraft collateral excludes deposits, blocks spending, and repays the losing player atomically", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await sql`insert into economy_accounts(user_id,available,eligible_winnings) values ('bob',10000,0)`;
    await sql`insert into verified_wallets(user_id,pubkey) values ('bob','wallet-bob')`;
    await assert.rejects(tx(s => reserveGameOverdraft(s, { id: "loan", userId: "bob", matchId: "m1", principal: 2000n }, 1)), /20%/);
    await tx(s => ingestVerifiedSettlement(s, adapters, { ...proof("prior"), winnerId: "bob", entries: [{ playerId: "alice", amount: "50000" }, { playerId: "bob", amount: "50000" }] }, 1));
    const input = { id: "loan", userId: "bob", matchId: "m1", principal: 18000n };
    const loan = await tx(s => reserveGameOverdraft(s, input, 2));
    assert.equal(loan.interest, 360n);
    assert.equal((await tx(s => reserveGameOverdraft(s, input, 2))).created, false);
    let state = await readEconomyAccount(sql, "bob");
    assert.equal(state.available, "81640");
    assert.equal(state.eligibleWinnings, "71640");
    assert.equal(state.reserved, "18360");
    await assert.rejects(tx(s => ingestVerifiedSettlement(s, adapters, proof(), 3)), /Finalized overdraft funding required/);
    assert.equal((await sql`select 1 from economy_settlements where match_id='m1'`).length, 0);
    assert.deepEqual(await processOverdraftFunding(sql, fundingAdapter(tx), 3), { confirmed: 1, pending: 0, failed: 0 });
    await assert.rejects(tx(s => reserveGameOverdraft(s, { ...input, id: "second", matchId: "m2" }, 3)), /already open/);
    await assert.rejects(tx(s => requestWithdrawal(s, "bob", { requestId: "reserved", amount: "90000", destination: "wallet-bob" }, 3)), /Insufficient/);
    await assert.rejects(tx(async s => {
      await ingestVerifiedSettlement(s, adapters, proof(), 4);
      throw new Error("rollback settlement");
    }), /rollback/);
    assert.equal((await readEconomyAccount(sql, "bob")).reserved, "18360");
    await tx(s => ingestVerifiedSettlement(s, adapters, proof(), 4));
    await tx(s => ingestVerifiedSettlement(s, adapters, proof(), 4));
    state = await readEconomyAccount(sql, "bob");
    assert.equal(state.available, "81640"); // loser repays without a payout
    assert.equal(state.reserved, "0");
    assert.equal((await sql`select status from economy_overdrafts where id='loan'`)[0]!.status, "repaid");
    await tx(s => reserveGameOverdraft(s, { ...input, id: "cancel", matchId: "cancel", principal: 100n }, 5));
    await tx(s => cancelGameOverdraft(s, "cancel", 6));
    await tx(s => cancelGameOverdraft(s, "cancel", 6));
    assert.equal((await readEconomyAccount(sql, "bob")).available, "81640");
  } finally { await db.close(); }
});

test("active equal card shares apply per-owner penalties separately in every pool", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    const cards: Card[] = [];
    for (const kind of ["apex", "community"] as const) {
      for (let serial = 1; serial <= 5; serial++) cards.push({ id: `${kind}:${serial}`, kind, serial, owner: serial <= 4 ? "holder" : "other", tier: null, revision: 0, positionId: `stake-${kind}-${serial}`, retired: false });
    }
    cards.push({ id: "mayor:1", kind: "mayor", serial: 1, owner: "holder", tier: null, revision: 0, positionId: "mayor", retired: false });
    await tx(s => snapshotRewardEntitlements(s, { cards }, { epochStart: EPOCH, configurationVersion: "active", stakes: cards.map(c => ({ cardId: c.id })) }, 1));
    await tx(s => ingestVerifiedSettlement(s, adapters, { ...proof("funded"), entries: [{ playerId: "alice", amount: "500000" }, { playerId: "bob", amount: "500000" }] }, EPOCH + 1));
    await runEconomyAutomation(sql, adapters, 2 * EPOCH);
    const claims = await sql<{ card_id: string; amount: string }>`select card_id,amount::text from economy_reward_claims order by card_id`;
    const amounts = Object.fromEntries(claims.map(c => [c.card_id, c.amount]));
    assert.deepEqual(amounts, {
      "apex:1": "3040", "apex:2": "3040", "apex:3": "3040", "apex:4": "3136", "apex:5": "3200",
      "community:1": "4750", "community:2": "4750", "community:3": "4750", "community:4": "4900", "community:5": "5000",
      "mayor:1": "5000",
    });
    assert.equal((await readEconomyAccount(sql, "holder")).eligibleWinnings, "0");
    assert.equal((await sql<{ amount: string }>`select amount::text from economy_pools where pool='community'`)[0]!.amount, "850");
    await runEconomyAutomation(sql, adapters, 3 * EPOCH);
    assert.equal((await sql`select * from economy_reward_claims`).length, 11);
  } finally { await db.close(); }
});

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
  // Apply the base schema before the game-wallet collateral extension.
  await db.exec(
    await readFile(
      new URL("../../../migrations/0008_economy_automation.sql", import.meta.url),
      "utf8",
    ),
  );
  await db.exec(await readFile(new URL("../../../migrations/0016_game_wallet_overdraft.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../../../migrations/0017_active_card_rewards.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../../../migrations/0018_overdraft_funding.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../../../migrations/0020_economy_withdrawal_fee.sql", import.meta.url), "utf8"));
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
    assert.equal(state.eligibleWinnings, "1800");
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
    assert.equal(state.eligibleWinnings, (1800n + BigInt(huge) * 2n).toString());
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
    const queued = (await readEconomyAccount(sql, "alice")).withdrawals[0]!;
    assert.equal(queued.amount, "1000");
    assert.equal(queued.feeAtoms, "3");
    assert.equal(queued.netAtoms, "997");
    await assert.rejects(sql`update economy_withdrawals set fee_atoms=0`, /immutable/);
    await assert.rejects(sql`update economy_withdrawals set amount=999`, /immutable/);
    await assert.rejects(
      tx((s) => requestWithdrawal(s, "alice", { ...input, amount: "999" }, 3)),
      /conflict/,
    );
    await assert.rejects(
      tx((s) => requestWithdrawal(s, "alice", { ...input, requestId: "overdraw" }, 3)),
      /Insufficient/,
    );
    assert.equal((await readEconomyAccount(sql, "alice")).eligibleWinnings, "800");
    let submits = 0;
    let seenFee = "";
    adapters.submitWithdrawal = async (request) => {
      submits++;
      seenFee = request.feeAtoms;
      return { signature: "receipt1" };
    };
    await runEconomyAutomation(sql, adapters, 4);
    let state = await readEconomyAccount(sql, "alice");
    assert.equal(state.reserved, "1000");
    assert.equal(state.withdrawals[0]!.status, "submitted");
    assert.equal(seenFee, "3");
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
    assert.equal(state.eligibleWinnings, "1300");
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
    assert.equal(state.available, "308"); // net Bank 770; Apex 308 / one active card
    assert.equal(state.eligibleWinnings, "0");
    await runEconomyAutomation(sql, adapters, 3 * EPOCH);
    state = await readEconomyAccount(sql, "holder");
    assert.equal(state.available, "308");
    const expenses = await sql<{
      amount: string;
    }>`select amount::text from economy_pools where pool='bank-expenses'`;
    assert.equal(expenses[0]!.amount, "30");
    const bank = await sql<{
      amount: string;
    }>`select amount::text from economy_pools where pool='bank'`;
    assert.equal(bank[0]!.amount, "542"); // prior 80 + net 770 - assigned 308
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
    assert.equal(state.eligibleWinnings, "1800");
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
    await assert.rejects(tx((s) => snapshotRewardEntitlements(s, registry, { epochStart: 2 * EPOCH, configurationVersion: "v1", stakes: [{ cardId: "apex:1", shareBps: 10000 }] }, 2)), /equal actively staked/);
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

test("played-through funds fund versioned feature purchases once, never fresh deposits or caller-supplied prices", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await tx((s) => ingestVerifiedSettlement(s, adapters, proof(), 1));
    await sql`insert into economy_feature_catalog(feature_id,configuration_version,price,enabled) values ('apex','v1',500,true),('expensive','v1',1900,true)`;
    await assert.rejects(tx((s) => reserveFeaturePurchase(s, "alice", { requestId: "overspend", featureId: "expensive", configurationVersion: "v1" }, 2)), /played-through funds/);
    await assert.rejects(tx((s) => reserveFeaturePurchase(s, "alice", { requestId: "wrong-terms", featureId: "apex", configurationVersion: "v0" }, 2)), /reviewed price/);
    const input = { requestId: "purchase", featureId: "apex", configurationVersion: "v1" };
    const first = await tx((s) => reserveFeaturePurchase(s, "alice", input, 2));
    assert.deepEqual(await tx((s) => reserveFeaturePurchase(s, "alice", input, 3)), first);
    await assert.rejects(tx((s) => reserveFeaturePurchase(s, "alice", { ...input, featureId: "expensive" }, 3)), /conflict/);
    let balance = await readEconomyAccount(sql, "alice");
    assert.equal(balance.available, "1300");
    assert.equal(balance.eligibleWinnings, "1300");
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
    assert.equal(balance.eligibleWinnings, "1300");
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
    assert.equal(balance.eligibleWinnings, "1800");
    assert.equal(balance.reserved, "0");
  } finally { await db.close(); }
});
