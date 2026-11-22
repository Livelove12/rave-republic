import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { changeUsername, discoverPlayers, limitPlayerRequest, readPlayerAccount, usernameAvailability } from "./accounts.server.ts";
import { normalizeUsername, usernameReserved } from "./usernames.ts";

const migration = await readFile(new URL("../../../migrations/0021_player_identity.sql", import.meta.url), "utf8");
function sqlFor(db: { query: PGlite["query"] }): Pick<Sql, "query"> {
  return { query: async <T>(text: string, params: unknown[] = []) => (await db.query<T>(text, params)).rows };
}
async function setup() {
  const db = new PGlite();
  await db.exec(await readFile(new URL("../../../migrations/0001_auth.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../../../migrations/0002_rave.sql", import.meta.url), "utf8"));
  await db.exec(await readFile(new URL("../../../migrations/0009_wallet_proof.sql", import.meta.url), "utf8"));
  await db.exec("ALTER TABLE wallets ADD COLUMN token text DEFAULT 'hat'");
  await db.exec(`INSERT INTO "user"(id,name,email,"emailVerified") VALUES ('old','Old Player','old@example.test',true)`);
  await db.exec(migration);
  const sql = sqlFor(db);
  const add = (id: string) => sql.query(`INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,'Same Display Name',$2,true)`, [id, `${id}@example.test`]);
  return { db, sql, add, tx: <T>(work: (sql: Pick<Sql, "query">) => Promise<T>) => db.transaction(tx => work(sqlFor(tx))) };
}

test("ASCII case-insensitive handles reject spoofing, addresses, invalid and reserved input", () => {
  assert.equal(normalizeUsername(" @AlIce_12 "), "alice_12");
  for (const input of ["ab", "1alice", "a b c", "álîce", "Ａlice", "a%bc", "a/bc", "a".repeat(25), null]) assert.throws(() => normalizeUsername(input));
  for (const input of ["admin", "ADMIN", "Bank", "support_team", "p_alice", "system_staff", "rave_official"]) assert.equal(usernameReserved(normalizeUsername(input)), true);
});

test("migration backfills once, automatically provisions human accounts, preserves existing IDs and balances", async () => {
  const { db, sql, add } = await setup();
  try {
    const before = await readPlayerAccount(sql, "old");
    await db.exec(migration);
    assert.deepEqual(await readPlayerAccount(sql, "old"), before);
    assert.equal(before.playerId, "old");
    await add("alice");
    await sql.query("INSERT INTO wallets(user_id,display_name,gc_balance) VALUES('alice','Alice',123)");
    assert.equal((await readPlayerAccount(sql, "alice")).playerId, "alice");
    assert.deepEqual((await sql.query<{ gc_balance: number }>("SELECT gc_balance FROM wallets WHERE user_id='alice'"))[0], { gc_balance: 123 });
    assert.equal((await sql.query("SELECT * FROM player_accounts")).length, 2);
    await assert.rejects(readPlayerAccount(sql, "dev-user"), /Sign in/);
    await assert.rejects(readPlayerAccount(sql, "protocol"), /Sign in/);
  } finally { await db.close(); }
});

test("username races, retired claims and stale changes cannot redirect identity or rewrite game history", async () => {
  const { db, sql, add, tx } = await setup();
  try {
    await add("alice"); await add("bob");
    const results = await Promise.allSettled(["alice", "bob"].map(id => tx(s => changeUsername(s, id, { username: "Shared_Name", expectedVersion: 0 }))));
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.equal((await usernameAvailability(sql, "SHARED_NAME")).available, false);
    const winner = (results[0].status === "fulfilled" ? "alice" : "bob");
    const loser = winner === "alice" ? "bob" : "alice";
    const account = await readPlayerAccount(sql, winner);
    await tx(s => changeUsername(s, winner, { username: "new_handle", expectedVersion: account.version }));
    await assert.rejects(tx(s => changeUsername(s, loser, { username: "shared_name", expectedVersion: 0 })), /unavailable/);
    await assert.rejects(tx(s => changeUsername(s, winner, { username: "other_handle", expectedVersion: 0 })), /profile changed/);
    assert.equal((await readPlayerAccount(sql, winner)).playerId, account.playerId);
    await assert.rejects(tx(s => changeUsername(s, winner, { username: "Support", expectedVersion: 2 })), /reserved/);
    await assert.rejects(sql.query("DELETE FROM player_username_claims WHERE username='shared_name'"), /append-only/);
    await assert.rejects(sql.query("UPDATE player_account_events SET metadata='{}'"), /append-only/);
    assert.equal((await sql.query("SELECT * FROM player_account_events")).length, 2);
  } finally { await db.close(); }
});

test("username discovery is bounded, literal-prefix based and excludes suspended/unregistered identities", async () => {
  const { db, sql, add, tx } = await setup();
  try {
    for (const [id, username] of [["one", "alice_one"], ["two", "alicexone"], ["three", "alice_two"]]) {
      await add(id); await tx(s => changeUsername(s, id, { username, expectedVersion: 0 }));
    }
    assert.deepEqual((await discoverPlayers(sql, "@ALICE_")).map(p => p.username), ["alice_one", "alice_two"]);
    await sql.query("UPDATE player_accounts SET status='suspended' WHERE player_id='one'");
    assert.deepEqual((await discoverPlayers(sql, "alice_")).map(p => p.username), ["alice_two"]);
    await assert.rejects(readPlayerAccount(sql, "one"), /unavailable/);
    await assert.rejects(discoverPlayers(sql, "%"), /3–24/);
    assert.equal((await discoverPlayers(sql, "old")).length, 0);
  } finally { await db.close(); }
});

test("DB guards prevent claim theft, identity renumbering and duplicate provider ownership", async () => {
  const { db, sql, add, tx } = await setup();
  try {
    await add("alice"); await add("bob");
    await tx(s => changeUsername(s, "alice", { username: "alice", expectedVersion: 0 }));
    await assert.rejects(tx(s => s.query("UPDATE player_accounts SET username='alice',version=version+1 WHERE player_id='bob'")), /unique|foreign key/i);
    await assert.rejects(sql.query("UPDATE player_accounts SET player_id='other' WHERE player_id='alice'"), /immutable/);
    await assert.rejects(tx(s => s.query("UPDATE player_accounts SET username='admin',version=version+1 WHERE player_id='alice'")), /reserved/);
    await sql.query(`INSERT INTO "account"(id,"accountId","providerId","userId","updatedAt") VALUES('a','google-subject','grok-google','alice',now())`);
    await assert.rejects(sql.query(`INSERT INTO "account"(id,"accountId","providerId","userId","updatedAt") VALUES('b','google-subject','grok-google','bob',now())`), /unique/);
    await limitPlayerRequest(sql, "alice", "test", 2, 60);
    await limitPlayerRequest(sql, "alice", "test", 2, 60);
    await assert.rejects(limitPlayerRequest(sql, "alice", "test", 2, 60), /Too many/);
  } finally { await db.close(); }
});
