import assert from "node:assert/strict";
import test from "node:test";
import { OFFICIAL_RULES } from "../../lib/game/house-rules.ts";
import type { RoomView } from "../../lib/rave/types.ts";
import { summarizeWaitingRoom } from "./waiting-room-state.ts";

function makeRoom(overrides: Partial<RoomView> = {}): RoomView {
  return {
    id: "ABC123",
    pubkey: "11111111111111111111111111111111",
    creatorId: "u1",
    creatorName: "Vanguard",
    creatorUsername: "vanguard",
    stakeTier: "street",
    playerLimit: 4,
    minPlayers: 2,
    status: "open",
    expiryAt: new Date(1_700_000_299_000).toISOString(),
    ruleset: "classic",
    entryGc: 0,
    vaultGc: 0,
    seats: [
      { userId: "u1", name: "Vanguard", username: "vanguard", token: "rocket", isBot: false, seat: 0, rulesAccepted: false },
    ],
    youSeated: true,
    youHost: true,
    houseRules: OFFICIAL_RULES,
    rulesStamp: "stamp",
    rulesReady: false,
    youAccepted: false,
    wager: null,
    ...overrides,
  };
}

test("summarizeWaitingRoom handles solo host with vacant seats and countdown", () => {
  const now = 1_700_000_000_000;
  const s = summarizeWaitingRoom(makeRoom(), now);
  assert.equal(s.openSeats, 3);
  assert.equal(s.canHostStart, false);
  assert.match(s.startBlockReason ?? "", /at least 2/);
  assert.equal(s.statusTone, "waiting");
  assert.equal(s.countdownLabel, "4:59");
  assert.equal(s.freeParkingLabel, "Standard");
  assert.equal(s.endConditionLabel, "Last solvent");
});

test("summarizeWaitingRoom enforces rules acceptance when 2+ humans are seated", () => {
  const now = 1_700_000_000_000;
  const pendingRules = summarizeWaitingRoom(
    makeRoom({
      ruleset: "jackpot",
      houseRules: { ...OFFICIAL_RULES, freeParking: "tax", turnLimit: 25 },
      seats: [
        { userId: "u1", name: "Host", token: "hat", isBot: false, seat: 0, rulesAccepted: true },
        { userId: "u2", name: "Guest", token: "car", isBot: false, seat: 1, rulesAccepted: false },
      ],
      rulesReady: false,
    }),
    now,
  );
  assert.equal(pendingRules.needsRulesAccept, true);
  assert.equal(pendingRules.canHostStart, false);
  assert.equal(pendingRules.statusLabel, "Waiting on rules");
  assert.equal(pendingRules.freeParkingLabel, "Tax jackpot");
  assert.equal(pendingRules.endConditionLabel, "25 turns");

  const allReady = summarizeWaitingRoom(
    makeRoom({
      seats: [
        { userId: "u1", name: "Host", token: "hat", isBot: false, seat: 0, rulesAccepted: true },
        { userId: "u2", name: "Guest", token: "car", isBot: false, seat: 1, rulesAccepted: true },
      ],
      rulesReady: true,
    }),
    now,
  );
  assert.equal(allReady.needsRulesAccept, false);
  assert.equal(allReady.canHostStart, true);
  assert.equal(allReady.statusLabel, "Ready to start");
});

test("summarizeWaitingRoom enables start when host fills remaining seats with bots", () => {
  const fullWithBots = summarizeWaitingRoom(
    makeRoom({
      seats: [
        { userId: "u1", name: "Host", token: "hat", isBot: false, seat: 0, rulesAccepted: false },
        { userId: "bot-1", name: "Vega", token: "car", isBot: true, seat: 1 },
        { userId: "bot-2", name: "Orion", token: "dog", isBot: true, seat: 2 },
        { userId: "bot-3", name: "Nyx", token: "cat", isBot: true, seat: 3 },
      ],
      rulesReady: true,
    }),
    1_700_000_350_000,
  );
  assert.equal(fullWithBots.openSeats, 0);
  assert.equal(fullWithBots.canHostStart, true);
  assert.equal(fullWithBots.statusLabel, "Table full · Ready");
  assert.equal(fullWithBots.countdownLabel, "0:00");
});
