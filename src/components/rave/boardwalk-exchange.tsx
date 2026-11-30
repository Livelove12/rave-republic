import { useCallback, useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import {
  ClearedAllowanceMeter,
  SolscanReceiptLink,
} from "@/components/rave/solscan-receipt-link.tsx";
import {
  getEmbeddedWalletOverview,
  type EmbeddedWalletOverviewPayload,
} from "@/lib/economy/account-api.ts";
import {
  acceptTopExchangeBid,
  cancelMyExchangeOrder,
  getBoardwalkExchangeOverview,
  getMyExchangePortfolio,
  submitEscrowedBid,
  submitExchangeOrder,
  type BoardwalkExchangeAssetOverview,
  type BoardwalkExchangeOverview,
  type ExchangeCancelReceipt,
  type ExchangeOrderReceipt,
  type UserExchangePortfolio,
} from "@/lib/economy/exchange-api.ts";
import { nextCheckpoint } from "@/lib/economy/ledger.ts";
import "./boardwalk-exchange.css";

type ExchangeAssetKey = BoardwalkExchangeAssetOverview["assetKey"];

interface AssetPresentation {
  assetKey: ExchangeAssetKey;
  shortLabel: string;
  displayName: string;
  deedCode: string;
  headerClass: string;
  defaultGuideAtoms: string;
  maxSupply: number;
  poolShareText: string;
  blurb: string;
}

const ASSET_PRESENTATION: Readonly<Record<ExchangeAssetKey, AssetPresentation>> = {
  bank_right_apex: {
    assetKey: "bank_right_apex",
    shortLabel: "Apex",
    displayName: "Apex Bank Right",
    deedCode: "Title Deed · Series I",
    headerClass: "bx-deed-header--apex",
    defaultGuideAtoms: "500000000",
    maxSupply: 30,
    poolShareText: "40% of 70% Bank Pool",
    blurb: "Senior clearing charter sharing the top 40% tier of 5-hour Bank Pool distributions.",
  },
  bank_right_executive: {
    assetKey: "bank_right_executive",
    shortLabel: "Executive",
    displayName: "Executive Bank Right",
    deedCode: "Title Deed · Series II",
    headerClass: "bx-deed-header--executive",
    defaultGuideAtoms: "250000000",
    maxSupply: 30,
    poolShareText: "30% of 70% Bank Pool",
    blurb: "Mid-tier syndicate deed sharing 30% of net 5-hour Bank Pool surplus payouts.",
  },
  bank_right_department: {
    assetKey: "bank_right_department",
    shortLabel: "Department",
    displayName: "Department Bank Right",
    deedCode: "Title Deed · Series III",
    headerClass: "bx-deed-header--department",
    defaultGuideAtoms: "100000000",
    maxSupply: 40,
    poolShareText: "30% of 70% Bank Pool",
    blurb: "Treasury desk deed sharing 30% of 5-hour Bank Pool rent across 40 total deeds.",
  },
  get_out_of_jail_free: {
    assetKey: "get_out_of_jail_free",
    shortLabel: "Jail Free",
    displayName: "Get Out of Jail Free",
    deedCode: "Chance Collectible",
    headerClass: "bx-chance-header",
    defaultGuideAtoms: "50000000",
    maxSupply: 10,
    poolShareText: "10-Card Global Cap",
    blurb: "Escapes jail cleanly in live funded clearing rooms with zero $50 MM bail fine.",
  },
};

const ORDERED_ASSET_KEYS: readonly ExchangeAssetKey[] = [
  "bank_right_apex",
  "bank_right_executive",
  "bank_right_department",
  "get_out_of_jail_free",
];

function formatAtoms(raw: string): string {
  try {
    return BigInt(raw).toLocaleString();
  } catch {
    return raw;
  }
}

function formatChangePct(pct: number): string {
  const sign = pct > 0 ? "+" : "";
  return `${sign}${pct.toFixed(2)}%`;
}

function changeToneClass(pct: number): string {
  if (pct > 0) return "text-[#7ee95b]";
  if (pct < 0) return "text-[#f36a61]";
  return "text-[#a9e9df]";
}

function changeToneDarkClass(pct: number): string {
  if (pct > 0) return "text-[#1d6321]";
  if (pct < 0) return "text-[#a31d15]";
  return "text-[#13231b]/75";
}

function parsePositiveAtoms(value: string): bigint | null {
  if (!/^[1-9]\d{0,77}$/.test(value)) return null;
  try {
    const parsed = BigInt(value);
    return parsed > 0n ? parsed : null;
  } catch {
    return null;
  }
}

function adjustGuidePrice(guideAtoms: string, bpsMultiplier: bigint, roundUp = false): string {
  try {
    const base = BigInt(guideAtoms);
    if (base <= 0n) return "1";
    const scaled = roundUp
      ? (base * bpsMultiplier + 9_999n) / 10_000n
      : (base * bpsMultiplier) / 10_000n;
    return (scaled > 0n ? scaled : 1n).toString();
  } catch {
    return "1";
  }
}

export function BoardwalkExchange() {
  const { user, isPending } = useCurrentUserState();
  const isRealUser = Boolean(user && !user.isDevFallback);

  const [overview, setOverview] = useState<BoardwalkExchangeOverview | null>(null);
  const [portfolio, setPortfolio] = useState<UserExchangePortfolio | null>(null);
  const [embeddedOverview, setEmbeddedOverview] = useState<EmbeddedWalletOverviewPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedAsset, setSelectedAsset] = useState<ExchangeAssetKey>("bank_right_apex");
  const [slipMode, setSlipMode] = useState<"trade" | "escrow_bid">("trade");
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [orderFilter, setOrderFilter] = useState<"all" | "buy" | "sell">("all");
  const [limitPriceInput, setLimitPriceInput] = useState<string>(
    ASSET_PRESENTATION.bank_right_apex.defaultGuideAtoms,
  );
  const [quantity, setQuantity] = useState<number>(1);
  const [submitting, setSubmitting] = useState(false);
  const [cancellingOrderId, setCancellingOrderId] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<ExchangeOrderReceipt | ExchangeCancelReceipt | null>(null);
  const [hybridReceipt, setHybridReceipt] = useState<{
    title: string;
    detail: string;
    txSignature: string | null;
  } | null>(null);
  const [version, setVersion] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  const loadExchangeData = useCallback(async () => {
    if (!isRealUser) {
      setOverview(null);
      setPortfolio(null);
      setEmbeddedOverview(null);
      return;
    }
    setLoading(true);
    try {
      const [nextOverview, nextPortfolio, nextEmbedded] = await Promise.all([
        getBoardwalkExchangeOverview(),
        getMyExchangePortfolio(),
        getEmbeddedWalletOverview().catch(() => null),
      ]);
      setOverview(nextOverview);
      setPortfolio(nextPortfolio);
      setEmbeddedOverview(nextEmbedded);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load Boardwalk Exchange state.");
    } finally {
      setLoading(false);
    }
  }, [isRealUser]);

  useEffect(() => {
    void loadExchangeData();
  }, [loadExchangeData, version]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const assetsByKey = new Map(overview?.assets.map((a) => [a.assetKey, a]) ?? []);

  function getAssetRow(assetKey: ExchangeAssetKey): BoardwalkExchangeAssetOverview {
    const liveRow = assetsByKey.get(assetKey);
    if (liveRow) return liveRow;
    const meta = ASSET_PRESENTATION[assetKey];
    const isJail = assetKey === "get_out_of_jail_free";
    return {
      assetKey,
      assetFamily: isJail ? "jail_card" : "bank_right",
      displayName: meta.displayName,
      maxSupply: meta.maxSupply,
      maxPerUser: isJail ? 1 : null,
      guidePriceAtoms: meta.defaultGuideAtoms,
      guidePriceSource: "default_seed",
      sampleTradeCount: 0,
      tradeTaxBps: 200,
      lastExecutionPriceAtoms: null,
      lowestBuyNowAtoms: null,
      topInstantBidAtoms: null,
      change24hPercent: 0,
      reference24hPriceAtoms: null,
      volume24hUnits: 0,
      epochBuyLimit: isJail ? 1 : 3,
      epochBoughtCount: 0,
      openBuyCount: 0,
      remainingEpochBuyLimit: isJail ? 1 : 3,
      circulation: isJail
        ? {
            activeCount: 10,
            maxSupply: 10,
            heldCount: 0,
            listedCount: 10,
            burnedCount: 0,
            availableToRelease: 0,
            label: "10 / 10 in circulation",
          }
        : null,
    };
  }

  function selectAsset(assetKey: ExchangeAssetKey) {
    const targetRow = getAssetRow(assetKey);
    setSelectedAsset(assetKey);
    setLimitPriceInput(targetRow.guidePriceAtoms);
    if (assetKey === "get_out_of_jail_free") {
      setQuantity(1);
    }
    setError(null);
  }

  const activeAsset = getAssetRow(selectedAsset);
  const activeMeta = ASSET_PRESENTATION[selectedAsset];
  const jailCirc = overview?.jailCardCirculation ?? {
    activeCount: 10,
    maxSupply: 10,
    heldCount: 0,
    listedCount: 10,
    burnedCount: 0,
    availableToRelease: 0,
    label: "10 / 10 in circulation",
  };

  const targetEpochAt = overview?.epochEndsAt ?? nextCheckpoint(now);
  const secondsLeft = Math.max(0, Math.ceil((targetEpochAt - now) / 1000));
  const countdown = `${Math.floor(secondsLeft / 3600)}h ${Math.floor((secondsLeft % 3600) / 60)}m ${secondsLeft % 60}s`;

  const clearedFundsAtoms = portfolio?.balances.clearedFundsAtoms ?? overview?.clearedFundsAtoms ?? "0";
  const provenanceAllowanceAtoms =
    embeddedOverview?.clearedAllowanceAtoms ??
    portfolio?.balances.provenanceAllowanceAtoms ??
    clearedFundsAtoms;
  const effectiveClearedAtoms = [clearedFundsAtoms, provenanceAllowanceAtoms].reduce((max, raw) => {
    try {
      const val = BigInt(raw);
      return val > max ? val : max;
    } catch {
      return max;
    }
  }, 0n);
  const practiceGcBalance = portfolio?.balances.practiceGcBalance ?? "0";
  const parsedPrice = parsePositiveAtoms(limitPriceInput);
  const safeQty = selectedAsset === "get_out_of_jail_free" ? 1 : Math.max(1, Math.min(10, quantity));
  const grossAtoms = parsedPrice ? parsedPrice * BigInt(safeQty) : 0n;
  const estTaxAtoms = (grossAtoms * 200n) / 10_000n;
  const estSellerNetAtoms = grossAtoms - estTaxAtoms;

  const heldRightSummary =
    selectedAsset !== "get_out_of_jail_free"
      ? portfolio?.heldBankRights.find((r) => r.assetKey === selectedAsset) ?? null
      : null;

  const jailCardSellable = portfolio?.jailCard.holdsCard ? 1 : 0;
  const sellableInventory =
    selectedAsset === "get_out_of_jail_free" ? jailCardSellable : (heldRightSummary?.sellableCount ?? 0);

  let lockReason: string | null = null;
  if (!isRealUser) {
    lockReason = "Win a funded room to unlock Cleared Funds";
  } else if ((slipMode === "escrow_bid" || side === "buy") && (effectiveClearedAtoms === 0n || effectiveClearedAtoms < grossAtoms)) {
    lockReason = "Win a funded room to unlock Cleared Funds";
  } else if (!parsedPrice) {
    lockReason = "Enter a valid positive integer limit price in base token atoms.";
  } else if (slipMode === "escrow_bid" || side === "buy") {
    if (activeAsset.remainingEpochBuyLimit < safeQty) {
      lockReason =
        selectedAsset === "get_out_of_jail_free"
          ? portfolio?.jailCard.hasAnyActiveCard
            ? "Anti-hoarding limit: you already hold or list 1 active Get Out of Jail Free card."
            : "5-hour epoch limit reached: max 1 Get Out of Jail Free buy per epoch."
          : `5-hour epoch limit reached: ${activeAsset.remainingEpochBuyLimit} Bank Right slot(s) remaining this epoch.`;
    }
  } else {
    if (heldRightSummary?.hasActiveOverdraftCollateral) {
      lockReason = "Bank Right is locked as collateral for an active economy overdraft.";
    } else if (sellableInventory < safeQty) {
      lockReason =
        selectedAsset === "get_out_of_jail_free"
          ? "You do not currently hold an unlisted Get Out of Jail Free card."
          : `Insufficient unlocked ${activeMeta.shortLabel} Right inventory (${sellableInventory} available).`;
    }
  }

  async function handleSubmitOrder(e: React.FormEvent) {
    e.preventDefault();
    if (!isRealUser || submitting || lockReason || !parsedPrice) return;
    setSubmitting(true);
    setError(null);
    setReceipt(null);
    setHybridReceipt(null);
    try {
      if (slipMode === "escrow_bid") {
        const bidRes = await submitEscrowedBid({
          data: {
            assetKey: selectedAsset,
            bidPriceAtoms: parsedPrice.toString(),
          },
        });
        setHybridReceipt({
          title: `Escrowed Bid Active · ${ASSET_PRESENTATION[bidRes.assetKey].shortLabel}`,
          detail: `${bidRes.mode === "escrowed_bid" ? "Bid Escrow Locked" : "Order Book"} ${formatAtoms(bidRes.bidPriceAtoms)} atoms`,
          txSignature: bidRes.txSignature,
        });
      } else {
        const nextReceipt = await submitExchangeOrder({
          data: {
            assetKey: selectedAsset,
            side,
            limitPriceAtoms: parsedPrice.toString(),
            quantity: safeQty,
            fundingSource: "cleared_funds",
          },
        });
        setReceipt(nextReceipt);
      }
      setVersion((v) => v + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not submit exchange order.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCardInstantBuy(assetKey: ExchangeAssetKey, priceAtoms: string) {
    if (!isRealUser || submitting) return;
    selectAsset(assetKey);
    setSlipMode("trade");
    setSide("buy");
    setLimitPriceInput(priceAtoms);
    setQuantity(1);
    setSubmitting(true);
    setError(null);
    setReceipt(null);
    setHybridReceipt(null);
    try {
      const nextReceipt = await submitExchangeOrder({
        data: {
          assetKey,
          side: "buy",
          limitPriceAtoms: priceAtoms,
          quantity: 1,
          fundingSource: "cleared_funds",
        },
      });
      setReceipt(nextReceipt);
      setVersion((v) => v + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not execute Buy Now.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCardAcceptTopBid(assetKey: ExchangeAssetKey, minBidPriceAtoms: string) {
    if (!isRealUser || submitting) return;
    selectAsset(assetKey);
    setSubmitting(true);
    setError(null);
    setReceipt(null);
    setHybridReceipt(null);
    try {
      const filled = await acceptTopExchangeBid({
        data: {
          assetKey,
          minBidPriceAtoms,
        },
      });
      setHybridReceipt({
        title: `Accepted Top Bid · ${ASSET_PRESENTATION[filled.assetKey].shortLabel}`,
        detail: `Exec ${formatAtoms(filled.executionPriceAtoms)} · 98% Net ${formatAtoms(filled.sellerNetAtoms)} · 2% Epoch ${formatAtoms(filled.taxAtoms)}`,
        txSignature: filled.txSignature ?? null,
      });
      setVersion((v) => v + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not accept top bid.");
    } finally {
      setSubmitting(false);
    }
  }

  async function handleCancelOrder(orderId: string) {
    if (!isRealUser || cancellingOrderId) return;
    setCancellingOrderId(orderId);
    setError(null);
    setReceipt(null);
    setHybridReceipt(null);
    try {
      const nextReceipt = await cancelMyExchangeOrder({ data: { orderId } });
      setReceipt(nextReceipt);
      setVersion((v) => v + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not cancel exchange order.");
    } finally {
      setCancellingOrderId(null);
    }
  }

  return (
    <main className="boardwalk-exchange mx-auto max-w-5xl space-y-6 px-4 py-6 sm:py-8" data-testid="boardwalk-exchange">
      {/* Page Header on sage surface with #13231b crisp dark ink */}
      <header className="classic-page-head flex flex-wrap items-end justify-between gap-4 text-[#13231b]">
        <div className="max-w-2xl">
          <p className="text-[11px] font-black tracking-[0.22em] uppercase text-[#1d5e57]">
            Boardwalk Clearinghouse · Blind Grand Exchange
          </p>
          <h1 className="font-[family-name:var(--font-display)] text-3xl font-bold tracking-[0.04em] uppercase sm:text-4xl">
            The Boardwalk Exchange
          </h1>
          <p className="mt-1 text-sm font-medium leading-relaxed text-[#13231b]/85">
            Secondary blind clearing for sovereign Bank Title Deeds and the 10-supply{" "}
            <strong className="font-bold">Get Out of Jail Free</strong> card. Cleared SPL funds
            only; 2% trade tax routes straight into the live 5-hour epoch pools.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="rounded-lg border border-[#13231b]/25 bg-[#eef5e6]/85 px-3 py-1.5 text-right shadow-sm">
            <span className="block text-[9px] font-black tracking-[0.16em] uppercase text-[#1d5e57]">
              Epoch Reset
            </span>
            <span className="font-[family-name:var(--font-mono)] text-xs font-extrabold tabular-nums text-[#13231b]">
              {countdown}
            </span>
          </div>
          {isRealUser ? (
            <button
              type="button"
              className="classic-btn classic-btn--green text-xs"
              disabled={loading}
              onClick={() => setVersion((v) => v + 1)}
            >
              {loading ? "Syncing..." : "Refresh Market"}
            </button>
          ) : null}
          <Link to="/economy" className="classic-btn classic-btn--tiny">
            Treasury
          </Link>
        </div>
      </header>

      {!isPending && !isRealUser ? (
        <section className="classic-panel p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="font-[family-name:var(--font-display)] text-lg font-bold tracking-[0.04em] uppercase text-[#d9f3ec]">
                Preview Mode — Sign In To Trade
              </h2>
              <p className="mt-0.5 text-xs text-[#a9e9df]">
                Live balances, 5-hour buy limits, and blind order settlement require a verified player session.
              </p>
            </div>
            <Link to="/login" className="classic-btn classic-btn--green text-xs">
              Sign in to trade
            </Link>
          </div>
        </section>
      ) : null}

      {error ? (
        <section className="classic-panel border-[#c9241c] p-4" role="alert">
          <p className="text-sm font-bold text-[#ffd2cf]">{error}</p>
        </section>
      ) : null}

      {/* Top Ticker Bar (.sunken-recess inside .classic-panel) */}
      <section className="classic-panel p-3.5" aria-label="Live Boardwalk Guide Price Ticker">
        <div className="sunken-recess bx-ticker-strip">
          <div className="flex flex-wrap items-center gap-2">
            {ORDERED_ASSET_KEYS.map((key) => {
              const item = getAssetRow(key);
              const meta = ASSET_PRESENTATION[key];
              const active = selectedAsset === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => selectAsset(key)}
                  className={`bx-ticker-item ${active ? "bx-ticker-item--active" : ""}`}
                >
                  <span className="text-[10px] font-black tracking-[0.14em] uppercase text-[#a9e9df]">
                    {meta.shortLabel}
                  </span>
                  <span className="font-[family-name:var(--font-mono)] text-xs font-extrabold tabular-nums text-[#d9f3ec]">
                    {formatAtoms(item.guidePriceAtoms)}
                  </span>
                  <span
                    className={`font-[family-name:var(--font-mono)] text-[10px] font-bold tabular-nums ${changeToneClass(
                      item.change24hPercent,
                    )}`}
                  >
                    {formatChangePct(item.change24hPercent)}
                  </span>
                </button>
              );
            })}
          </div>
          <div className="bx-circulation-badge" data-testid="jail-card-circulation-badge">
            <span>Jail Cards in Circulation:</span>
            <span>
              {jailCirc.activeCount} / {jailCirc.maxSupply}
            </span>
          </div>
        </div>
      </section>

      {/* 4-Card Asset Showcase Grid (.classic-stage + .classic-panel) */}
      <section className="classic-stage" aria-label="Boardwalk Exchange Assets">
        <div className="classic-stage-inner classic-panel p-4 sm:p-5">
          <div className="mb-3.5 flex flex-wrap items-baseline justify-between gap-2">
            <div>
              <p className="text-[10px] font-black tracking-[0.2em] uppercase text-[#a9e9df]">
                Licensed Exchange Instruments
              </p>
              <h2 className="font-[family-name:var(--font-display)] text-xl font-bold tracking-[0.04em] uppercase text-[#d9f3ec]">
                Select A Title Deed Or Collectible Card
              </h2>
            </div>
            <p className="font-[family-name:var(--font-mono)] text-[11px] text-[#a9e9df]">
              Click any card to load the OSRS Blind Order Slip
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {ORDERED_ASSET_KEYS.map((key) => {
              const asset = getAssetRow(key);
              const meta = ASSET_PRESENTATION[key];
              const isSelected = selectedAsset === key;
              const isJail = key === "get_out_of_jail_free";

              if (isJail) {
                const jailStatusLabel = !isRealUser
                  ? "Sign In"
                  : portfolio?.jailCard.holdsCard
                    ? "Held (1 / 1)"
                    : portfolio?.jailCard.hasListedCard
                      ? "Listed on Book"
                      : "Not Held";

                const canBuyNow = Boolean(
                  isRealUser &&
                  asset.lowestBuyNowAtoms &&
                  effectiveClearedAtoms >= BigInt(asset.lowestBuyNowAtoms) &&
                  asset.remainingEpochBuyLimit > 0 &&
                  !submitting,
                );
                const canAcceptTopBid = Boolean(
                  isRealUser &&
                  asset.topInstantBidAtoms &&
                  portfolio?.jailCard.holdsCard &&
                  !submitting,
                );

                return (
                  <article
                    key={key}
                    className={`bx-asset-trigger bx-chance-card ${isSelected ? "bx-card-selected" : ""}`}
                    data-testid="asset-card-get_out_of_jail_free"
                  >
                    <div className="bx-chance-inner">
                      <button
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => selectAsset(key)}
                        className="bx-chance-header w-full text-center cursor-pointer"
                      >
                        <p className="text-[9px] font-black tracking-[0.2em] uppercase opacity-95">
                          {meta.deedCode}
                        </p>
                        <h3 className="mt-0.5 font-[family-name:var(--font-display)] text-lg font-bold tracking-[0.05em] uppercase">
                          {meta.displayName}
                        </h3>
                      </button>

                      <div className="bx-card-body">
                        <div className="space-y-2">
                          <div className="flex justify-center">
                            <span className="bx-enamel-stamp">BURN ON USE • MAX 10 SUPPLY</span>
                          </div>
                          <p className="text-[11px] leading-snug text-[#13231b]/85">{meta.blurb}</p>
                        </div>

                        <div className="mt-3 space-y-2">
                          <button
                            type="button"
                            onClick={() => selectAsset(key)}
                            className="bx-paper-well w-full text-left cursor-pointer"
                          >
                            <div className="bx-card-row">
                              <span className="font-semibold text-[#13231b]/75">Guide Price</span>
                              <span className="font-[family-name:var(--font-mono)] font-extrabold tabular-nums">
                                {formatAtoms(asset.guidePriceAtoms)}
                              </span>
                            </div>
                            <div className="bx-card-row">
                              <span className="font-semibold text-[#13231b]/75">Lowest Buy Now</span>
                              <span className="font-[family-name:var(--font-mono)] font-extrabold tabular-nums text-[#1d6321]">
                                {asset.lowestBuyNowAtoms ? formatAtoms(asset.lowestBuyNowAtoms) : "No Listings"}
                              </span>
                            </div>
                            <div className="bx-card-row">
                              <span className="font-semibold text-[#13231b]/75">Top Escrowed Bid</span>
                              <span className="font-[family-name:var(--font-mono)] font-extrabold tabular-nums text-[#a31d15]">
                                {asset.topInstantBidAtoms ? formatAtoms(asset.topInstantBidAtoms) : "No Bids"}
                              </span>
                            </div>
                            <div className="bx-card-row">
                              <span className="font-semibold text-[#13231b]/75">Supply · 5h Buy</span>
                              <span className="font-[family-name:var(--font-mono)] font-extrabold tabular-nums">
                                {jailCirc.activeCount}/{jailCirc.maxSupply} · {asset.remainingEpochBuyLimit}/{asset.epochBuyLimit}
                              </span>
                            </div>
                          </button>

                          <div className="flex flex-wrap gap-1.5">
                            <button
                              type="button"
                              disabled={!canBuyNow}
                              onClick={() =>
                                asset.lowestBuyNowAtoms &&
                                void handleCardInstantBuy(key, asset.lowestBuyNowAtoms)
                              }
                              className="classic-btn classic-btn--green classic-btn--tiny flex-1"
                            >
                              Buy Now
                            </button>
                            <button
                              type="button"
                              disabled={!canAcceptTopBid}
                              onClick={() =>
                                asset.topInstantBidAtoms &&
                                void handleCardAcceptTopBid(key, asset.topInstantBidAtoms)
                              }
                              className="classic-btn classic-btn--red classic-btn--tiny flex-1"
                            >
                              Accept Top Bid
                            </button>
                          </div>

                          <div className="flex items-center justify-between px-0.5 pt-0.5 text-[10px] font-black tracking-[0.12em] uppercase">
                            <span>Custody: {jailStatusLabel}</span>
                            <span className="text-[#9b3d04]">{isSelected ? "Active Slip" : "Select"}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  </article>
                );
              }

              const rightSummary = portfolio?.heldBankRights.find((r) => r.assetKey === key);
              const ownedQty = rightSummary?.totalHeldCount ?? 0;
              const sellableCount = rightSummary?.sellableCount ?? 0;
              const canBuyNow = Boolean(
                isRealUser &&
                asset.lowestBuyNowAtoms &&
                effectiveClearedAtoms >= BigInt(asset.lowestBuyNowAtoms) &&
                asset.remainingEpochBuyLimit > 0 &&
                !submitting,
              );
              const canAcceptTopBid = Boolean(
                isRealUser &&
                asset.topInstantBidAtoms &&
                sellableCount > 0 &&
                !rightSummary?.hasActiveOverdraftCollateral &&
                !submitting,
              );

              return (
                <article
                  key={key}
                  className={`bx-asset-trigger bx-deed-card ${isSelected ? "bx-card-selected" : ""}`}
                  data-testid={`asset-card-${key}`}
                >
                  <div className="bx-deed-inner">
                    <button
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => selectAsset(key)}
                      className={`bx-deed-header ${meta.headerClass} w-full text-center cursor-pointer`}
                    >
                      <p className="text-[9px] font-black tracking-[0.2em] uppercase opacity-85">
                        {meta.deedCode}
                      </p>
                      <h3 className="mt-0.5 font-[family-name:var(--font-display)] text-lg font-bold tracking-[0.05em] uppercase">
                        {meta.displayName}
                      </h3>
                    </button>

                    <div className="bx-card-body">
                      <div className="space-y-2">
                        <div className="rounded border border-[#13231b]/20 bg-[#f6f4e6] px-2 py-1 text-center text-[10px] font-black tracking-[0.12em] uppercase text-[#13231b]">
                          {meta.poolShareText}
                        </div>
                        <p className="text-[11px] leading-snug text-[#13231b]/85">{meta.blurb}</p>
                      </div>

                      <div className="mt-3 space-y-2">
                        <button
                          type="button"
                          onClick={() => selectAsset(key)}
                          className="bx-paper-well w-full text-left cursor-pointer"
                        >
                          <div className="bx-card-row">
                            <span className="font-semibold text-[#13231b]/75">Guide Price</span>
                            <span className="font-[family-name:var(--font-mono)] font-extrabold tabular-nums">
                              {formatAtoms(asset.guidePriceAtoms)}
                            </span>
                          </div>
                          <div className="bx-card-row">
                            <span className="font-semibold text-[#13231b]/75">Lowest Buy Now</span>
                            <span className="font-[family-name:var(--font-mono)] font-extrabold tabular-nums text-[#1d6321]">
                              {asset.lowestBuyNowAtoms ? formatAtoms(asset.lowestBuyNowAtoms) : "No Listings"}
                            </span>
                          </div>
                          <div className="bx-card-row">
                            <span className="font-semibold text-[#13231b]/75">Top Escrowed Bid</span>
                            <span className="font-[family-name:var(--font-mono)] font-extrabold tabular-nums text-[#a31d15]">
                              {asset.topInstantBidAtoms ? formatAtoms(asset.topInstantBidAtoms) : "No Bids"}
                            </span>
                          </div>
                          <div className="bx-card-row">
                            <span className="font-semibold text-[#13231b]/75">Cap · 5h Buy Left</span>
                            <span className="font-[family-name:var(--font-mono)] font-extrabold tabular-nums">
                              {asset.maxSupply} · {asset.remainingEpochBuyLimit}/{asset.epochBuyLimit}
                            </span>
                          </div>
                        </button>

                        <div className="flex flex-wrap gap-1.5">
                          <button
                            type="button"
                            disabled={!canBuyNow}
                            onClick={() =>
                              asset.lowestBuyNowAtoms &&
                              void handleCardInstantBuy(key, asset.lowestBuyNowAtoms)
                            }
                            className="classic-btn classic-btn--green classic-btn--tiny flex-1"
                          >
                            Buy Now
                          </button>
                          <button
                            type="button"
                            disabled={!canAcceptTopBid}
                            onClick={() =>
                              asset.topInstantBidAtoms &&
                              void handleCardAcceptTopBid(key, asset.topInstantBidAtoms)
                            }
                            className="classic-btn classic-btn--red classic-btn--tiny flex-1"
                          >
                            Accept Top Bid
                          </button>
                        </div>

                        <div className="flex items-center justify-between px-0.5 pt-0.5 text-[10px] font-black tracking-[0.12em] uppercase">
                          <span>Owned: {isRealUser ? ownedQty : "—"}</span>
                          <span className="text-[#1d5e57]">{isSelected ? "Active Slip" : "Select"}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
        </div>
      </section>

      {/* OSRS Blind Order Slip & Portfolio Panels */}
      <section className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left: Blind Order Slip */}
        <div className="classic-panel p-5 lg:col-span-5" data-testid="exchange-order-slip">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <p className="text-[10px] font-black tracking-[0.2em] uppercase text-[#a9e9df]">
                OSRS Blind Clearing Slip
              </p>
              <h2 className="mt-0.5 font-[family-name:var(--font-display)] text-2xl font-bold tracking-[0.04em] uppercase text-[#d9f3ec]">
                {activeMeta.displayName}
              </h2>
            </div>
            <span className="rounded border border-[#8ed8d1]/35 bg-[#082d2b] px-2.5 py-1 font-[family-name:var(--font-mono)] text-[10px] font-bold uppercase text-[#ffe66a]">
              Blind Match · 2% Tax
            </span>
          </div>

          <p className="mt-1 text-xs leading-relaxed text-[#a9e9df]">
            Resting book depth stays sealed. Matched buys execute at the seller&apos;s resting
            price and automatically refund price improvement to Cleared SPL funds.
          </p>

          <form className="mt-4 space-y-4" onSubmit={handleSubmitOrder}>
            {/* Hybrid Slip Mode: Buy Now / Sell Listing vs. Escrow a Bid */}
            <div className="lobby-chip-group" role="group" aria-label="Exchange slip mode">
              <button
                type="button"
                onClick={() => setSlipMode("trade")}
                className={`lobby-chip ${slipMode === "trade" ? "is-active" : ""}`}
              >
                Buy Now / List
              </button>
              <button
                type="button"
                onClick={() => {
                  setSlipMode("escrow_bid");
                  setQuantity(1);
                }}
                className={`lobby-chip ${slipMode === "escrow_bid" ? "is-active" : ""}`}
              >
                Escrow a Bid
              </button>
            </div>

            {slipMode === "trade" ? (
              <div className="grid grid-cols-2 gap-2.5" role="group" aria-label="Order side">
                <button
                  type="button"
                  aria-pressed={side === "buy"}
                  onClick={() => setSide("buy")}
                  className={`classic-btn classic-btn--green text-xs ${
                    side === "buy" ? "ring-2 ring-[#ffe66a]" : "opacity-65 hover:opacity-95"
                  }`}
                >
                  BUY NOW
                </button>
                <button
                  type="button"
                  aria-pressed={side === "sell"}
                  onClick={() => setSide("sell")}
                  className={`classic-btn classic-btn--red text-xs ${
                    side === "sell" ? "ring-2 ring-[#ffe66a]" : "opacity-65 hover:opacity-95"
                  }`}
                >
                  LIST SELL
                </button>
              </div>
            ) : null}

            {/* Guide Price + Lowest Buy Now + Top Escrowed Bid + Quick-Adjust Bevel Buttons (-5%, Guide, +5%) */}
            <div className="sunken-recess rounded-lg p-3.5 space-y-2.5">
              <div className="grid grid-cols-3 gap-2 font-[family-name:var(--font-mono)] text-[11px] tabular-nums">
                <div>
                  <span className="block text-[9px] uppercase text-[#a9e9df]/80">Guide Price</span>
                  <strong className="text-[#ffe66a]">{formatAtoms(activeAsset.guidePriceAtoms)}</strong>
                </div>
                <div>
                  <span className="block text-[9px] uppercase text-[#a9e9df]/80">Lowest Buy Now</span>
                  <strong className="text-[#7ee95b]">
                    {activeAsset.lowestBuyNowAtoms ? formatAtoms(activeAsset.lowestBuyNowAtoms) : "—"}
                  </strong>
                </div>
                <div className="text-right">
                  <span className="block text-[9px] uppercase text-[#a9e9df]/80">Top Escrowed Bid</span>
                  <strong className="text-[#ffb4a8]">
                    {activeAsset.topInstantBidAtoms ? formatAtoms(activeAsset.topInstantBidAtoms) : "—"}
                  </strong>
                </div>
              </div>

              <label className="block">
                <span className="mb-1 block text-[10px] font-black tracking-[0.16em] uppercase text-[#a9e9df]">
                  {slipMode === "escrow_bid" ? "Escrowed Bid Price (Atoms)" : "Limit Price (Base Token Atoms)"}
                </span>
                <input
                  type="text"
                  inputMode="numeric"
                  value={limitPriceInput}
                  onChange={(e) => setLimitPriceInput(e.target.value.replace(/[^\d]/g, ""))}
                  className="bx-slip-input"
                  aria-label="Limit price in atoms"
                />
              </label>

              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  className="bx-bevel-btn"
                  onClick={() => setLimitPriceInput(adjustGuidePrice(activeAsset.guidePriceAtoms, 9_500n))}
                >
                  -5%
                </button>
                <button
                  type="button"
                  className="bx-bevel-btn"
                  onClick={() => setLimitPriceInput(activeAsset.guidePriceAtoms)}
                >
                  Guide
                </button>
                <button
                  type="button"
                  className="bx-bevel-btn"
                  onClick={() =>
                    setLimitPriceInput(adjustGuidePrice(activeAsset.guidePriceAtoms, 10_500n, true))
                  }
                >
                  +5%
                </button>
              </div>
            </div>

            {/* Quantity Stepper */}
            <div className="account-panel-inset flex items-center justify-between gap-3 p-3.5">
              <div>
                <p className="text-[10px] font-black tracking-[0.16em] uppercase text-[#a9e9df]">
                  Quantity
                </p>
                <p className="text-[11px] text-[#d9f3ec]">
                  {selectedAsset === "get_out_of_jail_free"
                    ? "Locked at 1 card max per player"
                    : `Max ${Math.max(1, side === "buy" ? activeAsset.remainingEpochBuyLimit || 1 : sellableInventory || 1)} unit(s)`}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="bx-bevel-btn"
                  disabled={safeQty <= 1 || selectedAsset === "get_out_of_jail_free"}
                  onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                  aria-label="Decrease quantity"
                >
                  -
                </button>
                <span className="min-w-8 text-center font-[family-name:var(--font-mono)] text-sm font-extrabold text-[#d9f3ec]">
                  {safeQty}
                </span>
                <button
                  type="button"
                  className="bx-bevel-btn"
                  disabled={selectedAsset === "get_out_of_jail_free" || safeQty >= 10}
                  onClick={() => setQuantity((q) => Math.min(10, q + 1))}
                  aria-label="Increase quantity"
                >
                  +
                </button>
              </div>
            </div>

            {/* Live Order Breakdown inside .sunken-recess */}
            <div className="sunken-recess rounded-lg p-3.5 text-xs space-y-1.5" data-testid="exchange-order-breakdown">
              <div className="flex justify-between gap-2">
                <span className="text-[#a9e9df]">Order Total</span>
                <span className="font-[family-name:var(--font-mono)] font-extrabold tabular-nums text-[#ffe66a]">
                  {formatAtoms(grossAtoms.toString())} atoms
                </span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-[#a9e9df]">2% Exchange Tax (Feeds 5h Epoch)</span>
                <span className="font-[family-name:var(--font-mono)] font-bold tabular-nums text-[#d9f3ec]">
                  {formatAtoms(estTaxAtoms.toString())} atoms
                </span>
              </div>
              {side === "sell" ? (
                <div className="flex justify-between gap-2">
                  <span className="text-[#a9e9df]">Est. Net Proceeds (98%)</span>
                  <span className="font-[family-name:var(--font-mono)] font-bold tabular-nums text-[#7ee95b]">
                    {formatAtoms(estSellerNetAtoms.toString())} atoms
                  </span>
                </div>
              ) : null}
              <div className="flex justify-between gap-2">
                <span className="text-[#a9e9df]">Remaining 5-Hour Buy Limit</span>
                <span className="font-[family-name:var(--font-mono)] font-bold tabular-nums text-[#d9f3ec]">
                  {activeAsset.remainingEpochBuyLimit} / {activeAsset.epochBuyLimit}
                </span>
              </div>
              <div className="border-t border-[#8ed8d1]/20 pt-1.5 flex justify-between gap-2 text-[11px]">
                <span className="text-[#a9e9df]">Cleared Economy Allowance</span>
                <span className="font-[family-name:var(--font-mono)] font-bold tabular-nums text-[#7ee95b]">
                  {formatAtoms(effectiveClearedAtoms.toString())} atoms
                </span>
              </div>
              <div className="flex justify-between gap-2 text-[11px]">
                <span className="text-[#a9e9df]">Practice GC (Blocked)</span>
                <span className="font-[family-name:var(--font-mono)] tabular-nums text-[#a9e9df]">
                  {formatAtoms(practiceGcBalance)} GC
                </span>
              </div>
              <p className="border-t border-[#8ed8d1]/20 pt-2 text-[11px] leading-snug text-[#d9f3ec]">
                {slipMode === "escrow_bid"
                  ? "Escrowed bids settle 98% seller / 2% Epoch Treasury (gas sponsored). Cancelling an open bid requires user-paid SOL gas."
                  : "Matched trades settle 98% seller / 2% Epoch Treasury directly on Solana; any price improvement stays in your embedded wallet."}
              </p>
            </div>

            {isRealUser ? (
              <ClearedAllowanceMeter
                compact
                onChainAtoms={embeddedOverview?.onChainPrimaryAtoms ?? clearedFundsAtoms}
                clearedAllowanceAtoms={provenanceAllowanceAtoms}
                symbol={embeddedOverview?.primarySymbol ?? "USDC"}
                decimals={embeddedOverview?.primaryDecimals ?? 6}
                liveRpcStatus={embeddedOverview?.liveRpcStatus ?? "unavailable"}
              />
            ) : null}

            {/* Locked Tooltip + Submit CTA */}
            <div className="bx-tooltip-wrap">
              <button
                type="submit"
                disabled={submitting || Boolean(lockReason)}
                className={`classic-btn w-full text-xs ${
                  slipMode === "escrow_bid" || side === "buy" ? "classic-btn--green" : "classic-btn--red"
                }`}
              >
                {submitting
                  ? "Submitting..."
                  : slipMode === "escrow_bid"
                    ? `Escrow a Bid (${activeMeta.shortLabel})`
                    : side === "buy"
                      ? `Buy / Post Offer (${safeQty}x ${activeMeta.shortLabel})`
                      : `Post SELL Listing (${safeQty}x ${activeMeta.shortLabel})`}
              </button>
              {lockReason ? (
                <div role="tooltip" className="bx-tooltip">
                  {lockReason}
                </div>
              ) : null}
            </div>
          </form>

          {hybridReceipt ? (
            <div className="sunken-recess mt-4 rounded-lg border border-[#7ee95b]/45 p-3 text-xs text-[#d9f3ec]" data-testid="exchange-hybrid-receipt">
              <p className="font-bold text-[#7ee95b]">{hybridReceipt.title}</p>
              <p className="mt-1 font-[family-name:var(--font-mono)] text-[11px] text-[#a9e9df]">
                {hybridReceipt.detail}
              </p>
              {hybridReceipt.txSignature ? (
                <div className="mt-2">
                  <SolscanReceiptLink txSignature={hybridReceipt.txSignature} />
                </div>
              ) : null}
            </div>
          ) : null}

          {receipt ? (
            <div className="sunken-recess mt-4 rounded-lg border border-[#7ee95b]/45 p-3 text-xs text-[#d9f3ec]" data-testid="exchange-receipt">
              {receipt.receiptType === "exchange_order_submitted" ? (
                <>
                  <p className="font-bold text-[#7ee95b]">
                    Order {receipt.status.toUpperCase()} · {ASSET_PRESENTATION[receipt.assetKey].shortLabel}
                  </p>
                  <p className="mt-1 font-[family-name:var(--font-mono)] text-[11px] text-[#a9e9df]">
                    Filled {receipt.filledQuantity}/{receipt.quantity} · Escrow{" "}
                    {formatAtoms(receipt.escrowedAtoms)} · Tax {formatAtoms(receipt.totalTaxRoutedAtoms)}
                    {BigInt(receipt.totalPriceImprovementRefundAtoms) > 0n
                      ? ` · Refund +${formatAtoms(receipt.totalPriceImprovementRefundAtoms)}`
                      : ""}
                  </p>
                  {receipt.fills.some((f) => Boolean(f.txSignature)) ? (
                    <div className="mt-2 flex flex-wrap gap-2">
                      {receipt.fills.map((fill) =>
                        fill.txSignature ? (
                          <SolscanReceiptLink key={fill.tradeId} txSignature={fill.txSignature} />
                        ) : null,
                      )}
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  <p className="font-bold text-[#ffe66a]">
                    Order Cancelled · {ASSET_PRESENTATION[receipt.assetKey].shortLabel}
                  </p>
                  <p className="mt-1 font-[family-name:var(--font-mono)] text-[11px] text-[#a9e9df]">
                    Refunded Escrow {formatAtoms(receipt.refundedEscrowAtoms)}
                    {receipt.releasedJailCardId ? " · Jail Card Restored to Held Custody" : ""}
                  </p>
                </>
              )}
            </div>
          ) : null}
        </div>

        {/* Right: My Active Orders & History Tabletop Ledger */}
        <div className="classic-panel p-5 space-y-5 lg:col-span-7" data-testid="exchange-orders-ledger">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-[10px] font-black tracking-[0.2em] uppercase text-[#a9e9df]">
                Personal Clearing Ledger
              </p>
              <h2 className="font-[family-name:var(--font-display)] text-2xl font-bold tracking-[0.04em] uppercase text-[#d9f3ec]">
                My Active Orders &amp; History
              </h2>
            </div>
            <div className="lobby-chip-group" role="group" aria-label="Filter orders by side">
              {(["all", "buy", "sell"] as const).map((chip) => (
                <button
                  key={chip}
                  type="button"
                  onClick={() => setOrderFilter(chip)}
                  className={`lobby-chip ${orderFilter === chip ? "is-active" : ""}`}
                >
                  {chip === "all" ? "All Sides" : chip === "buy" ? "Buys" : "Sells"}
                </button>
              ))}
            </div>
          </div>

          <div className="account-panel-inset p-4">
            <div className="mb-3 flex items-baseline justify-between gap-2">
              <h3 className="font-[family-name:var(--font-display)] text-lg font-bold tracking-[0.04em] uppercase text-[#d9f3ec]">
                Open &amp; Partial Orders
              </h3>
              <span className="font-[family-name:var(--font-mono)] text-xs text-[#a9e9df]">
                {(portfolio?.openOrders ?? []).filter((o) => orderFilter === "all" || o.side === orderFilter).length} active
              </span>
            </div>

            {!isRealUser ? (
              <p className="text-xs text-[#a9e9df]">Sign in to view open orders and fill progress.</p>
            ) : !portfolio ||
              portfolio.openOrders.filter((o) => orderFilter === "all" || o.side === orderFilter).length === 0 ? (
              <div className="sunken-recess rounded-lg p-3 text-xs text-[#a9e9df]">
                No matching open or partial orders. Select any Title Deed or Jail Card above to submit one.
              </div>
            ) : (
              <div className="bx-ledger-table">
                {portfolio.openOrders
                  .filter((o) => orderFilter === "all" || o.side === orderFilter)
                  .map((order) => {
                    const meta = ASSET_PRESENTATION[order.assetKey];
                    const cancelling = cancellingOrderId === order.orderId;
                    const fillPct =
                      order.quantity > 0 ? Math.round((order.filledQuantity / order.quantity) * 100) : 0;
                    const barWidth = order.filledQuantity > 0 ? Math.max(6, fillPct) : 0;
                    return (
                      <div key={order.orderId} className="bx-ledger-row">
                        <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
                          <div className="min-w-0 flex-1 space-y-1.5">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={`rounded px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[10px] font-black uppercase ${
                                  order.side === "buy"
                                    ? "bg-[#246f2b] text-[#d9f3ec]"
                                    : "bg-[#8d1c15] text-[#ffd7d4]"
                                }`}
                              >
                                {order.side}
                              </span>
                              <strong className="text-[#d9f3ec]">{meta.displayName}</strong>
                              <span className="font-[family-name:var(--font-mono)] text-[10px] font-bold uppercase text-[#ffe66a]">
                                {order.status}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-[family-name:var(--font-mono)] text-[11px] text-[#a9e9df]">
                              <span>Limit {formatAtoms(order.limitPriceAtoms)}</span>
                              <span>
                                Filled {order.filledQuantity} / {order.quantity} ({fillPct}%)
                              </span>
                              {order.side === "buy" ? (
                                <span>Escrowed {formatAtoms(order.escrowedAtoms)}</span>
                              ) : null}
                            </div>

                            <div
                              className="bx-fill-track"
                              role="progressbar"
                              aria-label={`${meta.displayName} order fill progress`}
                              aria-valuenow={fillPct}
                              aria-valuemin={0}
                              aria-valuemax={100}
                            >
                              <div
                                className={`bx-fill-bar ${order.side === "sell" ? "bx-fill-bar--sell" : ""}`}
                                style={{ width: `${barWidth}%` }}
                              />
                            </div>
                          </div>

                          <button
                            type="button"
                            disabled={Boolean(cancellingOrderId)}
                            onClick={() => void handleCancelOrder(order.orderId)}
                            className="classic-btn classic-btn--tiny classic-btn--red shrink-0"
                          >
                            {cancelling ? "..." : "Cancel"}
                          </button>
                        </div>
                      </div>
                    );
                  })}
              </div>
            )}
          </div>

          <div className="account-panel-inset p-4">
            <div className="mb-3 flex items-baseline justify-between gap-2">
              <h3 className="font-[family-name:var(--font-display)] text-lg font-bold tracking-[0.04em] uppercase text-[#d9f3ec]">
                Recent Executed Fills
              </h3>
              <span className="font-[family-name:var(--font-mono)] text-xs text-[#a9e9df]">
                {(portfolio?.recentTrades ?? []).filter((t) => orderFilter === "all" || t.side === orderFilter).length} settled
              </span>
            </div>

            {!isRealUser ||
            !portfolio ||
            portfolio.recentTrades.filter((t) => orderFilter === "all" || t.side === orderFilter).length === 0 ? (
              <div className="sunken-recess rounded-lg p-3 text-xs text-[#a9e9df]">
                No executed exchange fills matching this filter yet.
              </div>
            ) : (
              <div className="bx-ledger-table">
                {portfolio.recentTrades
                  .filter((t) => orderFilter === "all" || t.side === orderFilter)
                  .slice(0, 10)
                  .map((trade) => (
                    <div
                      key={trade.tradeId}
                      className="bx-ledger-row flex flex-wrap items-center justify-between gap-2 text-xs"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded px-1.5 py-0.5 font-[family-name:var(--font-mono)] text-[10px] font-black uppercase ${
                            trade.side === "buy"
                              ? "bg-[#246f2b] text-[#d9f3ec]"
                              : "bg-[#8d1c15] text-[#ffd7d4]"
                          }`}
                        >
                          {trade.side}
                        </span>
                        <strong className="text-[#d9f3ec]">
                          {ASSET_PRESENTATION[trade.assetKey].displayName}
                        </strong>
                        <span className="font-[family-name:var(--font-mono)] text-[10px] text-[#a9e9df]">
                          {new Date(trade.executedAt).toISOString().slice(11, 16)} UTC
                        </span>
                      </div>
                      <div className="text-right font-[family-name:var(--font-mono)] text-[11px] tabular-nums">
                        <div>
                          <span className="text-[#d9f3ec]">
                            Exec {formatAtoms(trade.executionPriceAtoms)}
                          </span>
                          <span className="ml-2 text-[#a9e9df]">
                            {trade.side === "sell"
                              ? `· Net ${formatAtoms(trade.netProceedsAtoms)} (-2% tax)`
                              : `· Tax ${formatAtoms(trade.taxAtoms)}`}
                          </span>
                        </div>
                        {trade.txSignature ? (
                          <div className="mt-0.5">
                            <SolscanReceiptLink txSignature={trade.txSignature} />
                          </div>
                        ) : null}
                      </div>
                    </div>
                  ))}
              </div>
            )}
          </div>

          {isRealUser &&
          embeddedOverview?.onchainReceipts.some((r) =>
            ["exchange_trade", "exchange_instant_buy", "exchange_bid_accept", "bank_right_buy"].includes(
              r.actionType,
            ),
          ) ? (
            <div className="account-panel-inset p-4">
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <h3 className="font-[family-name:var(--font-display)] text-base font-bold tracking-[0.04em] uppercase text-[#d9f3ec]">
                  On-Chain Solscan Trade Receipts
                </h3>
                <span className="font-[family-name:var(--font-mono)] text-[11px] text-[#a9e9df]">
                  Atomic 98% / 2% Split
                </span>
              </div>
              <div className="bx-ledger-table">
                {embeddedOverview.onchainReceipts
                  .filter((r) =>
                    ["exchange_trade", "exchange_instant_buy", "exchange_bid_accept", "bank_right_buy"].includes(
                      r.actionType,
                    ),
                  )
                  .slice(0, 6)
                  .map((r) => (
                    <div
                      key={r.receiptId}
                      className="bx-ledger-row flex flex-wrap items-center justify-between gap-2 text-xs"
                    >
                      <span className="font-[family-name:var(--font-mono)] text-[#d9f3ec] tabular-nums">
                        {r.actionType} · {formatAtoms(r.amountAtoms)} atoms
                      </span>
                      <SolscanReceiptLink txSignature={r.txSignature} />
                    </div>
                  ))}
              </div>
            </div>
          ) : null}
        </div>
      </section>
    </main>
  );
}
