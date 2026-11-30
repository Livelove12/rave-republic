import { assetValue } from "../game/rules.ts";
import type { GameState } from "../game/types.ts";
import type { Payout } from "./settlement.ts";
import type { MatchHistoryEntry, MatchHistoryPlayer } from "./types.ts";

type QuerySql = {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
};

export interface ResolvedRoomAccount {
  accountId: string;
  username?: string;
  usernameChosen: boolean;
}

async function hasPlayerAccountsTable(sql: QuerySql): Promise<boolean> {
  const rows = await sql.query<{ present: boolean }>(
    "select to_regclass('public.player_accounts') is not null as present",
  );
  return Boolean(rows[0]?.present);
}

/**
 * Resolve an authenticated human user to their existing immutable account ID
 * (`player_accounts.player_id`). Provider subjects and mutable usernames never
 * replace ownership keys in rooms or live matches.
 */
export async function resolveRoomAccount(sql: QuerySql, userId: string): Promise<ResolvedRoomAccount> {
  if (!userId || userId === "protocol" || userId.startsWith("bot-")) {
    throw new Error("Sign in with a player account");
  }
  if (!(await hasPlayerAccountsTable(sql))) {
    return { accountId: userId, username: undefined, usernameChosen: false };
  }
  const rows = await sql.query<{
    player_id: string;
    username: string;
    username_chosen: boolean;
    status: string;
  }>(
    "select player_id, username, username_chosen, status from player_accounts where player_id = $1",
    [userId],
  );
  const row = rows[0];
  if (row) {
    if (row.status !== "active") throw new Error("Player account is unavailable");
    return {
      accountId: row.player_id,
      username: row.username,
      usernameChosen: Boolean(row.username_chosen),
    };
  }
  if (userId === "dev-user") {
    return { accountId: "dev-user", username: undefined, usernameChosen: false };
  }
  throw new Error("Sign in with a player account");
}

/** Batch-load current usernames for a set of account IDs from `player_accounts`. */
export async function loadUsernamesById(sql: QuerySql, ids: string[]): Promise<Record<string, string>> {
  const unique = [...new Set(ids.filter((id) => id && !id.startsWith("bot-") && id !== "protocol"))];
  if (unique.length === 0) return {};
  if (!(await hasPlayerAccountsTable(sql))) return {};
  const rows = await sql.query<{ player_id: string; username: string }>(
    "select player_id, username from player_accounts where player_id = any($1::text[])",
    [unique],
  );
  const out: Record<string, string> = {};
  for (const row of rows) out[row.player_id] = row.username;
  return out;
}

/**
 * Attach each human player's current `@username` from `player_accounts` to a
 * view copy of `GameState` without mutating ownership keys (`player.id`) or
 * persisted engine state hashes.
 */
export async function hydrateStateUsernames(sql: QuerySql, state: GameState): Promise<GameState> {
  const humanIds = state.players.filter((p) => !p.isBot).map((p) => p.id);
  const usernames = await loadUsernamesById(sql, humanIds);
  if (Object.keys(usernames).length === 0) return state;
  return {
    ...state,
    players: state.players.map((p) =>
      p.isBot
        ? p
        : usernames[p.id]
          ? { ...p, username: usernames[p.id] }
          : p,
    ),
  };
}

function asJson<T>(v: unknown): T | null {
  if (v == null) return null;
  if (typeof v === "string") return JSON.parse(v) as T;
  return v as T;
}

function iso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v ?? "");
}

/**
 * Load match history associated strictly with an account ID (`player_accounts.player_id`)
 * via `room_seats`, resolving current usernames for all human seats and winners.
 */
export async function loadPlayerMatchHistory(
  sql: QuerySql,
  playerId: string,
  limit = 30,
): Promise<MatchHistoryEntry[]> {
  const safeLimit = Math.max(1, Math.min(100, Math.round(limit)));
  const rows = await sql.query<{
    match_id: string;
    room_id: string;
    status: string;
    winner_id: string | null;
    started_at: string | Date;
    ended_at: string | Date | null;
    state: unknown;
    payouts: unknown;
    stake_tier: string;
    mode: string | null;
    has_wager: boolean;
  }>(
    `select m.id as match_id,
            m.room_id,
            m.status,
            m.winner_id,
            m.started_at,
            m.ended_at,
            m.state,
            m.payouts,
            r.stake_tier,
            r.mode,
            exists(select 1 from room_wager_terms t where t.room_id = r.id) as has_wager
       from room_seats rs
       join matches m on m.room_id = rs.room_id
       join rooms r on r.id = rs.room_id
      where rs.user_id = $1
        and not rs.is_bot
      order by coalesce(m.ended_at, m.started_at) desc, m.started_at desc
      limit $2`,
    [playerId, safeLimit],
  );

  const parsed = rows.map((row) => ({
    row,
    state: asJson<GameState>(row.state),
    payouts: asJson<Payout[]>(row.payouts),
  }));

  const accountIds: string[] = [];
  for (const item of parsed) {
    if (item.row.winner_id) accountIds.push(item.row.winner_id);
    if (item.state) {
      for (const p of item.state.players) {
        if (!p.isBot) accountIds.push(p.id);
      }
    }
  }
  const usernames = await loadUsernamesById(sql, accountIds);

  const payoutByMatchId = new Map<string, { txSignature: string | null; status: string }>();
  if (parsed.length > 0) {
    const [outboxReg] = await sql.query<{ has_outbox: boolean }>(
      "SELECT to_regclass('direct_payout_outbox') IS NOT NULL AS has_outbox",
    );
    if (outboxReg?.has_outbox) {
      const matchIds = parsed.map(({ row }) => row.match_id);
      const payoutRows = await sql.query<{
        match_id: string;
        tx_signature: string | null;
        status: string;
      }>(
        `SELECT match_id, tx_signature, status
           FROM direct_payout_outbox
          WHERE user_id = $1
            AND match_id = ANY($2::text[])
            AND idempotency_key LIKE 'direct-payout:%'`,
        [playerId, matchIds],
      );
      for (const p of payoutRows) {
        payoutByMatchId.set(p.match_id, { txSignature: p.tx_signature, status: p.status });
      }
    }
  }

  return parsed.map(({ row, state, payouts }): MatchHistoryEntry => {
    const ranked = state
      ? [...state.players]
          .map((p, seat) => ({
            p,
            seat,
            netWorth: p.bankrupt ? 0 : assetValue(state, p),
          }))
          .sort((a, b) => Number(a.p.bankrupt) - Number(b.p.bankrupt) || b.netWorth - a.netWorth || a.seat - b.seat)
      : [];

    const players: MatchHistoryPlayer[] = ranked.map((entry, idx) => ({
      userId: entry.p.id,
      name: entry.p.name,
      username: entry.p.isBot ? undefined : (usernames[entry.p.id] ?? entry.p.username),
      isBot: entry.p.isBot,
      bankrupt: entry.p.bankrupt,
      forfeited: Boolean(entry.p.forfeited),
      rank: idx + 1,
      netWorth: entry.netWorth,
    }));

    const mine = players.find((p) => p.userId === playerId);
    const myPayout = payouts?.find((p) => p.userId === playerId);
    const winnerId = row.winner_id ?? state?.winnerId ?? null;
    const winnerPlayer = winnerId ? players.find((p) => p.userId === winnerId) : undefined;
    const directPayout = payoutByMatchId.get(row.match_id);

    return {
      matchId: row.match_id,
      roomId: row.room_id,
      status: row.status,
      stakeTier: row.stake_tier as MatchHistoryEntry["stakeTier"],
      mode: row.mode === "timed" ? "timed" : "normal",
      currencyMode: row.has_wager ? "spl_wager" : "practice_gc",
      startedAt: iso(row.started_at),
      endedAt: row.ended_at ? iso(row.ended_at) : null,
      winnerId,
      winnerName: winnerPlayer?.name ?? null,
      winnerUsername: winnerId ? (usernames[winnerId] ?? winnerPlayer?.username ?? null) : null,
      won: Boolean(winnerId && winnerId === playerId && row.status === "settled"),
      rank: myPayout?.rank ?? mine?.rank ?? null,
      gcPayout: myPayout ? Number(myPayout.gc) : 0,
      forfeited: Boolean(mine?.forfeited),
      bankrupt: Boolean(mine?.bankrupt),
      players,
      payoutTxSignature: directPayout?.txSignature ?? null,
      payoutStatus: directPayout?.status ?? null,
    };
  });
}
