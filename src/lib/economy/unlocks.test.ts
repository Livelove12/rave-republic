import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { bankerTier, canBorrow, canEnterTier, canHostCustom, UNLOCKS } from "./unlocks.ts";

describe("progression gates", () => {
  it("street is free and club needs 50 GC", () => {
    assert.equal(canEnterTier(0, 0), true);
    assert.equal(canEnterTier(49, UNLOCKS.club), false);
    assert.equal(canEnterTier(50, UNLOCKS.club), true);
  });

  it("keeps banker and borrow locked until the GC gate", () => {
    assert.equal(bankerTier(100), 0);
    assert.equal(canBorrow(999), false);
    assert.equal(canBorrow(1000), true);
    assert.equal(canHostCustom(400), true);
    assert.equal(bankerTier(2500), 1);
    assert.equal(bankerTier(10000), 3);
  });
});
