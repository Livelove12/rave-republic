import assert from "node:assert/strict";
import test from "node:test";
import { planAccountRematch, type RematchSource } from "./account-rematch.ts";
import { OFFICIAL_RULES, rulesStamp } from "../game/house-rules.ts";

function source(overrides: Partial<RematchSource> = {}): RematchSource {
  return {
    matchStatus: "settled",
    roomId: "ABC123",
    stakeTier: "club",
    playerLimit: 4,
    ruleset: "jackpot",
    houseRules: { ...OFFICIAL_RULES, speedBlitz: true, dealtAtStart: 2, forcedAuctions: true },
    mode: "timed",
    seats: [
      { userId: "host", isBot: false, seat: 0, token: "car", name: "Host" },
      { userId: "bot-1", isBot: true, seat: 1, token: "dog", name: "Dog" },
      { userId: "guest", isBot: false, seat: 2, token: "hat", name: "Guest" },
    ],
    hasWager: false,
    ...overrides,
  };
}

test("rematch preserves the table contract and only re-seats bots", () => {
  const plan = planAccountRematch(source(), "guest");
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  assert.equal(plan.tier, "club");
  assert.equal(plan.playerLimit, 4);
  assert.equal(plan.ruleset, "jackpot");
  assert.equal(plan.mode, "timed");
  assert.equal(plan.token, "hat");
  assert.equal(plan.name, "Guest");
  assert.equal(plan.rules.speedBlitz, true);
  assert.equal(plan.stamp, rulesStamp(plan.rules));
  assert.deepEqual(plan.bots, [{ token: "dog", name: "Dog" }]);
});

test("only a seated human can request a rematch", () => {
  assert.deepEqual(planAccountRematch(source(), "outsider"), {
    ok: false,
    error: "Only seated players can request a rematch",
  });
  assert.deepEqual(planAccountRematch(source(), "bot-1"), {
    ok: false,
    error: "Only seated players can request a rematch",
  });
});

test("unfinished and wager matches never open a rematch", () => {
  assert.deepEqual(planAccountRematch(source({ matchStatus: "live" }), "host"), {
    ok: false,
    error: "Finish the match before a rematch",
  });
  assert.deepEqual(planAccountRematch(source({ hasWager: true }), "host"), {
    ok: false,
    error: "Wager rematches need fresh USD entries. Create a new wager room from the Lobby.",
  });
});

test("rematch clamps an out-of-range seat limit", () => {
  const low = planAccountRematch(source({ playerLimit: 1 }), "host");
  const high = planAccountRematch(source({ playerLimit: 9 }), "host");
  assert.equal(low.ok && low.playerLimit, 2);
  assert.equal(high.ok && high.playerLimit, 5);
});
