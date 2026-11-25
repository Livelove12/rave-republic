import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { appendGamePointEntry, listGamePointEntries, type AppendGamePointInput } from "./game-point-ledger.server.ts";
import { auditPointProvenance, listPointProvenance, readPointOrigins, transferGamePoints } from "./game-point-provenance.server.ts";

function sqlFor(db: { query: PGlite["query"] }): Pick<Sql, "query"> {
  return { query: async <T>(text: string, params: unknown[] = []) => (await db.query<T>(text, params)).rows };
}
async function fixture(before?: (sql: Pick<Sql, "query">) => Promise<void>) {
  const db = new PGlite();
  for (const name of ["0002_rave.sql", "0023_game_point_ledger.sql"]) {
    await db.exec(await readFile(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  }
  const sql = sqlFor(db);
  await sql.query("insert into wallets(user_id) values('alice'),('bob'),('carol')");
  if (before) await before(sql);
  const migration = await readFile(new URL("../../../migrations/0024_game_point_provenance.sql", import.meta.url), "utf8");
  await db.transaction(tx => tx.exec(migration));
  return { db, sql, migration };
}
const credit = (overrides: Partial<AppendGamePointInput> = {}): AppendGamePointInput => ({
  accountId: "alice", kind: "credit", delta: 100, description: "Starter promotion", source: "promotion",
  idempotencyKey: "promo:one", provenance: { classification: "promotional", originalReference: "campaign:launch" }, ...overrides,
});
const transfer = (overrides = {}) => ({ senderId: "alice", recipientId: "bob", amount: 120,
  idempotencyKey: "send:one", description: "Share game points", gameId: "monopoly", eventId: "event:gift", ...overrides });

test("mixed balances retain distinct original credits through partial, multi-hop and circular transfers", async () => {
  const f = await fixture();
  try {
    const promo = await appendGamePointEntry(f.sql, credit());
    const earned = await appendGamePointEntry(f.sql, credit({ delta: 80, source: "game_reward", idempotencyKey: "earned:one",
      matchId: "match:one", eventId: "event:one", provenance: { classification: "game_earned", originatingPlayerId: "alice", gameId: "monopoly" } }));
    const settlement = await appendGamePointEntry(f.sql, credit({ accountId: "bob", delta: 50, source: "match_payout",
      idempotencyKey: "match:two", provenance: { classification: "match_settlement", originatingPlayerId: "bob" } }));
    const t = await transferGamePoints(f.sql, transfer());
    assert.deepEqual(await transferGamePoints(f.sql, transfer()), t);
    const origins = await readPointOrigins(f.sql, "bob");
    assert.deepEqual(origins.map(o => [o.rootEntryId, o.amount]), [[String(promo.id),100],[String(earned.id),20],[String(settlement.id),50]]);
    assert.equal(origins[0]!.originalReference,"campaign:launch");
    assert.equal(origins[1]!.originatingPlayerId,"alice");
    assert.equal(origins[1]!.eventId,"event:one");
    assert.equal(origins[1]!.matchId,"match:one");
    const [incoming] = await listPointProvenance(f.sql,"bob");
    assert.equal(incoming!.classification,"internal_transfer");
    assert.equal(incoming!.source_id,"alice");
    assert.equal(incoming!.destination_id,"bob");
    assert.equal(incoming!.transfer_id,t.id);
    await transferGamePoints(f.sql, transfer({senderId:"bob",recipientId:"carol",amount:70,idempotencyKey:"hop:two"}));
    await transferGamePoints(f.sql, transfer({senderId:"carol",recipientId:"alice",amount:15,idempotencyKey:"hop:three"}));
    assert.deepEqual((await readPointOrigins(f.sql,"alice")).map(o=>[o.rootEntryId,o.amount]),[[String(earned.id),60],[String(settlement.id),15]]);
    assert.equal((await auditPointProvenance(f.sql,"bob")).balance,100);
    for (const id of ["alice","bob","carol"]) assert.equal((await auditPointProvenance(f.sql,id)).consistent,true);
    const total = await f.sql.query<{n:string}>("select sum(balance) as n from game_point_balances");
    assert.equal(Number(total[0]!.n),230);
    await f.db.transaction(tx=>tx.exec(f.migration));
    assert.equal((await auditPointProvenance(f.sql,"alice")).consistent,true);
  } finally { await f.db.close(); }
});

test("conflicting replays, locked funds, overflow and failed second legs roll back all effects", async () => {
  const f = await fixture();
  try {
    await appendGamePointEntry(f.sql,credit({delta:200}));
    await transferGamePoints(f.sql,transfer());
    for (const changed of [{amount:10},{recipientId:"carol"},{eventId:"different"},{gameId:"different"},{description:"different"}]) {
      await assert.rejects(transferGamePoints(f.sql,transfer(changed)),/Conflicting/);
    }
    await f.sql.query("update wallets set locked_collateral=80 where user_id='alice'");
    await assert.rejects(transferGamePoints(f.sql,transfer({amount:1,idempotencyKey:"locked"})),/Insufficient/);
    await f.sql.query("update wallets set locked_collateral=0 where user_id='alice'");
    await appendGamePointEntry(f.sql,credit({accountId:"carol",delta:2147483647,idempotencyKey:"max"}));
    await assert.rejects(transferGamePoints(f.sql,transfer({recipientId:"carol",amount:1,idempotencyKey:"overflow"})),/could not be recorded/);
    assert.equal((await auditPointProvenance(f.sql,"alice")).balance,80);
    assert.equal((await f.sql.query("select * from game_point_transfers")).length,1);
    await assert.rejects(f.db.transaction(async tx=>{
      await transferGamePoints(sqlFor(tx),transfer({amount:10,idempotencyKey:"rollback"}));
      throw new Error("rollback");
    }),/rollback/);
    assert.equal((await auditPointProvenance(f.sql,"alice")).balance,80);
    for (const bad of [{amount:0},{amount:-1},{amount:1.5},{recipientId:"alice"}]) {
      await assert.rejects(transferGamePoints(f.sql,transfer(bad)),/Invalid/);
    }
  } finally { await f.db.close(); }
});

test("historical backfill preserves original ledger bytes and labels uncertain origins honestly", async () => {
  let before: unknown;
  const f = await fixture(async sql=>{
    await appendGamePointEntry(sql,credit({provenance:undefined,source:"legacy",idempotencyKey:"legacy:tx:42"}));
    await appendGamePointEntry(sql,credit({kind:"debit",delta:-25,source:"room_entry",idempotencyKey:"spend:old",provenance:undefined}));
    before = await sql.query("select * from game_point_entries order by id");
  });
  try {
    assert.deepEqual(await f.sql.query("select * from game_point_entries order by id"),before);
    const [origin] = await readPointOrigins(f.sql,"alice");
    assert.equal(origin!.classification,"legacy_unknown");
    assert.equal(origin!.originalReference,"legacy:tx:42");
    assert.equal(origin!.amount,75);
    await appendGamePointEntry(f.sql,credit({kind:"adjustment",delta:10,idempotencyKey:"admin:1",
      provenance:{classification:"administrative_adjustment",originalReference:"ticket:12"}}));
    assert.equal((await auditPointProvenance(f.sql,"alice")).consistent,true);
    assert.equal((await listGamePointEntries(f.sql,"alice"))[0]!.transactionReference,"admin:1");
  } finally { await f.db.close(); }
});

test("provenance cannot be rewritten or forged, and reconciliation detects privileged corruption", async () => {
  const f = await fixture();
  try {
    await appendGamePointEntry(f.sql,credit());
    for (const table of ["game_point_lots","game_point_consumptions","game_point_provenance","game_point_transfers"]) {
      await assert.rejects(f.sql.query(`delete from ${table}`),/append-only/);
      await assert.rejects(f.sql.query(`truncate ${table} cascade`),/append-only/);
    }
    await assert.rejects(f.sql.query("update game_point_lots set amount=999"),/append-only/);
    await assert.rejects(f.sql.query("insert into game_point_lots(account_id,credit_entry_id,root_entry_id,amount) select account_id,id,id,1 from game_point_entries"),/maintained by the ledger/);
    await assert.rejects(appendGamePointEntry(f.sql,credit({idempotencyKey:"forge",metadata:{_gp_transfer_id:"fake"}})),/Reserved/);
    await assert.rejects(appendGamePointEntry(f.sql,credit({idempotencyKey:"forge",source:"internal_transfer"})),/paired/);
    await f.db.transaction(async tx=>{
      await transferGamePoints(sqlFor(tx),transfer({amount:20}));
      await tx.query("savepoint check_guard");
      await assert.rejects(tx.query("update wallets set gc_balance=999 where user_id='alice'"),/maintained by the ledger/);
      await tx.query("rollback to savepoint check_guard");
    });
    // Simulate privileged operator corruption; ordinary writes above are denied.
    await f.sql.query("alter table game_point_lots disable trigger provenance_immutable");
    await f.sql.query("update game_point_lots set amount=1 where account_id='alice'");
    await f.sql.query("alter table game_point_lots enable trigger provenance_immutable");
    const audit = await auditPointProvenance(f.sql,"alice");
    assert.equal(audit.consistent,false);
    assert.ok(audit.issues.includes("lot_lineage"));
    assert.ok(audit.issues.includes("entry_provenance"));
    await assert.rejects(appendGamePointEntry(f.sql,credit({idempotencyKey:"after-corruption"})),/could not be recorded/);
  } finally { await f.db.close(); }
});
