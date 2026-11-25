import type { Sql } from "../db.ts";
import { TOKENS, type TokenId } from "../game/types.ts";

export type RankingCategory = "reputation" | "wins" | "win_rate";

export interface LeaderboardSourceRow {
  userId: string;
  name: string;
  username: string | null;
  status: string | null;
  token: string;
  reputation: number;
  wins: number;
  totalGames: number;
}

export interface LeaderboardEntry {
  rank: number;
  name: string;
  username: string | null;
  token: TokenId;
  reputation: number;
  wins: number;
  totalGames: number;
  winRatePct: number;
  isYou: boolean;
}

export interface LeaderboardResponse {
  category: RankingCategory;
  periodLabel: "All-time standings";
  totalRankedPlayers: number;
  entries: LeaderboardEntry[];
  currentPlayer: LeaderboardEntry | null;
}

function safeToken(raw: string): TokenId {
  return (TOKENS as readonly string[]).includes(raw) ? (raw as TokenId) : "hat";
}

function winRate(wins: number, totalGames: number): number {
  if (totalGames <= 0) return 0;
  return Math.round((wins / totalGames) * 1000) / 10;
}

/** Rank real player standings without fabricating stats or exposing private IDs. */
export function rankLeaderboardRows(
  rows: LeaderboardSourceRow[],
  category: RankingCategory,
  viewerUserId: string | null,
  limit = 50,
): LeaderboardResponse {
  const eligible = rows.filter((row) => {
    if (!row.userId || row.userId === "protocol" || row.userId.startsWith("bot-")) return false;
    if (row.status && row.status !== "active") return false;
    if (category === "win_rate" && row.totalGames < 1) return false;
    return true;
  });

  const sorted = [...eligible].sort((a, b) => {
    if (category === "wins") {
      if (b.wins !== a.wins) return b.wins - a.wins;
      if (b.reputation !== a.reputation) return b.reputation - a.reputation;
      if (b.totalGames !== a.totalGames) return b.totalGames - a.totalGames;
      return a.name.localeCompare(b.name);
    }
    if (category === "win_rate") {
      const rateA = a.totalGames > 0 ? a.wins / a.totalGames : 0;
      const rateB = b.totalGames > 0 ? b.wins / b.totalGames : 0;
      if (rateB !== rateA) return rateB - rateA;
      if (b.wins !== a.wins) return b.wins - a.wins;
      if (b.totalGames !== a.totalGames) return b.totalGames - a.totalGames;
      if (b.reputation !== a.reputation) return b.reputation - a.reputation;
      return a.name.localeCompare(b.name);
    }
    // Default: "reputation"
    if (b.reputation !== a.reputation) return b.reputation - a.reputation;
    if (b.wins !== a.wins) return b.wins - a.wins;
    if (b.totalGames !== a.totalGames) return b.totalGames - a.totalGames;
    return a.name.localeCompare(b.name);
  });

  const ranked: LeaderboardEntry[] = sorted.map((row, index) => ({
    rank: index + 1,
    name: row.name,
    username: row.username,
    token: safeToken(row.token),
    reputation: row.reputation,
    wins: row.wins,
    totalGames: row.totalGames,
    winRatePct: winRate(row.wins, row.totalGames),
    isYou: Boolean(viewerUserId && row.userId === viewerUserId),
  }));

  const currentPlayer = ranked.find((entry) => entry.isYou) ?? null;

  return {
    category,
    periodLabel: "All-time standings",
    totalRankedPlayers: ranked.length,
    entries: ranked.slice(0, Math.max(1, limit)),
    currentPlayer,
  };
}

/** Query non-PII standings from wallets + player_accounts and return ranked results. */
export async function readLeaderboard(
  sql: Pick<Sql, "query">,
  category: RankingCategory,
  viewerUserId: string | null,
  limit = 50,
): Promise<LeaderboardResponse> {
  const rows = await sql.query<{
    user_id: string;
    display_name: string | null;
    token: string | null;
    reputation_score: number | string;
    wins: number | string;
    total_games: number | string;
    username: string | null;
    username_chosen: boolean | null;
    status: string | null;
  }>(
    `SELECT w.user_id, w.display_name, w.token, w.reputation_score, w.wins, w.total_games,
            p.username, p.username_chosen, p.status
       FROM wallets w
       LEFT JOIN player_accounts p ON p.player_id = w.user_id
      WHERE (p.status IS NULL OR p.status = 'active')
        AND w.user_id <> 'protocol'
        AND w.user_id NOT LIKE 'bot-%'`,
  );

  const normalized: LeaderboardSourceRow[] = rows.map((row) => ({
    userId: row.user_id,
    name: row.display_name?.trim() || "Player",
    username: row.username_chosen && row.username ? row.username : null,
    status: row.status,
    token: row.token ?? "hat",
    reputation: Number(row.reputation_score) || 0,
    wins: Number(row.wins) || 0,
    totalGames: Number(row.total_games) || 0,
  }));

  return rankLeaderboardRows(normalized, category, viewerUserId, limit);
}
