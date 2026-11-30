import assert from "node:assert/strict";
import { test } from "node:test";
import { actionSchema, matchRequestSchema, playActionSchema, publicMatchState, replayDecision } from "./action-validation.ts";
import { emptyLobby } from "./engine.ts";
import type { Action } from "./types.ts";

const envelope = { roomId: "TEST12", actionId: "ee394fdc-9b80-4e78-9ca8-bb222b65eb60", expectedRevision: 0 };

test("strict action schemas reject injected results, state, random sources and actors", () => {
  for (const key of ["result", "state", "dice", "diceOverride", "rng", "seed", "actor", "actorId", "userId", "playerId", "winnerId", "payouts", "cash"]) {
    assert.equal(playActionSchema.safeParse({ ...envelope, action: { type: "roll", [key]: key === "dice" ? [6, 6] : "injected" } }).success, false, key);
    assert.equal(playActionSchema.safeParse({ ...envelope, action: { type: "roll" }, [key]: "injected" }).success, false, `envelope ${key}`);
  }
  assert.equal(actionSchema.safeParse({ type: "start", seed: 123 }).success, false);
  assert.equal(actionSchema.safeParse({ type: "replace_slot", playerId: "victim", name: "Attacker", token: "shoe", wallet: "fake" }).success, false);
});

test("all existing player gameplay instructions remain accepted", () => {
  const actions: Action[] = [
    ...(["roll", "buy", "decline_buy", "auction_pass", "acknowledge_card", "jail_pay", "jail_use_card", "use_exchange_jail_card", "jail_roll", "cancel_trade", "end_turn", "pay_debt", "declare_bankruptcy", "forfeit", "mortgage_keep", "mortgage_lift", "mortgage_surrender", "shot_clock"] as const).map((type) => ({ type })),
    { type: "auction_bid", amount: 10 },
    ...(["build", "sell_building", "mortgage", "unmortgage"] as const).map((type) => ({ type, spaceId: 3 })),
    { type: "propose_trade", toId: "other-seat", offerCash: 0, requestCash: 100, offerProps: [1, 3], requestProps: [] },
    { type: "respond_trade", accept: true },
    { type: "rename", name: "Shoe player" },
  ];
  for (const action of actions) assert.deepEqual(actionSchema.parse(action), action);
  for (const key of ["cardId", "cash", "dice", "actorId"]) {
    assert.equal(
      playActionSchema.safeParse({ ...envelope, action: { type: "use_exchange_jail_card", [key]: "injected" } }).success,
      false,
      key,
    );
  }
});

test("malformed and unsafe economic inputs fail closed", () => {
  for (const amount of [-1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, "100"]) {
    assert.equal(actionSchema.safeParse({ type: "auction_bid", amount }).success, false);
    assert.equal(actionSchema.safeParse({ type: "propose_trade", toId: "p2", offerCash: amount, requestCash: 0, offerProps: [], requestProps: [] }).success, false);
  }
  for (const spaceId of [-1, 40, 1.5, "3"]) assert.equal(actionSchema.safeParse({ type: "build", spaceId }).success, false);
  assert.equal(actionSchema.safeParse({ type: "respond_trade", accept: "false" }).success, false);
  assert.equal(actionSchema.safeParse({ type: "propose_trade", toId: "p2", offerCash: 0, requestCash: 0, offerProps: [1, 1], requestProps: [] }).success, false);
});

test("jail-card trade counts are bounded, but clients cannot choose origins or inject deed earnings", () => {
  const trade = { type: "propose_trade", toId: "p2", offerCash: 0, requestCash: 0, offerProps: [], requestProps: [], offerJailCards: 1, requestJailCards: 2 };
  assert.deepEqual(actionSchema.parse(trade), trade);
  for (const count of [-1, 0.5, 3, NaN, "1"]) {
    assert.equal(actionSchema.safeParse({ ...trade, offerJailCards: count }).success, false);
    assert.equal(actionSchema.safeParse({ ...trade, requestJailCards: count }).success, false);
  }
  for (const key of ["jailFreeFrom", "offerCardOrigins", "propertyHistory", "rentCollected"]) assert.equal(actionSchema.safeParse({ ...trade, [key]: [] }).success, false);
});

test("play and bot requests require UUID identities and independent integer revisions", () => {
  assert.deepEqual(matchRequestSchema.parse(envelope), envelope);
  for (const expectedRevision of [-1, 0.5, "0", Infinity]) assert.equal(matchRequestSchema.safeParse({ ...envelope, expectedRevision }).success, false);
  for (const actionId of ["", "arbitrary", 123, undefined]) assert.equal(matchRequestSchema.safeParse({ ...envelope, actionId }).success, false);
  assert.equal(matchRequestSchema.safeParse({ ...envelope, action: { type: "roll" } }).success, false);
  assert.equal(matchRequestSchema.safeParse({ ...envelope, actorId: "victim" }).success, false);
});

test("receipts win over stale revisions, but never over changed actors or payloads", () => {
  const receipt = { request_hash: "same-request", actor_id: "alice" };
  assert.equal(replayDecision(9, 0, "same-request", receipt, "alice"), "retry");
  assert.equal(replayDecision(9, 0, "changed", receipt, "alice"), "conflict");
  assert.equal(replayDecision(9, 0, "same-request", receipt, "bob"), "conflict");
  assert.equal(replayDecision(9, 0, "new-request", undefined, "alice"), "stale");
  assert.equal(replayDecision(9, 10, "new-request", undefined, "alice"), "stale");
  assert.equal(replayDecision(9, 9, "new-request", undefined, "alice"), "apply");
});

test("public state hides future randomness without mutating server state or hiding pending cards", () => {
  const state = emptyLobby({ hostId: "alice", roomCode: "TEST12", now: 1, rng: 12345 });
  state.chanceDeck = ["future-chance"];
  state.chestDeck = ["future-chest"];
  state.pendingCard = { deck: "chance", cardId: "current-card" };
  const view = publicMatchState(state);
  assert.equal(view.rng, 0);
  assert.deepEqual(view.chanceDeck, []);
  assert.deepEqual(view.chestDeck, []);
  assert.deepEqual(view.pendingCard, state.pendingCard);
  assert.equal(state.rng, 12345);
  assert.deepEqual(state.chanceDeck, ["future-chance"]);
});

test("integrity migration is repeatable and receipts/history are append-only and transactional", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { readFile } = await import("node:fs/promises");
  const sql = new PGlite();
  try {
    await sql.exec(await readFile(new URL("../../../migrations/0002_rave.sql", import.meta.url), "utf8"));
    const migration = await readFile(new URL("../../../migrations/0007_match_integrity.sql", import.meta.url), "utf8");
    await sql.exec(migration);
    await sql.exec(migration);
    await sql.exec("insert into rooms (id, creator_id, stake_tier, player_limit, status, expiry_at) values ('TEST12', 'alice', 'street', 2, 'live', now()); insert into matches (id, room_id, state, status) values ('m-TEST12', 'TEST12', '{}', 'live')");
    const response = { ok: true, state: { rng: 0, chanceDeck: [], chestDeck: [] }, actionRevision: 1 };
    const receipt = () => sql.query("insert into match_action_receipts (match_id, action_id, actor_id, request_hash, action_revision, response) values ('m-TEST12', $1, 'alice', 'request-hash', 1, $2::jsonb)", [envelope.actionId, JSON.stringify(response)]);
    await receipt();
    await assert.rejects(receipt, /unique|duplicate/i);
    const rows = await sql.query<{ response: unknown }>("select response from match_action_receipts");
    assert.deepEqual(rows.rows[0].response, response);
    await assert.rejects(() => sql.exec("update match_action_receipts set response = '{}'"), /append-only/);
    await assert.rejects(() => sql.exec("delete from match_action_receipts"), /append-only/);
    await sql.query("insert into match_events (match_id, action_revision, action_id, actor_id, requested_by, occurred_at, action, prior_state_hash, post_state_hash, previous_event_hash, event_hash) values ('m-TEST12', 1, $1, 'alice', 'alice', now(), '{\"type\":\"roll\"}', 'prior', 'post', 'genesis', 'hash')", [envelope.actionId]);
    await assert.rejects(() => sql.exec("update match_events set event_hash = 'forged'"), /append-only/);
    await assert.rejects(() => sql.exec("delete from match_events"), /append-only/);
    await assert.rejects(() => sql.transaction(async (tx) => {
      await tx.exec("update matches set action_revision = 2");
      // A receipt/history collision must roll back the state revision too.
      await tx.query("insert into match_action_receipts select * from match_action_receipts");
    }), /unique|duplicate/i);
    assert.equal((await sql.query<{ action_revision: number }>("select action_revision from matches")).rows[0].action_revision, 0);
  } finally {
    await sql.close();
  }
});
