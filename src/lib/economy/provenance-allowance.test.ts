import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test, { after, before } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { pendingMigrations } from "../../../scripts/migration-plan.mjs";
import {
  ProvenanceAllowanceError,
  creditClearedInflow,
  consumeClearedEconomySpend,
  getUsableClearedAllowance,
  recordHeliusOutboundExit,
} from "./provenance-allowance.server.ts";

const NOW = 1_865_000_000_000;
const MINT = "So11111111111111111111111111111111111111112";
const OTHER_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const PUBKEY = "11111111111111111111111111111111";
type Database = Pick<Sql, "query">;
const db = new PGlite();
const queries: string[] = [];
function sqlFor(conn: { query: PGlite["query"] }): Database {
  return {
    query: async <T>(query: string, params: unknown[] = []) => {
      queries.push(query);
      return (await conn.query<T>(query, params)).rows;
    },
  };
}
const sql = sqlFor(db);
const tx = <T>(work: (s: Database) => Promise<T>) => db.transaction((conn) => work(sqlFor(conn)));
const credit = (userId: string, amountAtoms: bigint | string = 100n, mint = MINT, embeddedPubkey = PUBKEY) =>
  tx((s) => creditClearedInflow(s, { userId, embeddedPubkey, mint, amountAtoms, now: NOW }));
const spend = (userId: string, amountAtoms: bigint) =>
  tx((s) => consumeClearedEconomySpend(s, { userId, mint: MINT, amountAtoms, now: NOW + 1 }));
const exitInput = (txSignature: string, amountAtoms = 20n, embeddedPubkey = PUBKEY) =>
  ({ txSignature, embeddedPubkey, mint: MINT, amountAtoms, processedAt: NOW + 2 });
const errorCode = (code: ProvenanceAllowanceError["code"]) => (error: unknown) =>
  error instanceof ProvenanceAllowanceError && error.code === code;

before(async () => {
  const entries = await readdir(new URL("../../../migrations", import.meta.url));
  for (const { name } of pendingMigrations(entries, [])) {
    await db.exec(await readFile(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  }
});
after(async () => { await db.close(); });

test("allowance preserves exact bigint math, cumulative inflows and monotonic timestamps", async () => {
  const huge = 9_007_199_254_740_993n;
  await credit("math", huge.toString());
  const result = await tx((s) => creditClearedInflow(s, {
    userId: "math", embeddedPubkey: PUBKEY, mint: MINT, amountAtoms: 7n, now: NOW - 1,
  }));
  assert.deepEqual(result, {
    userId: "math", embeddedPubkey: PUBKEY, mint: MINT,
    totalClearedInAtoms: huge + 7n, totalSpentInEconomyAtoms: 0n,
    totalExitedExternalAtoms: 0n, usableAllowanceAtoms: huge + 7n, updatedAt: NOW,
  });
  assert.equal((await spend("math", 7n)).usableAllowanceAtoms, huge);
});

test("missing allowance fails with a typed error for reads and spends", async () => {
  await assert.rejects(getUsableClearedAllowance(sql, "missing", MINT), errorCode("ALLOWANCE_RECORD_NOT_FOUND"));
  await assert.rejects(spend("missing", 1n), errorCode("ALLOWANCE_RECORD_NOT_FOUND"));
});

test("invalid amounts, identifiers, decoded addresses and timestamps fail before SQL", async () => {
  const valid = { userId: "invalid", embeddedPubkey: PUBKEY, mint: MINT, amountAtoms: 1n as bigint | string, now: NOW };
  const start = queries.length;
  for (const amountAtoms of [0n, -1n, "0", "-1", "1.5", "1e3", "", " 1", 10n ** 78n, 1 as unknown as bigint]) {
    await assert.rejects(creditClearedInflow(sql, { ...valid, amountAtoms }), errorCode("INVALID_ALLOWANCE_INPUT"));
    await assert.rejects(consumeClearedEconomySpend(sql, { ...valid, amountAtoms }), errorCode("INVALID_ALLOWANCE_INPUT"));
    await assert.rejects(recordHeliusOutboundExit(sql, { ...exitInput("invalid"), amountAtoms }), errorCode("INVALID_ALLOWANCE_INPUT"));
  }
  for (const overrides of [
    { userId: " " }, { userId: "bad\0id" }, { embeddedPubkey: "1".repeat(33) },
    { mint: "0".repeat(32) }, { now: 0 }, { now: 1.5 }, { now: NaN }, { now: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    await assert.rejects(creditClearedInflow(sql, { ...valid, ...overrides }), errorCode("INVALID_ALLOWANCE_INPUT"));
  }
  for (const overrides of [{ txSignature: " " }, { embeddedPubkey: "bad" }, { mint: "bad" }, { processedAt: -1 }]) {
    await assert.rejects(recordHeliusOutboundExit(sql, { ...exitInput("invalid"), ...overrides }), errorCode("INVALID_ALLOWANCE_INPUT"));
  }
  await assert.rejects(getUsableClearedAllowance(sql, " ", MINT), errorCode("INVALID_ALLOWANCE_INPUT"));
  await assert.rejects(getUsableClearedAllowance(sql, "invalid", "bad"), errorCode("INVALID_ALLOWANCE_INPUT"));
  assert.equal(queries.length, start);
});

test("inflow cannot reassign an existing allowance's embedded wallet", async () => {
  const before = await credit("identity");
  await assert.rejects(credit("identity", 1n, MINT, OTHER_MINT), errorCode("INVALID_ALLOWANCE_INPUT"));
  assert.deepEqual(await getUsableClearedAllowance(sql, "identity", MINT), before);
});

test("spends lock the user/mint, reject overdrafts and allow the exact remaining amount", async () => {
  await credit("spend");
  const before = await getUsableClearedAllowance(sql, "spend", MINT);
  await assert.rejects(spend("spend", 101n), errorCode("INSUFFICIENT_CLEARED_ALLOWANCE"));
  assert.deepEqual(await getUsableClearedAllowance(sql, "spend", MINT), before);
  const start = queries.length;
  const spent = await spend("spend", 100n);
  assert.match(queries[start]!, /WHERE user_id = \$1 AND mint = \$2 FOR UPDATE/);
  assert.equal(spent.totalSpentInEconomyAtoms, 100n);
  assert.equal(spent.usableAllowanceAtoms, 0n);
  await assert.rejects(spend("spend", 1n), errorCode("INSUFFICIENT_CLEARED_ALLOWANCE"));
});

test("a failed caller transaction rolls back both inflow and successful spend", async () => {
  await credit("rollback");
  const before = await getUsableClearedAllowance(sql, "rollback", MINT);
  await assert.rejects(tx(async (s) => {
    await creditClearedInflow(s, { userId: "rollback", mint: MINT, embeddedPubkey: PUBKEY, amountAtoms: 50n, now: NOW });
    await consumeClearedEconomySpend(s, { userId: "rollback", mint: MINT, amountAtoms: 20n, now: NOW + 1 });
    throw new Error("purchase failed");
  }), /purchase failed/);
  assert.deepEqual(await getUsableClearedAllowance(sql, "rollback", MINT), before);
});

test("competing transaction spends cannot overspend", async () => {
  await credit("competing");
  const outcomes = await Promise.allSettled([spend("competing", 70n), spend("competing", 70n)]);
  assert.equal(outcomes.filter((r) => r.status === "fulfilled").length, 1);
  const rejected = outcomes.find((r) => r.status === "rejected");
  assert.ok(rejected?.status === "rejected" && errorCode("INSUFFICIENT_CLEARED_ALLOWANCE")(rejected.reason));
  assert.equal((await getUsableClearedAllowance(sql, "competing", MINT)).usableAllowanceAtoms, 30n);
});

test("Helius exits deduct matching wallet/mint rows once and clamp usable allowance to zero", async () => {
  // A separate valid public key isolates this event from the other fixtures.
  const pubkey = OTHER_MINT;
  await credit("exit-a", 100n, MINT, pubkey);
  await credit("exit-b", 50n, MINT, pubkey);
  await credit("exit-other-mint", 100n, OTHER_MINT, pubkey);
  await credit("exit-other-wallet", 100n);
  await spend("exit-a", 30n);
  const event = exitInput("exit-once", 80n, pubkey);
  const start = queries.length;
  assert.deepEqual(await tx((s) => recordHeliusOutboundExit(s, event)), { recorded: true });
  assert.ok(queries.slice(start).some((q) => /embedded_pubkey = \$1 AND mint = \$2 ORDER BY user_id COLLATE "C" FOR UPDATE/.test(q)));
  const a = await getUsableClearedAllowance(sql, "exit-a", MINT);
  assert.equal(a.totalExitedExternalAtoms, 80n);
  assert.equal(a.totalSpentInEconomyAtoms, 30n);
  assert.equal(a.usableAllowanceAtoms, 0n);
  assert.equal((await getUsableClearedAllowance(sql, "exit-b", MINT)).usableAllowanceAtoms, 0n);
  assert.equal((await getUsableClearedAllowance(sql, "exit-other-mint", OTHER_MINT)).usableAllowanceAtoms, 100n);
  assert.equal((await getUsableClearedAllowance(sql, "exit-other-wallet", MINT)).usableAllowanceAtoms, 100n);
  assert.deepEqual(await tx((s) => recordHeliusOutboundExit(s, { ...event, amountAtoms: 90n })), { recorded: false });
  assert.deepEqual(await getUsableClearedAllowance(sql, "exit-a", MINT), a);
  assert.equal((await sql.query("SELECT * FROM helius_outbound_events WHERE tx_signature = 'exit-once'")).length, 1);
  await assert.rejects(spend("exit-a", 1n), errorCode("INSUFFICIENT_CLEARED_ALLOWANCE"));
  const toppedUp = await credit("exit-a", 20n, MINT, pubkey);
  assert.equal(toppedUp.usableAllowanceAtoms, 10n);
  assert.equal(toppedUp.updatedAt, NOW + 2);
});

test("Helius transaction rollback removes the event and deduction, allowing a safe retry", async () => {
  await credit("exit-rollback", 100n, OTHER_MINT);
  const event = { ...exitInput("exit-rollback"), mint: OTHER_MINT, processedAt: NOW - 1 };
  const before = await getUsableClearedAllowance(sql, "exit-rollback", OTHER_MINT);
  await assert.rejects(tx(async (s) => {
    await recordHeliusOutboundExit(s, event);
    throw new Error("abort webhook");
  }), /abort webhook/);
  assert.deepEqual(await getUsableClearedAllowance(sql, "exit-rollback", OTHER_MINT), before);
  assert.equal((await sql.query("SELECT * FROM helius_outbound_events WHERE tx_signature = 'exit-rollback'")).length, 0);
  assert.deepEqual(await tx((s) => recordHeliusOutboundExit(s, event)), { recorded: true });
  const after = await getUsableClearedAllowance(sql, "exit-rollback", OTHER_MINT);
  assert.equal(after.usableAllowanceAtoms, 80n);
  assert.equal(after.updatedAt, NOW);
});

test("unmatched Helius events remain recorded and replay-idempotent", async () => {
  const event = { ...exitInput("unmatched", 1n, MINT), mint: OTHER_MINT };
  assert.deepEqual(await tx((s) => recordHeliusOutboundExit(s, event)), { recorded: true });
  assert.deepEqual(await tx((s) => recordHeliusOutboundExit(s, event)), { recorded: false });
  assert.equal((await sql.query("SELECT * FROM cleared_provenance_allowance WHERE embedded_pubkey = $1", [MINT])).length, 0);
});

test("0035 protects allowance identity, counters, timestamps and deletion", async () => {
  await credit("guard");
  await spend("guard", 1n);
  await sql.query("UPDATE cleared_provenance_allowance SET total_exited_external_atoms = 1 WHERE user_id = 'guard'");
  for (const assignment of [
    "user_id = 'changed'", `embedded_pubkey = '${OTHER_MINT}'`, `mint = '${OTHER_MINT}'`,
    "total_cleared_in_atoms = 99", "total_spent_in_economy_atoms = 0", "total_exited_external_atoms = 0",
    `updated_at = ${NOW - 1}`,
  ]) {
    await assert.rejects(sql.query(`UPDATE cleared_provenance_allowance SET ${assignment} WHERE user_id = 'guard'`), /immutable|monotonically/);
  }
  await assert.rejects(sql.query("DELETE FROM cleared_provenance_allowance WHERE user_id = 'guard'"), /cannot be deleted/);
});

test("0035 Helius events and onchain economy receipts are strictly append-only", async () => {
  await tx((s) => recordHeliusOutboundExit(s, exitInput("immutable-event", 1n, MINT)));
  await sql.query(`INSERT INTO onchain_economy_receipts
    (action_type, user_id, mint, amount_atoms, tx_signature, slot, created_at)
    VALUES ('epoch_claim', 'receipt-user', $1, 1, 'immutable-receipt', 1, $2)`, [MINT, NOW]);
  for (const [table, signature] of [["helius_outbound_events", "immutable-event"], ["onchain_economy_receipts", "immutable-receipt"]]) {
    await assert.rejects(sql.query(`UPDATE ${table} SET amount_atoms = 2 WHERE tx_signature = $1`, [signature]), /strictly append-only/);
    await assert.rejects(sql.query(`DELETE FROM ${table} WHERE tx_signature = $1`, [signature]), /strictly append-only/);
  }
});

async function mortgage(collateral: string) {
  const [row] = await sql.query<{ mortgage_id: string }>(`INSERT INTO model_b_mortgages
    (user_id, banker_tier_at_open, collateral_type, collateral_asset_id, principal_atoms,
     fee_bps_per_epoch, grace_epochs, foreclosure_discount_bps, due_epoch_id, created_at)
    VALUES ('borrower', 1, 'bank_right_apex', $1, 100, 150, 1, 1200, 1, $2) RETURNING mortgage_id`, [collateral, NOW]);
  return row!.mortgage_id;
}

test("0035 mortgage collateral uniqueness, immutable terms and fee guards", async () => {
  const id = await mortgage("collateral-guards");
  await assert.rejects(mortgage("collateral-guards"), /unique constraint/);
  for (const assignment of ["collateral_asset_id = 'other'", "collateral_type = 'get_out_of_jail_free'", "principal_atoms = 101"]) {
    await assert.rejects(sql.query(`UPDATE model_b_mortgages SET ${assignment} WHERE mortgage_id = $1`, [id]), /origination fields are immutable/);
  }
  await sql.query("UPDATE model_b_mortgages SET accrued_fee_atoms = 5 WHERE mortgage_id = $1", [id]);
  await assert.rejects(sql.query("UPDATE model_b_mortgages SET accrued_fee_atoms = 4 WHERE mortgage_id = $1", [id]), /cannot decrease/);
  await assert.rejects(sql.query("DELETE FROM model_b_mortgages WHERE mortgage_id = $1", [id]), /cannot be deleted/);
});

test("0035 mortgage state transitions and both terminal states are protected", async () => {
  const id = await mortgage("foreclosure-guards");
  await assert.rejects(sql.query("UPDATE model_b_mortgages SET status = 'foreclosed' WHERE mortgage_id = $1", [id]), /must transition through/);
  await sql.query("UPDATE model_b_mortgages SET status = 'foreclosure_listed' WHERE mortgage_id = $1", [id]);
  await assert.rejects(mortgage("foreclosure-guards"), /unique constraint/);
  await assert.rejects(sql.query("UPDATE model_b_mortgages SET status = 'active' WHERE mortgage_id = $1", [id]), /cannot revert/);
  await sql.query("UPDATE model_b_mortgages SET status = 'foreclosed' WHERE mortgage_id = $1", [id]);
  await assert.rejects(sql.query("UPDATE model_b_mortgages SET accrued_fee_atoms = 1 WHERE mortgage_id = $1", [id]), /terminal status foreclosed/);
  const repaid = await mortgage("foreclosure-guards");
  await sql.query("UPDATE model_b_mortgages SET status = 'repaid' WHERE mortgage_id = $1", [repaid]);
  await assert.rejects(sql.query("UPDATE model_b_mortgages SET status = 'active' WHERE mortgage_id = $1", [repaid]), /terminal status repaid/);
});

test("0035 direct payout immutable fields, forward transitions and terminal states", async () => {
  await sql.query(`INSERT INTO rooms(id, creator_id, status, expiry_at, player_limit, stake_tier)
    VALUES ('allowance-room', 'payout-user', 'open', $1, 2, 'street')`, [new Date(NOW).toISOString()]);
  await sql.query(`INSERT INTO matches(id, room_id, state, status, seq)
    VALUES ('allowance-match', 'allowance-room', '{}'::jsonb, 'live', 0)`);
  for (const key of ["confirmed", "failed"]) {
    await sql.query(`INSERT INTO direct_payout_outbox
      (match_id, user_id, destination_embedded_pubkey, mint, gross_atoms, net_payout_atoms, idempotency_key, created_at)
      VALUES ('allowance-match', 'payout-user', $1, $2, 100, 100, $3, $4)`, [PUBKEY, MINT, key, NOW]);
  }
  await assert.rejects(sql.query("UPDATE direct_payout_outbox SET user_id = 'other' WHERE idempotency_key = 'confirmed'"), /origination fields are immutable/);
  await sql.query("UPDATE direct_payout_outbox SET status = 'broadcasting', tx_signature = 'payout-signature' WHERE idempotency_key = 'confirmed'");
  await assert.rejects(sql.query("UPDATE direct_payout_outbox SET status = 'queued' WHERE idempotency_key = 'confirmed'"), /cannot regress/);
  await assert.rejects(sql.query("UPDATE direct_payout_outbox SET tx_signature = 'other' WHERE idempotency_key = 'confirmed'"), /settlement fields cannot be modified/);
  await assert.rejects(sql.query("UPDATE direct_payout_outbox SET status = 'confirmed' WHERE idempotency_key = 'confirmed'"), /check constraint/);
  await sql.query("UPDATE direct_payout_outbox SET status = 'confirmed', slot = 1, confirmed_at = $1 WHERE idempotency_key = 'confirmed'", [NOW + 1]);
  await sql.query("UPDATE direct_payout_outbox SET status = 'failed' WHERE idempotency_key = 'failed'");
  for (const key of ["confirmed", "failed"]) {
    await assert.rejects(sql.query("UPDATE direct_payout_outbox SET status = 'queued' WHERE idempotency_key = $1", [key]), /terminal status/);
    await assert.rejects(sql.query("DELETE FROM direct_payout_outbox WHERE idempotency_key = $1", [key]), /append-only/);
  }
});
