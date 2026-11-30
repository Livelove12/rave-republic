import assert from "node:assert/strict";
import test from "node:test";
import { buildRivalries } from "./rivalries.ts";
import type { MatchHistoryEntry, MatchHistoryPlayer } from "./types.ts";

function player(userId: string, rank: number, netWorth: number, extra: Partial<MatchHistoryPlayer> = {}): MatchHistoryPlayer {
  return { userId, name: userId, isBot: false, bankrupt: false, forfeited: false, rank, netWorth, ...extra };
}

function match(
  matchId: string,
  endedAt: string,
  players: MatchHistoryPlayer[],
  extra: Partial<MatchHistoryEntry> = {},
): MatchHistoryEntry {
  return {
    matchId,
    roomId: `r-${matchId}`,
    status: "settled",
    stakeTier: "street",
    mode: "normal",
    currencyMode: "practice_gc",
    startedAt: endedAt,
    endedAt,
    winnerId: players[0]?.userId ?? null,
    winnerName: players[0]?.name ?? null,
    winnerUsername: null,
    won: players[0]?.userId === "me",
    rank: players.find((p) => p.userId === "me")?.rank ?? null,
    gcPayout: 0,
    forfeited: false,
    bankrupt: false,
    players,
    ...extra,
  };
}

test("rivalry records aggregate wins, losses and draws per opponent", () => {
  const history = [
    match("m1", "2026-01-01T00:00:00.000Z", [player("me", 1, 4000), player("rival", 2, 2000)]),
    match("m2", "2026-01-02T00:00:00.000Z", [player("rival", 1, 3500), player("me", 2, 1800)]),
    match("m3", "2026-01-03T00:00:00.000Z", [player("me", 1, 2500), player("rival", 1, 2500)]),
    match("m4", "2026-01-04T00:00:00.000Z", [player("me", 1, 5000), player("other", 2, 1000)]),
  ];
  const [rival, other] = buildRivalries(history, "me");
  assert.equal(rival?.opponentId, "rival");
  assert.equal(rival?.matches, 3);
  assert.equal(rival?.wins, 1);
  assert.equal(rival?.losses, 1);
  assert.equal(rival?.draws, 1);
  assert.equal(rival?.lastResult, "draw");
  assert.equal(rival?.lastPlayedAt, "2026-01-03T00:00:00.000Z");
  assert.equal(rival?.netWorthEdge, 300);
  assert.equal(other?.opponentId, "other");
  assert.equal(other?.wins, 1);
});

test("live matches and matches without this account are ignored", () => {
  const history = [
    match("live", "2026-02-01T00:00:00.000Z", [player("me", 1, 4000), player("rival", 2, 2000)], { status: "live" }),
    match("outsider", "2026-02-02T00:00:00.000Z", [player("a", 1, 4000), player("b", 2, 2000)]),
  ];
  assert.deepEqual(buildRivalries(history, "me"), []);
});

test("rivalry ordering prefers most played, then most recent", () => {
  const history = [
    match("a1", "2026-03-01T00:00:00.000Z", [player("me", 1, 10), player("a", 2, 5)]),
    match("b1", "2026-03-02T00:00:00.000Z", [player("me", 1, 10), player("b", 2, 5)]),
    match("b2", "2026-03-03T00:00:00.000Z", [player("me", 1, 10), player("b", 2, 5)]),
    match("c1", "2026-03-04T00:00:00.000Z", [player("me", 1, 10), player("c", 2, 5)]),
  ];
  assert.deepEqual(buildRivalries(history, "me").map((r) => r.opponentId), ["b", "c", "a"]);
  assert.deepEqual(buildRivalries(history, "me", 1).map((r) => r.opponentId), ["b"]);
});
