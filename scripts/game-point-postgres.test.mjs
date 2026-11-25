import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";

// Use a disposable PostgreSQL database, never the application's DATABASE_URL.
// PGlite serializes queries; this test verifies real multi-connection locking.
test("PostgreSQL ledger contention, retries, overdrafts and consistent snapshots", {
  skip: !process.env.GAME_POINT_TEST_DATABASE_URL,
  timeout: 60_000,
}, async () => {
  const schema = `gc_test_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Client({ connectionString: process.env.GAME_POINT_TEST_DATABASE_URL });
  await admin.connect();
  const pool = new pg.Pool({ connectionString: process.env.GAME_POINT_TEST_DATABASE_URL,
    max: 12, options: `-c search_path=${schema} -c statement_timeout=15000` });
  const append = (client, account, key, delta) => client.query(
    "select * from append_game_point_entry($1,$2,$3,'Concurrent operation','test',$4)",
    [account, delta > 0 ? "credit" : "debit", delta, key]);
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    for (const name of ["0002_rave.sql", "0023_game_point_ledger.sql"]) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(await readFile(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
        await client.query("COMMIT");
      } finally { client.release(); }
    }
    await pool.query("insert into wallets(user_id,gc_balance) values ('alice',100),('bob',100)");
    await Promise.all(Array.from({ length: 30 }, (_, i) => append(pool, "alice", `credit:${i}`, 3)));
    const replays = await Promise.all(Array.from({ length: 20 }, () => append(pool, "alice", "same", 10)));
    assert.equal(new Set(replays.map((r) => r.rows[0].id)).size, 1);
    assert.equal((await pool.query("select balance from game_point_balances where account_id='alice'")).rows[0].balance, 200);
    const spends = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => append(pool, "bob", `spend:${i}`, -30)));
    assert.equal(spends.filter((r) => r.status === "fulfilled").length, 3);
    for (const result of spends.filter((r) => r.status === "rejected")) assert.match(result.reason.message, /Insufficient game points/);

    const locked = await pool.connect();
    const waiter = await pool.connect();
    try {
      await locked.query("BEGIN");
      await locked.query("select user_id from wallets where user_id='alice' for update");
      const waiting = append(waiter, "alice", "after-lock", 7);
      const first = await append(locked, "alice", "after-lock", 7);
      await locked.query("COMMIT");
      assert.equal((await waiting).rows[0].id, first.rows[0].id);

      await locked.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const before = (await locked.query("select balance from game_point_balances where account_id='alice'")).rows[0].balance;
      await append(waiter, "alice", "snapshot", 5);
      assert.equal(Number((await locked.query("select sum(delta) as n from game_point_entries where account_id='alice'")).rows[0].n), before);
      await locked.query("COMMIT");

      await locked.query("BEGIN");
      await append(locked, "alice", "rollback", 12);
      await locked.query("ROLLBACK");
      assert.equal((await pool.query("select count(*) as n from game_point_entries where idempotency_key='rollback'")).rows[0].n, "0");
    } finally { locked.release(); waiter.release(); }
    const audit = await pool.query(`select b.account_id, b.balance, b.version, w.gc_balance,
      (select sum(delta) from game_point_entries e where e.account_id=b.account_id) as total,
      (select count(*) from game_point_entries e where e.account_id=b.account_id) as count
      from game_point_balances b join wallets w on w.user_id=b.account_id order by b.account_id`);
    for (const row of audit.rows) {
      assert.equal(row.balance, Number(row.total));
      assert.equal(row.balance, row.gc_balance);
      assert.equal(row.version, row.count);
    }
    assert.deepEqual(audit.rows.map((r) => r.balance), [212, 10]);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
