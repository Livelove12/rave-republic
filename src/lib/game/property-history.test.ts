import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyLobby, reduce } from "./engine.ts";
import { PROPERTY_ACTIVITY_LIMIT, recordRentReceipt } from "./property-history.ts";
import type { Action, GameState } from "./types.ts";

const NOW = 1_800_000_000_000;
function start(now = NOW): GameState {
  return reduce(emptyLobby({ hostId: "a", roomCode: "DEED", now }), {
    type: "start", hostId: "a", roomCode: "DEED", seed: 42, mode: "normal",
    players: ["a", "b", "c"].map((id, i) => ({ id, name: id.toUpperCase(), token: (["hat", "car", "dog"] as const)[i]!, isBot: false, wallet: id })),
  }, { actorId: "a", now }).state;
}
function act(g: GameState, action: Action, actorId = "a", diceOverride?: [number, number]) {
  const result = reduce(g, action, { actorId, now: NOW + 1000, diceOverride });
  assert.equal(result.ok, true, result.error);
  return result.state;
}
const stats = (g: GameState, id: number) => g.propertyHistory!.spaces[id]!;

test("deed income is independent for each new match and never inherited from a prior game", () => {
  const first = start();
  recordRentReceipt(first, 3, "a", "b", 4, NOW + 1);
  const second = start(NOW + 100);
  assert.equal(stats(first, 3).rentCollected, 4);
  assert.equal(stats(second, 3).rentCollected, 0);
  assert.equal(stats(second, 3).paymentCount, 0);
  assert.deepEqual(stats(second, 3).activity, []);
  assert.equal(second.propertyHistory!.fromStart, true);
  assert.equal(second.propertyHistory!.trackingSince, NOW + 100);
});

test("actual rent receipts stay with the land through owner changes; purchases and trades do not count as income", () => {
  let g = start();
  g.lots[3]!.ownerId = "b";
  g = act(g, { type: "roll" }, "a", [1, 2]);
  assert.equal(stats(g, 3).rentCollected, 4);
  g.currentPlayerIndex = 1;
  g.phase = "awaiting_roll";
  g = act(g, { type: "propose_trade", toId: "c", offerCash: 50, offerProps: [3], requestCash: 10, requestProps: [] }, "b");
  g = act(g, { type: "respond_trade", accept: true }, "c");
  assert.equal(stats(g, 3).rentCollected, 4);
  assert.equal(stats(g, 3).activity[0]!.kind, "owner");
  g.currentPlayerIndex = 0;
  g.phase = "awaiting_roll";
  g.players[0]!.position = 0;
  g = act(g, { type: "roll" }, "a", [1, 2]);
  assert.equal(stats(g, 3).rentCollected, 8);
  assert.equal(stats(g, 3).paymentCount, 2);
  assert.deepEqual(stats(g, 3).activity.filter((e) => e.kind === "rent").map((e) => [e.toName, e.amount]), [["C", 4], ["B", 4]]);

  let bought = start();
  bought = act(bought, { type: "roll" }, "a", [1, 2]);
  bought = act(bought, { type: "buy" });
  assert.equal(stats(bought, 3).rentCollected, 0);
  assert.equal(stats(bought, 3).activity[0]!.kind, "owner");
});

test("unpaid rent is not earned; liquidation followed by full payment records one receipt and survives save/reload", () => {
  let g = start();
  g.lots[3]!.ownerId = "b";
  g.lots[5]!.ownerId = "a";
  g.players[0]!.cash = 1;
  g = act(g, { type: "roll" }, "a", [1, 2]);
  assert.equal(g.pendingDebt?.spaceId, 3);
  assert.equal(stats(g, 3).rentCollected, 0);
  g = JSON.parse(JSON.stringify(g));
  g = act(g, { type: "mortgage", spaceId: 5 });
  assert.equal(g.pendingDebt, null); // Explicit liquidation settles affordable debt atomically.
  assert.equal(stats(g, 3).rentCollected, 4);
  assert.equal(stats(g, 3).paymentCount, 1);
  const replay = reduce(g, { type: "pay_debt" }, { actorId: "a", now: NOW + 2000 });
  assert.equal(replay.ok, false);
  assert.strictEqual(replay.state, g);
});

test("rent bankruptcy records only recovered cash, not the unpaid bill or transferred deed value", () => {
  let g = start();
  g.lots[39] = { ownerId: "b", houses: 5, mortgaged: false };
  g.lots[1] = { ownerId: "a", houses: 1, mortgaged: false };
  g.lots[3] = { ownerId: "a", houses: 1, mortgaged: false };
  g.players[0]!.cash = 1;
  g.players[0]!.position = 36;
  g = act(g, { type: "roll" }, "a", [1, 2]);
  assert.equal(g.pendingDebt?.amount, 2000);
  assert.equal(stats(g, 39).rentCollected, 0);
  g = act(g, { type: "declare_bankruptcy" });
  assert.equal(g.players[1]!.cash, 1551);
  assert.equal(stats(g, 39).rentCollected, 51);
  assert.equal(stats(g, 39).activity[0]!.kind, "rent");
  const receipt = stats(g, 39).activity[0]!;
  assert.equal(receipt.kind === "rent" && receipt.recovered, true);
  assert.equal(stats(g, 1).rentCollected, 0);
  assert.equal(stats(g, 3).rentCollected, 0);
  assert.equal(g.lots[1]!.ownerId, "b");
  assert.equal(g.lots[1]!.houses, 0);
});

test("no rent receipt for a mortgage, self landing, tax or Bank card; development records actual buildings", () => {
  for (const [ownerId, mortgaged] of [["a", false], ["b", true]] as const) {
    const initial = start(); initial.lots[3] = { ownerId, houses: 0, mortgaged };
    const moved = act(initial, { type: "roll" }, "a", [1, 2]);
    assert.equal(stats(moved, 3).rentCollected, 0);
  }
  let g = start();
  g = act(g, { type: "roll" }, "a", [1, 3]);
  assert.equal(Object.values(g.propertyHistory!.spaces).reduce((sum, p) => sum + p.rentCollected, 0), 0);
  g.phase = "card_drawn";
  g.pendingCard = { deck: "chest", cardId: "cc-bday" };
  g = act(g, { type: "acknowledge_card" });
  assert.equal(Object.values(g.propertyHistory!.spaces).reduce((sum, p) => sum + p.rentCollected, 0), 0);
  g.lots[1]!.ownerId = "a"; g.lots[3]!.ownerId = "a";
  g.phase = "post_move";
  g = act(g, { type: "build", spaceId: 1 });
  assert.deepEqual(stats(g, 1).activity[0], { kind: "buildings", at: NOW + 1000, before: 0, after: 1, id: g.propertyHistory!.nextId });
});

test("recent history is bounded without losing the match total or rewriting payer/owner names", () => {
  let g = start();
  for (let i = 0; i < 40; i++) recordRentReceipt(g, 3, "a", "b", 4, NOW + i);
  assert.equal(stats(g, 3).rentCollected, 160);
  assert.equal(stats(g, 3).paymentCount, 40);
  assert.equal(stats(g, 3).activity.length, PROPERTY_ACTIVITY_LIMIT);
  const receipts = structuredClone(stats(g, 3).activity);
  g = act(g, { type: "rename", name: "Renamed" }, "b");
  assert.deepEqual(stats(g, 3).activity, receipts);
});

test("legacy saved matches declare partial tracking and do not infer totals from the short text log", () => {
  let g = start();
  delete g.propertyHistory;
  g.log.unshift({ id: 99, at: NOW, text: "A pays 999 rent to B." });
  g.lots[3]!.ownerId = "b";
  g = act(g, { type: "roll" }, "a", [1, 2]);
  assert.equal(g.propertyHistory!.fromStart, false);
  assert.equal(g.propertyHistory!.trackingSince, NOW + 1000);
  assert.equal(stats(g, 3).rentCollected, 4);
  assert.equal(g.players[1]!.cash, 1504);
});
