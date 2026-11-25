import assert from "node:assert/strict";
import test from "node:test";
import type { ExactUsd } from "../../lib/economy/basket-values.ts";
import { computeInGamePortfolio, formatWithdrawalStatus } from "./game-wallet-holdings.ts";

function usd(micros: bigint): ExactUsd {
  return {
    numeratorMicros: micros.toString(),
    denominator: "1",
    display: `$${(Number(micros) / 1_000_000).toFixed(2)}`,
  };
}

test("computeInGamePortfolio returns $0.00 and null performance when basket is empty", () => {
  const summary = computeInGamePortfolio([], null);
  assert.equal(summary.heroSplDisplay, "$0.00");
  assert.equal(summary.livePortfolioUsd, null);
  assert.equal(summary.referencePortfolioUsd, null);
  assert.equal(summary.perfDeltaUsd, null);
  assert.equal(summary.perfDeltaPct, null);
  assert.equal(summary.hasReservedSpl, false);
});

test("computeInGamePortfolio computes positive and negative live-vs-entry performance", () => {
  const gain = computeInGamePortfolio(
    [
      {
        availableAtoms: "10000000",
        reservedAtoms: "0",
        liveMark: {
          network: "mainnet-beta",
          mint: "mint1",
          availableAtoms: "10000000",
          status: "fresh",
          currentUsd: usd(12_500_000n),
        },
      },
    ],
    { availableReferenceUsd: usd(10_000_000n) },
  );
  assert.equal(gain.heroSplDisplay, "$12.50");
  assert.equal(gain.perfDeltaUsd, 2.5);
  assert.equal(gain.perfDeltaPct, 25);

  const loss = computeInGamePortfolio(
    [
      {
        availableAtoms: "10000000",
        reservedAtoms: "500000",
        liveMark: {
          network: "mainnet-beta",
          mint: "mint1",
          availableAtoms: "10000000",
          status: "fresh",
          currentUsd: usd(8_000_000n),
        },
      },
    ],
    { availableReferenceUsd: usd(10_000_000n) },
  );
  assert.equal(loss.heroSplDisplay, "$8.00");
  assert.equal(loss.perfDeltaUsd, -2);
  assert.equal(loss.perfDeltaPct, -20);
  assert.equal(loss.hasReservedSpl, true);
});

test("computeInGamePortfolio falls back to entry reference USD and hides delta when live marks are unavailable", () => {
  const summary = computeInGamePortfolio(
    [
      {
        availableAtoms: "5000000",
        reservedAtoms: "0",
        liveMark: {
          network: "mainnet-beta",
          mint: "mint1",
          availableAtoms: "5000000",
          status: "unavailable",
          currentUsd: null,
        },
      },
    ],
    { availableReferenceUsd: usd(5_000_000n) },
  );
  assert.equal(summary.heroSplDisplay, "$5.00");
  assert.equal(summary.livePortfolioUsd, null);
  assert.equal(summary.perfDeltaUsd, null);
  assert.equal(summary.perfDeltaPct, null);
});

test("formatWithdrawalStatus maps settlement statuses to display labels and tones", () => {
  assert.deepEqual(formatWithdrawalStatus("confirmed"), { label: "Confirmed", tone: "ok" });
  assert.deepEqual(formatWithdrawalStatus("failed"), { label: "Failed", tone: "warn" });
  assert.deepEqual(formatWithdrawalStatus("submitted"), { label: "Submitted", tone: "neutral" });
  assert.deepEqual(formatWithdrawalStatus("dispatching"), { label: "Dispatching", tone: "neutral" });
  assert.deepEqual(formatWithdrawalStatus("queued"), { label: "Queued", tone: "neutral" });
});
