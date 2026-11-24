import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import {
  GamePointLedgerError,
  appendGamePointEntry,
  auditGamePointAccount,
  listGamePointEntries,
  readGamePointBalance,
} from "./game-point-ledger.server.ts";

function sqlFor(db: { query: PGlite["query"] }): Pick<Sql, "query"> {
  return { query: async <T>(text: string, params: unknown[] = []) => (await db.query<T>(text, params)).rows };
}

async function migration(name: string): Promise<string> {
  return readFile(new URL(`../../../migrations/${name}`, import.meta.url), "utf8");
}

/** Apply the real migrations so triggers, checks and the append function are
 * the ones production runs. `seed` runs after 0002 and before 0023, which is how
 * the legacy backfill is exercised. */
async function fixture(seed?: (db: PGlite) => Promise<void>) {
  const db = new PGlite();
  await db.exec(await migration("0002_rave.sql"));
  if (seed) await seed(db);
  const ledgerMigration = await migration("0023_game_point_ledger.sql");
  await db.exec(ledgerMigration);
  const sql = sqlFor(db);
  return { db, sql, ledgerMigration };
}

async function wallet(db: PGlite, id: string, gc = 0) {
  await db.query("insert into wallets(user_id,display_name,gc_balance) values($1,$1,$2)", [id, gc]);
}

function entry(overrides: Partial<{
  accountId: string;
  delta: number;
  kind: "credit" | "debit" | "adjustment";
  description: string;
  source: string;
  idempotencyKey: string;
  roomId: string | null;
  matchId: string | null;
  metadata: Record<string, unknown>;
}> = {}) {
  return {
    accountId: "alice",
    kind: "credit" as const,
    delta: 100,
    description: "Match winnings",
    source: "test",
    idempotencyKey: "test:op:1",
    roomId: "ROOM1",
    matchId: "MATCH1",
    metadata: { rank: 1 },
    ...overrides,
  };
}

test("opening balance and every change are recorded with description, time and origin", async () => {
  const f = await fixture();
  try {
    await wallet(f.db, "alice");
    const opening = await listGamePointEntries(f.sql, "alice");
    assert.equal(opening.length, 0); // new wallets start at zero

    const credit = await appendGamePointEntry(f.sql, entry({ delta: 500, description: "Starting grant", idempotencyKey: "start" }));
    const debit = await appendGamePointEntry(f.sql, entry({ kind: "debit", delta: -120, description: "Room entry", idempotencyKey: "join", metadata: { room: "ROOM1" } }));
    const adjustment = await appendGamePointEntry(f.sql, entry({ kind: "adjustment", delta: 20, description: "Support correction", idempotencyKey: "fix" }));

    assert.deepEqual(
      [credit.seq, debit.seq, adjustment.seq],
      [1, 2, 3],
    );
    assert.equal(credit.balanceBefore, 0);
    assert.equal(credit.balanceAfter, 500);
    assert.equal(debit.balanceBefore, 500);
    assert.equal(debit.balanceAfter, 380);
    assert.equal(debit.amount, 120);
    assert.equal(debit.delta, -120);
    assert.equal(debit.description, "Room entry");
    assert.equal(debit.roomId, "ROOM1");
    assert.equal(credit.matchId, "MATCH1");
    assert.match(credit.createdAt, /^\d{4}-\d{2}-\d{2}T/);

    const balance = await readGamePointBalance(f.sql, "alice");
    assert.equal(balance.balance, 400);
    assert.equal(balance.projectedBalance, 400);
    assert.equal(balance.reconciled, true);
    assert.deepEqual(await auditGamePointAccount(f.sql, "alice"), {
      accountId: "alice",
      balance: 400,
      ledgerSum: 400,
      entryCount: 3,
      consistent: true,
      projected: true,
    });

    const history = await listGamePointEntries(f.sql, "alice", { limit: 2 });
    assert.deepEqual(history.map((e) => e.seq), [3, 2]);
    const older = await listGamePointEntries(f.sql, "alice", { limit: 2, beforeId: history[1]!.id });
    assert.deepEqual(older.map((e) => e.seq), [1]);
  } finally {
    await f.db.close();
  }
});

test("a replayed operation is applied once, but a conflicting replay is rejected", async () => {
  const f = await fixture();
  try {
    await wallet(f.db, "alice", 100);
    const first = await appendGamePointEntry(f.sql, entry({ delta: 75, idempotencyKey: "settle:1" }));
    const replay = await appendGamePointEntry(f.sql, entry({ delta: 75, idempotencyKey: "settle:1" }));

    assert.equal(replay.id, first.id);
    assert.equal((await readGamePointBalance(f.sql, "alice")).balance, 175);
    for (const changed of [{ roomId: "OTHER" }, { description: "Different reason" }, { metadata: { rank: 2 } }]) {
      await assert.rejects(appendGamePointEntry(f.sql, entry({ delta: 75, idempotencyKey: "settle:1", ...changed })),
        /Duplicate game point transaction/);
    }
    assert.equal((await listGamePointEntries(f.sql, "alice")).length, 2); // opening + one credit

    await assert.rejects(
      appendGamePointEntry(f.sql, entry({ delta: 25, idempotencyKey: "settle:1" })),
      /Duplicate game point transaction/,
    );
    await assert.rejects(
      appendGamePointEntry(f.sql, entry({ kind: "debit", delta: -75, idempotencyKey: "settle:1" })),
      /Duplicate game point transaction/,
    );
    assert.equal((await readGamePointBalance(f.sql, "alice")).balance, 175);
  } finally {
    await f.db.close();
  }
});

test("concurrent appends cannot lose an update or reuse a sequence", async () => {
  const f = await fixture();
  try {
    await wallet(f.db, "alice", 50);
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        appendGamePointEntry(f.sql, entry({ delta: 4, description: `Concurrent credit ${i}`, idempotencyKey: `concurrent:${i}` })),
      ),
    );
    assert.equal(new Set(results.map((r) => r.id)).size, 25);
    const seqs = results.map((r) => r.seq).sort((a, b) => a - b);
    assert.deepEqual(seqs, Array.from({ length: 25 }, (_, i) => i + 2)); // opening is seq 1

    const balance = await readGamePointBalance(f.sql, "alice");
    assert.equal(balance.balance, 150);
    const audit = await auditGamePointAccount(f.sql, "alice");
    assert.equal(audit.consistent, true);
    assert.equal(audit.projected, true);
    assert.equal(audit.entryCount, 26);
  } finally {
    await f.db.close();
  }
});

test("debits cannot overdraw and the failed change writes nothing", async () => {
  const f = await fixture();
  try {
    await wallet(f.db, "alice", 90);
    const before = await listGamePointEntries(f.sql, "alice");
    await assert.rejects(
      appendGamePointEntry(f.sql, entry({ kind: "debit", delta: -91, description: "Too much", idempotencyKey: "overdraft" })),
      (error: unknown) => error instanceof GamePointLedgerError && error.code === "insufficient",
    );
    assert.equal((await readGamePointBalance(f.sql, "alice")).balance, 90);
    assert.equal((await listGamePointEntries(f.sql, "alice")).length, before.length);
  } finally {
    await f.db.close();
  }
});

test("wallet points cannot move outside the ledger and history cannot be rewritten", async () => {
  const f = await fixture();
  try {
    await wallet(f.db, "alice", 10);
    await assert.rejects(
      f.db.query("update wallets set gc_balance = 999 where user_id = 'alice'"),
      /maintained by the ledger/,
    );
    await assert.rejects(
      f.db.query("update wallets set gc_balance = gc_balance + 10 where user_id = 'alice'"),
      /maintained by the ledger/,
    );
    await assert.rejects(
      f.db.query("update game_point_balances set balance = 999 where account_id = 'alice'"),
      /maintained by the ledger/,
    );
    const [row] = (await f.db.query<{ id: string }>("select id from game_point_entries limit 1")).rows;
    await assert.rejects(
      f.db.query("update game_point_entries set description = 'tampered' where id = $1", [row!.id]),
      /append-only/,
    );
    await assert.rejects(
      f.db.query("delete from game_point_entries where id = $1", [row!.id]),
      /append-only/,
    );
    // Non-point wallet updates still work.
    await f.db.query("update wallets set display_name = 'Alice' where user_id = 'alice'");
  } finally {
    await f.db.close();
  }
});

test("unknown accounts and malformed operations are rejected before writing", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      appendGamePointEntry(f.sql, entry({ accountId: "ghost" })),
      (error: unknown) => error instanceof GamePointLedgerError && error.code === "unknown-account",
    );
    for (const bad of [
      entry({ delta: 0 }),
      entry({ delta: -5, kind: "credit" }),
      entry({ delta: 5, kind: "debit" }),
      entry({ description: "   " }),
      entry({ delta: 1.5 }),
      entry({ idempotencyKey: " " }),
      entry({ delta: 2_147_483_648 }),
    ]) {
      await assert.rejects(
        appendGamePointEntry(f.sql, bad),
        (error: unknown) => error instanceof GamePointLedgerError && error.code === "invalid",
      );
    }
  } finally {
    await f.db.close();
  }
});

test("append restores write guards within an outer transaction and rollback removes all effects", async () => {
  const f = await fixture();
  try {
    await wallet(f.db, "alice", 10);
    await f.db.transaction(async (tx) => {
      await appendGamePointEntry(sqlFor(tx), entry());
      await tx.query("SAVEPOINT guard_check");
      await assert.rejects(tx.query("update wallets set gc_balance=999 where user_id='alice'"), /maintained by the ledger/);
      await tx.query("ROLLBACK TO SAVEPOINT guard_check");
      assert.equal((await readGamePointBalance(sqlFor(tx), "alice")).balance, 110);
    });
    await assert.rejects(f.db.transaction(async (tx) => {
      await appendGamePointEntry(sqlFor(tx), entry({ idempotencyKey: "rolled-back" }));
      throw new Error("rollback operation");
    }), /rollback operation/);
    assert.equal((await readGamePointBalance(f.sql, "alice")).balance, 110);
    assert.equal((await listGamePointEntries(f.sql, "alice")).length, 2);
    await assert.rejects(f.db.query("insert into game_point_entries select 999, account_id, 3, kind, amount, delta, balance_before, balance_after, description, source, 'forged', room_id, match_id, event_id, metadata, created_at from game_point_entries limit 1"), /maintained by the ledger/);
    await assert.rejects(f.db.query("truncate game_point_entries"), /append-only/);
  } finally { await f.db.close(); }
});

test("legacy missing openings and discontinuities get explicit adjustments with a continuous audit trail", async () => {
  const f = await fixture(async (db) => {
    await wallet(db, "legacy", 70);
    await db.exec(`insert into tx_log(user_id,tx_type,amount,before_balance,after_balance,created_at) values
      ('legacy','lock',20,100,80,'2026-01-01'),
      ('legacy','void',0,80,80,'2026-01-02'),
      ('legacy','lock',30,90,60,'2026-01-03')`);
  });
  try {
    const history = (await listGamePointEntries(f.sql, "legacy")).reverse();
    assert.deepEqual(history.map((e) => e.delta), [100, -20, 10, -30, 10]);
    let balance = 0;
    for (const [index, e] of history.entries()) {
      assert.equal(e.seq, index + 1);
      assert.equal(e.balanceBefore, balance);
      balance += e.delta;
      assert.equal(e.balanceAfter, balance);
    }
    assert.equal(balance, 70);
    assert.equal((await auditGamePointAccount(f.sql, "legacy")).consistent, true);
    await f.db.exec(f.ledgerMigration);
    assert.equal((await listGamePointEntries(f.sql, "legacy")).length, 5);
  } finally { await f.db.close(); }
});

test("migration imports legacy tx_log, reconciles drift and is repeatable", async () => {
  const f = await fixture(async (db) => {
    await db.query("insert into wallets(user_id,gc_balance) values('legacy',100)");
    await db.query(
      `insert into tx_log(user_id,tx_type,amount,before_balance,after_balance,room_id,created_at)
       values ('legacy','init',50,0,50, null, '2026-01-01T00:00:00Z'),
              ('legacy','payout',30,50,80,'ROOM1','2026-01-02T00:00:00Z')`,
    );
  });
  try {
    const history = await listGamePointEntries(f.sql, "legacy");
    assert.deepEqual(history.map((e) => e.seq), [3, 2, 1]); // newest first
    assert.deepEqual(history.map((e) => e.delta).sort((a, b) => a - b), [20, 30, 50]);
    const adjustment = history.find((e) => e.source === "migration");
    assert.ok(adjustment);
    assert.equal(adjustment!.description, "Reconcile with legacy wallet balance");
    assert.equal(adjustment!.delta, 20);
    assert.equal(history.at(-1)!.description, "Legacy init");

    const balance = await readGamePointBalance(f.sql, "legacy");
    assert.equal(balance.balance, 100);
    assert.equal(balance.projectedBalance, 100);
    const audit = await auditGamePointAccount(f.sql, "legacy");
    assert.equal(audit.consistent, true);
    assert.equal(audit.entryCount, 3);

    // Re-running the migration must not duplicate history or drift the balance.
    await f.db.exec(f.ledgerMigration);
    assert.equal((await listGamePointEntries(f.sql, "legacy")).length, 3);
    assert.equal((await readGamePointBalance(f.sql, "legacy")).balance, 100);

    // New writes continue after imported history.
    const next = await appendGamePointEntry(f.sql, entry({ accountId: "legacy", delta: 5, idempotencyKey: "after-migration" }));
    assert.equal(next.seq, 4);
    assert.equal((await readGamePointBalance(f.sql, "legacy")).balance, 105);
  } finally {
    await f.db.close();
  }
});

test("a wallet inserted with an opening balance gets one matching ledger entry", async () => {
  const f = await fixture();
  try {
    await wallet(f.db, "seeded", 250);
    const [opening] = await listGamePointEntries(f.sql, "seeded");
    assert.equal(opening!.kind, "credit");
    assert.equal(opening!.delta, 250);
    assert.equal(opening!.source, "wallet_insert");
    assert.equal((await readGamePointBalance(f.sql, "seeded")).balance, 250);
  } finally {
    await f.db.close();
  }
});
