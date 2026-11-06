import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { handlePracticeRooms } from "./practice-rooms.server.ts";
import { authenticatedRoomInactive, CREATOR_INACTIVITY_MS, expireInactivePracticeRooms, practiceRoomClosed } from "./room-lifecycle.server.ts";

const NOW = 1_800_000_000_000;
const key = "a".repeat(64);
async function setup() {
  const db = new PGlite();
  await db.exec(await readFile(new URL("../../../migrations/0006_public_practice_rooms.sql", import.meta.url), "utf8"));
  await db.exec("CREATE TABLE rooms(id text, status text, expiry_at timestamptz, player_limit integer); CREATE TABLE room_seats(room_id text,user_id text)");
  const migration = await readFile(new URL("../../../migrations/0010_room_inactivity.sql", import.meta.url), "utf8");
  await db.exec(migration);
  await db.exec(migration);
  const sql = { query: async (query: string, params: unknown[] = []) => (await db.query(query, params)).rows } as Sql;
  async function request(body?: object, now = NOW) {
    const response = await handlePracticeRooms(new Request("https://rave.test/api/rooms", body ? { method: "POST", headers: { origin: "https://rave.test" }, body: JSON.stringify(body) } : {}), sql, now);
    return { status: response.status, body: await response.json() };
  }
  const created = await request({ op: "create", key, hostName: "Host", limit: 2 });
  assert.equal(created.status, 201);
  return { db, sql, request, code: created.body.code as string };
}

describe("waiting room creator inactivity", () => {
  it("stays open until exactly five consecutive minutes, then cancels once and cannot reopen", async () => {
    const { db, sql, request, code } = await setup();
    try {
      assert.equal(CREATOR_INACTIVITY_MS, 300_000);
      assert.equal((await request(undefined, NOW + 299_999)).body.rooms.length, 1);
      assert.equal((await request(undefined, NOW + 300_000)).body.rooms.length, 0);
      await expireInactivePracticeRooms(sql, NOW + 300_001);
      const reopen = await request({ op: "update", key, code, occupied: 2, status: "playing" }, NOW + 300_001);
      assert.equal(reopen.body.status, "closed");
      assert.equal((await db.query<{ status: string }>("SELECT status FROM public_practice_rooms")).rows[0]!.status, "closed");
      assert.equal(await practiceRoomClosed(sql, `demo-${code}`), true, "cancelled invite cannot keep relaying");
      assert.equal(await practiceRoomClosed(sql, "demo-OLDINV"), false, "legacy unlisted rooms retain compatibility");
    } finally { await db.close(); }
  });

  it("creator activity resets the deadline, but directory heartbeats and guest activity do not", async () => {
    const { db, request, code } = await setup();
    try {
      const heartbeat = await request({ op: "update", key, code, occupied: 1, status: "open" }, NOW + 200_000);
      assert.equal(heartbeat.status, 200);
      assert.equal((await request({ op: "activity", key: "b".repeat(64), code }, NOW + 250_000)).status, 403);
      assert.equal((await request({ op: "activity", key, code }, NOW + 299_000)).status, 200);
      assert.equal((await request(undefined, NOW + 300_000)).body.rooms.length, 1);
      assert.equal((await request(undefined, NOW + 598_999)).body.rooms.length, 1);
      assert.equal((await request(undefined, NOW + 599_000)).body.rooms.length, 0);
      assert.equal((await request({ op: "activity", key, code }, NOW + 600_000)).body.status, "closed");
    } finally { await db.close(); }
  });

  it("room filling before the deadline preserves the existing start process; active games never use this rule", async () => {
    const { db, request, code } = await setup();
    try {
      assert.equal((await request({ op: "update", key, code, occupied: 2, status: "open" }, NOW + 299_999)).body.status, "open");
      assert.equal((await request(undefined, NOW + 310_000)).body.rooms.length, 1);
      assert.equal((await request({ op: "update", key, code, occupied: 2, status: "playing" }, NOW + 310_000)).body.status, "playing");
      const ongoing = await request({ op: "update", key, code, occupied: 1, status: "playing" }, NOW + 900_000);
      assert.equal(ongoing.body.status, "playing");
      assert.equal((await db.query<{ status: string }>("SELECT status FROM public_practice_rooms")).rows[0]!.status, "playing");
      assert.equal((await request({ op: "update", key, code, occupied: 1, status: "open" }, NOW + 900_001)).status, 403);
    } finally { await db.close(); }
  });

  it("filling at or after the cancellation boundary does not rescue an inactive room", async () => {
    const { db, request, code } = await setup();
    try {
      assert.equal((await request({ op: "update", key, code, occupied: 2, status: "playing" }, NOW + 300_000)).body.status, "closed");
    } finally { await db.close(); }
  });

  it("authenticated rooms use the same inactivity boundary, but exempt full, started and already cancelled rooms", async () => {
    const { db, sql } = await setup();
    try {
      const room = { id: "AUTH", status: "open", expiry_at: new Date(NOW + CREATOR_INACTIVITY_MS), player_limit: 2 };
      await sql.query("INSERT INTO room_seats VALUES ($1,$2)", [room.id, "host"]);
      assert.equal(await authenticatedRoomInactive(sql, room, NOW + 299_999), false);
      assert.equal(await authenticatedRoomInactive(sql, room, NOW + 300_000), true);
      const refreshed = { ...room, expiry_at: new Date(NOW + 500_000) };
      assert.equal(await authenticatedRoomInactive(sql, refreshed, NOW + 300_000), false);
      await sql.query("INSERT INTO room_seats VALUES ($1,$2)", [room.id, "guest"]);
      assert.equal(await authenticatedRoomInactive(sql, room, NOW + 600_000), false);
      assert.equal(await authenticatedRoomInactive(sql, { ...room, status: "live" }, NOW + 900_000), false);
      assert.equal(await authenticatedRoomInactive(sql, { ...room, status: "expired" }, NOW + 900_000), false);
    } finally { await db.close(); }
  });
});
