import type { Sql } from "../db.ts";
import { normalizeUsername, usernamePrefix, usernameReserved } from "./usernames.ts";

type Db = Pick<Sql, "query">;
export type PlayerAccount = { playerId: string; username: string; usernameChosen: boolean; version: number; name: string; token: string };
type Row = { player_id: string; username: string; username_chosen: boolean; version: number; status: string; name: string; token: string };

export function requireRealPlayer(id: string): void {
  if (!id || id === "dev-user" || id === "protocol" || id.startsWith("bot-")) throw new Error("Sign in with a player account");
}

/** Durable limiter shared by serverless instances; callers own a transaction. */
export async function limitPlayerRequest(sql: Db, actor: string, scope: string, limit: number, seconds: number): Promise<void> {
  const rows = await sql.query(
    `INSERT INTO player_request_limits(actor,scope,window_start,count) VALUES($1,$2,clock_timestamp(),1)
     ON CONFLICT(actor,scope) DO UPDATE SET
       count=CASE WHEN player_request_limits.window_start <= clock_timestamp()-($4*interval '1 second') THEN 1 ELSE player_request_limits.count+1 END,
       window_start=CASE WHEN player_request_limits.window_start <= clock_timestamp()-($4*interval '1 second') THEN clock_timestamp() ELSE player_request_limits.window_start END
     WHERE player_request_limits.count<$3 OR player_request_limits.window_start <= clock_timestamp()-($4*interval '1 second') RETURNING count`,
    [actor, scope, limit, seconds],
  );
  if (!rows.length) throw new Error("Too many requests. Please try again later");
}

function view(row: Row): PlayerAccount {
  return { playerId: row.player_id, username: row.username, usernameChosen: row.username_chosen, version: Number(row.version), name: row.name, token: row.token };
}

export async function readPlayerAccount(sql: Db, playerId: string): Promise<PlayerAccount> {
  requireRealPlayer(playerId);
  const [row] = await sql.query<Row>(
    `SELECT p.*,coalesce(w.display_name,u.name) AS name,coalesce(w.token,'hat') AS token
     FROM player_accounts p JOIN "user" u ON u.id=p.player_id LEFT JOIN wallets w ON w.user_id=p.player_id WHERE p.player_id=$1`, [playerId],
  );
  if (!row || row.status !== "active") throw new Error("Player account is unavailable");
  return view(row);
}

export async function usernameAvailability(sql: Db, input: unknown): Promise<{ username: string; available: boolean; reason: string }> {
  const username = normalizeUsername(input);
  if (usernameReserved(username)) return { username, available: false, reason: "Reserved username" };
  const [claim] = await sql.query("SELECT 1 FROM player_username_claims WHERE username=$1 UNION ALL SELECT 1 FROM player_reserved_usernames WHERE username=$1 LIMIT 1", [username]);
  return { username, available: !claim, reason: claim ? "Username is unavailable" : "Username is available" };
}

export async function changeUsername(sql: Db, playerId: string, input: { username: string; expectedVersion: number }): Promise<PlayerAccount> {
  requireRealPlayer(playerId);
  const username = normalizeUsername(input.username);
  if (usernameReserved(username)) throw new Error("That username is reserved");
  if (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 0) throw new Error("Invalid profile version");
  const [account] = await sql.query<Row>("SELECT * FROM player_accounts WHERE player_id=$1 FOR UPDATE", [playerId]);
  if (!account || account.status !== "active") throw new Error("Player account is unavailable");
  if (account.username === username) return readPlayerAccount(sql, playerId);
  if (Number(account.version) !== input.expectedVersion) throw new Error("Your profile changed. Refresh before trying again");
  await limitPlayerRequest(sql, playerId, "username-change", 5, 86400);
  const [reserved] = await sql.query("SELECT 1 FROM player_reserved_usernames WHERE username=$1", [username]);
  if (reserved) throw new Error("That username is reserved");
  const [claim] = await sql.query<{ player_id: string }>(
    "INSERT INTO player_username_claims(username,player_id) VALUES($1,$2) ON CONFLICT(username) DO NOTHING RETURNING player_id", [username, playerId],
  );
  // Retired handles cannot be reassigned, including a racing claim by a peer.
  if (!claim) throw new Error("Username is unavailable");
  await sql.query("UPDATE player_accounts SET username=$2,username_chosen=true,version=version+1 WHERE player_id=$1", [playerId, username]);
  await sql.query("INSERT INTO player_account_events(player_id,kind,metadata) VALUES($1,'username-changed',$2::jsonb)", [playerId, JSON.stringify({ before: account.username, after: username })]);
  return readPlayerAccount(sql, playerId);
}

export async function discoverPlayers(sql: Db, input: string): Promise<PlayerAccount[]> {
  const prefix = usernamePrefix(input);
  const pattern = `${prefix.replaceAll("_", "!_")}%`;
  const rows = await sql.query<Row>(
    `SELECT p.*,coalesce(w.display_name,u.name) AS name,coalesce(w.token,'hat') AS token
     FROM player_accounts p JOIN "user" u ON u.id=p.player_id LEFT JOIN wallets w ON w.user_id=p.player_id
     WHERE p.status='active' AND p.username_chosen AND p.username LIKE $1 ESCAPE '!' ORDER BY p.username LIMIT 10`, [pattern],
  );
  return rows.map(view);
}
