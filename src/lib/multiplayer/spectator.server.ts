import type { Sql } from "../db.ts";
import type { GameState } from "../game/types.ts";
import { spectatorState } from "./spectator-state.ts";

/** Public read-only route. No settlement, clock ticking or seat claiming. */
export async function readPublicMatch(sql: Pick<Sql, "query">, room: string) {
  if (!/^[A-Z0-9]{1,8}$/.test(room)) return null;
  const [row] = await sql.query<{ state: GameState | string }>(
    `SELECT m.state FROM matches m JOIN rooms r ON r.id=m.room_id
     WHERE r.id=$1 AND r.visibility='public' AND r.status IN ('live','settled')`, [room]);
  return row ? spectatorState(typeof row.state === "string" ? JSON.parse(row.state) : row.state) : null;
}
