import type { Sql } from "../db.ts";

export const CREATOR_INACTIVITY_MS = 5 * 60_000;

export async function authenticatedRoomInactive(sql: Pick<Sql, "query">, room: {
  id: string; status: string; expiry_at: string | Date; player_limit: number | string;
}, now = Date.now()): Promise<boolean> {
  if (room.status !== "open" || new Date(room.expiry_at).getTime() > now) return false;
  const [row] = await sql.query<{ count: string | number }>("SELECT count(*) AS count FROM room_seats WHERE room_id=$1", [room.id]);
  return Number(row?.count ?? 0) < Number(room.player_limit);
}

/** Database-time transition, safe across serverless instances and closed tabs.
 * Evaluated by existing room/relay polling, not a second browser countdown.
 * Full rooms retain their existing deal/start process; live games are excluded.
 */
export async function expireInactivePracticeRooms(sql: Sql, now = Date.now(), code?: string): Promise<void> {
  await sql.query(
    `UPDATE public_practice_rooms SET status='closed'
     WHERE status='open' AND occupied < player_limit
       AND creator_last_active_at <= $1::timestamptz - interval '5 minutes'
       AND ($2::text IS NULL OR code=$2)`,
    [new Date(now).toISOString(), code ?? null],
  );
}

/** Older unlisted invite rooms remain compatible. A listed cancelled room cannot
 * be rejoined via its old URL or continue relaying gameplay messages. */
export async function practiceRoomClosed(sql: Sql, room: string): Promise<boolean> {
  if (!/^demo-[A-F0-9]{8}$/.test(room)) return false;
  const code = room.slice(5);
  await expireInactivePracticeRooms(sql, Date.now(), code);
  const [row] = await sql.query<{ status: string }>("SELECT status FROM public_practice_rooms WHERE code=$1", [code]);
  return row?.status === "closed";
}
