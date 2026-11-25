import type { BasketAccountView } from "../../lib/economy/basket-account.server.ts";
import type { ExactUsd } from "../../lib/economy/basket-values.ts";

export interface BasketMarketMarkLike {
  network: string;
  mint: string;
  availableAtoms: string;
  status: "fresh" | "unavailable";
  currentUsd: ExactUsd | null;
}

export interface SplHoldingLike {
  availableAtoms: string;
  reservedAtoms: string;
  liveMark: BasketMarketMarkLike | null;
}

export interface InGamePortfolioSummary {
  livePortfolioUsd: number | null;
  referencePortfolioUsd: number | null;
  perfDeltaUsd: number | null;
  perfDeltaPct: number | null;
  hasReservedSpl: boolean;
  heroSplDisplay: string;
}

function formatUsdSimple(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

/** Convert an integer-rational ExactUsd representation into a JS number when valid. */
export function exactUsdToNumber(usd: ExactUsd): number | null {
  const denom = Number(BigInt(usd.denominator));
  if (!Number.isFinite(denom) || denom <= 0) return null;
  const val = Number(BigInt(usd.numeratorMicros)) / (denom * 1_000_000);
  return Number.isFinite(val) ? val : null;
}

/**
 * Compute portfolio value and performance strictly from in-game SPL assets
 * held in the player's basket (earned through finished Monopoly games).
 */
export function computeInGamePortfolio(
  holdings: SplHoldingLike[],
  basket: Pick<BasketAccountView, "availableReferenceUsd"> | null,
): InGamePortfolioSummary {
  const heldAssets = holdings.filter((a) => BigInt(a.availableAtoms) > 0n);
  const hasReservedSpl = holdings.some((a) => BigInt(a.reservedAtoms) > 0n);

  const freshMarksCoverAll =
    heldAssets.length > 0 &&
    heldAssets.every(
      (a) =>
        a.liveMark?.status === "fresh" &&
        a.liveMark.currentUsd !== null &&
        exactUsdToNumber(a.liveMark.currentUsd) !== null,
    );

  const livePortfolioUsd = freshMarksCoverAll
    ? heldAssets.reduce((sum, a) => sum + (exactUsdToNumber(a.liveMark!.currentUsd!) ?? 0), 0)
    : null;

  const referencePortfolioUsd =
    basket && heldAssets.length > 0 ? exactUsdToNumber(basket.availableReferenceUsd) : null;

  const hasPerformance =
    livePortfolioUsd !== null &&
    referencePortfolioUsd !== null &&
    referencePortfolioUsd > 0;

  const perfDeltaUsd = hasPerformance ? livePortfolioUsd - referencePortfolioUsd : null;
  const perfDeltaPct =
    hasPerformance && perfDeltaUsd !== null ? (perfDeltaUsd / referencePortfolioUsd) * 100 : null;

  const heroSplDisplay =
    livePortfolioUsd !== null
      ? formatUsdSimple(livePortfolioUsd)
      : basket?.availableReferenceUsd.display ?? "$0.00";

  return {
    livePortfolioUsd,
    referencePortfolioUsd,
    perfDeltaUsd,
    perfDeltaPct,
    hasReservedSpl,
    heroSplDisplay,
  };
}

/** Map SPL payout settlement statuses into concise display labels and visual tones. */
export function formatWithdrawalStatus(status: string): {
  label: string;
  tone: "ok" | "warn" | "neutral";
} {
  const normalized = status.trim().toLowerCase();
  if (normalized === "confirmed") return { label: "Confirmed", tone: "ok" };
  if (normalized === "failed") return { label: "Failed", tone: "warn" };
  if (normalized === "submitted") return { label: "Submitted", tone: "neutral" };
  if (normalized === "dispatching") return { label: "Dispatching", tone: "neutral" };
  if (normalized === "queued") return { label: "Queued", tone: "neutral" };
  return {
    label: normalized ? `${normalized[0]!.toUpperCase()}${normalized.slice(1)}` : "Pending",
    tone: "neutral",
  };
}
