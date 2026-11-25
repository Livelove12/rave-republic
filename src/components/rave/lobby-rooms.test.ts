import assert from "node:assert/strict";
import test from "node:test";
import { classifyLobbyRoom, filterLobbyRooms, mapPracticeRoomToLobby, type LobbyRoom } from "./lobby-rooms.ts";

function makeRoom(overrides: Partial<LobbyRoom> = {}): LobbyRoom {
  return {
    id: "demo:AAAA1111",
    code: "AAAA1111",
    kind: "demo",
    title: "Alice’s table",
    hostLabel: "Alice",
    occupied: 1,
    limit: 4,
    rawStatus: "open",
    youSeated: false,
    entryLabel: "Free demo",
    isFunded: false,
    rulesetLabel: "Classic board",
    settingsChips: ["Classic board", "Free demo"],
    ...overrides,
  };
}

test("classifyLobbyRoom distinguishes waiting, filling fast, active, full, and expired rooms", () => {
  const now = 1_700_000_000_000;

  assert.equal(classifyLobbyRoom(makeRoom({ occupied: 1, limit: 4 }), now).state, "waiting");
  assert.equal(classifyLobbyRoom(makeRoom({ occupied: 1, limit: 4 }), now).joinable, true);

  const filling = classifyLobbyRoom(makeRoom({ occupied: 3, limit: 4 }), now);
  assert.equal(filling.state, "filling");
  assert.equal(filling.label, "Filling fast");
  assert.equal(filling.detail, "1 seat left");
  assert.equal(filling.joinable, true);

  const active = classifyLobbyRoom(makeRoom({ rawStatus: "playing", occupied: 4, limit: 4 }), now);
  assert.equal(active.state, "active");
  assert.equal(active.label, "In game");
  assert.equal(active.joinable, false);

  const full = classifyLobbyRoom(makeRoom({ rawStatus: "open", occupied: 4, limit: 4 }), now);
  assert.equal(full.state, "unavailable");
  assert.equal(full.label, "Full");
  assert.equal(full.joinable, false);

  const expired = classifyLobbyRoom(
    makeRoom({ rawStatus: "open", occupied: 1, limit: 4, expiryAt: new Date(now - 5_000).toISOString() }),
    now,
  );
  assert.equal(expired.state, "unavailable");
  assert.equal(expired.label, "Closed");
  assert.equal(expired.joinable, false);
});

test("filterLobbyRooms filters by search query, status, scope, and seats and sorts filling rooms first", () => {
  const rooms: LobbyRoom[] = [
    mapPracticeRoomToLobby({ code: "WAIT0001", hostName: "Nora", occupied: 1, limit: 4, status: "open" }),
    mapPracticeRoomToLobby({ code: "FILL0002", hostName: "Zed", occupied: 3, limit: 4, status: "open" }),
    mapPracticeRoomToLobby({ code: "LIVE0003", hostName: "Milo", occupied: 2, limit: 2, status: "playing" }),
    makeRoom({
      id: "account:ACCT0004",
      code: "ACCT0004",
      kind: "account",
      title: "USD entry $5.00",
      hostLabel: "@vanguard",
      occupied: 1,
      limit: 2,
      rawStatus: "open",
      isFunded: true,
      entryLabel: "$5.00",
      settingsChips: ["Afters jackpot", "Mainnet SPL"],
    }),
  ];

  // "open" includes waiting and filling, putting filling fast with more occupied seats first.
  const open = filterLobbyRooms(rooms, { query: "", status: "open", scope: "all", seats: 0 });
  assert.deepEqual(
    open.map((r) => r.room.code),
    ["FILL0002", "ACCT0004", "WAIT0001"],
  );

  // "filling" isolates rooms approaching capacity.
  const fillingOnly = filterLobbyRooms(rooms, { query: "", status: "filling", scope: "all", seats: 0 });
  assert.deepEqual(
    fillingOnly.map((r) => r.room.code),
    ["FILL0002", "ACCT0004"],
  );

  // Search matches host, code, and ruleset settings chips.
  const searched = filterLobbyRooms(rooms, { query: "jackpot", status: "all", scope: "all", seats: 0 });
  assert.deepEqual(
    searched.map((r) => r.room.code),
    ["ACCT0004"],
  );

  // Scope + seats filter cleanly.
  const twoSeatActive = filterLobbyRooms(rooms, { query: "", status: "active", scope: "demo", seats: 2 });
  assert.deepEqual(
    twoSeatActive.map((r) => r.room.code),
    ["LIVE0003"],
  );
});
