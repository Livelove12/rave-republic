import * as Dialog from "@radix-ui/react-dialog";
import { useCallback, useEffect, useState } from "react";
import { getBackingSlipContext, submitBackingBet } from "@/lib/economy/account-api.ts";
import type { SeatBackingMarketView, SeatView } from "@/lib/rave/types.ts";
import "./player-backing.css";

type BackingTargetTier = "grow_25" | "dominate_60" | "shark_100";
type BackingSide = "long" | "short";
type BackingSlipContextPayload = Awaited<ReturnType<typeof getBackingSlipContext>>;

const BACKING_TIER_OPTIONS: ReadonlyArray<{
  tier: BackingTargetTier;
  title: string;
  subtitle: string;
  targetProgressBps: number;
  houseProfitBps: number;
  houseReturnLabel: string;
}> = [
  {
    tier: "grow_25",
    title: "+25% Survive & Grow",
    subtitle: "Reach $1,875 MM+",
    targetProgressBps: 2500,
    houseProfitBps: 3500,
    houseReturnLabel: "1.35x House",
  },
  {
    tier: "dominate_60",
    title: "+60% Dominate",
    subtitle: "Reach $2,400 MM+",
    targetProgressBps: 6000,
    houseProfitBps: 9000,
    houseReturnLabel: "1.90x House",
  },
  {
    tier: "shark_100",
    title: "+100% Board Shark",
    subtitle: "Reach $3,000 MM+",
    targetProgressBps: 10000,
    houseProfitBps: 16000,
    houseReturnLabel: "2.60x House",
  },
];

function formatAtoms(raw: string | bigint): string {
  try {
    return BigInt(raw).toLocaleString();
  } catch {
    return String(raw);
  }
}

function parsePositiveAtomsInput(raw: string): bigint | null {
  const clean = raw.trim().replaceAll(",", "");
  if (!/^[1-9]\d{0,77}$/.test(clean)) return null;
  return BigInt(clean);
}

function computePoolSplitPct(longStr: string, shortStr: string): { longPct: number; shortPct: number } {
  const longPool = BigInt(longStr || "0");
  const shortPool = BigInt(shortStr || "0");
  const total = longPool + shortPool;
  if (total <= 0n) return { longPct: 50, shortPct: 50 };
  const longPct = Math.max(5, Math.min(95, Number((longPool * 100n) / total)));
  return { longPct, shortPct: 100 - longPct };
}

export function PlayerBackingSeatStats({
  seat,
  showLeveraged,
  showBackAction,
  onOpenBacking,
}: {
  seat: SeatView;
  showLeveraged: boolean;
  showBackAction: boolean;
  onOpenBacking: () => void;
}) {
  if (seat.isBot) return null;

  const tierNumber = seat.bankerTier ?? 1;
  const tierName = seat.bankerTierName ?? "Street Hustler";
  const repScore = seat.reputationScore ?? 0;
  const winRatePct = seat.winRatePct ?? 0;
  const totalGames = seat.totalGames ?? 0;
  const market = seat.backingMarket ?? null;
  const poolTotal =
    market ? BigInt(market.longPoolAtoms) + BigInt(market.shortPoolAtoms) : 0n;

  return (
    <div className="mt-1.5 space-y-2" data-testid={`seat-backing-stats-${seat.userId}`}>
      <div className="backing-stat-row">
        <span className="backing-stat-chip" data-testid={`seat-tier-${seat.userId}`}>
          Tier {tierNumber} · {tierName}
        </span>
        <span className="backing-stat-chip" data-testid={`seat-rep-${seat.userId}`}>
          {repScore.toLocaleString()} Rep
        </span>
        <span className="backing-stat-chip" data-testid={`seat-winrate-${seat.userId}`}>
          {winRatePct}% WR ({totalGames}g)
        </span>
        {showLeveraged ? (
          <span
            className="backing-leveraged-pill"
            data-testid={`seat-leveraged-pill-${seat.userId}`}
          >
            LEVERAGED ENTRY
          </span>
        ) : null}
      </div>

      {poolTotal > 0n && market ? (
        <div className="font-mono text-[10.5px] text-[#a9e9df] tabular-nums">
          Pool ({market.targetTier === "grow_25" ? "+25%" : market.targetTier === "dominate_60" ? "+60%" : "+100%"}):{" "}
          <span className="font-semibold text-[#7ee95b]">{formatAtoms(market.longPoolAtoms)} L</span>
          {" / "}
          <span className="font-semibold text-[#ffb4a8]">{formatAtoms(market.shortPoolAtoms)} S</span>
        </div>
      ) : null}

      {showBackAction ? (
        <div>
          <button
            type="button"
            className="classic-btn classic-btn--tiny min-h-8 px-3"
            data-testid={`back-short-btn-${seat.userId}`}
            onClick={onOpenBacking}
          >
            Back / Short Player
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function PlayerBackingSlipDialog({
  open,
  roomId,
  seat,
  entryUsd,
  onOpenChange,
  onBetPlaced,
}: {
  open: boolean;
  roomId: string;
  seat: SeatView | null;
  entryUsd?: string;
  onOpenChange: (open: boolean) => void;
  onBetPlaced: () => void;
}) {
  const [ctx, setCtx] = useState<BackingSlipContextPayload | null>(null);
  const [loadingCtx, setLoadingCtx] = useState(false);
  const [targetTier, setTargetTier] = useState<BackingTargetTier>("grow_25");
  const [side, setSide] = useState<BackingSide>("long");
  const [stakeText, setStakeText] = useState<string>("100000");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadContext = useCallback(async () => {
    if (!seat) return;
    setLoadingCtx(true);
    try {
      const next = await getBackingSlipContext({
        data: { roomId, targetUserId: seat.userId },
      });
      setCtx(next);
      if (next.market) {
        setTargetTier(next.market.targetTier);
      } else if (seat.backingMarket) {
        setTargetTier(seat.backingMarket.targetTier);
      } else {
        setTargetTier("grow_25");
      }
      if (next.viewerUserId === seat.userId) {
        setSide("long");
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load backing market details.");
    } finally {
      setLoadingCtx(false);
    }
  }, [roomId, seat]);

  useEffect(() => {
    if (!open || !seat) return;
    setNotice(null);
    setError(null);
    void loadContext();
  }, [open, seat, loadContext]);

  if (!seat) return null;

  const market: SeatBackingMarketView | null = ctx?.market ?? seat.backingMarket ?? null;
  const activeTier: BackingTargetTier = market ? market.targetTier : targetTier;
  const tierCfg =
    BACKING_TIER_OPTIONS.find((t) => t.tier === activeTier) ?? BACKING_TIER_OPTIONS[0]!;
  const isSelfTarget = Boolean(ctx?.viewerUserId && ctx.viewerUserId === seat.userId);
  const effectiveSide: BackingSide = isSelfTarget ? "long" : side;
  const isLeveraged = Boolean(ctx?.isLeveragedEntry ?? seat.isLeveragedEntry);
  const clearedAtoms = BigInt(ctx?.availableClearedAtoms ?? "0");
  const stakeAtoms = parsePositiveAtomsInput(stakeText) ?? 0n;

  const longPool = BigInt(market?.longPoolAtoms ?? "0");
  const shortPool = BigInt(market?.shortPoolAtoms ?? "0");
  const projectedLong = longPool + (effectiveSide === "long" ? stakeAtoms : 0n);
  const projectedShort = shortPool + (effectiveSide === "short" ? stakeAtoms : 0n);
  const { longPct, shortPct } = computePoolSplitPct(
    projectedLong.toString(),
    projectedShort.toString(),
  );

  // Exact parimutuel / Capped House Backstop multiplier preview (matches server settlement math).
  const entryCap = 2n * BigInt(ctx?.entryUsdMicros ?? "0");
  let projectedMultiplier = 1.0;
  let usesHouseBackstop = false;

  if (stakeAtoms > 0n) {
    if (effectiveSide === "long") {
      let opposingPool = projectedShort;
      if (opposingPool === 0n && entryCap > 0n) {
        usesHouseBackstop = true;
        const rawBackstop = (projectedLong * BigInt(tierCfg.houseProfitBps)) / 10_000n;
        opposingPool = rawBackstop < entryCap ? rawBackstop : entryCap;
      }
      if (opposingPool > 0n && projectedLong > 0n) {
        const rake = (opposingPool * 500n) / 10_000n;
        const netProfit = opposingPool - rake;
        const captainsCut = (netProfit * 750n) / 10_000n;
        const distributable = netProfit - captainsCut;
        const myProfit = (distributable * stakeAtoms) / projectedLong;
        const totalReturn = stakeAtoms + myProfit;
        projectedMultiplier = Number((totalReturn * 100n) / stakeAtoms) / 100;
      }
    } else if (projectedLong > 0n && projectedShort > 0n) {
      const rake = (projectedLong * 500n) / 10_000n;
      const distributable = projectedLong - rake;
      const myProfit = (distributable * stakeAtoms) / projectedShort;
      const totalReturn = stakeAtoms + myProfit;
      projectedMultiplier = Number((totalReturn * 100n) / stakeAtoms) / 100;
    }
  }

  const insufficientCleared = clearedAtoms <= 0n || stakeAtoms > clearedAtoms;
  const submitDisabled =
    busy ||
    loadingCtx ||
    stakeAtoms <= 0n ||
    insufficientCleared ||
    Boolean(market && market.status !== "open");

  function setPresetFraction(numerator: bigint, denominator: bigint) {
    if (clearedAtoms <= 0n) return;
    const val = (clearedAtoms * numerator) / denominator;
    if (val > 0n) setStakeText(val.toString());
  }

  async function handleSubmit() {
    if (!seat || submitDisabled || stakeAtoms <= 0n) return;
    setBusy(true);
    setNotice(null);
    setError(null);
    try {
      const res = await submitBackingBet({
        data: {
          roomId,
          targetUserId: seat.userId,
          targetTier: activeTier,
          side: effectiveSide,
          stakeAtoms: stakeAtoms.toString(),
        },
      });
      setNotice(
        `Confirmed ${res.side.toUpperCase()} stake of ${formatAtoms(res.stakeAtoms)} cleared atoms on ${seat.name} (${BACKING_TIER_OPTIONS.find((t) => t.tier === res.targetTier)?.title ?? res.targetTier}).`,
      );
      await loadContext();
      onBetPlaced();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not place backing wager.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="classic-dialog-overlay" />
        <Dialog.Content
          className="classic-dialog-content classic-panel max-w-lg p-5 sm:p-6"
          data-testid="backing-slip-dialog"
        >
          <div className="flex items-start justify-between gap-3 border-b border-[#8ed8d1]/30 pb-3">
            <div>
              <p className="account-label text-[10px]">
                Room {roomId} {entryUsd ? `· ${entryUsd} Entry` : ""} · Cleared Funds Only
              </p>
              <Dialog.Title className="account-title mt-0.5 text-2xl">
                Back / Short {seat.name}
              </Dialog.Title>
              <div className="backing-stat-row">
                <span className="backing-stat-chip">
                  Tier {seat.bankerTier ?? 1} · {seat.bankerTierName ?? "Street Hustler"}
                </span>
                <span className="backing-stat-chip">{(seat.reputationScore ?? 0).toLocaleString()} Rep</span>
                <span className="backing-stat-chip">{seat.winRatePct ?? 0}% WR</span>
                {isLeveraged ? <span className="backing-leveraged-pill">LEVERAGED ENTRY</span> : null}
              </div>
            </div>
            <Dialog.Close asChild>
              <button type="button" className="classic-btn classic-btn--tiny" aria-label="Close backing slip">
                Close
              </button>
            </Dialog.Close>
          </div>

          <div className="mt-4 space-y-4">
            {/* 1. Progress Target Selection */}
            <div>
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[11px] font-bold tracking-wider text-[#d9f3ec] uppercase">
                  Progress Target (from $1,500 MM)
                </span>
                {market ? (
                  <span className="font-mono text-[10px] text-[#ffe66a] uppercase">
                    Market Locked on {tierCfg.title}
                  </span>
                ) : null}
              </div>
              <div className="mt-2 lobby-chip-group" role="group" aria-label="Backing progress target">
                {BACKING_TIER_OPTIONS.map((opt) => (
                  <button
                    key={opt.tier}
                    type="button"
                    className={`lobby-chip ${activeTier === opt.tier ? "is-active" : ""}`}
                    disabled={Boolean(market && market.targetTier !== opt.tier)}
                    data-testid={`backing-tier-${opt.tier}`}
                    onClick={() => setTargetTier(opt.tier)}
                  >
                    {opt.title}
                  </button>
                ))}
              </div>
              <p className="mt-1 font-mono text-[11px] text-[#a9e9df]">
                {tierCfg.subtitle} net worth by match end to win LONG · ({tierCfg.houseReturnLabel} Backstop cap)
              </p>
            </div>

            {/* 2. LONG vs SHORT Side Toggle */}
            <div>
              <span className="block font-mono text-[11px] font-bold tracking-wider text-[#d9f3ec] uppercase">
                Choose Side
              </span>
              <div className="mt-2 grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  className={`classic-btn classic-btn--green min-h-10 text-xs ${
                    effectiveSide === "long" ? "ring-2 ring-[#ffe66a]" : "opacity-80"
                  }`}
                  data-testid="backing-side-long"
                  onClick={() => setSide("long")}
                >
                  LONG · Hits Target
                </button>
                <button
                  type="button"
                  className={`classic-btn classic-btn--red min-h-10 text-xs ${
                    effectiveSide === "short" ? "ring-2 ring-[#ffe66a]" : "opacity-80"
                  }`}
                  disabled={isSelfTarget}
                  title={isSelfTarget ? "Players cannot bet SHORT on themselves" : "Bet target misses progress target"}
                  data-testid="backing-side-short"
                  onClick={() => setSide("short")}
                >
                  SHORT · Misses Target
                </button>
              </div>
              {isSelfTarget ? (
                <p className="mt-1.5 font-mono text-[10.5px] text-[#ffb4a8]">
                  Self-shorting is blocked to prevent intentional throwing (LONG bets on yourself remain allowed).
                </p>
              ) : null}
            </div>

            {/* 3. Cleared Funds Stake Input */}
            <div>
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="backing-stake-input" className="font-mono text-[11px] font-bold tracking-wider text-[#d9f3ec] uppercase">
                  Stake Amount (Cleared Funds)
                </label>
                <span className="font-mono text-[11px] text-[#7ee95b] tabular-nums">
                  Available: {formatAtoms(clearedAtoms)} atoms
                </span>
              </div>
              <div className="mt-1.5 flex items-center gap-2">
                <input
                  id="backing-stake-input"
                  type="text"
                  inputMode="numeric"
                  className="sunken-recess min-h-10 flex-1 rounded-lg px-3 font-mono text-sm text-[#fbf9ee] tabular-nums"
                  value={stakeText}
                  data-testid="backing-stake-input"
                  onChange={(e) => setStakeText(e.target.value)}
                />
              </div>
              <div className="mt-2 lobby-chip-group">
                <button type="button" className="lobby-chip" disabled={clearedAtoms <= 0n} onClick={() => setPresetFraction(1n, 10n)}>
                  10%
                </button>
                <button type="button" className="lobby-chip" disabled={clearedAtoms <= 0n} onClick={() => setPresetFraction(1n, 4n)}>
                  25%
                </button>
                <button type="button" className="lobby-chip" disabled={clearedAtoms <= 0n} onClick={() => setPresetFraction(1n, 2n)}>
                  50%
                </button>
                <button type="button" className="lobby-chip" disabled={clearedAtoms <= 0n} onClick={() => setPresetFraction(1n, 1n)}>
                  Max
                </button>
              </div>
            </div>

            {/* 4. Live Pool Split Bar & Payout Breakdown (.sunken-recess) */}
            <div className="sunken-recess rounded-lg p-3.5 space-y-2.5">
              <div className="flex items-center justify-between font-mono text-[11px] tabular-nums">
                <span className="font-semibold text-[#7ee95b]">
                  LONG {formatAtoms(projectedLong)} ({longPct}%)
                </span>
                <span className="font-semibold text-[#ffb4a8]">
                  SHORT {formatAtoms(projectedShort)} ({shortPct}%)
                </span>
              </div>
              <div className="backing-pool-track" aria-label="Projected backing pool split">
                <div className="backing-pool-long" style={{ width: `${longPct}%` }} />
                <div className="backing-pool-short" style={{ width: `${shortPct}%` }} />
              </div>

              <dl className="space-y-1.5 pt-1 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[#a9e9df]">Projected Payout Multiplier</dt>
                  <dd className="font-mono font-bold text-[#7ee95b] tabular-nums" data-testid="backing-projected-mult">
                    {projectedMultiplier.toFixed(2)}x{usesHouseBackstop ? " (House Backstop)" : ""}
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[#a9e9df]">Protocol Rake (Feeds 5h Epoch)</dt>
                  <dd className="font-mono font-semibold text-[#fbf9ee]">5% House Rake</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[#a9e9df]">Captain&apos;s Cut (Player Incentive)</dt>
                  <dd className="font-mono font-semibold text-[#ffe66a]">
                    {effectiveSide === "long"
                      ? "7.5% Captain's Cut on Long Net Profit"
                      : "0% on Short Win (7.5% on Long Win)"}
                  </dd>
                </div>
              </dl>
              {ctx && (BigInt(ctx.userLongStakeAtoms) > 0n || BigInt(ctx.userShortStakeAtoms) > 0n) ? (
                <p className="border-t border-[#8ed8d1]/15 pt-1.5 font-mono text-[10.5px] text-[#a9e9df] tabular-nums">
                  Your current ticket: {formatAtoms(ctx.userLongStakeAtoms)} Long · {formatAtoms(ctx.userShortStakeAtoms)} Short
                </p>
              ) : null}
            </div>

            {notice ? (
              <p className="rounded-lg border border-[#7ee95b]/40 bg-[#0d2b18]/75 px-3 py-2 text-xs text-[#7ee95b]" role="status">
                {notice}
              </p>
            ) : null}
            {error ? (
              <p className="rounded-lg border border-[#ffb4a8]/45 bg-[#512c29]/85 px-3 py-2 text-xs text-[#ffb4a8]" role="alert">
                {error}
              </p>
            ) : null}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              {clearedAtoms <= 0n ? (
                <span className="font-mono text-[11px] text-[#ffb4a8]">
                  Win a funded room to unlock Cleared Funds (gc_balance restricted).
                </span>
              ) : (
                <span className="font-mono text-[10.5px] text-[#a9e9df]">
                  Refunds 100% automatically on early-forfeit void.
                </span>
              )}

              <button
                type="button"
                className={`classic-btn min-h-10 px-5 ${
                  effectiveSide === "long" ? "classic-btn--green" : "classic-btn--red"
                }`}
                disabled={submitDisabled}
                data-testid="backing-submit-btn"
                onClick={() => void handleSubmit()}
              >
                {busy
                  ? "Submitting…"
                  : effectiveSide === "long"
                    ? "Place LONG Stake"
                    : "Place SHORT Stake"}
              </button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
