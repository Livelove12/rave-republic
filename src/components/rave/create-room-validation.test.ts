import assert from "node:assert/strict";
import test from "node:test";
import {
  summarizeCreateRoomDraft,
  validateCreateRoomDraft,
  type CreateRoomDraft,
} from "./create-room-validation.ts";

function makeDraft(overrides: Partial<CreateRoomDraft> = {}): CreateRoomDraft {
  return {
    mode: "account",
    hostName: "Baron",
    token: "hat",
    playerLimit: 4,
    ruleset: "classic",
    tier: "street",
    useUsdEntry: false,
    usdEntry: "",
    wagerEnabled: false,
    ...overrides,
  };
}

test("validateCreateRoomDraft accepts clean account and demo defaults", () => {
  const acct = validateCreateRoomDraft(makeDraft());
  assert.equal(acct.valid, true);
  assert.equal(acct.cleanHostName, "Baron");
  assert.equal(acct.cleanUsdEntry, undefined);

  const demo = validateCreateRoomDraft(makeDraft({ mode: "demo", playerLimit: 2 }));
  assert.equal(demo.valid, true);
  assert.equal(demo.cleanHostName, "Baron");
});

test("validateCreateRoomDraft reports inline errors for hostName and seat count", () => {
  const emptyName = validateCreateRoomDraft(makeDraft({ hostName: "   " }));
  assert.equal(emptyName.valid, false);
  assert.match(emptyName.errors.hostName ?? "", /host display name/i);

  const longName = validateCreateRoomDraft(makeDraft({ hostName: "X".repeat(19) }));
  assert.equal(longName.valid, false);
  assert.match(longName.errors.hostName ?? "", /18 characters/);

  const badSeats = validateCreateRoomDraft(makeDraft({ playerLimit: 6 }));
  assert.equal(badSeats.valid, false);
  assert.match(badSeats.errors.playerLimit ?? "", /2 and 5/);
});

test("validateCreateRoomDraft validates USD entry only when enabled and active", () => {
  const ignoredInDemo = validateCreateRoomDraft(
    makeDraft({ mode: "demo", wagerEnabled: true, useUsdEntry: true, usdEntry: "bad" }),
  );
  assert.equal(ignoredInDemo.valid, true);

  const badUsd = validateCreateRoomDraft(
    makeDraft({ mode: "account", wagerEnabled: true, useUsdEntry: true, usdEntry: "0" }),
  );
  assert.equal(badUsd.valid, false);
  assert.match(badUsd.errors.usdEntry ?? "", /valid USD amount/i);

  const tooManyDecimals = validateCreateRoomDraft(
    makeDraft({ mode: "account", wagerEnabled: true, useUsdEntry: true, usdEntry: "5.123" }),
  );
  assert.equal(tooManyDecimals.valid, false);

  const validUsd = validateCreateRoomDraft(
    makeDraft({ mode: "account", wagerEnabled: true, useUsdEntry: true, usdEntry: "12.50" }),
  );
  assert.equal(validUsd.valid, true);
  assert.equal(validUsd.cleanUsdEntry, "12.50");
});

test("summarizeCreateRoomDraft produces clean summary metadata for each room mode", () => {
  const demo = summarizeCreateRoomDraft(makeDraft({ mode: "demo", playerLimit: 3 }));
  assert.equal(demo.modeLabel, "Public demo room");
  assert.equal(demo.entryLabel, "Free demo");
  assert.equal(demo.seatsLabel, "3 players");

  const usd = summarizeCreateRoomDraft(
    makeDraft({ mode: "account", wagerEnabled: true, useUsdEntry: true, usdEntry: "5", clearingMode: "friend_clearing" }),
  );
  assert.equal(usd.modeLabel, "Funded SPL room");
  assert.equal(usd.clearingLabel, "Friend Clearing (9% Fee)");
  assert.equal(usd.entryLabel, "$5.00 USD (SPL)");

  const cappedFriend = validateCreateRoomDraft(
    makeDraft({
      mode: "account",
      wagerEnabled: true,
      useUsdEntry: true,
      usdEntry: "5",
      clearingMode: "friend_clearing",
      friendClearingRemaining: 0,
    }),
  );
  assert.equal(cappedFriend.valid, false);
  assert.match(cappedFriend.errors.clearingMode ?? "", /0 left today/i);
});
