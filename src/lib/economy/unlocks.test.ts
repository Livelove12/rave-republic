import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bankerTier, canEnterTier, canHostCustom, UNLOCKS } from "./unlocks.ts";

describe("progression gates", () => {
  it("street is free and club needs 50 GC", () => {
    assert.equal(canEnterTier(0, 0), true);
    assert.equal(canEnterTier(49, UNLOCKS.club), false);
    assert.equal(canEnterTier(50, UNLOCKS.club), true);
  });

  it("keeps banker progression gates separate from overdraft eligibility", () => {
    assert.equal(bankerTier(100), 0);
    assert.equal("borrow" in UNLOCKS, false);
    assert.equal(canHostCustom(400), true);
    assert.equal(bankerTier(2500), 1);
    assert.equal(bankerTier(10000), 3);
  });
});
