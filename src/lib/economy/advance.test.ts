import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyQuoteToBalances,
  quoteAdvance,
  settleAdvance,
  spendableGc,
  voidAdvance,
} from "./advance.ts";

describe("gc advance", () => {
  it("quotes 20% of 5000 GC with an 8% fee", () => {
    const q = quoteAdvance(5000, 0, 0);
    assert.equal(q.ok, true);
    if (!q.ok) return;
    assert.equal(q.principal, 1000);
    assert.equal(q.fee, 80);
    assert.equal(q.extraMm, 1000);
    assert.equal(q.totalLock, 1080);
  });

  it("rejects quotes below the 1,000 GC unlock", () => {
    const q = quoteAdvance(999, 0, 0);
    assert.equal(q.ok, false);
    if (q.ok) return;
    assert.equal(q.error, "Advance unlocks at 1,000 GC");
  });

  it("rejects a second advance while one is open", () => {
    const q = quoteAdvance(5000, 0, 1);
    assert.equal(q.ok, false);
    if (q.ok) return;
    assert.equal(q.error, "Advance already open");
  });

  it("quotes 200 principal and 16 fee on 1000 spendable GC", () => {
    const q = quoteAdvance(1000, 0, 0);
    assert.equal(q.ok, true);
    if (!q.ok) return;
    assert.equal(q.principal, 200);
    assert.equal(q.fee, 16);
    assert.equal(q.extraMm, 200);
    assert.equal(q.totalLock, 216);
  });

  it("locks principal+fee on take and restores on settle without minting", () => {
    const before = { gc: 5000, locked: 0, borrowed: 0 };
    const q = quoteAdvance(before.gc, before.locked, before.borrowed);
    assert.equal(q.ok, true);
    if (!q.ok) return;
    const taken = applyQuoteToBalances(before, q);
    assert.equal(taken.gc, 5000);
    assert.equal(taken.locked, 1080);
    assert.equal(taken.borrowed, 1000);

    const settled = settleAdvance(taken, q.principal, q.fee);
    assert.equal(settled.gc, 3920);
    assert.equal(settled.locked, 0);
    assert.equal(settled.borrowed, 0);
    assert.ok(settled.gc <= before.gc);
  });

  it("never mints — gc after settle is at most gc before take", () => {
    const before = { gc: 1000, locked: 0, borrowed: 0 };
    const q = quoteAdvance(before.gc, before.locked, before.borrowed);
    assert.equal(q.ok, true);
    if (!q.ok) return;
    const taken = applyQuoteToBalances(before, q);
    const settled = settleAdvance(taken, q.principal, q.fee);
    assert.ok(settled.gc <= before.gc);
    assert.equal(settled.gc, before.gc - q.totalLock);
  });

  it("treats locked GC as unspendable collateral", () => {
    assert.equal(spendableGc(5000, 1000), 4000);
    assert.equal(spendableGc(100, 250), 0);
    const q = quoteAdvance(5000, 1000, 0);
    assert.equal(q.ok, true);
    if (!q.ok) return;
    assert.equal(q.principal, 800);
    assert.equal(q.fee, 64);
    assert.equal(q.totalLock, 864);
  });

  it("errors when nothing is spendable", () => {
    const q = quoteAdvance(1000, 1000, 0);
    assert.equal(q.ok, false);
    if (q.ok) return;
    assert.equal(q.error, "Nothing to advance");
  });

  it("clamps settle at zero and never mints from negative inputs", () => {
    const settled = settleAdvance({ gc: 10, locked: 5, borrowed: 4 }, 100, 20);
    assert.equal(settled.gc, 0);
    assert.equal(settled.locked, 0);
    assert.equal(settled.borrowed, 0);
    const noMint = settleAdvance({ gc: 100, locked: 10, borrowed: 8 }, -50, -10);
    assert.equal(noMint.gc, 100);
  });

  it("voids an unused line without debiting GC", () => {
    const before = { gc: 5000, locked: 0, borrowed: 0 };
    const q = quoteAdvance(before.gc, before.locked, before.borrowed);
    assert.equal(q.ok, true);
    if (!q.ok) return;
    const taken = applyQuoteToBalances(before, q);
    const voided = voidAdvance(taken, q.principal, q.fee);
    assert.equal(voided.gc, 5000);
    assert.equal(voided.locked, 0);
    assert.equal(voided.borrowed, 0);
  });
});
