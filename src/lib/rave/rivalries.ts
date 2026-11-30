import type { MatchHistoryEntry } from "./types.ts";

export interface RivalryRecord {
  opponentId: string;
  name: string;
  username?: string;
  isBot: boolean;
  wins: number;
  losses: number;
  draws: number;
  matches: number;
  /** Most recent head-to-head result from this account's point of view. */
  lastResult: "win" | "loss" | "draw";
  lastPlayedAt: string;
  /** Cumulative net-worth difference (you minus them) across settled matches. */
  netWorthEdge: number;
}

/**
 * Head-to-head records are derived from settled match history, so they persist
 * with the account and never create a second source of truth for results.
 * Live or unrecorded rooms do not count.
 */
export function buildRivalries(
  matches: MatchHistoryEntry[],
  selfId: string,
  limit = 8,
): RivalryRecord[] {
  const byOpponent = new Map<string, RivalryRecord>();

  for (const match of matches) {
    if (match.status !== "settled") continue;
    const me = match.players.find((p) => p.userId === selfId);
    if (!me) continue;
    for (const opponent of match.players) {
      if (opponent.userId === selfId) continue;
      const result = headToHead(me.rank, opponent.rank);
      const playedAt = match.endedAt ?? match.startedAt;
      const record = byOpponent.get(opponent.userId);
      if (!record) {
        byOpponent.set(opponent.userId, {
          opponentId: opponent.userId,
          name: opponent.name,
          ...(opponent.username ? { username: opponent.username } : {}),
          isBot: opponent.isBot,
          wins: result === "win" ? 1 : 0,
          losses: result === "loss" ? 1 : 0,
          draws: result === "draw" ? 1 : 0,
          matches: 1,
          lastResult: result,
          lastPlayedAt: playedAt,
          netWorthEdge: me.netWorth - opponent.netWorth,
        });
        continue;
      }
      record.matches += 1;
      if (result === "win") record.wins += 1;
      else if (result === "loss") record.losses += 1;
      else record.draws += 1;
      record.netWorthEdge += me.netWorth - opponent.netWorth;
      if (playedAt > record.lastPlayedAt) {
        record.lastPlayedAt = playedAt;
        record.lastResult = result;
        record.name = opponent.name;
        record.isBot = opponent.isBot;
        if (opponent.username) record.username = opponent.username;
      }
    }
  }

  return [...byOpponent.values()]
    .sort((a, b) => b.matches - a.matches || b.lastPlayedAt.localeCompare(a.lastPlayedAt))
    .slice(0, Math.max(0, limit));
}

function headToHead(myRank: number, theirRank: number): "win" | "loss" | "draw" {
  if (myRank === theirRank) return "draw";
  return myRank < theirRank ? "win" : "loss";
}
