import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { automaticTurnActor, emptyLobby, minAuctionBid, reduce } from "./engine.ts";
import { botAction } from "./bots.ts";
import { assetValue } from "./rules.ts";
import { SHOT_CLOCK_MS, type Action, type GameState } from "./types.ts";

const NOW = 1_800_000_000_000;
function start(auctions = false): GameState {
  const result = reduce(emptyLobby({ hostId: "a", roomCode: "TEST", now: NOW }), {
    type: "start", players: ["a", "b", "c"].map((id, i) => ({ id, name: id, token: ["hat", "car", "dog"][i] as "hat" | "car" | "dog", isBot: false, wallet: id })),
    mode: "normal", hostId: "a", roomCode: "TEST", houseRules: { auctions, freeParkingJackpot: false }, seed: 42,
  }, { actorId: "a", now: NOW });
  assert.equal(result.ok, true);
  return result.state;
}
function act(g: GameState, action: Action, actorId = g.players[g.currentPlayerIndex]!.id, now = g.lastUpdated, dice: [number, number] = [1, 2]) {
  const r = reduce(g, action, { actorId, now, diceOverride: dice });
  assert.equal(r.ok, true, r.error);
  return r.state;
}
function expire(g: GameState, dice: [number, number] = [1, 2]) {
  return act(g, { type: "shot_clock" }, "c", g.turnDeadline!, dice);
}
function finishAuto(g: GameState, dice: [number, number] = [1, 2]) {
  let guard = 0;
  while (automaticTurnActor(g)) {
    assert.ok(++guard < 100, "automatic play must terminate");
    const job = botAction(g)!;
    assert.equal(job.action.type, "shot_clock");
    g = act(g, job.action, job.actorId, g.lastUpdated + 1, dice);
  }
  return g;
}
function nextAda(g: GameState) {
  let guard = 0;
  while (g.players[g.currentPlayerIndex]!.id !== "a" && g.phase !== "game_over") {
    assert.ok(++guard < 10);
    // Exercise actual legal rolls/landings rather than moving turn indices.
    g = act(g, { type: g.phase === "jail_turn" ? "jail_roll" : "roll" });
    if (g.phase === "awaiting_buy") g = act(g, { type: "decline_buy" });
    if (g.phase === "card_drawn") g = act(g, { type: "acknowledge_card" });
    g = act(g, { type: "end_turn" });
  }
  return g;
}

describe("existing turn clock inactivity lifecycle", () => {
  it("auction bids rise in fives and reject equal, smaller, invalid or unaffordable bids", () => {
    let g = start(true);
    g = act(g, { type: "roll" });
    g = act(g, { type: "decline_buy" });
    assert.equal(minAuctionBid(g), 5);
    g = act(g, { type: "auction_bid", amount: 5 }, g.auction!.awaitingId);
    assert.equal(g.auction!.highBid, 5);
    assert.equal(minAuctionBid(g), 10);
    const actorId = g.auction!.awaitingId;
    for (const amount of [5, 9, Number.NaN, Number.POSITIVE_INFINITY, 10.5, 100000]) {
      assert.equal(reduce(g, { type: "auction_bid", amount }, { actorId, now: g.lastUpdated }).ok, false);
    }
    g = act(g, { type: "auction_bid", amount: 10 }, actorId);
    assert.equal(g.auction!.highBid, 10);
  });
  it("does nothing before the unchanged 90-second deadline, including subsequent inactive turns", () => {
    let g = start();
    assert.equal(SHOT_CLOCK_MS, 90_000);
    assert.equal(g.turnDeadline, NOW + SHOT_CLOCK_MS);
    const early = reduce(g, { type: "shot_clock" }, { actorId: "b", now: g.turnDeadline! - 1 });
    assert.equal(early.ok, false);
    assert.equal(early.state, g);
    assert.equal("inactivity" in g.players[0]!, false);
    assert.equal(botAction(g), null);
    g = finishAuto(expire(g));
    assert.equal(g.players[0]!.inactivity?.consecutiveAutoTurns, 1);
    g = nextAda(g);
    assert.equal(automaticTurnActor(g), null);
    assert.equal(botAction(g), null);
    assert.equal(reduce(g, { type: "shot_clock" }, { actorId: "a", now: g.turnDeadline! - 1 }).ok, false);
  });

  it("counts three distinct turns, keeps the original holdings and uses bank forfeiture rules", () => {
    let g = start();
    g.players[0]!.position = 39; // First automatic roll passes GO, changing cash.
    g.lots[1] = { ownerId: "a", houses: 2, mortgaged: false };
    g.lots[3] = { ownerId: "a", houses: 0, mortgaged: true };
    const originalTotal = assetValue(g, g.players[0]!);
    g = expire(g);
    const snapshot = structuredClone(g.players[0]!.inactivity!.holdings);
    assert.equal(snapshot.total, originalTotal);
    assert.equal(snapshot.cash, 1500);
    assert.equal(snapshot.deeds.length, 2);
    assert.equal(g.players[0]!.cash, 1700);
    assert.equal(g.players[0]!.inactivity?.consecutiveAutoTurns, 0, "a roll is not a complete turn");
    g = finishAuto(g);
    assert.equal(g.players[0]!.inactivity?.consecutiveAutoTurns, 1);
    assert.equal(g.players[0]!.bankrupt, false);
    g = finishAuto(expire(nextAda(g)));
    assert.equal(g.players[0]!.inactivity?.consecutiveAutoTurns, 2);
    assert.equal(g.players[0]!.bankrupt, false);
    g = finishAuto(expire(nextAda(g)));
    const player = g.players[0]!;
    assert.equal(player.inactivity?.consecutiveAutoTurns, 3);
    assert.equal(player.forfeited, true);
    assert.equal(player.bankrupt, true);
    assert.deepEqual(player.inactivity!.holdings, snapshot);
    assert.equal(player.inactivity!.forfeitedHoldings, snapshot.total);
    assert.equal(g.lots[1]!.ownerId, null);
    assert.equal(g.lots[3]!.mortgaged, false);
    assert.equal(g.players[g.currentPlayerIndex]!.id, "b", "normal turn order is preserved");
    assert.equal(automaticTurnActor(g), null);
  });

  it("three doubles remain ONE automatically completed turn and still send the player to jail", () => {
    let g = finishAuto(expire(start(), [1, 1]), [1, 1]);
    assert.equal(g.players[0]!.inJail, true);
    assert.equal(g.players[0]!.inactivity?.consecutiveAutoTurns, 1);
    assert.equal(g.players[0]!.forfeited, undefined);
    assert.equal(g.turnsPlayed, 1);
    g = nextAda(g);
    assert.equal(g.phase, "jail_turn");
    assert.equal(botAction(g), null, "next jailed turn still waits for the normal clock");
    g = finishAuto(expire(g));
    assert.equal(g.players[0]!.inactivity?.consecutiveAutoTurns, 2);
  });

  it("a manually completed return resets the sequence; renames and failed moves do not", () => {
    let g = nextAda(finishAuto(expire(start())));
    const previous = structuredClone(g.players[0]!.inactivity);
    g = act(g, { type: "rename", name: "Returned" });
    assert.deepEqual(g.players[0]!.inactivity, previous);
    const rejected = reduce(g, { type: "end_turn" }, { actorId: "a", now: g.lastUpdated });
    assert.equal(rejected.ok, false);
    assert.deepEqual(rejected.state.players[0]!.inactivity, previous);
    g = act(g, { type: "roll" });
    if (g.phase === "awaiting_buy") g = act(g, { type: "decline_buy" });
    assert.deepEqual(g.players[0]!.inactivity, previous, "partial manual progress is not a reset");
    g = act(g, { type: "end_turn" });
    assert.equal(g.players[0]!.inactivity, undefined);
    g = expire(nextAda(g));
    assert.ok(g.players[0]!.inactivity!.holdings.capturedAt > previous!.holdings.capturedAt);
    g = finishAuto(g);
    assert.equal(g.players[0]!.inactivity!.consecutiveAutoTurns, 1);
  });

  it("manual return during auto-play reclaims control but must finish the turn to reset", () => {
    let g = expire(start());
    assert.equal(g.phase, "awaiting_buy");
    const snapshot = structuredClone(g.players[0]!.inactivity!.holdings);
    g = act(g, { type: "buy" });
    assert.equal(automaticTurnActor(g), null);
    assert.deepEqual(g.players[0]!.inactivity!.holdings, snapshot);
    g = act(g, { type: "end_turn" });
    assert.equal(g.players[0]!.inactivity, undefined);
  });

  it("auction decisions from another player's turn never count as that bidder's automatic turn", () => {
    let g = start(true);
    g = act(g, { type: "roll" });
    g = act(g, { type: "decline_buy" });
    assert.equal(g.phase, "auction");
    const bidder = g.auction!.awaitingId;
    assert.notEqual(bidder, "a");
    g = expire(g);
    assert.equal(g.players.find(p => p.id === bidder)!.inactivity, undefined);
    assert.equal(g.automaticTurn, undefined);
    assert.equal(g.turnsPlayed ?? 0, 0);
  });

  it("auto-play pauses for other human decisions, preserving their own shot clocks", () => {
    let g = expire(start(true));
    g = finishAuto(g);
    assert.equal(g.phase, "auction");
    assert.notEqual(g.auction!.awaitingId, "a");
    assert.equal(g.players[0]!.inactivity!.consecutiveAutoTurns, 0);
    assert.equal(automaticTurnActor(g), null);
    assert.equal(reduce(g, { type: "shot_clock" }, { actorId: "a", now: g.turnDeadline! - 1 }).ok, false);
    while (g.phase === "auction" && !automaticTurnActor(g)) g = act(g, { type: "auction_pass" }, g.auction!.awaitingId);
    assert.equal(automaticTurnActor(g), "a");
    g = finishAuto(g);
    assert.equal(g.players[0]!.inactivity!.consecutiveAutoTurns, 1);
  });

  it("save/reload preserves the original inactivity snapshot and cannot arm a future turn", () => {
    const g = expire(start());
    const restored = JSON.parse(JSON.stringify(g)) as GameState;
    assert.deepEqual(restored.players[0]!.inactivity, g.players[0]!.inactivity);
    assert.equal(automaticTurnActor(restored), "a");
    restored.automaticTurn!.turn++;
    assert.equal(automaticTurnActor(restored), null);
  });
});
