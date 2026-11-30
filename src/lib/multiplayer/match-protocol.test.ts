import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { emptyLobby, reduce } from "../game/engine.ts";
import type { Action, GameState, TokenId } from "../game/types.ts";
import { standings } from "../game/match-insights.ts";
import { applyPracticeRequest, isOlderSnapshot, type PracticeReceipts } from "./match-protocol.ts";
import { spectatorState } from "./spectator-state.ts";
import { practiceRematch } from "../game/rematch.ts";
import { useSession } from "../game/session.ts";

const NOW = 1_800_000_000_000;
function game() {
  return reduce(emptyLobby({ hostId: "a", roomCode: "FIVE", now: NOW }), {
    type: "start", hostId: "a", roomCode: "FIVE", mode: "normal", seed: 42,
    players: ["a", "b", "c", "d", "e"].map((id, i) => ({ id, name: id, token: ["hat", "car", "dog", "cat", "shoe"][i] as TokenId, isBot: false, wallet: id })),
  }, { actorId: "a", now: NOW }).state;
}
const request = (g: GameState, action: Action) => ({ actionId: randomUUID(), expectedRevision: g.revision ?? 0, action });

test("practice rematch resets holdings and rejects delayed moves from the previous game", () => {
  const previous = game();
  const delayed = request(previous, { type: "roll" });
  previous.phase = "game_over";
  previous.winnerId = "a";
  previous.lots[1]!.ownerId = "a";
  previous.players[1]!.bankrupt = true;
  const next = practiceRematch(previous, NOW + 1000, 17);
  assert.equal(next.phase, "awaiting_roll");
  assert.equal(next.lots[1]!.ownerId, null);
  assert.ok(next.players.every(p => !p.bankrupt && p.cash === 1500));
  assert.deepEqual(next.players.map(p => p.id), previous.players.map(p => p.id));
  assert.equal(next.revision, (previous.revision ?? 0) + 1);
  assert.equal(applyPracticeRequest(next, "a", delayed, {}, NOW + 1001).ok, false);
  assert.throws(() => practiceRematch(next, NOW + 2000, 18), /Finish/);
});

test("five simultaneous clients cannot overwrite a newer host state; reconnect converges all five", async () => {
  let host = game();
  const snapshots = Array.from({ length: 5 }, () => structuredClone(host));
  const receipts: PracticeReceipts = {};
  const results = await Promise.all(snapshots.map(async (snapshot, i) => {
    const result = applyPracticeRequest(host, "abcde"[i]!, request(snapshot, { type: "react", reaction: "respect" }), receipts, NOW + 1);
    if (result.ok) host = result.state;
    return result;
  }));
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal(results.filter((r) => r.error?.includes("Stale")).length, 4);
  for (let i = 0; i < 5; i++) {
    assert.equal(isOlderSnapshot(host, snapshots[i]!), true);
    snapshots[i] = JSON.parse(JSON.stringify(host));
    assert.deepEqual(standings(snapshots[i]!), standings(host));
  }
  assert.equal(host.turnDeadline, snapshots[0]!.turnDeadline);
  assert.equal(host.players.length, 5);
});

test("lost purchase response retries once after host reload; changed payload and stale next move fail", () => {
  let host = game(); host.phase = "awaiting_buy"; host.landedSpaceId = 3;
  let receipts: PracticeReceipts = {};
  const buy = request(host, { type: "buy" });
  const first = applyPracticeRequest(host, "a", buy, receipts, NOW + 1);
  assert.equal(first.ok, true); host = first.state;
  ({ state: host, receipts } = JSON.parse(JSON.stringify({ state: host, receipts })));
  const retry = applyPracticeRequest(host, "a", buy, receipts, NOW + 2);
  assert.equal(retry.ok, true);
  assert.equal(retry.state.players[0]!.cash, 1440);
  assert.equal(standings(retry.state)[0]!.purchased, 1);
  assert.equal(applyPracticeRequest(host, "a", { ...buy, action: { type: "end_turn" } }, receipts, NOW + 3).ok, false);
  assert.equal(applyPracticeRequest(host, "a", { ...buy, actionId: randomUUID() }, receipts, NOW + 3).ok, false);
  assert.strictEqual(retry.state, host);
});

test("insufficient balances reject purchases, auctions, buildings and trades atomically", () => {
  for (const action of [{ type: "buy" }, { type: "auction_bid", amount: 5 }, { type: "build", spaceId: 1 }, { type: "propose_trade", toId: "b", offerCash: 50, requestCash: 0, offerProps: [], requestProps: [] }] as Action[]) {
    const g = game(); g.players[0]!.cash = 0;
    g.phase = action.type === "buy" ? "awaiting_buy" : "post_move"; g.landedSpaceId = 3;
    if (action.type === "build") { g.lots[1]!.ownerId = "a"; g.lots[3]!.ownerId = "a"; }
    if (action.type === "auction_bid") {
      g.phase = "awaiting_buy";
      const opened = reduce(g, { type: "decline_buy" }, { actorId: "a", now: NOW });
      Object.assign(g, opened.state);
      g.players.find((p) => p.id === g.auction!.awaitingId)!.cash = 0;
    }
    const actor = g.auction?.awaitingId ?? "a";
    const before = structuredClone(g);
    const result = applyPracticeRequest(g, actor, request(g, action), {}, NOW + 1);
    assert.equal(result.ok, false, action.type);
    assert.deepEqual(result.state, before);
    assert.ok(result.state.players.every((p) => p.cash >= 0));
  }
});

test("forged state, unseated actors, client-selected dice and early timeouts are rejected", () => {
  const g = game(), receipts = {};
  assert.equal(applyPracticeRequest(g, "outsider", request(g, { type: "roll" }), receipts, NOW).ok, false);
  assert.equal(applyPracticeRequest(g, "a", { ...request(g, { type: "roll" }), state: {} }, receipts, NOW).ok, false);
  assert.equal(applyPracticeRequest(g, "a", request(g, { type: "shot_clock" }), receipts, g.turnDeadline! - 1).ok, false);
  assert.equal(applyPracticeRequest(g, "a", { ...request(g, { type: "roll" }), action: { type: "roll", diceOverride: [6, 6] } }, receipts, NOW).ok, false);
});

test("late responses after reconnection or leaving cannot regress or resurrect the session", async () => {
  const original = game(); useSession.getState().hydrate(original, "a");
  let deliver!: (g: GameState) => void;
  const transport = { push: () => new Promise<GameState>(resolve => { deliver = resolve; }), tick: async () => original };
  useSession.getState().setTransport(transport);
  assert.equal(useSession.getState().dispatch({ type: "roll" }), true);
  const fresh = { ...structuredClone(original), revision: 8 };
  useSession.getState().hydrate(fresh, "a");
  deliver({ ...structuredClone(original), revision: 2 }); await Promise.resolve();
  assert.equal(useSession.getState().state!.revision, 8);
  assert.equal(useSession.getState().pending, false);
  useSession.getState().dispatch({ type: "roll" });
  useSession.getState().quit(); deliver(fresh); await Promise.resolve();
  assert.equal(useSession.getState().state, null);
});
test("spectator projection strips wallet addresses, rng and undealt cards without mutating the host state", () => {
  const host = game();
  host.chanceDeck = ["future-chance"];
  host.chestDeck = ["future-chest"];
  const view = spectatorState(host);
  assert.ok(view.players.every(player => player.wallet === ""));
  assert.equal(view.rng, 0);
  assert.deepEqual(view.chanceDeck, []);
  assert.deepEqual(view.chestDeck, []);
  assert.ok(host.players.every(player => player.wallet !== ""));
  assert.deepEqual(host.chanceDeck, ["future-chance"]);
});
