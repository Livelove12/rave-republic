import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchPot, splitPot } from "./settlement.ts";

describe("settlement", () => {
  it("gives the full street drip to a solo human", () => {
    assert.deepEqual(splitPot(40, 1), [40]);
    assert.equal(matchPot("street", 1).pot, 40);
  });

  it("splits a club pot after house cut", () => {
    const { pot, house } = matchPot("club", 2);
    assert.equal(house, 5);
    assert.equal(pot, 95);
    const shares = splitPot(pot, 2);
    assert.equal(shares.reduce((a, b) => a + b, 0), pot);
    assert.ok(shares[0]! > shares[1]!);
  });

  it("never mints on paid tiers", () => {
    assert.equal(matchPot("warehouse", 4).pot + matchPot("warehouse", 4).house, 800);
  });
});
