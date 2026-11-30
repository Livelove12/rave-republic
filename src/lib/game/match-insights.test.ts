import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyLobby, reduce, clockActor } from "./engine.ts";
import { standings, matchNotice, matchRecap, recordMatchMilestones } from "./match-insights.ts";
import { recordRentReceipt } from "./property-history.ts";
import { TOKENS, type Action, type GameState } from "./types.ts";

const NOW = 1_800_000_000_000;
function game() { const r = reduce(emptyLobby({ hostId: "a", roomCode: "STATS", now: NOW }), { type: "start", mode: "normal", hostId: "a", roomCode: "STATS", seed: 42, players: ["a", "b", "c", "d", "e"].map((id, i) => ({ id, name: id, token: TOKENS[i]!, isBot: false, wallet: id })) }, { actorId: "a", now: NOW }); assert.equal(r.ok, true, r.error); return r.state; }
function act(g: GameState, action: Action, actorId = "a", now = NOW + 1) {
  const r = reduce(g, action, { actorId, now, diceOverride: [1, 2] }); assert.equal(r.ok, true, r.error); return r.state;
}
test("current standings derive cash, ownership, districts and ties from authoritative holdings", () => {
  let g = game();
  assert.deepEqual(standings(g).map(p => p.rank), [1, 1, 1, 1, 1]);
  g.lots[1]!.ownerId = "a";
  g = act(g, { type: "roll" }); g = act(g, { type: "buy" });
  const a = standings(g).find(p => p.id === "a")!;
  assert.equal(a.cash, 1440); assert.equal(a.purchased, 1); assert.equal(a.properties, 2); assert.equal(a.districts, 1); assert.equal(a.netWorth, 1560);
  g = act(g, { type: "propose_trade", toId: "b", offerCash: 0, requestCash: 0, offerProps: [3], requestProps: [] });
  assert.match(matchNotice(g, "b")!, /Trade offer/);
  g = act(g, { type: "respond_trade", accept: true }, "b");
  assert.equal(standings(g).find(p => p.id === "a")!.districts, 0);
  assert.equal(standings(g).find(p => p.id === "a")!.traded, 1);
  assert.equal(standings(g).find(p => p.id === "b")!.traded, 1);
  assert.equal(g.insights!.fromStart, true);
});
test("player rent counters survive history truncation, save/reload and reset per match", () => {
  let g = game();
  for (let i = 0; i < 250; i++) recordRentReceipt(g, 3, "a", "b", 4, NOW + i);
  g = JSON.parse(JSON.stringify(g));
  assert.equal(standings(g).find(p => p.id === "a")!.rentPaid, 1000);
  assert.equal(standings(g).find(p => p.id === "b")!.rentCollected, 1000);
  assert.equal(g.insights!.activity.length, 200);
  assert.ok(g.insights!.activity.every((e, i, all) => !i || e.id > all[i - 1]!.id));
  assert.equal(standings(game()).find(p => p.id === "a")!.rentPaid, 0);
});
test("reactions never reset the decision clock or reclaim an automatically controlled turn", () => {
  let g = game(); const deadline = g.turnDeadline;
  g = act(g, { type: "react", reaction: "respect" }, "e", NOW + 20);
  assert.equal(g.turnDeadline, deadline); assert.equal(g.phase, "awaiting_roll"); assert.equal(g.lastDice, null);
  assert.equal(reduce(g, { type: "react", reaction: "respect" }, { actorId: "e", now: NOW + 21 }).ok, false);
  assert.equal(reduce(g, { type: "shot_clock" }, { actorId: "a", now: deadline! - 1 }).ok, false);
  g = act(g, { type: "shot_clock" }, "a", deadline!);
  const automatic = structuredClone(g.automaticTurn), nextDeadline = g.turnDeadline;
  g = act(g, { type: "react", reaction: "unlucky" }, "a", deadline! + 1);
  assert.deepEqual(g.automaticTurn, automatic); assert.equal(g.turnDeadline, nextDeadline);
});
test("five-player unanswered auctions and trades finish using only existing expired decision clocks", () => {
  let g = game(); g = act(g, { type: "roll" }); g = act(g, { type: "decline_buy" });
  for (const id of g.auction!.remaining) assert.match(matchNotice(g, id)!, /auction/);
  let turns = 0;
  while (g.auction) {
    assert.ok(++turns <= 5);
    assert.equal(reduce(g, { type: "shot_clock" }, { actorId: clockActor(g)!, now: g.turnDeadline! - 1 }).ok, false);
    g = act(g, { type: "shot_clock" }, clockActor(g)!, g.turnDeadline!);
  }
  g = game();
  g = act(g, { type: "propose_trade", toId: "e", offerCash: 5, requestCash: 0, offerProps: [], requestProps: [] });
  const cash = g.players.map(p => p.cash);
  g = act(g, { type: "shot_clock" }, "e", g.turnDeadline!);
  assert.equal(g.trade, null); assert.equal(g.phase, "awaiting_roll"); assert.deepEqual(g.players.map(p => p.cash), cash);
});
test("match recap surfaces biggest rent, top deed, final elimination and comeback", () => {
  const g = game();
  recordRentReceipt(g, 39, "a", "b", 600, NOW + 5);
  recordRentReceipt(g, 3, "c", "b", 8, NOW + 6);
  g.winnerId = "b";
  g.insights!.worstRank = { b: 4 };
  const before = structuredClone(g);
  g.players[2]!.bankrupt = true;
  g.players[2]!.forfeited = true;
  recordMatchMilestones(before, g, NOW + 7);

  const recap = matchRecap(g);
  assert.ok(recap.some(line => line.includes("Biggest rent") && line.includes("$600")));
  assert.ok(recap.some(line => line.includes("Top deed") && line.includes("Boardwalk")));
  assert.ok(recap.some(line => line.includes("forfeited")));
  assert.ok(recap.some(line => line.includes("Comeback") && line.includes("rank 4")));
});
