import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { emptyLobby, reduce } from "../game/engine.ts";
import type { Action, GameState } from "../game/types.ts";
import { gameMoneyPostings, gameUsdReference, monopolyUnitsForUsd, nextGameBalances, openingGameBalances } from "./game-currency.ts";
import { initializeGameCurrency, readGameWallet, recordGameCurrency } from "./game-currency.server.ts";

const NOW = 1_800_000_000_000;
function game(): GameState {
  return reduce(emptyLobby({ hostId: "alice", roomCode: "ROOM", now: NOW }), {
    type: "start", hostId: "alice", roomCode: "ROOM", mode: "normal", seed: 1,
    houseRules: { freeParkingJackpot: false, auctions: true },
    players: [
      { id: "alice", name: "Alice", token: "hat", isBot: false, wallet: "wallet-a" },
      { id: "bob", name: "Bob", token: "car", isBot: false, wallet: "wallet-b" },
    ],
  }, { actorId: "alice", now: NOW }).state;
}
function sqlFor(db: { query: PGlite["query"] }): Sql {
  const sql = (async (strings: TemplateStringsArray, ...params: unknown[]) => {
    let text = strings[0];
    for (let i = 0; i < params.length; i++) text += `$${i + 1}${strings[i + 1]}`;
    return (await db.query(text, params)).rows;
  }) as Sql;
  sql.query = async <T>(text: string, params: unknown[] = []) => (await db.query<T>(text, params)).rows;
  return sql;
}
async function setup(state = game(), entry = "10000000") {
  const db = new PGlite();
  await db.exec("CREATE TABLE rooms(id text PRIMARY KEY); CREATE TABLE matches(id text PRIMARY KEY,room_id text,state jsonb,status text);");
  for (const file of ["0007_match_integrity.sql", "0011_multi_token_wagers.sql", "0012_game_currency_ledger.sql", "0012_game_currency_ledger.sql", "0013_basket_settlement.sql", "0027_clearing_modes_and_caps.sql", "0028_escrow_pots.sql", "0031_clearing_fee_pool_lots.sql"]) {
    await db.exec(await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  }
  const sql = sqlFor(db);
  await sql.query("INSERT INTO rooms VALUES ('ROOM');");
  await sql.query("INSERT INTO matches(id,room_id,state,status) VALUES ('match','ROOM',$1::jsonb,'live')", [JSON.stringify(state)]);
  await sql.query("INSERT INTO room_wager_terms VALUES ('ROOM','mainnet-beta','escrow',$1,'usd-exact-v1',$2)", [entry, NOW]);
  // Explicit synthetic accepted-deposit records, not real wallet funding.
  for (const [i, user] of ["alice", "bob"].entries()) {
    const quote = randomUUID();
    await sql.query("INSERT INTO wager_entry_quotes VALUES ($1,'ROOM',$2,$3,$4,'v1','{}',$5,$6)", [quote, user, `wallet-${i}`, `mint-${i}`, NOW, NOW + 30_000]);
    await sql.query(`INSERT INTO wager_deposits VALUES ($1,'ROOM',$2,'mainnet-beta',$3,$4,$5,6,$6,$7::jsonb,$8::jsonb,$9,100,$10,$11::jsonb)`,
      [quote, user, `mint-${i}`, i ? "PP" : "RR", (BigInt(entry) * BigInt(i ? 20 : 5)).toString(), entry,
        JSON.stringify({ numerator: "1", denominator: i ? "20" : "5" }), JSON.stringify({ numerator: i ? "20" : "5", denominator: "1" }), `synthetic-${i}`, NOW, JSON.stringify({ wallet: `wallet-${i}`, synthetic: true })]);
  }
  const tx = <T>(work: (sql: Sql) => Promise<T>) => db.transaction(connection => work(sqlFor(connection)));
  await tx(s => initializeGameCurrency(s, "match", NOW));
  async function step(action: Action, actorId = "alice", diceOverride?: [number, number]) {
    const [match] = await sql.query<{ state: GameState; action_revision: number }>("SELECT state,action_revision FROM matches WHERE id='match'");
    const result = reduce(match!.state, action, { actorId, now: NOW + Number(match!.action_revision) + 1, diceOverride });
    assert.equal(result.ok, true, result.error);
    const request = { matchId: "match", revision: Number(match!.action_revision) + 1, operationId: randomUUID(), actorId, action, before: match!.state, after: result.state, now: NOW + 1 };
    await tx(async s => {
      assert.equal(await recordGameCurrency(s, request), true);
      await s.query("UPDATE matches SET state=$1::jsonb,action_revision=$2 WHERE id='match'", [JSON.stringify(result.state), request.revision]);
    });
    return request;
  }
  return { db, sql, tx, step };
}

test("each game's USD/1500 rate is exact, signed, independent of mint, and never rounded for transfers", () => {
  assert.equal(monopolyUnitsForUsd("5", "10000000"), "750");
  assert.equal(monopolyUnitsForUsd("5", "20000000"), "375");
  assert.deepEqual(gameUsdReference("750", "10000000"), { numeratorMicros: "7500000000", denominator: "1500", display: "$5.00" });
  assert.equal(gameUsdReference("-750", "10000000").display, "−$5.00");
  assert.equal(gameUsdReference("200", "10000000").display, "≈$1.33");
  assert.throws(() => monopolyUnitsForUsd("0.01", "10000000"), /whole Monopoly/);
  assert.throws(() => gameUsdReference("1.5", "10000000"));
  const initial = openingGameBalances(game());
  assert.equal(gameMoneyPostings({}, initial, "10000000").reduce((sum, p) => sum + BigInt(p.units), 0n), 0n);
  const invalid = game(); invalid.players[0]!.cash = 1501;
  assert.throws(() => openingGameBalances(invalid), /standard/);
});

test("cross-token $5-equivalent cash trade is 750 equal Monopoly units; token pools and conversions never move", async () => {
  const f = await setup();
  try {
    const original = await f.sql.query("SELECT * FROM wager_deposits ORDER BY user_id");
    await f.step({ type: "propose_trade", toId: "bob", offerCash: 0, offerProps: [], requestCash: 750, requestProps: [] });
    const paid = await f.step({ type: "respond_trade", accept: true }, "bob");
    assert.deepEqual(await Promise.all([f.tx(s => recordGameCurrency(s, paid)), f.tx(s => recordGameCurrency(s, paid))]), [false, false]);
    const wallet = await readGameWallet(f.sql, "match", "alice", paid.after, paid.revision);
    assert.deepEqual(wallet!.players.map(p => [p.monopolyUnits, p.usdReference.display]), [["2250", "$15.00"], ["750", "$5.00"]]);
    assert.equal(wallet!.bank.netGameUnits, "0");
    assert.equal(wallet!.poolUsd, "$20.00");
    assert.equal(wallet!.entitlement.eligibleUsd, null);
    assert.equal(wallet!.withdrawals.platformFeeUsd, "0.30%");
    assert.deepEqual(wallet!.assets.map(a => a.retainedAtoms), ["50000000", "200000000"]);
    assert.deepEqual(await f.sql.query("SELECT * FROM wager_deposits ORDER BY user_id"), original);
    const [row] = await f.sql.query<any>("SELECT payload FROM match_money_journal WHERE action_revision=2");
    assert.deepEqual(row.payload.postings.map((p: any) => [p.account, p.units]), [["player:alice", "750"], ["player:bob", "-750"]]);
    const rejected = reduce(paid.after, { type: "propose_trade", toId: "alice", offerCash: 751, offerProps: [], requestCash: 0, requestProps: [] }, { actorId: "bob", now: NOW + 10 });
    assert.equal(rejected.ok, false);
    assert.equal((await f.sql.query("SELECT * FROM match_money_journal")).length, 3);
  } finally { await f.db.close(); }
});

test("Chairman bankruptcy journals only recoverable match cash to the creditor, without Bank funding or a new rate", () => {
  const initial = game();
  const before = structuredClone(initial);
  before.players[0]!.cash = 11;
  before.houseRules.freeParkingJackpot = true;
  before.phase = "awaiting_debt";
  before.pendingDebt = { playerId: "alice", creditorId: "split", amount: 50, reason: "Chairman of the Board" };
  const balances = nextGameBalances(openingGameBalances(initial), initial, before);
  const result = reduce(before, { type: "declare_bankruptcy" }, { actorId: "alice", now: NOW + 1 });
  assert.equal(result.ok, true);
  const next = nextGameBalances(balances, before, result.state);
  const postings = gameMoneyPostings(balances, next, "10000000");
  assert.deepEqual(postings.map((p) => [p.account, p.units]), [["player:alice", "-11"], ["player:bob", "11"]]);
  assert.equal(next.bank, balances.bank);
  assert.equal(result.state.pot, 0);
  assert.equal(postings.reduce((sum, p) => sum + BigInt(p.usd.numeratorMicros), 0n), 0n);
});

test("explicit liquidation and affordable rent payment form one balanced journal transition", () => {
  const initial = game(), before = structuredClone(initial);
  before.players[0]!.cash = 1;
  before.lots[5]!.ownerId = "alice";
  before.lots[3]!.ownerId = "bob";
  before.phase = "awaiting_debt";
  before.pendingDebt = { playerId: "alice", creditorId: "bob", amount: 4, spaceId: 3, reason: "rent" };
  const balances = nextGameBalances(openingGameBalances(initial), initial, before);
  const paid = reduce(before, { type: "mortgage", spaceId: 5 }, { actorId: "alice", now: NOW + 1 });
  assert.equal(paid.ok, true);
  assert.equal(paid.state.pendingDebt, null);
  assert.deepEqual(paid.state.players.map(p => p.cash), [97, 1504]);
  assert.equal(paid.state.insights!.players.alice!.rentPaid, 4);
  const next = nextGameBalances(balances, before, paid.state);
  const postings = gameMoneyPostings(balances, next, "10000000");
  assert.deepEqual(postings.map(p => [p.account, p.units]), [["bank", "-100"], ["player:alice", "96"], ["player:bob", "4"]]);
  assert.equal(postings.reduce((sum, p) => sum + BigInt(p.units), 0n), 0n);
  assert.equal(reduce(paid.state, { type: "pay_debt" }, { actorId: "alice", now: NOW + 2 }).ok, false);
});

test("one roll can journal GO funding and cross-token rent atomically without manufacturing bank backing", async () => {
  const state = game(); state.players[0]!.position = 39;
  state.lots[1]!.ownerId = "bob";
  const f = await setup(state);
  try {
    const moved = await f.step({ type: "roll" }, "alice", [1, 1]);
    const wallet = await readGameWallet(f.sql, "match", "alice", moved.after, 1);
    assert.deepEqual(wallet!.players.map(p => p.monopolyUnits), ["1698", "1502"]);
    assert.equal(wallet!.bank.netGameUnits, "-200");
    assert.equal(wallet!.bank.usdReference.display, "≈−$1.33");
    assert.equal(wallet!.bank.backingStatus, "not-verified");
    assert.equal(wallet!.bank.capitalSupplyBps, 1000);
    assert.equal(wallet!.entitlement.eligibleUsd, null);
    assert.equal(wallet!.assets.length, 2);
    const [row] = await f.sql.query<any>("SELECT payload FROM match_money_journal WHERE action_revision=1");
    assert.equal(row.payload.postings.reduce((sum: bigint, p: any) => sum + BigInt(p.usd.numeratorMicros), 0n), 0n);
  } finally { await f.db.close(); }
});

test("property purchases, bank payments, mortgages, building costs and refunds use the same game rate", async () => {
  const state = game(); state.phase = "awaiting_buy"; state.landedSpaceId = 1;
  state.lots[3]!.ownerId = "alice";
  const f = await setup(state);
  try {
    await f.step({ type: "buy" }); // 60 to Bank.
    await f.step({ type: "mortgage", spaceId: 1 }); // 30 from Bank.
    await f.step({ type: "unmortgage", spaceId: 1 }); // 33 to Bank.
    await f.step({ type: "build", spaceId: 1 }); // 50 to Bank.
    const sold = await f.step({ type: "sell_building", spaceId: 1 }); // 25 from Bank.
    const wallet = await readGameWallet(f.sql, "match", "alice", sold.after, sold.revision);
    assert.equal(wallet!.players[0]!.monopolyUnits, "1412");
    assert.equal(wallet!.bank.netGameUnits, "88");
    assert.deepEqual(wallet!.bank.usdReference, gameUsdReference("88", "10000000"));
    assert.equal(wallet!.poolUsd, "$20.00");
  } finally { await f.db.close(); }
});

test("auction bids are not debited until the auction actually closes", async () => {
  const state = game(); state.phase = "auction";
  state.auction = { spaceId: 1, highBid: 0, highBidderId: null, awaitingId: "alice", remaining: ["alice", "bob"] };
  const f = await setup(state);
  try {
    const bid = await f.step({ type: "auction_bid", amount: 100 });
    assert.equal(bid.after.players[0]!.cash, 1500);
    const ended = await f.step({ type: "auction_pass" }, "bob");
    const wallet = await readGameWallet(f.sql, "match", "alice", ended.after, 2);
    assert.equal(wallet!.players[0]!.monopolyUnits, "1400");
    assert.equal(wallet!.bank.netGameUnits, "100");
    assert.equal(ended.after.lots[1]!.ownerId, "alice");
  } finally { await f.db.close(); }
});

test("tax to Free Parking is separate from bank cash; it does not become platform House revenue", async () => {
  const state = game(); state.houseRules.freeParkingJackpot = true;
  const f = await setup(state);
  try {
    const taxed = await f.step({ type: "roll" }, "alice", [2, 2]);
    const [row] = await f.sql.query<any>("SELECT payload FROM match_money_journal WHERE action_revision=1");
    assert.equal(taxed.after.players[0]!.cash, 1300);
    assert.equal(row.payload.balances["free-parking"], "200");
    assert.equal(row.payload.balances.bank, "0");
    assert.equal(row.payload.balances.house, undefined);
  } finally { await f.db.close(); }
});

test("journal retries and concurrent delivery cannot double-credit; conflicts, gaps and stale state fail closed", async () => {
  const f = await setup();
  try {
    const action: Action = { type: "rename", name: "Renamed" };
    const before = game(), after = reduce(before, action, { actorId: "alice", now: NOW + 1 }).state;
    const input = { matchId: "match", revision: 1, operationId: randomUUID(), actorId: "alice", action, before, after, now: NOW + 1 };
    const results = await Promise.all([f.tx(s => recordGameCurrency(s, input)), f.tx(s => recordGameCurrency(s, input))]);
    assert.deepEqual(results, [true, false]);
    await assert.rejects(f.tx(s => recordGameCurrency(s, { ...input, actorId: "bob" })), /conflict/);
    await assert.rejects(f.tx(s => recordGameCurrency(s, { ...input, revision: 3, operationId: randomUUID() })), /gap/);
    await assert.rejects(f.tx(s => recordGameCurrency(s, { ...input, revision: 2, operationId: randomUUID() })), /Stale/);
    const altered = structuredClone(before); altered.players[0]!.cash++;
    await assert.rejects(f.tx(s => recordGameCurrency(s, { ...input, operationId: randomUUID(), before: altered })), /out of sync/);
    assert.equal((await f.sql.query("SELECT * FROM match_money_journal")).length, 2);
  } finally { await f.db.close(); }
});

test("journal, authoritative state and event writes roll back together; terms and history are immutable", async () => {
  const f = await setup();
  try {
    await assert.rejects(f.tx(async s => {
      const before = game(), after = structuredClone(before); after.players[0]!.cash += 200;
      await recordGameCurrency(s, { matchId: "match", revision: 1, operationId: randomUUID(), actorId: "alice", action: { type: "roll" }, before, after, now: NOW + 1 });
      await s.query("UPDATE matches SET state=$1::jsonb,action_revision=1 WHERE id='match'", [JSON.stringify(after)]);
      throw new Error("Later action/event persistence failed");
    }), /persistence failed/);
    assert.equal((await f.sql.query("SELECT * FROM match_money_journal")).length, 1);
    assert.equal((await f.sql.query<any>("SELECT action_revision FROM matches"))[0]!.action_revision, 0);
    for (const query of ["UPDATE match_currency_terms SET entry_usd_micros=1", "DELETE FROM match_currency_terms", "UPDATE match_money_journal SET payload='{}'", "DELETE FROM match_money_journal"]) await assert.rejects(f.sql.query(query), /append-only/);
    await assert.rejects(readGameWallet(f.sql, "match", "intruder", game(), 0), /participant/);
    await assert.rejects(readGameWallet(f.sql, "match", "alice", game(), 99), /incomplete/);
  } finally { await f.db.close(); }
});

test("refund reservation/completion stays asset-bound and never changes Monopoly cash or creates winnings", async () => {
  const f = await setup();
  try {
    await f.sql.query("INSERT INTO wager_refund_intents(deposit_id,room_id,created_at) SELECT id,room_id,$1 FROM wager_deposits", [NOW + 1]);
    let wallet = await readGameWallet(f.sql, "match", "alice", game(), 0);
    assert.deepEqual(wallet!.assets.map(a => a.refundReservedAtoms), ["50000000", "200000000"]);
    await f.sql.query("UPDATE wager_refund_intents SET status='confirmed'");
    wallet = await readGameWallet(f.sql, "match", "alice", game(), 0);
    assert.deepEqual(wallet!.assets.map(a => a.retainedAtoms), ["0", "0"]);
    assert.equal(wallet!.poolUsd, "$0.00");
    assert.equal(wallet!.contributionUsd, "$10.00");
    assert.deepEqual(wallet!.players.map(p => p.monopolyUnits), ["1500", "1500"]);
    assert.equal(wallet!.entitlement.eligibleUsd, null);
  } finally { await f.db.close(); }
});

test("fractional or unsafe cash and changing funded player identities are rejected", () => {
  const before = game(), ledger = openingGameBalances(before);
  for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    const after = structuredClone(before); after.players[0]!.cash = value;
    assert.throws(() => nextGameBalances(ledger, before, after), /Invalid Monopoly/);
  }
  const after = structuredClone(before); after.players[0]!.id = "someone-else";
  assert.throws(() => nextGameBalances(ledger, before, after), /identities/);
});

test("another game's locked reference cannot reprice the first game or its accepted deposits", async () => {
  const f = await setup(game(), "20000000");
  try {
    const wallet = await readGameWallet(f.sql, "match", "alice", game(), 0);
    assert.equal(wallet!.players[0]!.usdReference.display, "$20.00");
    assert.equal(wallet!.players[0]!.monopolyUnits, "1500");
    assert.equal(gameUsdReference("1500", "10000000").display, "$10.00");
    await f.sql.query("INSERT INTO wager_settlement_intents(match_id,room_id,created_at) VALUES ('match','ROOM',$1)", [NOW + 1]);
    const pending = await readGameWallet(f.sql, "match", "alice", game(), 0);
    assert.equal(pending!.entitlement.status, "awaiting-verifier");
    assert.equal(pending!.entitlement.eligibleUsd, null);
  } finally { await f.db.close(); }
});
