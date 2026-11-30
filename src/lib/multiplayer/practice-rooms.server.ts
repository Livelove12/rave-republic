import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Sql } from "../db.ts";
import { expireInactivePracticeRooms } from "./room-lifecycle.server.ts";

const keySchema = z.string().regex(/^[a-f0-9]{64}$/);
const bodySchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("create"), key: keySchema, hostName: z.string().trim().min(1).max(18), limit: z.number().int().min(2).max(5) }),
  z.object({ op: z.literal("update"), key: keySchema, code: z.string().regex(/^[A-F0-9]{8}$/), occupied: z.number().int().min(0).max(5), status: z.enum(["open", "playing", "closed"]) }),
  z.object({ op: z.literal("activity"), key: keySchema, code: z.string().regex(/^[A-F0-9]{8}$/) }),
]);

function json(value: unknown, status = 200) {
  return Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
}

export async function handlePracticeRooms(request: Request, database?: Sql, now = Date.now()): Promise<Response> {
  try {
    const sql = database ?? await (await import("@/lib/db")).getSql();
    await expireInactivePracticeRooms(sql, now);
    if (request.method === "GET") {
      const rows = await sql.query<{ code: string; host_name: string; player_limit: number; occupied: number; status: "open" | "playing" }>(
        "SELECT code, host_name, player_limit, occupied, status FROM public_practice_rooms WHERE status = 'open' OR (status = 'playing' AND last_seen > now() - interval '45 seconds') ORDER BY created_at DESC LIMIT 80",
      );
      return json({ rooms: rows.map((r) => ({ code: r.code, hostName: r.host_name, limit: Number(r.player_limit), occupied: Number(r.occupied), status: r.status })) });
    }
    if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(request.url).origin) return json({ error: "Cross-origin room updates are not allowed" }, 403);
    const fetchSite = request.headers.get("sec-fetch-site");
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") return json({ error: "Cross-site room updates are not allowed" }, 403);
    const text = await request.text();
    if (text.length > 2048) return json({ error: "Room request too large" }, 413);
    let input: unknown;
    try { input = JSON.parse(text); } catch { return json({ error: "Invalid room request" }, 400); }
    const parsed = bodySchema.safeParse(input);
    if (!parsed.success) return json({ error: "Invalid room settings" }, 400);
    const data = parsed.data;
    const hash = createHash("sha256").update(data.key).digest("hex");
    if (data.op === "create") {
      const [counts] = await sql.query<{ open_count: number; recent_count: number }>(
        `SELECT
           count(*) FILTER (WHERE status = 'open')::integer AS open_count,
           count(*) FILTER (WHERE created_at > now() - interval '60 seconds')::integer AS recent_count
         FROM public_practice_rooms WHERE host_key_hash = $1`,
        [hash],
      );
      if ((counts?.open_count ?? 0) >= 5 || (counts?.recent_count ?? 0) >= 10) {
        return json({ error: "Too many practice rooms created. Wait before creating another." }, 429);
      }
      const code = randomBytes(4).toString("hex").toUpperCase();
      await sql.query("INSERT INTO public_practice_rooms (code, host_key_hash, host_name, player_limit, occupied, status, creator_last_active_at) VALUES ($1,$2,$3,$4,1,'open',$5)", [code, hash, data.hostName, data.limit, new Date(now).toISOString()]);
      return json({ code }, 201);
    }
    if (data.op === "activity") {
      const active = await sql.query<{ status: string }>(
        "UPDATE public_practice_rooms SET creator_last_active_at=$3::timestamptz WHERE code=$1 AND host_key_hash=$2 AND status='open' RETURNING status",
        [data.code, hash, new Date(now).toISOString()],
      );
      if (active.length) return json({ ok: true, status: active[0]!.status });
    } else {
    const updated = await sql.query<{ code: string }>(
      "UPDATE public_practice_rooms SET occupied = LEAST($3, player_limit), status = $4, last_seen = now() WHERE code = $1 AND host_key_hash = $2 AND status != 'closed' AND (status != 'playing' OR $4 != 'open') RETURNING code",
      [data.code, hash, data.occupied, data.status],
    );
    if (updated.length) return json({ ok: true, status: data.status });
    }
    const [owned] = await sql.query<{ status: string }>("SELECT status FROM public_practice_rooms WHERE code=$1 AND host_key_hash=$2", [data.code, hash]);
    if (owned?.status === "closed") return json({ ok: true, status: "closed" });
    if (owned?.status === "playing" && data.op === "activity") return json({ ok: true, status: "playing" });
    return json({ error: "Room ownership could not be verified" }, 403);
  } catch (err) {
    console.error("[rooms] Directory error", err);
    return json({ error: "Room directory is temporarily unavailable. Try again." }, 503);
  }
}
