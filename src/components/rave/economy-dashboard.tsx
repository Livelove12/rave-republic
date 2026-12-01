import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { SolscanReceiptLink } from "@/components/rave/solscan-receipt-link.tsx";
import {
  buyEconomyFeature,
  claimEconomyRewards,
  getEconomyAccount,
  openCreditLine,
  repayMyCreditLine,
  seizeForeclosureListing,
} from "@/lib/economy/account-api.ts";
import { nextCheckpoint } from "@/lib/economy/ledger.ts";
import { ECONOMY_POLICY } from "@/lib/economy/policy.ts";
import { EconomyAccount } from "./economy-account.tsx";
import { FreeParking } from "./free-parking.tsx";
import "./economy-dashboard.css";

type EconomyPayload = Awaited<ReturnType<typeof getEconomyAccount>>;
type RightTierKind = "apex" | "executive" | "department";
type ClaimCardPrefix = RightTierKind | "mayor";

const policy = ECONOMY_POLICY;
const percent = (bps: number) => `${bps / 100}%`;
const POOL_LABELS: Record<string, string> = {
  bank: "Bank · 70% before expenses",
  mayor: "Mayor · 10% pool",
  community: "Community · 10% pool",
  house: "House · 10% pool",
  "bank-expenses": "Approved Bank expenses",
  remainder: "Rounding remainder",
};

const BANK_RIGHT_TIERS: ReadonlyArray<{
  kind: RightTierKind;
  title: string;
  deedCode: string;
  headerClass: string;
  bankPoolSharePct: number;
  surplusSharePct: number;
  supply: number;
  rewardBps: number;
  description: string;
}> = [
  {
    kind: "apex",
    title: "Apex Right",
    deedCode: "Series I · Sovereign Charter",
    headerClass: "deed-header--apex",
    bankPoolSharePct: 40,
    surplusSharePct: 28,
    supply: ECONOMY_POLICY.bank.apex.supply,
    rewardBps: ECONOMY_POLICY.bank.apex.rewardBps,
    description: "Senior Boardwalk-tier Bank Deed earning the flagship 40% cut of the 70% Bank Pool.",
  },
  {
    kind: "executive",
    title: "Executive Right",
    deedCode: "Series II · Syndicate Seat",
    headerClass: "deed-header--executive",
    bankPoolSharePct: 30,
    surplusSharePct: 21,
    supply: ECONOMY_POLICY.bank.executive.supply,
    rewardBps: ECONOMY_POLICY.bank.executive.rewardBps,
    description: "Clearing syndicate deed commanding 30% of net 5-hour Bank Pool surplus payouts.",
  },
  {
    kind: "department",
    title: "Department Right",
    deedCode: "Series III · Treasury Desk",
    headerClass: "deed-header--department",
    bankPoolSharePct: 30,
    surplusSharePct: 21,
    supply: ECONOMY_POLICY.bank.department.supply,
    rewardBps: ECONOMY_POLICY.bank.department.rewardBps,
    description: "Treasury desk deed sharing 30% of net 5-hour Bank Pool distributions across 40 seats.",
  },
];

const BANKER_TIER_SCHEDULE: ReadonlyArray<{
  tier: 1 | 2 | 3 | 4;
  name: string;
  ltvPct: number;
  feeLabel: string;
  graceLabel: string;
  discountLabel: string;
}> = [
  { tier: 1, name: "Street Hustler", ltvPct: 25, feeLabel: "6.0%/epoch", graceLabel: "1e", discountLabel: "20% off" },
  { tier: 2, name: "Landlord", ltvPct: 40, feeLabel: "4.0%/epoch", graceLabel: "1e", discountLabel: "18% off" },
  { tier: 3, name: "Mogul", ltvPct: 50, feeLabel: "2.5%/epoch", graceLabel: "2e", discountLabel: "15% off" },
  { tier: 4, name: "Central Banker", ltvPct: 60, feeLabel: "1.5%/epoch", graceLabel: "2e", discountLabel: "12% off" },
];

function matchFeatureTier(featureId: string, tier: RightTierKind): boolean {
  const lower = featureId.toLowerCase();
  return lower === tier || lower.startsWith(`${tier}:`) || lower.startsWith(`${tier}-`) || lower.startsWith(`${tier}_`) || lower.includes(tier);
}

export function EconomyDashboard() {
  const { user, isPending } = useCurrentUserState();
  const isRealUser = Boolean(user && !user.isDevFallback);
  const [account, setAccount] = useState<EconomyPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [claimBusy, setClaimBusy] = useState(false);
  const [claimNotice, setClaimNotice] = useState<string | null>(null);
  const [claimReceiptTx, setClaimReceiptTx] = useState<string | null>(null);
  const [acquireBusy, setAcquireBusy] = useState<RightTierKind | null>(null);
  const [acquireNotice, setAcquireNotice] = useState<string | null>(null);
  const [leveragePct, setLeveragePct] = useState<number>(25);
  const [selectedCollateralId, setSelectedCollateralId] = useState<string>("");
  const [creditBusy, setCreditBusy] = useState<"open" | "repay" | null>(null);
  const [creditNotice, setCreditNotice] = useState<string | null>(null);
  const [creditError, setCreditError] = useState<string | null>(null);
  const [forecloseBusyId, setForecloseBusyId] = useState<string | null>(null);
  const [forecloseNotice, setForecloseNotice] = useState<string | null>(null);
  const [forecloseReceiptTx, setForecloseReceiptTx] = useState<string | null>(null);
  const [forecloseError, setForecloseError] = useState<string | null>(null);
  const purchaseIds = useRef(new Map<string, string>());
  const [now, setNow] = useState(() => Date.now());
  const [version, setVersion] = useState(0);

  const loadAccount = useCallback(async () => {
    if (!isRealUser) {
      setAccount(null);
      return;
    }
    setLoading(true);
    try {
      const next = await getEconomyAccount();
      setAccount(next);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load live economy state.");
    } finally {
      setLoading(false);
    }
  }, [isRealUser]);

  useEffect(() => {
    void loadAccount();
  }, [loadAccount, version]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  async function handleClaim(opts?: { claimId?: string; cardPrefix?: ClaimCardPrefix }) {
    if (!isRealUser || claimBusy) return;
    setClaimBusy(true);
    setClaimNotice(null);
    setClaimReceiptTx(null);
    setError(null);
    try {
      const res = await claimEconomyRewards({ data: { claimId: opts?.claimId, cardPrefix: opts?.cardPrefix } });
      setClaimNotice(
        res.claimedCount > 0
          ? `Collected ${res.totalClaimed} base units across ${res.claimedCount} reward claim${res.claimedCount === 1 ? "" : "s"}.`
          : "No uncollected epoch rewards available right now.",
      );
      if ("txSignature" in res && typeof res.txSignature === "string" && res.txSignature) {
        setClaimReceiptTx(res.txSignature);
      }
      setVersion((n) => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not collect epoch reward claims.");
    } finally {
      setClaimBusy(false);
    }
  }

  async function handleAcquireRight(
    tier: RightTierKind,
    catalogFeature: EconomyPayload["features"][number] | null,
  ) {
    if (!isRealUser || !catalogFeature || acquireBusy) return;
    const key = `${catalogFeature.featureId}:${catalogFeature.configurationVersion}`;
    const requestId = purchaseIds.current.get(key) ?? crypto.randomUUID();
    purchaseIds.current.set(key, requestId);
    setAcquireBusy(tier);
    setAcquireNotice(null);
    setError(null);
    try {
      const order = await buyEconomyFeature({
        data: {
          requestId,
          featureId: catalogFeature.featureId,
          configurationVersion: catalogFeature.configurationVersion,
          fundingSource: "eligible_winnings",
        },
      });
      purchaseIds.current.delete(key);
      setAcquireNotice(`Queued ${tier.toUpperCase()} Right order (${order.id}) for verified on-chain fulfillment.`);
      setVersion((n) => n + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not acquire Bank Right. Refresh before retrying.");
    } finally {
      setAcquireBusy(null);
    }
  }

  const live = account?.live ?? null;
  const creditBureau = account?.creditBureau ?? null;

  useEffect(() => {
    if (!creditBureau) return;
    const maxLtvPct = Math.max(1, creditBureau.terms.maxLtvPct ?? creditBureau.terms.maxModelBPct);
    setLeveragePct((prev) => Math.max(1, Math.min(prev, maxLtvPct)));
    if (
      creditBureau.unencumberedRights.length > 0 &&
      !creditBureau.unencumberedRights.some((r) => r.cardId === selectedCollateralId)
    ) {
      setSelectedCollateralId(creditBureau.unencumberedRights[0]!.cardId);
    }
  }, [creditBureau, selectedCollateralId]);

  async function handleOpenCredit() {
    if (!isRealUser || !creditBureau || creditBusy) return;
    const selectedRight = creditBureau.unencumberedRights.find((r) => r.cardId === selectedCollateralId);
    if (!selectedRight) {
      setCreditError("Select an unencumbered Bank Right or Get Out of Jail Free card as collateral.");
      return;
    }
    const maxPct = creditBureau.terms.maxLtvPct ?? creditBureau.terms.maxModelBPct;
    const effectivePct = Math.max(1, Math.min(leveragePct, maxPct));
    const guideBig = BigInt(selectedRight.guidePriceAtoms);
    const maxBorrow = BigInt(selectedRight.maxBorrowAtoms);
    const desired = (guideBig * BigInt(effectivePct)) / 100n;
    const requested = desired <= maxBorrow ? desired : maxBorrow;
    if (requested <= 0n) {
      setCreditError("Selected collateral has zero LTV capacity.");
      return;
    }

    setCreditBusy("open");
    setCreditNotice(null);
    setCreditError(null);
    try {
      const opened = await openCreditLine({
        data: {
          requestedAtoms: requested.toString(),
          collateralRightId: selectedRight.cardId,
          collateralType: selectedRight.collateralType,
        },
      });
      setCreditNotice(
        `Approved Model B Mortgage (${opened.collateralRightId}) for ${BigInt(opened.principalAtoms).toLocaleString()} atoms.`,
      );
      setVersion((n) => n + 1);
    } catch (err) {
      setCreditError(err instanceof Error ? err.message : "Could not open Central Bank Model B mortgage.");
    } finally {
      setCreditBusy(null);
    }
  }

  async function handleRepayCredit() {
    if (!isRealUser || creditBusy) return;
    setCreditBusy("repay");
    setCreditNotice(null);
    setCreditError(null);
    try {
      const repaid = await repayMyCreditLine();
      setCreditNotice(
        `Repaid ${BigInt(repaid.paidAtoms).toLocaleString()} atoms in full${repaid.reputationDelta > 0 ? ` (+${repaid.reputationDelta} Rep)` : ""}.`,
      );
      setVersion((n) => n + 1);
    } catch (err) {
      setCreditError(err instanceof Error ? err.message : "Could not repay Central Bank credit.");
    } finally {
      setCreditBusy(null);
    }
  }

  async function handleForecloseSeize(
    listing: EconomyPayload["foreclosureListings"][number],
  ) {
    if (!isRealUser || forecloseBusyId) return;
    setForecloseBusyId(listing.listingId);
    setForecloseNotice(null);
    setForecloseReceiptTx(null);
    setForecloseError(null);
    try {
      const settled = await seizeForeclosureListing({ data: { listingId: listing.listingId } });
      setForecloseNotice(
        `Foreclosed & seized ${listing.assetTitle} (${settled.collateralRightId}) for ${BigInt(settled.debtPayoffAtoms).toLocaleString()} atoms cleared funds.`,
      );
      if ("txSignature" in settled && typeof settled.txSignature === "string" && settled.txSignature) {
        setForecloseReceiptTx(settled.txSignature);
      }
      setVersion((n) => n + 1);
    } catch (err) {
      setForecloseError(
        err instanceof Error ? err.message : "Could not settle foreclosure listing.",
      );
    } finally {
      setForecloseBusyId(null);
    }
  }

  const targetEpochAt = live?.nextEpochAt ?? nextCheckpoint(now);
  const seconds = Math.max(0, Math.ceil((targetEpochAt - now) / 1000));
  const countdown = `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m ${seconds % 60}s`;
  const hasUnclaimed = Boolean(live && BigInt(live.unclaimedRewardTotal) > 0n);

  const cb = live?.centralBank ?? {
    provisioned: false,
    mint: null,
    initialReserveAtoms: "300000000",
    availableReserveAtoms: "300000000",
    totalTopupsAtoms: "0",
    totalSurplusAbsorbedAtoms: "0",
    maxMatchTopupBps: 5000,
    reserveHealthPct: 100,
  };
  const currentRev = BigInt(live?.currentEpochPnl.revenueAtoms ?? "0");
  const currentExp = BigInt(live?.currentEpochPnl.bankExpensesAtoms ?? "0");
  const tugTotal = currentRev + currentExp;
  const bankSharePct =
    tugTotal > 0n ? Math.max(4, Math.min(96, Number((currentRev * 100n) / tugTotal))) : 50;
  const playersSharePct = 100 - bankSharePct;
  const formatBigAtoms = (raw: string) => {
    try {
      return BigInt(raw).toLocaleString();
    } catch {
      return raw;
    }
  };

  return (
    <main className="economy-dashboard mx-auto max-w-5xl space-y-6 px-4 py-6 sm:py-8" data-testid="economy-dashboard">
      {/* Sage surface header with #13231b dark ink */}
      <header className="classic-page-head flex flex-wrap items-end justify-between gap-4 text-[#13231b]">
        <div className="max-w-2xl">
          <p className="account-label text-[11px]">Rave Republic · Live Clearinghouse Economy</p>
          <h1 className="mt-1 font-display text-3xl tracking-wide text-[#13231b] uppercase sm:text-5xl">
            Economy &amp; Epoch Pools
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-[#13231b]">
            Live PostgreSQL balances, 300M Central Bank two-way netting, five-hour epoch checkpoints, and cleared SPL game eligibility.
            Economy access unlocks strictly from finalized Monopoly clearing rooms — never from Practice GC or external deposits.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <Link to="/wallet" className="classic-btn classic-btn--tiny min-h-10 px-3.5">
            Wallet
          </Link>
          <Link to="/create" className="classic-btn classic-btn--green classic-btn--tiny min-h-10 px-3.5">
            Create clearing room
          </Link>
        </div>
      </header>

      {/* Flagship Centerpiece: Central Bank Reserve & Epoch P&L */}
      <section className="classic-stage" aria-labelledby="central-bank-centerpiece-title">
        <div className="classic-stage-inner p-5 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="font-mono text-[11px] tracking-[0.14em] text-[#a9e9df] uppercase">
                Two-way clearinghouse solvency
              </p>
              <h2 id="central-bank-centerpiece-title" className="mt-0.5 font-display text-2xl text-[#fbf9ee] uppercase">
                Central Bank Reserve &amp; Epoch P&amp;L
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className={`wallet-pill ${cb.provisioned ? "wallet-pill--ok" : ""}`}>
                {cb.provisioned ? `Live Vault · ${(cb.maxMatchTopupBps / 100).toFixed(0)}% Match Cap` : "300M Target Standby"}
              </span>
              <button
                type="button"
                className="classic-btn classic-btn--tiny"
                disabled={loading || !isRealUser}
                onClick={() => setVersion((n) => n + 1)}
              >
                {loading ? "Syncing…" : "Refresh live state"}
              </button>
            </div>
          </div>

          <div className="mt-4 grid gap-4 lg:grid-cols-2">
            {/* 1. The Vault Gauge */}
            <article className="classic-panel p-5" aria-labelledby="cb-vault-gauge-title">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 id="cb-vault-gauge-title" className="font-display text-lg text-[#fbf9ee] uppercase">
                  300M Central Bank Reserve
                </h3>
                <span className="font-mono text-xs font-semibold text-[#7ee95b] tabular-nums">
                  {cb.reserveHealthPct.toFixed(2)}% Health
                </span>
              </div>

              <div
                className="cb-vault-track mt-3"
                role="progressbar"
                aria-label="Central Bank Reserve health"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(cb.reserveHealthPct)}
              >
                <div className="cb-vault-fill" style={{ width: `${Math.max(2, cb.reserveHealthPct)}%` }} />
              </div>

              <dl className="mt-4 grid gap-2.5 sm:grid-cols-3">
                <div className="sunken-recess rounded-lg px-3 py-2.5">
                  <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">Available Reserve</dt>
                  <dd className="mt-1 font-mono text-sm font-semibold text-[#fbf9ee] tabular-nums">
                    {formatBigAtoms(cb.availableReserveAtoms)}
                  </dd>
                </div>
                <div className="sunken-recess rounded-lg px-3 py-2.5">
                  <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">Total Top-Ups Paid</dt>
                  <dd className="mt-1 font-mono text-sm font-semibold text-[#ffb4a8] tabular-nums">
                    {formatBigAtoms(cb.totalTopupsAtoms)}
                  </dd>
                </div>
                <div className="sunken-recess rounded-lg px-3 py-2.5">
                  <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">Surplus Absorbed</dt>
                  <dd className="mt-1 font-mono text-sm font-semibold text-[#7ee95b] tabular-nums">
                    {formatBigAtoms(cb.totalSurplusAbsorbedAtoms)}
                  </dd>
                </div>
              </dl>
              <p className="mt-3 text-xs leading-relaxed text-[#a9e9df]">
                Active-board wins exceeding the escrowed pot draw up to {(cb.maxMatchTopupBps / 100).toFixed(0)}% from the Central Bank Reserve; bank surpluses replenish pools at 70% Bank / 10% Mayor / 10% Community / 10% House.
              </p>
            </article>

            {/* 2. Live 5-Hour Epoch Tug-of-War Bar */}
            <article className="classic-panel p-5" aria-labelledby="cb-tug-title">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 id="cb-tug-title" className="font-display text-lg text-[#fbf9ee] uppercase">
                    Players vs. The Bank (5h Epoch)
                  </h3>
                  <p className="mt-0.5 font-mono text-[11px] text-[#a9e9df]">
                    Live window · <time dateTime={new Date(targetEpochAt).toISOString()}>{new Date(targetEpochAt).toISOString().replace("T", " ").replace(".000Z", " UTC")}</time>
                  </p>
                </div>
                <div className="sunken-recess rounded-lg px-3 py-1.5 text-right">
                  <span className="block font-mono text-[10px] text-[#a9e9df] uppercase">Epoch Closes In</span>
                  <span
                    className="font-display text-lg text-[#7ee95b] tabular-nums"
                    data-testid="economy-next-checkpoint"
                    role="timer"
                    aria-label={`Next 5-hour epoch checkpoint in ${countdown}`}
                  >
                    {countdown}
                  </span>
                </div>
              </div>

              <div className="mt-3 flex items-center justify-between font-mono text-xs tabular-nums">
                <span className="font-semibold text-[#7ee95b]">
                  Bank Revenue ({bankSharePct}%)
                </span>
                <span className="font-semibold text-[#ffb4a8]">
                  Player Top-Ups ({playersSharePct}%)
                </span>
              </div>

              <div className="cb-tug-track mt-1.5" aria-label="Players versus Bank 5-hour epoch split">
                <div className="cb-tug-bank" style={{ width: `${bankSharePct}%` }} />
                <div className="cb-tug-players" style={{ width: `${playersSharePct}%` }} />
                <span className="cb-tug-notch" aria-hidden="true" />
              </div>

              <dl className="mt-4 grid gap-2.5 sm:grid-cols-2">
                <div className="sunken-recess rounded-lg px-3 py-2.5">
                  <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                    Epoch Revenue (Inflows)
                  </dt>
                  <dd className="mt-1 font-mono text-sm font-semibold text-[#7ee95b] tabular-nums">
                    {formatBigAtoms(live?.currentEpochPnl.revenueAtoms ?? "0")} atoms
                  </dd>
                </div>
                <div className="sunken-recess rounded-lg px-3 py-2.5">
                  <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                    Bank Expenses (Top-Ups)
                  </dt>
                  <dd className="mt-1 font-mono text-sm font-semibold text-[#ffb4a8] tabular-nums">
                    {formatBigAtoms(live?.currentEpochPnl.bankExpensesAtoms ?? "0")} atoms
                  </dd>
                </div>
              </dl>
              <p className="mt-3 text-xs leading-relaxed text-[#a9e9df]">
                Current 5-hour epoch net inflows (<code>economy_epochs.revenue</code> sources) vs. approved top-up expenses (<code>economy_bank_expenses</code>).
              </p>
            </article>
          </div>
        </div>
      </section>

      {/* Standalone Economy Earning Activity: Free Parking Jackpot */}
      <FreeParking onBalanceChange={() => setVersion((n) => n + 1)} />

      {/* Bank Rights Marketplace & Portfolio */}
      <section
        className="classic-stage"
        aria-labelledby="bank-rights-marketplace-title"
        data-testid="bank-rights-marketplace"
      >
        <div className="classic-stage-inner p-5 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="font-mono text-[11px] tracking-[0.14em] text-[#a9e9df] uppercase">
                Tactile Title Deed Exchange · Zero Practice GC
              </p>
              <h2 id="bank-rights-marketplace-title" className="mt-0.5 font-display text-2xl text-[#fbf9ee] uppercase">
                Bank Rights Marketplace &amp; Portfolio
              </h2>
              <p className="mt-1 max-w-2xl text-xs leading-relaxed text-[#d9f3ec]">
                Physical Rights Deeds backed exclusively by realized 70% Bank Pool surplus flows. Acquire contracts from{" "}
                <code>economy_feature_catalog</code> strictly with cleared SPL winnings and collect accrued epoch rent directly from{" "}
                <code>economy_reward_claims</code>.
              </p>
            </div>
            <div className="sunken-recess rounded-lg px-3.5 py-2 text-right">
              <span className="block font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                Current 5h Net Bank P&amp;L
              </span>
              <span className="font-mono text-sm font-semibold text-[#7ee95b] tabular-nums">
                {formatBigAtoms(live?.rightsPortfolio.currentEpochNetBankPnlAtoms ?? "0")} atoms
              </span>
            </div>
          </div>

          {acquireNotice ? (
            <p className="mt-4 rounded-lg border border-[#7ee95b]/40 bg-[#0d2b18]/75 px-3.5 py-2.5 text-xs text-[#7ee95b]" role="status">
              {acquireNotice}
            </p>
          ) : null}

          <div className="mt-5 grid gap-5 md:grid-cols-3">
            {BANK_RIGHT_TIERS.map((tier) => {
              const catalogFeature =
                (account?.features ?? []).find((f) => matchFeatureTier(f.featureId, tier.kind)) ?? null;
              const tierOrders = (account?.purchases ?? []).filter((p) => matchFeatureTier(p.featureId, tier.kind));
              const activeCount = live?.rightsPortfolio.activeCounts[tier.kind] ?? 0;
              const ownedCount = live?.rightsPortfolio.ownedCounts[tier.kind] ?? 0;

              const netBankBig = BigInt(live?.rightsPortfolio.currentEpochNetBankPnlAtoms ?? "0");
              const tierPoolSlice = (netBankBig * BigInt(tier.rewardBps)) / 10_000n;
              const divisor = BigInt(activeCount > 0 ? activeCount : tier.supply);
              const perRightEstimate = tierPoolSlice / divisor;

              const unclaimedTierClaims = (live?.rewardClaims ?? []).filter(
                (c) =>
                  c.collectedAt === null &&
                  (c.cardId === tier.kind || c.cardId.startsWith(`${tier.kind}:`)),
              );
              const unclaimedTierAtoms = unclaimedTierClaims.reduce((acc, c) => acc + BigInt(c.amount), 0n);

              const hasClearedWinnings = Boolean(live && BigInt(live.eligibility.eligibleWinnings) > 0n);
              const hasClearedBasket = Boolean(live && live.eligibility.basketAssetCount > 0);
              const hasAnyClearedSpl = hasClearedWinnings || hasClearedBasket;

              let acquireLockReason: string | null = null;
              if (!isRealUser) {
                acquireLockReason = "Sign in with a real account to acquire Bank Rights.";
              } else if (!hasAnyClearedSpl) {
                acquireLockReason =
                  "Locked: Practice GC (gc_balance) cannot acquire Bank Rights. Finish a funded SPL clearing room to unlock cleared funds (UNCLEARED_FUNDS_RESTRICTED).";
              } else if (!catalogFeature) {
                acquireLockReason = `No enabled contract for ${tier.title} found in economy_feature_catalog.`;
              } else if (!account?.payments.enabled) {
                acquireLockReason = account?.payments.reason ?? "Solana clearing payouts are disabled in this environment.";
              } else if (!account?.verifiedWallet) {
                acquireLockReason = "Verify and link a Solana payout wallet before acquiring Bank Rights.";
              } else if (
                !hasClearedWinnings ||
                BigInt(live!.eligibility.eligibleWinnings) < BigInt(catalogFeature.price)
              ) {
                acquireLockReason = hasClearedBasket && !hasClearedWinnings
                  ? "Cleared holdings are in multi-mint basket entitlements; acquiring Bank Rights requires cleared single-mint eligible winnings."
                  : `Insufficient cleared eligible winnings (${live?.eligibility.eligibleWinnings ?? "0"} / ${catalogFeature.price} base units required).`;
              }

              const tooltipId = `deed-lock-tip-${tier.kind}`;

              return (
                <article
                  key={tier.kind}
                  className="deed-card"
                  data-testid={`deed-card-${tier.kind}`}
                  aria-labelledby={`deed-title-${tier.kind}`}
                >
                  <div className="deed-card-inner">
                    <header className={`deed-header ${tier.headerClass}`}>
                      <p className="font-mono text-[10px] tracking-[0.14em] uppercase opacity-90">
                        {tier.deedCode}
                      </p>
                      <h3 id={`deed-title-${tier.kind}`} className="mt-0.5 font-display text-xl tracking-wide uppercase">
                        {tier.title}
                      </h3>
                    </header>

                    <div className="deed-body space-y-3">
                      <div>
                        <p className="text-xs leading-snug text-[#13231b]/90">{tier.description}</p>

                        <div className="deed-paper-well mt-2.5">
                          <div className="flex items-baseline justify-between gap-2">
                            <span className="font-mono text-[10px] font-semibold tracking-wider text-[#13231b]/80 uppercase">
                              Est. 5h Epoch Payout
                            </span>
                            <span className="font-mono text-[10px] text-[#13231b]/75">
                              {activeCount > 0 ? `${activeCount} active` : `${tier.supply} max supply`}
                            </span>
                          </div>
                          <p
                            className="mt-1 font-mono text-base font-bold text-[#13231b] tabular-nums"
                            data-testid={`deed-est-payout-${tier.kind}`}
                          >
                            {perRightEstimate.toLocaleString()} atoms
                          </p>
                          <p className="font-mono text-[10px] text-[#13231b]/80 tabular-nums">
                            Tier pool slice: {tierPoolSlice.toLocaleString()} atoms / 5h epoch
                          </p>
                        </div>

                        <dl className="mt-2.5">
                          <div className="deed-ledger-row">
                            <dt className="font-medium text-[#13231b]/85">Share of 70% Bank Pool</dt>
                            <dd className="font-mono font-bold text-[#13231b] tabular-nums">
                              {tier.bankPoolSharePct}% ({tier.surplusSharePct}% surplus)
                            </dd>
                          </div>
                          <div className="deed-ledger-row">
                            <dt className="font-medium text-[#13231b]/85">Your Held Deeds</dt>
                            <dd className="font-mono font-bold text-[#13231b] tabular-nums">
                              {isRealUser ? ownedCount : "—"}
                              {tierOrders.length > 0 ? ` (${tierOrders.length} order${tierOrders.length === 1 ? "" : "s"})` : ""}
                            </dd>
                          </div>
                          <div className="deed-ledger-row">
                            <dt className="font-medium text-[#13231b]/85">Catalog Price</dt>
                            <dd className="font-mono font-bold text-[#13231b] tabular-nums">
                              {catalogFeature ? `${formatBigAtoms(catalogFeature.price)} units` : "Not listed"}
                            </dd>
                          </div>
                          <div className="deed-ledger-row">
                            <dt className="font-medium text-[#13231b]/85">Unclaimed Epoch Rent</dt>
                            <dd className="font-mono font-bold text-[#13231b] tabular-nums">
                              {unclaimedTierAtoms.toLocaleString()} atoms
                            </dd>
                          </div>
                        </dl>
                      </div>

                      <div className="space-y-2 pt-1">
                        <span className="deed-btn-wrap" tabIndex={acquireLockReason ? 0 : undefined} aria-describedby={acquireLockReason ? tooltipId : undefined}>
                          <button
                            type="button"
                            className="classic-btn classic-btn--green min-h-10 w-full text-xs"
                            disabled={Boolean(acquireLockReason) || acquireBusy !== null}
                            title={acquireLockReason ?? `Acquire ${tier.title} using cleared eligible winnings`}
                            onClick={() => void handleAcquireRight(tier.kind, catalogFeature)}
                          >
                            {acquireBusy === tier.kind ? "Reserving Right…" : "Acquire Right (Cleared Funds)"}
                          </button>
                          {acquireLockReason ? (
                            <span id={tooltipId} role="tooltip" className="deed-tooltip">
                              {acquireLockReason}
                            </span>
                          ) : null}
                        </span>

                        {unclaimedTierClaims.length > 0 ? (
                          <button
                            type="button"
                            className="classic-btn min-h-9 w-full text-xs"
                            disabled={claimBusy}
                            data-testid={`deed-claim-${tier.kind}`}
                            onClick={() => void handleClaim({ cardPrefix: tier.kind })}
                          >
                            {claimBusy
                              ? "Claiming Rent…"
                              : `Claim Epoch Rent (+${unclaimedTierAtoms.toLocaleString()} atoms)`}
                          </button>
                        ) : null}
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>

          {/* Compact Mayor Seat Card */}
          {(() => {
            const unclaimedMayorClaims = (live?.rewardClaims ?? []).filter(
              (c) =>
                c.collectedAt === null &&
                (c.pool === "mayor" || c.cardId === "mayor" || c.cardId.startsWith("mayor:")),
            );
            const unclaimedMayorAtoms = unclaimedMayorClaims.reduce((acc, c) => acc + BigInt(c.amount), 0n);
            const mayorHolders = live?.mayorSeat.holders ?? [];

            return (
              <article className="mayor-seat-card mt-5 p-4 sm:p-5" data-testid="mayor-seat-card" aria-labelledby="mayor-seat-title">
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="inline-block rounded px-2 py-0.5 font-mono text-[10px] font-bold tracking-wider text-[#13231b] uppercase bg-[#c8a400]">
                        Mayor Seat · 10% Pool
                      </span>
                      <span className="font-mono text-[11px] text-[#a9e9df]">
                        {live?.mayorSeat.epochStart !== null && live?.mayorSeat.epochStart !== undefined
                          ? `Epoch ${new Date(live.mayorSeat.epochStart).toISOString().replace("T", " ").replace(".000Z", " UTC")}`
                          : "Current 5h Epoch"}
                      </span>
                    </div>
                    <h3 id="mayor-seat-title" className="mt-1 font-display text-lg text-[#fbf9ee] uppercase">
                      Current Epoch Mayor:{" "}
                      <span className="text-[#ffe66a]">
                        {mayorHolders.length > 0
                          ? mayorHolders
                              .map((h) => `${h.displayName}${h.isCurrentUser ? " (You)" : ""} [${h.cardId}]`)
                              .join(" · ")
                          : "Seat Vacant — Awaiting Epoch Snapshot"}
                      </span>
                    </h3>
                    <p className="mt-0.5 text-xs text-[#d9f3ec]">
                      Ten percent of realized clearinghouse surplus inflows accrue directly to active Mayor deed holders ({ECONOMY_POLICY.mayorSupply} max seats).
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <div className="sunken-recess rounded-lg px-3.5 py-2 text-right">
                      <span className="block font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                        10% Mayor Pool Balance
                      </span>
                      <span className="font-mono text-base font-bold text-[#7ee95b] tabular-nums" data-testid="mayor-pool-balance">
                        {formatBigAtoms(live?.mayorSeat.poolBalanceAtoms ?? "0")} atoms
                      </span>
                      <span className="block font-mono text-[10px] text-[#a9e9df] tabular-nums">
                        +{formatBigAtoms(live?.mayorSeat.projectedEpochInflowAtoms ?? "0")} live 5h share
                      </span>
                    </div>

                    {unclaimedMayorAtoms > 0n ? (
                      <button
                        type="button"
                        className="classic-btn classic-btn--green classic-btn--tiny min-h-10 px-3"
                        disabled={claimBusy}
                        data-testid="mayor-claim-btn"
                        onClick={() => void handleClaim({ cardPrefix: "mayor" })}
                      >
                        {claimBusy ? "Claiming…" : `Claim Mayor Rent (+${unclaimedMayorAtoms.toLocaleString()})`}
                      </button>
                    ) : null}
                  </div>
                </div>
              </article>
            );
          })()}
        </div>
      </section>

      {/* Central Bank Credit Bureau (Model B-Only Overcollateralized Mortgages) */}
      <section
        className="classic-stage"
        aria-labelledby="credit-bureau-title"
        data-testid="credit-bureau-section"
      >
        <div className="classic-stage-inner p-5 sm:p-6">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="font-mono text-[11px] tracking-[0.14em] text-[#a9e9df] uppercase">
                Central Bank Credit Underwriting · Overcollateralized Model B Only
              </p>
              <h2 id="credit-bureau-title" className="mt-0.5 font-display text-2xl text-[#fbf9ee] uppercase">
                Central Bank Credit Bureau
              </h2>
              <p className="mt-1 max-w-2xl text-xs leading-relaxed text-[#d9f3ec]">
                Freeze an unencumbered Bank Right deed or Get Out of Jail Free card to borrow SPL directly into Room Escrow at reputation-scaled LTV, fees, and grace windows.
              </p>
            </div>
            <div className="cb-tier-badge" data-testid="credit-tier-badge">
              <span>
                Tier {creditBureau?.bankerTier ?? 1} · {creditBureau?.terms.name ?? "Street Hustler"}
              </span>
            </div>
          </div>

          {/* 1. Credit Score & Banker Tier LTV / Fee Card */}
          <div className="classic-panel mt-4 p-4 sm:p-5" data-testid="credit-score-banner">
            <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="sunken-recess rounded-lg px-3.5 py-2.5">
                <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                  Reputation Score
                </dt>
                <dd className="mt-1 font-mono text-lg font-bold text-[#7ee95b] tabular-nums" data-testid="credit-reputation-score">
                  {isRealUser ? (creditBureau?.reputationScore ?? 0).toLocaleString() : "—"} Rep
                </dd>
              </div>
              <div className="sunken-recess rounded-lg px-3.5 py-2.5">
                <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                  Max Model B LTV · Fee
                </dt>
                <dd className="mt-1 font-mono text-sm font-bold text-[#fbf9ee] tabular-nums">
                  Up to {creditBureau?.terms.maxLtvPct ?? 25}% · {(((creditBureau?.terms.feeBpsPerEpoch ?? 600)) / 100).toFixed(2)}%/epoch
                </dd>
              </div>
              <div className="sunken-recess rounded-lg px-3.5 py-2.5">
                <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                  Grace · Foreclosure Discount
                </dt>
                <dd className="mt-1 font-mono text-sm font-bold text-[#fbf9ee] tabular-nums">
                  {creditBureau?.terms.graceEpochs ?? 1} epoch{(creditBureau?.terms.graceEpochs ?? 1) === 1 ? "" : "s"} · {Math.round((creditBureau?.terms.foreclosureDiscountBps ?? 2000) / 100)}% off
                </dd>
              </div>
              <div className="sunken-recess rounded-lg px-3.5 py-2.5">
                <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                  Max Collateral Borrow Power
                </dt>
                <dd className="mt-1 font-mono text-sm font-bold text-[#fbf9ee] tabular-nums">
                  {isRealUser ? `${formatBigAtoms(creditBureau?.maxModelBBorrowAtoms ?? "0")} atoms` : "Sign in"}
                </dd>
              </div>
            </dl>

            <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
              {BANKER_TIER_SCHEDULE.map((row) => {
                const active = (creditBureau?.bankerTier ?? 1) === row.tier;
                return (
                  <div
                    key={row.tier}
                    className={`sunken-recess rounded-lg px-3 py-2 text-xs ${
                      active ? "border border-[#7ee95b]/70" : "opacity-80"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1.5">
                      <span className="font-mono font-bold text-[#fbf9ee]">
                        T{row.tier} {row.name}
                      </span>
                      {active ? <span className="wallet-pill wallet-pill--ok">Active</span> : null}
                    </div>
                    <p className="mt-1 font-[family-name:var(--font-mono)] text-[11px] text-[#a9e9df] tabular-nums">
                      {row.ltvPct}% LTV · {row.feeLabel} · {row.graceLabel} · {row.discountLabel}
                    </p>
                  </div>
                );
              })}
            </div>
          </div>

          {/* 3. Active Model B Mortgage Status Bar */}
          {creditBureau?.activePosition ? (
            <div
              className="account-panel-inset cb-credit-alert mt-4 flex flex-wrap items-center justify-between gap-4 rounded-lg p-4"
              role="alert"
              data-testid="credit-active-debt-bar"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded border border-[#ffb4a8]/60 bg-[#3a1210] px-2 py-0.5 font-mono text-[10px] font-bold tracking-wider text-[#ffb4a8] uppercase">
                    {creditBureau.activePosition.status === "foreclosure_listed"
                      ? "Foreclosure Listed"
                      : "Active Model B Mortgage (Collateral Frozen)"}
                  </span>
                  <span className="font-mono text-xs text-[#ffe66a]">
                    Collateral: {creditBureau.activePosition.collateralRightId}
                  </span>
                </div>
                <p className="font-mono text-sm font-semibold text-[#ffb4a8] tabular-nums">
                  Payoff Due: {formatBigAtoms(creditBureau.activePosition.totalPayoffAtoms)} atoms
                  (Principal {formatBigAtoms(creditBureau.activePosition.principalAtoms)} + Accrued Fee{" "}
                  {formatBigAtoms(creditBureau.activePosition.accruedFeeAtoms)}) ·{" "}
                  {(creditBureau.activePosition.feeBpsPerEpoch / 100).toFixed(2)}%/epoch
                </p>
              </div>

              <button
                type="button"
                className="classic-btn classic-btn--green min-h-10 px-4"
                disabled={creditBusy !== null}
                data-testid="credit-repay-btn"
                onClick={() => void handleRepayCredit()}
              >
                {creditBusy === "repay" ? "Repaying…" : "Repay Mortgage"}
              </button>
            </div>
          ) : null}

          {creditNotice ? (
            <p className="mt-4 rounded-lg border border-[#7ee95b]/40 bg-[#0d2b18]/75 px-3.5 py-2.5 text-xs text-[#7ee95b]" role="status">
              {creditNotice}
            </p>
          ) : null}
          {creditError ? (
            <p className="mt-4 rounded-lg border border-[#ffb4a8]/45 bg-[#512c29]/85 px-3.5 py-2.5 text-xs text-[#ffb4a8]" role="alert">
              {creditError}
            </p>
          ) : null}

          {/* 2. Model B Overcollateralized Mortgage Underwriting Panel */}
          <div className="classic-panel mt-4 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="font-display text-lg text-[#fbf9ee] uppercase">
                  Model B Collateralized Mortgage (25%–60% LTV)
                </h3>
                <p className="mt-0.5 text-xs text-[#a9e9df]">
                  Freeze an unencumbered Bank Right or Get Out of Jail Free card to borrow against its Guide Price.
                </p>
              </div>
              <span className="lobby-chip lobby-chip--active" data-testid="credit-tab-model-b">
                Model B · Overcollateralized Only
              </span>
            </div>

            {(() => {
              const terms = creditBureau?.terms ?? {
                tier: 1 as const,
                name: "Street Hustler" as const,
                maxLtvPct: 25,
                maxLtvBps: 2500,
                feeBpsPerEpoch: 600,
                maxModelBPct: 25,
                maxModelBBps: 2500,
                modelBFeeBpsPerEpoch: 600,
                graceEpochs: 1,
                foreclosureDiscountBps: 2000,
              };
              const maxPct = terms.maxLtvPct ?? terms.maxModelBPct;
              const clampedPct = Math.max(1, Math.min(leveragePct, maxPct));
              const selectedRight =
                (creditBureau?.unencumberedRights ?? []).find((r) => r.cardId === selectedCollateralId) ?? null;
              const guideBig = BigInt(selectedRight?.guidePriceAtoms ?? "0");
              const maxBorrow = BigInt(selectedRight?.maxBorrowAtoms ?? "0");
              const rawRequested = (guideBig * BigInt(clampedPct)) / 100n;
              const requestedAtoms = rawRequested <= maxBorrow ? rawRequested : maxBorrow;
              const feeBps = terms.feeBpsPerEpoch ?? terms.modelBFeeBpsPerEpoch;
              const firstEpochFeeAtoms = (requestedAtoms * BigInt(feeBps)) / 10_000n;

              const hasExistingDebt = Boolean(creditBureau?.activePosition);
              const missingCollateral = !selectedRight;
              const borrowDisabled =
                !isRealUser ||
                creditBusy !== null ||
                hasExistingDebt ||
                missingCollateral ||
                requestedAtoms <= 0n;

              return (
                <div className="mt-4 grid gap-4 lg:grid-cols-2">
                  <div className="space-y-4">
                    <div>
                      <p className="font-mono text-xs font-semibold text-[#d9f3ec] uppercase">
                        Select Unencumbered Bank Right or Jail Card Collateral
                      </p>
                      {(creditBureau?.unencumberedRights.length ?? 0) > 0 ? (
                        <div className="mt-2 flex flex-wrap gap-2" data-testid="model-b-collateral-list">
                          {creditBureau!.unencumberedRights.map((right) => (
                            <button
                              key={right.cardId}
                              type="button"
                              className={`cb-collateral-chip ${selectedCollateralId === right.cardId ? "cb-collateral-chip--active" : ""}`}
                              onClick={() => setSelectedCollateralId(right.cardId)}
                            >
                              <span className={`cb-collateral-swatch cb-collateral-swatch--${right.category}`} aria-hidden="true" />
                              <span>{right.label}</span>
                            </button>
                          ))}
                        </div>
                      ) : (
                        <div className="sunken-recess mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg px-3.5 py-2.5 text-xs text-[#a9e9df]">
                          <span>
                            No unencumbered Bank Rights or Get Out of Jail Free cards available to mortgage.
                          </span>
                          <Link to="/exchange" className="classic-btn classic-btn--tiny">
                            Visit Exchange
                          </Link>
                        </div>
                      )}
                    </div>

                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <label htmlFor="credit-modelb-slider" className="font-mono text-xs font-semibold text-[#d9f3ec] uppercase">
                          Mortgage LTV ({clampedPct}% of Guide Price)
                        </label>
                        <span className="font-mono text-xs text-[#7ee95b] tabular-nums">
                          Max Tier {terms.tier}: {maxPct}% (25–60%)
                        </span>
                      </div>
                      <input
                        id="credit-modelb-slider"
                        type="range"
                        min={1}
                        max={maxPct}
                        value={clampedPct}
                        disabled={hasExistingDebt || !isRealUser}
                        className="cb-credit-slider mt-2"
                        onChange={(e) => setLeveragePct(Number(e.target.value))}
                      />
                      <div className="mt-2 lobby-chip-group">
                        {[25, 40, 50, 60].map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            className={`lobby-chip ${clampedPct === preset ? "lobby-chip--active" : ""}`}
                            disabled={preset > maxPct || hasExistingDebt || !isRealUser}
                            onClick={() => setLeveragePct(preset)}
                          >
                            {preset}%
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Underwriting Breakdown Slip (.sunken-recess) */}
                  <div className="sunken-recess flex flex-col justify-between rounded-lg p-4">
                    <div>
                      <p className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                        Central Bank Loan Summary
                      </p>
                      <dl className="mt-3 space-y-2 text-xs">
                        <div className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/15 pb-1.5">
                          <dt className="text-[#a9e9df]">Requested Mortgage</dt>
                          <dd className="font-mono font-bold text-[#7ee95b] tabular-nums">
                            {formatBigAtoms(requestedAtoms.toString())} atoms
                          </dd>
                        </div>
                        <div className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/15 pb-1.5">
                          <dt className="text-[#a9e9df]">5h Epoch Fee Rate</dt>
                          <dd className="font-mono font-semibold text-[#fbf9ee] tabular-nums">
                            {(feeBps / 100).toFixed(2)}% ({formatBigAtoms(firstEpochFeeAtoms.toString())} atoms)
                          </dd>
                        </div>
                        <div className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/15 pb-1.5">
                          <dt className="text-[#a9e9df]">Grace Window / Discount</dt>
                          <dd className="font-mono font-semibold text-[#fbf9ee] tabular-nums">
                            {terms.graceEpochs} epoch{terms.graceEpochs === 1 ? "" : "s"} ·{" "}
                            {(terms.foreclosureDiscountBps / 100).toFixed(0)}% foreclosure
                          </dd>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <dt className="text-[#a9e9df]">Frozen Collateral</dt>
                          <dd className="font-mono font-semibold text-[#fbf9ee]">
                            {selectedCollateralId || "Unencumbered Deed/Card Required"}
                          </dd>
                        </div>
                      </dl>
                    </div>

                    <div className="mt-4 pt-2">
                      <button
                        type="button"
                        className="classic-btn classic-btn--green min-h-10 w-full"
                        disabled={borrowDisabled}
                        data-testid="credit-open-btn"
                        onClick={() => void handleOpenCredit()}
                      >
                        {creditBusy === "open" ? "Underwriting Mortgage…" : "Freeze Collateral & Draw Mortgage"}
                      </button>
                      {hasExistingDebt ? (
                        <p className="mt-1.5 font-mono text-[11px] text-[#ffb4a8]">
                          Repay your existing Model B mortgage above before opening another facility.
                        </p>
                      ) : !isRealUser ? (
                        <p className="mt-1.5 font-mono text-[11px] text-[#a9e9df]">
                          Sign in with a real account to draw a Central Bank mortgage.
                        </p>
                      ) : null}
                    </div>
                  </div>
                </div>
              );
            })()}
          </div>
        </div>
      </section>

      {/* Live Foreclosure Board */}
      {(() => {
        const foreclosureListings = account?.foreclosureListings ?? [];
        const userClearedBig = BigInt(creditBureau?.availableClearedAtoms ?? "0");

        return (
          <section
            className="classic-stage"
            aria-labelledby="foreclosure-board-title"
            data-testid="foreclosure-board-section"
          >
            <div className="classic-stage-inner p-5 sm:p-6">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="font-mono text-[11px] tracking-[0.14em] text-[#a9e9df] uppercase">
                    Distressed Deed Auctions · Cleared Funds Only
                  </p>
                  <h2 id="foreclosure-board-title" className="mt-0.5 font-display text-2xl text-[#fbf9ee] uppercase">
                    Foreclosure Board
                  </h2>
                  <p className="mt-1 max-w-2xl text-xs leading-relaxed text-[#d9f3ec]">
                    Overdue Model B Bank Right mortgages listed below Exchange Guide Price. Pay off the borrower&apos;s Central Bank debt using cleared SPL winnings to seize immediate Deed ownership and 5h Bank Pool rights.
                  </p>
                </div>
                <span
                  className={`wallet-pill ${foreclosureListings.length > 0 ? "wallet-pill--warn" : "wallet-pill--ok"}`}
                  data-testid="foreclosure-count-pill"
                >
                  {foreclosureListings.length} Open Default{foreclosureListings.length === 1 ? "" : "s"}
                </span>
              </div>

              {forecloseNotice ? (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#7ee95b]/40 bg-[#0d2b18]/75 px-3.5 py-2.5 text-xs text-[#7ee95b]" role="status">
                  <span>{forecloseNotice}</span>
                  {forecloseReceiptTx ? <SolscanReceiptLink txSignature={forecloseReceiptTx} /> : null}
                </div>
              ) : null}
              {forecloseError ? (
                <p className="mt-4 rounded-lg border border-[#ffb4a8]/45 bg-[#512c29]/85 px-3.5 py-2.5 text-xs text-[#ffb4a8]" role="alert">
                  {forecloseError}
                </p>
              ) : null}

              {foreclosureListings.length === 0 ? (
                <div className="classic-panel mt-4 p-4 sm:p-5">
                  <div
                    className="sunken-recess rounded-lg px-4 py-6 text-center"
                    data-testid="foreclosure-empty-state"
                  >
                    <p className="font-display text-lg text-[#fbf9ee] uppercase">
                      All mortgages are currently in good standing
                    </p>
                    <p className="mt-1 font-mono text-xs text-[#a9e9df]">
                      No defaulted Model B Bank Right deeds are awaiting foreclosure liquidation.
                    </p>
                  </div>
                </div>
              ) : (
                <div className="mt-5 grid gap-5 md:grid-cols-2 lg:grid-cols-3" data-testid="foreclosure-grid">
                  {foreclosureListings.map((listing) => {
                    const payoffBig = BigInt(listing.debtPayoffAtoms);
                    const discountPct = Math.round(listing.discountBps / 100);
                    const headerClass =
                      listing.category === "apex"
                        ? "deed-header--apex"
                        : listing.category === "executive"
                          ? "deed-header--executive"
                          : "deed-header--department";

                    let seizeLockReason: string | null = null;
                    if (!isRealUser) {
                      seizeLockReason = "Sign in with a real account to foreclose and seize defaulted deeds.";
                    } else if (listing.isOwnListing) {
                      seizeLockReason = "Borrowers cannot self-liquidate their own foreclosure listing (repay via Credit Bureau above).";
                    } else if (userClearedBig < payoffBig) {
                      seizeLockReason = `Insufficient cleared_funds (${formatBigAtoms(userClearedBig.toString())} / ${formatBigAtoms(listing.debtPayoffAtoms)} atoms required).`;
                    }
                    const tipId = `foreclose-tip-${listing.listingId}`;

                    return (
                      <article
                        key={listing.listingId}
                        className="deed-card foreclosure-deed-card"
                        data-testid={`foreclosure-card-${listing.collateralRightId}`}
                        aria-labelledby={`foreclosure-title-${listing.listingId}`}
                      >
                        <div className="deed-card-inner">
                          <header className={`deed-header ${headerClass} relative`}>
                            <div className="mb-1.5 flex justify-center">
                              <span className="foreclosure-seal" data-testid={`foreclosure-seal-${listing.collateralRightId}`}>
                                FORECLOSURE — {discountPct}% OFF
                              </span>
                            </div>
                            <p className="font-mono text-[10px] tracking-[0.14em] uppercase opacity-90">
                              Deed {listing.collateralRightId}
                            </p>
                            <h3
                              id={`foreclosure-title-${listing.listingId}`}
                              className="mt-0.5 font-display text-xl tracking-wide uppercase"
                            >
                              {listing.assetTitle}
                            </h3>
                          </header>

                          <div className="deed-body space-y-3">
                            <div className="sunken-recess foreclosure-ledger-well space-y-2">
                              <div className="flex items-baseline justify-between gap-2 border-b border-[#8ed8d1]/15 pb-1.5">
                                <span className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                                  Exchange Guide Price
                                </span>
                                <span className="font-mono text-xs font-semibold text-[#d9f3ec] line-through tabular-nums opacity-85">
                                  {formatBigAtoms(listing.guidePriceAtoms)} atoms
                                </span>
                              </div>
                              <div className="flex items-baseline justify-between gap-2 border-b border-[#8ed8d1]/15 pb-1.5">
                                <span className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                                  Foreclosure Payoff Price
                                </span>
                                <span className="font-mono text-sm font-bold text-[#fbf9ee] tabular-nums">
                                  {formatBigAtoms(listing.debtPayoffAtoms)} atoms
                                </span>
                              </div>
                              <div className="flex items-baseline justify-between gap-2">
                                <span className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                                  Instant Arbitrage Spread
                                </span>
                                <span
                                  className="font-mono text-sm font-extrabold text-[#7ee95b] tabular-nums"
                                  data-testid={`foreclosure-spread-${listing.collateralRightId}`}
                                >
                                  +{formatBigAtoms(listing.arbitrageSpreadAtoms)} atoms ({listing.arbitrageSpreadPct.toFixed(1)}%)
                                </span>
                              </div>
                            </div>

                            <div className="space-y-2 pt-1">
                              <span
                                className="deed-btn-wrap"
                                tabIndex={seizeLockReason ? 0 : undefined}
                                aria-describedby={seizeLockReason ? tipId : undefined}
                              >
                                <button
                                  type="button"
                                  className="classic-btn classic-btn--red min-h-10 w-full text-xs"
                                  disabled={Boolean(seizeLockReason) || forecloseBusyId !== null}
                                  data-testid={`foreclose-seize-btn-${listing.collateralRightId}`}
                                  onClick={() => void handleForecloseSeize(listing)}
                                >
                                  {forecloseBusyId === listing.listingId
                                    ? "Seizing Deed…"
                                    : "Foreclose & Seize Deed"}
                                </button>
                                {seizeLockReason ? (
                                  <span id={tipId} role="tooltip" className="deed-tooltip">
                                    {seizeLockReason}
                                  </span>
                                ) : null}
                              </span>
                            </div>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}

              {(account?.onchainReceipts ?? []).length > 0 ? (
                <div className="classic-panel mt-4 p-4" data-testid="onchain-economy-receipts-panel">
                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                    <h3 className="font-display text-sm tracking-wide text-[#fbf9ee] uppercase">
                      On-Chain Economy &amp; Foreclosure Receipts
                    </h3>
                    <span className="font-mono text-[11px] text-[#a9e9df]">Solscan Finalized Proofs</span>
                  </div>
                  <ul className="space-y-1.5">
                    {(account?.onchainReceipts ?? [])
                      .slice(0, 10)
                      .map((r) => (
                        <li
                          key={r.receiptId}
                          className="sunken-recess flex flex-wrap items-center justify-between gap-2 rounded px-3 py-2 text-xs"
                        >
                          <span className="font-[family-name:var(--font-mono)] text-[#d9f3ec] tabular-nums">
                            {r.actionType} · {BigInt(r.amountAtoms).toLocaleString()} atoms · Slot {r.slot.toLocaleString()}
                          </span>
                          <SolscanReceiptLink txSignature={r.txSignature} />
                        </li>
                      ))}
                  </ul>
                </div>
              ) : null}
            </div>
          </section>
        );
      })()}

      {/* Primary Classic Stage: Balance Separation (Cleared SPL vs Practice GC) */}
      <section className="classic-stage" aria-labelledby="economy-balance-separation">
        <div className="classic-stage-inner p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-mono text-[11px] tracking-[0.14em] text-[#a9e9df] uppercase">
                Strict ledger isolation
              </p>
              <h2 id="economy-balance-separation" className="mt-0.5 font-display text-2xl text-[#fbf9ee] uppercase">
                Cleared SPL Balance vs Practice GC
              </h2>
            </div>
          </div>

          <div className="mt-4 grid gap-4 md:grid-cols-2">
            {/* Cleared SPL Game Balance */}
            <article className="classic-panel p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-display text-lg tracking-wide text-[#fbf9ee] uppercase">
                  Cleared SPL Game Balance
                </h3>
                <span className="wallet-pill wallet-pill--ok">Economy &amp; 0.3% Payout Withdrawals</span>
              </div>
              <p className="ext-hero-balance mt-3 tabular-nums">
                {isRealUser ? (account?.basket.availableReferenceUsd.display ?? "$0.00") : "Sign in"}
              </p>
              <p className="mt-2 font-mono text-xs text-[#a9e9df] tabular-nums">
                Source: <strong className="text-[#d9f3ec]">basket_entitlements</strong> ·{" "}
                {live
                  ? `${live.eligibility.basketAssetCount} cleared SPL asset${live.eligibility.basketAssetCount === 1 ? "" : "s"}`
                  : "Finished clearing matches only"}
              </p>
              <p className="mt-2 text-xs leading-relaxed text-[#d9f3ec]">
                Funded solely by verified Monopoly clearing-room settlements (Public 5% / Friend 9%).
                Eligible for economy staking/feature purchases and 0.3% payout withdrawals to your verified Solana wallet.
              </p>
            </article>

            {/* Practice GC Balance */}
            <article className="classic-panel p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-display text-lg tracking-wide text-[#fbf9ee] uppercase">
                  Practice GC (gc_balance)
                </h3>
                <span className="wallet-pill wallet-pill--warn">Play Only</span>
              </div>
              <p className="ext-hero-balance mt-3 tabular-nums">
                {isRealUser && live ? `${live.practiceGcBalance.toLocaleString()} GC` : "—"}
              </p>
              <p className="mt-2 font-mono text-xs text-[#a9e9df]">
                Source: <strong className="text-[#d9f3ec]">wallets.gc_balance</strong> · Bot &amp; practice tables only
              </p>
              <p className="mt-2 text-xs leading-relaxed text-[#d9f3ec]">
                Strictly quarantined from <code>economy_*</code> and SPL escrow. Practice GC cannot enter clearing rooms,
                unlock economy eligibility, buy economy features, or trigger SPL withdrawals (<code>UNCLEARED_FUNDS_RESTRICTED</code>).
              </p>
            </article>
          </div>
        </div>
      </section>

      {/* Live Cleared Economy Eligibility */}
      <section className="classic-panel p-5 sm:p-6" aria-labelledby="economy-eligibility-title">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="font-mono text-[11px] tracking-[0.14em] text-[#a9e9df] uppercase">
              Cleared gameplay gate
            </p>
            <h2 id="economy-eligibility-title" className="mt-0.5 font-display text-2xl text-[#fbf9ee] uppercase">
              Live Cleared Economy Eligibility
            </h2>
          </div>
          {isPending ? (
            <span className="wallet-pill">Checking sign-in…</span>
          ) : !isRealUser ? (
            <span className="wallet-pill wallet-pill--warn">Sign in required</span>
          ) : live?.eligibility.unlocked ? (
            <span className="wallet-pill wallet-pill--ok">Eligible · Unlocked via SPL Games</span>
          ) : (
            <span className="wallet-pill wallet-pill--warn">Locked · Finish a Funded Clearing Match</span>
          )}
        </div>

        {!isRealUser ? (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#8ed8d1]/25 bg-[#082e2c]/70 p-4">
            <p className="text-sm text-[#d9f3ec]">
              Sign in with your account to view live PostgreSQL eligibility, cleared <code>basket_entitlements</code>, epoch pool balances, and reward claims.
            </p>
            <Link to="/login" className="classic-btn classic-btn--green">
              Sign in
            </Link>
          </div>
        ) : live ? (
          <>
            <p className="mt-3 text-sm text-[#d9f3ec]">{live.eligibility.reason}</p>
            <dl className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="account-panel-inset rounded-lg p-3">
                <dt className="font-mono text-[11px] text-[#a9e9df] uppercase">Cleared SPL Matches</dt>
                <dd className="mt-1 font-mono text-xl font-semibold text-[#fbf9ee] tabular-nums">
                  {live.eligibility.clearedMatchCount}
                </dd>
              </div>
              <div className="account-panel-inset rounded-lg p-3">
                <dt className="font-mono text-[11px] text-[#a9e9df] uppercase">Eligible Winnings</dt>
                <dd className="mt-1 font-mono text-xl font-semibold text-[#8ef06a] tabular-nums">
                  {live.eligibility.eligibleWinnings}
                </dd>
              </div>
              <div className="account-panel-inset rounded-lg p-3">
                <dt className="font-mono text-[11px] text-[#a9e9df] uppercase">Available Economy Units</dt>
                <dd className="mt-1 font-mono text-xl font-semibold text-[#fbf9ee] tabular-nums">
                  {live.eligibility.availableEconomy}
                </dd>
              </div>
              <div className="account-panel-inset rounded-lg p-3">
                <dt className="font-mono text-[11px] text-[#a9e9df] uppercase">Verified Payout Wallet</dt>
                <dd className="mt-1 truncate font-mono text-xs font-semibold text-[#d9f3ec]">
                  {account?.verifiedWallet ?? "Not linked"}
                </dd>
              </div>
            </dl>
          </>
        ) : (
          <p className="mt-3 text-sm text-[#a9e9df]" role="status">
            Loading live economy eligibility…
          </p>
        )}
      </section>

      {/* Live 5-Hour economy_epochs, Real economy_pools, and Working economy_reward_claims */}
      <section className="classic-panel p-5 sm:p-6" aria-labelledby="economy-epochs-title">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className="font-mono text-[11px] tracking-[0.14em] text-[#a9e9df] uppercase">
              5-hour accounting boundaries
            </p>
            <h2 id="economy-epochs-title" className="mt-0.5 font-display text-2xl text-[#fbf9ee] uppercase">
              Live Economy Epochs &amp; Pool Balances
            </h2>
            <p className="mt-1 max-w-2xl text-xs leading-relaxed text-[#d9f3ec]">
              Realized clearing fees (5% / 9%) and 0.3% payout exit fees bridge into five-hour <code>economy_epochs</code>{" "}
              and settle into <code>economy_pools</code> (70% Bank / 10% Mayor / 10% Community / 10% House for Bank Surplus inflows;{" "}
              {percent(policy.revenueBps.bank)} / {percent(policy.revenueBps.mayor)} / {percent(policy.revenueBps.community)} /{" "}
              {percent(policy.revenueBps.house)} base fee split).
            </p>
          </div>
          <div className="account-panel-inset rounded-lg px-4 py-3 text-right">
            <p className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">Next Epoch Boundary</p>
            <p className="mt-0.5 font-display text-2xl text-[#8ef06a] tabular-nums">
              {countdown}
            </p>
            <p className="font-mono text-[11px] text-[#a9e9df]">
              <time dateTime={new Date(targetEpochAt).toISOString()}>
                {new Date(targetEpochAt).toISOString().replace("T", " ").replace(".000Z", " UTC")}
              </time>
            </p>
          </div>
        </div>

        {live ? (
          <>
            <dl className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-3" aria-label="Live economy pools">
              {live.pools.map((row) => (
                <div key={row.pool} className="account-panel-inset flex items-center justify-between gap-3 rounded-lg px-3.5 py-3">
                  <dt className="text-xs font-medium text-[#d9f3ec]">
                    {POOL_LABELS[row.pool] ?? row.pool}
                  </dt>
                  <dd className="font-mono text-sm font-semibold text-[#fbf9ee] tabular-nums">
                    {row.amount}
                  </dd>
                </div>
              ))}
            </dl>

            <div className="mt-4 rounded-lg border border-[#8ed8d1]/20 bg-[#082e2c]/65 p-3.5 text-xs text-[#d9f3ec]">
              {live.latestEpoch ? (
                <p className="font-mono tabular-nums">
                  Latest Closed Epoch:{" "}
                  <strong className="text-[#fbf9ee]">
                    {new Date(live.latestEpoch.endAt).toISOString().replace("T", " ").replace(".000Z", " UTC")}
                  </strong>{" "}
                  · Swept Revenue <strong className="text-[#8ef06a]">{live.latestEpoch.revenue}</strong> · Bank Expenses{" "}
                  <strong className="text-[#fbf9ee]">{live.latestEpoch.bankExpenses}</strong>
                </p>
              ) : (
                <p className="text-[#a9e9df]">
                  No closed <code>economy_epochs</code> recorded yet. Completed 5-hour fee sweeps will appear here automatically.
                </p>
              )}
            </div>

            {/* Working Claims wired to economy_reward_claims */}
            <div className="mt-5 border-t border-[#8ed8d1]/25 pt-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="font-display text-lg text-[#fbf9ee] uppercase">
                    Your Epoch Reward Claims (economy_reward_claims)
                  </h3>
                  <p className="mt-0.5 font-mono text-xs text-[#a9e9df] tabular-nums">
                    Unclaimed: <strong className="text-[#8ef06a]">{live.unclaimedRewardTotal}</strong> · Collected:{" "}
                    <strong className="text-[#d9f3ec]">{live.claimedRewardTotal}</strong>
                  </p>
                </div>
                <button
                  type="button"
                  className="classic-btn classic-btn--green"
                  disabled={claimBusy || !hasUnclaimed}
                  onClick={() => void handleClaim()}
                >
                  {claimBusy ? "Collecting…" : hasUnclaimed ? "Claim all epoch rewards" : "No unclaimed rewards"}
                </button>
              </div>

              {claimNotice ? (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#8ef06a]/35 bg-[#0d2b18]/60 px-3 py-2 text-xs text-[#8ef06a]" role="status">
                  <span>{claimNotice}</span>
                  {claimReceiptTx ? <SolscanReceiptLink txSignature={claimReceiptTx} /> : null}
                </div>
              ) : null}

              {live.rewardClaims.length > 0 ? (
                <ul className="mt-3 space-y-2" aria-label="Epoch reward claim rows">
                  {live.rewardClaims.map((claim) => (
                    <li
                      key={claim.id}
                      className="account-panel-inset flex flex-wrap items-center justify-between gap-3 rounded-lg px-3.5 py-2.5 text-xs"
                    >
                      <div>
                        <p className="font-mono font-semibold text-[#fbf9ee] tabular-nums">
                          {claim.pool.toUpperCase()} · Card {claim.cardId} · {claim.amount} base units
                        </p>
                        <p className="mt-0.5 font-mono text-[11px] text-[#a9e9df]">
                          Epoch{" "}
                          {new Date(claim.epochStart).toISOString().replace("T", " ").replace(".000Z", " UTC")}
                        </p>
                      </div>
                      {claim.collectedAt === null ? (
                        <button
                          type="button"
                          className="classic-btn classic-btn--green classic-btn--tiny"
                          disabled={claimBusy}
                          onClick={() => void handleClaim({ claimId: claim.id })}
                        >
                          Claim
                        </button>
                      ) : (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="wallet-pill wallet-pill--ok">
                            Collected {new Date(claim.collectedAt).toLocaleDateString()}
                          </span>
                          {claim.txSignature ? <SolscanReceiptLink txSignature={claim.txSignature} /> : null}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-3 text-xs text-[#a9e9df]">
                  No epoch reward claims issued for this account yet. Active card snapshots distribute at closed 5-hour boundaries when fee pools are funded.
                </p>
              )}
            </div>
          </>
        ) : (
          <p className="mt-4 text-xs text-[#a9e9df]">
            Sign in to view real <code>economy_pools</code> balances and claim accrued <code>economy_reward_claims</code>.
          </p>
        )}

        {error ? (
          <p className="mt-4 rounded-lg border border-[#ffb4a8]/40 bg-[#512c29]/80 px-3 py-2 text-xs text-[#ffb4a8]" role="alert">
            {error}
          </p>
        ) : null}
      </section>

      <EconomyAccount onMutated={() => setVersion((n) => n + 1)} />

      <footer className="classic-panel p-5 sm:p-6">
        <h2 className="font-display text-lg text-[#fbf9ee] uppercase">Clearinghouse Settlement Rules</h2>
        <p className="mt-2 text-xs leading-relaxed text-[#d9f3ec]">
          Match pots belong to seated players after disclosed clearing fees (5% public / 9% friend).
          Epoch pool distributions derive strictly from realized protocol fees—never new deposits or practice GC.
          Real SPL exits charge a fixed 0.3% payout fee at withdrawal request time.
        </p>
      </footer>
    </main>
  );
}
