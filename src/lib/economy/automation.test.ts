import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import {
  ingestVerifiedSettlement,
  requestWithdrawal,
  readEconomyAccount,
  readEconomyLiveState,
  collectUserRewardClaims,
  runEconomyAutomation,
  snapshotRewardEntitlements,
  approveEconomyBankExpense,
  configureEconomyAsset,
  sweepProtocolFeesToEpochs,
} from "./automation.server.ts";
import type { AutomationAdapters, VerifiedMatchSettlement } from "./automation.server.ts";
import { ECONOMY_POLICY } from "./policy.ts";
import { EconomyFundsError, reserveFeaturePurchase } from "./feature-purchases.server.ts";
import { reserveBasketWithdrawal } from "./basket-settlement.server.ts";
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
  await db.exec(await readFile(new URL("../../../migrations/0007_match_integrity.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../../../migrations/0011_multi_token_wagers.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../../../migrations/0013_basket_settlement.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../../../migrations/0019_payout_withdrawal_fee.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../../../migrations/0027_clearing_modes_and_caps.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../../../migrations/0028_escrow_pots.sql", import.meta.url), "utf8"));
  const bridge = await readFile(new URL("../../../migrations/0029_fee_epoch_bridge.sql", import.meta.url), "utf8");
  await db.exec(bridge);
  await db.exec(await readFile(new URL("../../../migrations/0030_central_bank_two_way_netting.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../../../migrations/0031_clearing_fee_pool_lots.sql", import.meta.url), "utf8"));
  // Re-applying the bridge must stay idempotent after the later migrations.
  await db.exec(bridge);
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

test("bridges matching-mint realized clearing and 0.3% withdrawal fees into economy_epochs and pools while isolating foreign mints and pending withdrawals", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    const depMatchMint = randomUUID();
    const depForeignMint = randomUUID();
    const wConfirmedId = randomUUID();
    const wPendingId = randomUUID();
    const foreignMint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

    await sql`insert into rooms values ('BRG')`;
    await sql`insert into room_wager_terms values ('BRG',${asset.network},${asset.escrowProgram},10000000,'usd-exact-v1',1,'public_clearing',500)`;
    await sql`insert into matches(id,room_id) values ('m-brg','BRG')`;
    await sql`insert into wager_entry_quotes values (${depMatchMint},'BRG','alice','wallet-alice',${asset.mint},'v1','{}',1,1000)`;
    await sql`insert into wager_entry_quotes values (${depForeignMint},'BRG','bob','wallet-bob',${foreignMint},'v1','{}',1,1000)`;
    await sql`insert into wager_deposits values (${depMatchMint},'BRG','alice',${asset.network},${asset.mint},'SOL',14000,9,10000000,'{}','{}','sig-match',100,10,'{}')`;
    await sql`insert into wager_deposits values (${depForeignMint},'BRG','bob',${asset.network},${foreignMint},'USDC',100000,6,10000000,'{}','{}','sig-foreign',101,10,'{}')`;
    await sql`insert into basket_settlement_plans values ('m-brg','BRG','plan-brg','state-brg',1,'{}',20)`;
    await sql`insert into basket_settlement_receipts values ('m-brg',${asset.network},'receipt-brg',200,'{}',30)`;
    // 700 matching-mint clearing fee + 5000 foreign-mint clearing fee (must be ignored by single-mint sweep)
    await sql`insert into basket_pool_lots values (${depMatchMint},'m-brg',14000,13300,700,0)`;
    await sql`insert into basket_pool_lots values (${depForeignMint},'m-brg',100000,95000,5000,0)`;
    // Confirmed 0.3% withdrawal fee (300) + pending withdrawal fee (900, must not sweep yet)
    await sql`insert into basket_withdrawals(id,user_id,request_id,network,mint,decimals,amount,destination,status,created_at,updated_at,fee_bps,fee_atoms)
              values (${wConfirmedId},'alice',${randomUUID()},${asset.network},${asset.mint},9,100000,'wallet-alice','confirmed',40,50,30,300),
                     (${wPendingId},'alice',${randomUUID()},${asset.network},${asset.mint},9,300000,'wallet-alice','submitted',40,50,30,900)`;

    const result = await runEconomyAutomation(sql, adapters, EPOCH + 1);
    assert.equal(result.epochs, 1);

    const sweeps = await sql<{ source_kind: string; fee_atoms: string; mint: string }>`select source_kind,fee_atoms::text,mint from economy_protocol_fee_sweeps order by source_kind`;
    assert.deepEqual(
      sweeps.map((s) => [s.source_kind, s.fee_atoms, s.mint]),
      [
        ["basket_clearing_fee", "700", asset.mint],
        ["basket_withdrawal_fee", "300", asset.mint],
      ],
    );

    const [epoch] = await sql<{ revenue: string }>`select revenue::text from economy_epochs where start_at=0`;
    assert.equal(epoch?.revenue, "1000");

    // Matches ECONOMY_POLICY.revenueBps (40% Bank / 5% Mayor / 25% Community / 30% House)
    const pools = Object.fromEntries(
      (await sql<{ pool: string; amount: string }>`select pool,amount::text from economy_pools`).map((p) => [p.pool, p.amount]),
    );
    assert.equal(pools.bank, "400");
    assert.equal(pools.mayor, "50");
    assert.equal(pools.community, "250");
    assert.equal(pools.house, "300");

    // Replay is idempotent and yields zero additional sweeps.
    const replaySweep = await tx((s) => sweepProtocolFeesToEpochs(s, asset, EPOCH + 2));
    assert.equal(replaySweep.swept, 0);

    // DB triggers enforce single-mint guard and append-only sweeps.
    await assert.rejects(
      sql`insert into economy_protocol_fee_sweeps(source_kind,source_id,network,mint,fee_atoms,epoch_start,swept_at) values ('basket_clearing_fee','spoof',${asset.network},${foreignMint},100,${EPOCH},10)`,
      /single mint/,
    );
    await assert.rejects(sql`delete from economy_protocol_fee_sweeps`, /append-only/);
  } finally {
    await db.close();
  }
});

test("rejects gc_balance and uncleared funds across economy purchases and withdrawals with UNCLEARED_FUNDS_RESTRICTED", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await sql`insert into economy_feature_catalog(feature_id,configuration_version,price,enabled) values ('apex','v1',500,true)`;

    // 1. User with no economy_accounts / only uncleared rewards cannot purchase features.
    await assert.rejects(
      tx((s) => reserveFeaturePurchase(s, "alice", { requestId: randomUUID(), featureId: "apex", configurationVersion: "v1" }, 1)),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );

    // 2. Explicitly attempting to pass gc_balance as fundingSource rejects immediately with UNCLEARED_FUNDS_RESTRICTED.
    await tx((s) => ingestVerifiedSettlement(s, adapters, proof(), 2));
    await assert.rejects(
      tx((s) => reserveFeaturePurchase(s, "alice", { requestId: randomUUID(), featureId: "apex", configurationVersion: "v1", fundingSource: "gc_balance" }, 3)),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );
    await assert.rejects(
      tx((s) => requestWithdrawal(s, "alice", { requestId: randomUUID(), amount: "1000", destination: "wallet-alice", fundingSource: "gc_balance" }, 4)),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );
    await assert.rejects(
      tx((s) => reserveBasketWithdrawal(s, "alice", { requestId: randomUUID(), network: "mainnet-beta", mint: "So11111111111111111111111111111111111111112", amount: "10000", destination: "11111111111111111111111111111112", fundingSource: "gc_balance" }, 5)),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );

    // 3. Uncleared reward balance (available > 0, eligible_winnings = 0) rejects with UNCLEARED_FUNDS_RESTRICTED.
    await sql`insert into economy_accounts(user_id,available,eligible_winnings,reserved) values ('reward-only',2000,0,0)`;
    await assert.rejects(
      tx((s) => reserveFeaturePurchase(s, "reward-only", { requestId: randomUUID(), featureId: "apex", configurationVersion: "v1" }, 6)),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );
  } finally {
    await db.close();
  }
});

test("readEconomyLiveState and collectUserRewardClaims expose live pools and collect claims without inflating eligible_winnings", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await tx((s) => ingestVerifiedSettlement(s, adapters, proof(), 10));
    await sql`insert into economy_epochs(start_at,end_at,revenue,bank_expenses,allocation) values (0,${EPOCH},1000,0,'{"bank":"400","mayor":"50","community":"250","house":"300"}'::jsonb)`;
    await sql`update economy_pools set amount=400 where pool='bank'`;
    await sql`insert into economy_reward_claims(id,epoch_start,card_id,user_id,pool,amount) values ('0:card-1',0,'card-1','alice','bank',125)`;

    const liveBefore = await readEconomyLiveState(sql, "alice", EPOCH + 100);
    assert.equal(liveBefore.eligibility.unlocked, true);
    assert.equal(liveBefore.eligibility.clearedMatchCount, 1);
    assert.equal(liveBefore.latestEpoch?.revenue, "1000");
    assert.equal(liveBefore.pools.find((p) => p.pool === "bank")?.amount, "400");
    assert.equal(liveBefore.unclaimedRewardTotal, "125");
    assert.equal(liveBefore.claimedRewardTotal, "0");

    const acctBefore = await readEconomyAccount(sql, "alice");
    const claimed = await tx((s) => collectUserRewardClaims(s, "alice", EPOCH + 200));
    assert.equal(claimed.claimedCount, 1);
    assert.equal(claimed.totalClaimed, "125");

    const acctAfter = await readEconomyAccount(sql, "alice");
    assert.equal(BigInt(acctAfter.available) - BigInt(acctBefore.available), 125n);
    assert.equal(acctAfter.eligibleWinnings, acctBefore.eligibleWinnings);

    const liveAfter = await readEconomyLiveState(sql, "alice", EPOCH + 300);
    assert.equal(liveAfter.unclaimedRewardTotal, "0");
    assert.equal(liveAfter.claimedRewardTotal, "125");

    const replay = await tx((s) => collectUserRewardClaims(s, "alice", EPOCH + 400));
    assert.equal(replay.claimedCount, 0);
  } finally {
    await db.close();
  }
});

test("Central Bank match_surplus_inflow routes 70% to Bank Pool after deducting bank-topup expenses and distributes to Rights holders", async () => {
  const { db, sql, transaction: tx, adapters } = await setup();
  try {
    await sql`insert into central_bank_vault(id,mint,initial_reserve_atoms,available_reserve_atoms,total_topups_atoms,total_surplus_absorbed_atoms,max_match_topup_bps,updated_at) values (1,${asset.mint},300000000,300000800,200,1000,5000,1)`;
    await sql`insert into economy_bank_expenses(id,amount,approved_at) values ('bank-topup:m1',200,${EPOCH + 10})`;
    await sql`insert into central_bank_drip_ledger(match_id,epoch_id,entry_type,amount_atoms,status,idempotency_key,created_at) values (null,${EPOCH},'match_surplus_inflow',1000,'queued','bank:match_surplus:msur',${EPOCH + 15})`;

    const cards: Card[] = [
      { id: "apex:1", kind: "apex", serial: 1, owner: "alice", tier: null, revision: 0, positionId: "pos-a", retired: false },
      { id: "executive:1", kind: "executive", serial: 1, owner: "bob", tier: null, revision: 0, positionId: "pos-e", retired: false },
      { id: "department:1", kind: "department", serial: 1, owner: "carol", tier: null, revision: 0, positionId: "pos-d", retired: false },
    ];
    await tx((s) =>
      snapshotRewardEntitlements(
        s,
        { cards },
        { epochStart: EPOCH, configurationVersion: "v1", stakes: [{ cardId: "apex:1" }, { cardId: "executive:1" }, { cardId: "department:1" }] },
        EPOCH - 1,
      ),
    );

    const openPnl = await readEconomyLiveState(sql, "alice", EPOCH + 100);
    assert.equal(openPnl.centralBank.provisioned, true);
    assert.equal(openPnl.centralBank.totalSurplusAbsorbedAtoms, "1000");
    assert.equal(openPnl.currentEpochPnl.revenueAtoms, "1000");
    assert.equal(openPnl.currentEpochPnl.bankExpensesAtoms, "200");

    const res = await runEconomyAutomation(sql, adapters, EPOCH * 2 + 10);
    assert.equal(res.epochs, 1);

    const [epoch] = await sql<{ revenue: string; bank_expenses: string; allocation: Record<string, string> }>`select revenue::text, bank_expenses::text, allocation from economy_epochs where start_at=${EPOCH}`;
    assert.equal(epoch?.revenue, "1000");
    assert.equal(epoch?.bank_expenses, "200");
    // 70% of 1000 = 700 gross bank - 200 expense = 500 net bank; 10% each to mayor/community/house
    assert.equal(epoch?.allocation.bank, "500");
    assert.equal(epoch?.allocation.mayor, "100");
    assert.equal(epoch?.allocation.community, "100");
    assert.equal(epoch?.allocation.house, "100");

    // 500 net bank distributes across apex (40% = 200), executive (30% = 150), department (30% = 150)
    assert.equal((await readEconomyAccount(sql, "alice")).available, "200");
    assert.equal((await readEconomyAccount(sql, "bob")).available, "150");
    assert.equal((await readEconomyAccount(sql, "carol")).available, "150");
  } finally {
    await db.close();
  }
});

test("readEconomyLiveState exposes Bank Rights portfolio and Mayor seat, and collectUserRewardClaims filters by cardPrefix", async () => {
  const { db, sql, transaction: tx } = await setup();
  try {
    await sql`insert into economy_epochs(start_at,end_at,revenue,bank_expenses,allocation) values (0,${EPOCH},1000,200,'{"bank":"500","mayor":"100","community":"100","house":"100"}'::jsonb)`;
    await sql`update economy_pools set amount=500 where pool='bank'`;
    await sql`update economy_pools set amount=100 where pool='mayor'`;
    await sql`insert into economy_bank_expenses(id,amount,approved_at) values ('bank-topup:live',100,${EPOCH + 10})`;
    await sql`insert into central_bank_vault(id,mint,initial_reserve_atoms,available_reserve_atoms,total_topups_atoms,total_surplus_absorbed_atoms,max_match_topup_bps,updated_at) values (1,${asset.mint},300000000,299999900,100,1000,5000,1)`;
    await sql`insert into central_bank_drip_ledger(match_id,epoch_id,entry_type,amount_atoms,status,idempotency_key,created_at) values (null,${EPOCH},'match_surplus_inflow',1000,'queued','bank:match_surplus:live',${EPOCH + 15})`;

    const cards: Card[] = [
      { id: "apex:1", kind: "apex", serial: 1, owner: "alice", tier: null, revision: 0, positionId: "pos-a", retired: false },
      { id: "executive:1", kind: "executive", serial: 1, owner: "bob", tier: null, revision: 0, positionId: "pos-e", retired: false },
      { id: "department:1", kind: "department", serial: 1, owner: "carol", tier: null, revision: 0, positionId: "pos-d", retired: false },
      { id: "mayor:1", kind: "mayor", serial: 1, owner: "alice", tier: null, revision: 0, positionId: "pos-m", retired: false },
    ];
    await tx((s) =>
      snapshotRewardEntitlements(
        s,
        { cards },
        { epochStart: EPOCH, configurationVersion: "v1", stakes: [{ cardId: "apex:1" }, { cardId: "executive:1" }, { cardId: "department:1" }, { cardId: "mayor:1" }] },
        EPOCH - 1,
      ),
    );
    await sql`insert into economy_reward_claims(id,epoch_start,card_id,user_id,pool,amount) values ('claim:apex:1',0,'apex:1','alice','bank',200),('claim:mayor:1',0,'mayor:1','alice','mayor',100),('claim:exec:1',0,'executive:1','bob','bank',150)`;

    const live = await readEconomyLiveState(sql, "alice", EPOCH + 100);
    assert.deepEqual(live.rightsPortfolio.activeCounts, { apex: 1, executive: 1, department: 1, mayor: 1 });
    assert.deepEqual(live.rightsPortfolio.ownedCounts, { apex: 1, executive: 0, department: 0, mayor: 1 });
    // Current epoch revenue = 1000 -> 70% Bank = 700 minus 100 expense = 600 net Bank P&L
    assert.equal(live.rightsPortfolio.currentEpochNetBankPnlAtoms, "600");
    assert.equal(live.mayorSeat.poolBalanceAtoms, "100");
    assert.equal(live.mayorSeat.projectedEpochInflowAtoms, "100");
    assert.equal(live.mayorSeat.holders.length, 1);
    assert.equal(live.mayorSeat.holders[0]?.cardId, "mayor:1");
    assert.equal(live.mayorSeat.holders[0]?.isCurrentUser, true);

    const apexClaimed = await tx((s) => collectUserRewardClaims(s, "alice", EPOCH + 120, undefined, "apex"));
    assert.equal(apexClaimed.claimedCount, 1);
    assert.equal(apexClaimed.totalClaimed, "200");
    assert.deepEqual(apexClaimed.claimIds, ["claim:apex:1"]);

    const remaining = await sql<{ id: string }>`select id from economy_reward_claims where user_id='alice' and collected_at is null`;
    assert.deepEqual(remaining.map((r) => r.id), ["claim:mayor:1"]);

    const mayorClaimed = await tx((s) => collectUserRewardClaims(s, "alice", EPOCH + 125, undefined, "mayor"));
    assert.equal(mayorClaimed.claimedCount, 1);
    assert.equal(mayorClaimed.totalClaimed, "100");
  } finally {
    await db.close();
  }
});
