import assert from "node:assert/strict";
import test from "node:test";
import { rankLeaderboardRows, type LeaderboardSourceRow } from "./rankings.server.ts";

const SAMPLE: LeaderboardSourceRow[] = [
  { userId: "protocol", name: "Treasury", username: null, status: "active", token: "hat", reputation: 999, wins: 999, totalGames: 999 },
  { userId: "bot-1", name: "Vega", username: null, status: null, token: "car", reputation: 500, wins: 50, totalGames: 60 },
  { userId: "u-susp", name: "Suspended", username: "bad", status: "suspended", token: "skull", reputation: 400, wins: 40, totalGames: 40 },
  { userId: "u1", name: "Alice", username: "alice", status: "active", token: "hat", reputation: 120, wins: 8, totalGames: 10 },
  { userId: "u2", name: "Bob", username: "bob", status: "active", token: "rocket", reputation: 150, wins: 6, totalGames: 20 },
  { userId: "u3", name: "Cara", username: null, status: "active", token: "dog", reputation: 90, wins: 0, totalGames: 0 },
];

test("rankLeaderboardRows excludes protocol, bots, and suspended players", () => {
  const board = rankLeaderboardRows(SAMPLE, "reputation", "u1");
  assert.equal(board.totalRankedPlayers, 3);
  assert.deepEqual(
    board.entries.map((e) => e.name),
    ["Bob", "Alice", "Cara"],
  );
  assert.equal(board.currentPlayer?.rank, 2);
  assert.equal(board.currentPlayer?.isYou, true);
});

test("rankLeaderboardRows orders by wins and win_rate accurately", () => {
  const byWins = rankLeaderboardRows(SAMPLE, "wins", "u2");
  assert.deepEqual(
    byWins.entries.map((e) => [e.name, e.wins]),
    [
      ["Alice", 8],
      ["Bob", 6],
      ["Cara", 0],
    ],
  );
  assert.equal(byWins.currentPlayer?.rank, 2);

  // Cara has 0 games so she is excluded from win_rate rankings cleanly.
  const byRate = rankLeaderboardRows(SAMPLE, "win_rate", "u3");
  assert.equal(byRate.totalRankedPlayers, 2);
  assert.deepEqual(
    byRate.entries.map((e) => [e.name, e.winRatePct]),
    [
      ["Alice", 80],
      ["Bob", 30],
    ],
  );
  assert.equal(byRate.currentPlayer, null);
});

test("rankLeaderboardRows preserves currentPlayer even outside top limit", () => {
  const board = rankLeaderboardRows(SAMPLE, "reputation", "u3", 2);
  assert.equal(board.entries.length, 2);
  assert.equal(board.totalRankedPlayers, 3);
  assert.equal(board.currentPlayer?.rank, 3);
  assert.equal(board.currentPlayer?.name, "Cara");
});
