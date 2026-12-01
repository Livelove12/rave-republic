import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { SolscanReceiptLink } from "@/components/rave/solscan-receipt-link.tsx";
import {
  claimMyFreeParkingDividends,
  getFreeParkingOverview,
  getFreeParkingReceipts,
  purchaseFreeParkingTickets,
  settleFreeParkingRound,
} from "@/lib/economy/free-parking-api.ts";
import { explorerTx, type SolanaNetwork } from "@/lib/solana/network.ts";

type FreeParkingOverviewPayload = Awaited<ReturnType<typeof getFreeParkingOverview>>;

const QUICK_QUANTITIES = [1, 3, 5, 10] as const;

/** Amounts remain mint base units: the configured mint need not have six decimals. */
function formatBaseUnits(value: string): string {
  try {
    return `${BigInt(value).toLocaleString()} base units`;
  } catch {
    return `${value} base units`;
  }
}

/** Pure BigInt preview matching server calculateTicketBatchCostAtoms. */
function previewTicketBatchCost(
  basePriceAtoms: string,
  incrementBps: number,
  currentTotalTickets: number,
  quantity: number,
): string {
  try {
    const base = BigInt(basePriceAtoms);
    const inc = BigInt(incrementBps);
    let total = 0n;
    for (let i = 0; i < quantity; i++) {
      const idx = BigInt(currentTotalTickets + i);
      total += (base * (10_000n + inc * idx)) / 10_000n;
    }
    return total.toString();
  } catch {
    return basePriceAtoms;
  }
}

export function FreeParking({ onBalanceChange }: { onBalanceChange?: () => void } = {}) {
  const { user, isPending } = useCurrentUserState();
  const accountId = user && !user.isDevFallback ? user.id : null;
  const [data, setData] = useState<FreeParkingOverviewPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [history, setHistory] = useState<Awaited<ReturnType<typeof getFreeParkingReceipts>> | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const [selectedQty, setSelectedQty] = useState<number>(1);
  const [busyAction, setBusyAction] = useState<"buy" | "claim" | "settle" | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionReceipt, setActionReceipt] = useState<{ signature: string; network: SolanaNetwork } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [now, setNow] = useState<number | null>(null);
  const pendingIds = useRef(new Map<string, string>());

  useEffect(() => {
    setNow(Date.now());
  }, []);

  useEffect(() => {
    let active = true;
    setError(null);
    setHistoryError(false);
    if (!accountId) {
      setData(null);
      setHistory(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    void getFreeParkingOverview()
      .then((value) => {
        if (active) {
          setData(value);
          setNow(Date.now());
        }
      })
      .catch((reason) => {
        if (active) setError(reason instanceof Error ? reason.message : "Could not load Free Parking.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    void getFreeParkingReceipts()
      .then((value) => {
        if (active) setHistory(value);
      })
      .catch(() => {
        if (active) setHistoryError(true);
      });
    return () => {
      active = false;
    };
  }, [accountId, attempt]);

  useEffect(() => {
    if (!data) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [data]);

  const round = data?.activeRound ?? null;
  const transfers = data?.transfers ?? null;
  const transfersEnabled = Boolean(transfers?.enabled);
  const effectiveNow = now ?? data?.now ?? 0;
  const seconds = round && effectiveNow > 0 ? Math.max(0, Math.ceil((round.endsAt - effectiveNow) / 1000)) : 0;
  const isRoundExpired = Boolean(round && (round.expired || (effectiveNow > 0 && seconds === 0)));
  const countdownText =
    seconds > 0
      ? `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
      : "Awaiting settlement";
  const batchPreviewAtoms = round
    ? previewTicketBatchCost(
        round.baseTicketPriceAtoms,
        round.priceIncrementBps,
        round.totalTickets,
        selectedQty,
      )
    : "0";
  const claimableBig = (() => {
    try {
      return BigInt(data?.claimableDividendsAtoms ?? "0");
    } catch {
      return 0n;
    }
  })();

  function getActionRequestId(key: string): string {
    const existing = pendingIds.current.get(key);
    if (existing) return existing;
    const created = crypto.randomUUID();
    pendingIds.current.set(key, created);
    return created;
  }

  async function handleBuyTickets() {
    if (!accountId || !round || !transfersEnabled || busyAction || isRoundExpired) return;
    const key = `buy:${round.roundId}:${selectedQty}:${round.totalTickets}`;
    const requestId = getActionRequestId(key);
    setBusyAction("buy");
    setActionNotice(null);
    setActionReceipt(null);
    setActionError(null);
    try {
      const res = await purchaseFreeParkingTickets({
        data: { quantity: selectedQty, requestId },
      });
      pendingIds.current.delete(key);
      setData(res.overview);
      setActionNotice(
        `Verified purchase of ${res.receipt.quantity} ticket${res.receipt.quantity === 1 ? "" : "s"} (${formatBaseUnits(res.receipt.totalPaidAtoms)}) on Round #${res.receipt.roundId}.`,
      );
      setActionReceipt({ signature: res.receipt.txSignature, network: res.receipt.network });
      setAttempt((n) => n + 1);
      onBalanceChange?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not complete verified ticket purchase.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleClaimDividends() {
    if (!accountId || !round || !transfersEnabled || busyAction || claimableBig <= 0n) return;
    const key = `claim:${round.roundId}:${data?.claimableDividendsAtoms ?? "0"}`;
    const requestId = getActionRequestId(key);
    setBusyAction("claim");
    setActionNotice(null);
    setActionReceipt(null);
    setActionError(null);
    try {
      const res = await claimMyFreeParkingDividends({
        data: { roundId: round.roundId, requestId },
      });
      pendingIds.current.delete(key);
      setActionNotice(
        `Claimed ${formatBaseUnits(res.claimedAtoms)} in verified Free Parking dividends from Round #${res.roundId}.`,
      );
      setActionReceipt({ signature: res.txSignature, network: res.network });
      setAttempt((n) => n + 1);
      onBalanceChange?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not complete verified dividend claim.");
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSettleRound() {
    if (!accountId || !round || !transfersEnabled || busyAction || !isRoundExpired) return;
    const key = `settle:${round.roundId}`;
    const requestId = getActionRequestId(key);
    setBusyAction("settle");
    setActionNotice(null);
    setActionReceipt(null);
    setActionError(null);
    try {
      const res = await settleFreeParkingRound({
        data: { roundId: round.roundId, requestId },
      });
      pendingIds.current.delete(key);
      setActionNotice(
        res.payoutTxSignature
          ? `Settled Round #${res.settledRoundId} (${formatBaseUnits(res.potPaidAtoms)} paid) and opened Round #${res.nextRoundId}.`
          : `Rolled over empty Round #${res.settledRoundId} to Round #${res.nextRoundId}.`,
      );
      if (res.payoutTxSignature) {
        setActionReceipt({ signature: res.payoutTxSignature, network: res.network });
      }
      setAttempt((n) => n + 1);
      onBalanceChange?.();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Could not settle expired Free Parking round.");
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <section
      id="free-parking"
      className="classic-stage"
      aria-labelledby="free-parking-title"
      data-testid="free-parking-section"
    >
      <div className="classic-stage-inner p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className="font-mono text-[11px] tracking-[0.14em] text-[#a9e9df] uppercase">
              Standalone Economy Jackpot · Separate from Board Rooms
            </p>
            <h2 id="free-parking-title" className="mt-0.5 font-display text-2xl text-[#fbf9ee] uppercase">
              Free Parking Jackpot
            </h2>
            <p className="mt-1 max-w-2xl text-xs leading-relaxed text-[#d9f3ec]">
              Last ticket buyer wins the 60% pot when the countdown expires. Ticket holders share 35% pro-rata
              dividends. Completely independent of Monopoly game-room Free Parking rules.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className={`wallet-pill ${round && transfersEnabled && !isRoundExpired ? "wallet-pill--ok" : ""}`}>
              {round
                ? `Round #${round.roundId} · ${
                    !transfersEnabled
                      ? "Transfer Config Pending"
                      : isRoundExpired
                        ? "Awaiting Settlement"
                        : "Verified SPL Live"
                  }`
                : "Sign In Required"}
            </span>
            {accountId ? (
              <button
                type="button"
                className="classic-btn classic-btn--tiny"
                disabled={loading || busyAction !== null}
                onClick={() => setAttempt((n) => n + 1)}
              >
                {loading ? "Syncing…" : "Refresh jackpot"}
              </button>
            ) : null}
          </div>
        </div>

        {actionNotice ? (
          <div
            className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#7ee95b]/40 bg-[#0d2b18]/75 px-3.5 py-2.5 text-xs text-[#7ee95b]"
            role="status"
          >
            <span>{actionNotice}</span>
            {actionReceipt ? (
              <SolscanReceiptLink txSignature={actionReceipt.signature} />
            ) : null}
          </div>
        ) : null}

        {actionError ? (
          <p
            className="mt-4 rounded-lg border border-[#ffb4a8]/40 bg-[#3a1210]/75 px-3.5 py-2.5 text-xs text-[#ffb4a8]"
            role="alert"
          >
            {actionError}
          </p>
        ) : null}

        {isPending ? (
          <div className="classic-panel mt-4 p-5">
            <p role="status" className="text-sm text-[#d9f3ec]">
              Loading account…
            </p>
          </div>
        ) : !accountId ? (
          <div className="classic-panel mt-4 flex flex-wrap items-center justify-between gap-4 p-5">
            <div className="max-w-xl space-y-1">
              <p className="font-display text-base text-[#fbf9ee] uppercase">
                15m Clock · +30s Per Ticket · 60m Cap
              </p>
              <p className="text-xs leading-relaxed text-[#a9e9df]">
                Sign in with your Rave Republic account to inspect the live Free Parking round, ticket curve,
                dividend pool, and finalized on-chain receipts.
              </p>
            </div>
            <Link to="/login" className="classic-btn classic-btn--green classic-btn--tiny min-h-10 px-4">
              Sign in to view jackpot
            </Link>
          </div>
        ) : error ? (
          <div className="classic-panel mt-4 p-5">
            <p role="alert" className="text-sm text-[#ffb4a8]">
              {error}
            </p>
          </div>
        ) : !data || !round ? (
          <div className="classic-panel mt-4 p-5">
            <p role="status" className="text-sm text-[#d9f3ec]">
              Loading jackpot…
            </p>
          </div>
        ) : (
          <div className="mt-4 grid gap-4 lg:grid-cols-2">
            {/* Left Panel: Live Round Pot, Clock & Ticket Curve Preview */}
            <article className="classic-panel p-5" aria-labelledby="fp-live-round-title">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <h3 id="fp-live-round-title" className="font-display text-lg text-[#fbf9ee] uppercase">
                    Round #{round.roundId} Pot &amp; Clock
                  </h3>
                  <p className="mt-0.5 font-mono text-[11px] text-[#a9e9df]">
                    +30s per ticket · 60m max clock · +{round.priceIncrementBps / 100}% per ticket
                  </p>
                </div>
                <div className="sunken-recess rounded-lg px-3 py-1.5 text-right">
                  <span className="block font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                    Time Remaining
                  </span>
                  <span
                    className="font-display text-lg text-[#7ee95b] tabular-nums"
                    data-testid="free-parking-countdown"
                    role="timer"
                    aria-label={`Free Parking round time remaining ${countdownText}`}
                  >
                    {countdownText}
                  </span>
                </div>
              </div>

              <dl className="mt-4 grid gap-2.5 sm:grid-cols-2">
                <div className="sunken-recess rounded-lg px-3 py-2.5">
                  <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                    Jackpot Pot (60%)
                  </dt>
                  <dd
                    className="mt-1 font-mono text-sm font-bold text-[#7ee95b] tabular-nums"
                    data-testid="free-parking-pot"
                  >
                    {formatBaseUnits(round.potAtoms)}
                  </dd>
                </div>
                <div className="sunken-recess rounded-lg px-3 py-2.5">
                  <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                    Dividend Pool (35%)
                  </dt>
                  <dd className="mt-1 font-mono text-sm font-semibold text-[#fbf9ee] tabular-nums">
                    {formatBaseUnits(round.dividendPoolAtoms)}
                  </dd>
                </div>
                <div className="sunken-recess rounded-lg px-3 py-2.5">
                  <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                    Current Leader
                  </dt>
                  <dd className="mt-1 font-mono text-sm font-semibold text-[#fbf9ee]">
                    {round.lastBuyerLabel
                      ? `${round.lastBuyerLabel}${round.isUserLastBuyer ? " (You)" : ""}`
                      : "No tickets yet"}
                  </dd>
                </div>
                <div className="sunken-recess rounded-lg px-3 py-2.5">
                  <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                    Next Ticket · {round.totalTickets} Sold
                  </dt>
                  <dd className="mt-1 font-mono text-sm font-semibold text-[#fbf9ee] tabular-nums">
                    {formatBaseUnits(round.nextTicketPriceAtoms)}
                  </dd>
                </div>
              </dl>

              <div className="mt-4 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                    Ticket Batch
                  </span>
                  <div className="flex flex-wrap gap-1.5" role="group" aria-label="Ticket quantity">
                    {QUICK_QUANTITIES.map((qty) => (
                      <button
                        key={qty}
                        type="button"
                        className={`classic-btn classic-btn--tiny px-2.5 ${
                          selectedQty === qty ? "classic-btn--green" : ""
                        }`}
                        aria-pressed={selectedQty === qty}
                        disabled={busyAction !== null}
                        onClick={() => setSelectedQty(qty)}
                      >
                        {qty}x
                      </button>
                    ))}
                  </div>
                </div>

                <div className="sunken-recess flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2">
                  <span className="font-mono text-xs text-[#a9e9df]">
                    Est. Cost ({selectedQty} ticket{selectedQty === 1 ? "" : "s"})
                  </span>
                  <span className="font-mono text-xs font-bold text-[#fbf9ee] tabular-nums">
                    {formatBaseUnits(batchPreviewAtoms)}
                  </span>
                </div>

                <button
                  type="button"
                  className="classic-btn classic-btn--green min-h-10 w-full text-xs"
                  disabled={!transfersEnabled || isRoundExpired || busyAction !== null}
                  title={
                    !transfersEnabled
                      ? (transfers?.reason ?? "Verified SPL transfers are not configured.")
                      : isRoundExpired
                        ? "Round expired — settle it to start the next round."
                        : `Purchase ${selectedQty} Free Parking ticket${selectedQty === 1 ? "" : "s"} via verified SPL transfer`
                  }
                  onClick={() => void handleBuyTickets()}
                >
                  {busyAction === "buy"
                    ? "Signing & Verifying SPL Transfer…"
                    : !transfersEnabled
                      ? `Buy ${selectedQty} Ticket${selectedQty === 1 ? "" : "s"} (Vault Signer Offline)`
                      : isRoundExpired
                        ? "Round Ended — Settle First"
                        : `Buy ${selectedQty} Ticket${selectedQty === 1 ? "" : "s"} (Verified SPL)`}
                </button>
              </div>
            </article>

            {/* Right Panel: Your Position & Verified On-Chain Receipts */}
            <article className="classic-panel flex flex-col justify-between p-5" aria-labelledby="fp-position-title">
              <div>
                <h3 id="fp-position-title" className="font-display text-lg text-[#fbf9ee] uppercase">
                  Your Position &amp; Verified Receipts
                </h3>
                <p className="mt-0.5 font-mono text-[11px] text-[#a9e9df]">
                  Live PostgreSQL ticket accounting · Finalized Solana SPL receipt checks
                </p>

                <dl className="mt-4 grid gap-2.5 sm:grid-cols-3">
                  <div className="sunken-recess rounded-lg px-3 py-2.5">
                    <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                      Your Tickets
                    </dt>
                    <dd className="mt-1 font-mono text-sm font-bold text-[#fbf9ee] tabular-nums">
                      {data.userTickets} / {round.totalTickets}
                    </dd>
                  </div>
                  <div className="sunken-recess rounded-lg px-3 py-2.5">
                    <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                      Claimable Divs
                    </dt>
                    <dd className="mt-1 font-mono text-sm font-bold text-[#7ee95b] tabular-nums">
                      {formatBaseUnits(data.claimableDividendsAtoms)}
                    </dd>
                  </div>
                  <div className="sunken-recess rounded-lg px-3 py-2.5">
                    <dt className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                      Claimed Divs
                    </dt>
                    <dd className="mt-1 font-mono text-sm font-semibold text-[#fbf9ee] tabular-nums">
                      {formatBaseUnits(data.userPosition.claimedDividendsAtoms)}
                    </dd>
                  </div>
                </dl>

                <div className="mt-3 grid gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    className="classic-btn min-h-9 w-full text-xs"
                    disabled={!transfersEnabled || claimableBig <= 0n || busyAction !== null}
                    title={
                      !transfersEnabled
                        ? (transfers?.reason ?? "Verified SPL transfers are not configured.")
                        : claimableBig <= 0n
                          ? "No claimable dividends accrued yet."
                          : "Claim accrued dividends via verified SPL payout"
                    }
                    onClick={() => void handleClaimDividends()}
                  >
                    {busyAction === "claim" ? "Sending Payout…" : "Claim Dividends"}
                  </button>
                  <button
                    type="button"
                    className="classic-btn min-h-9 w-full text-xs"
                    disabled={!transfersEnabled || !isRoundExpired || busyAction !== null}
                    title={
                      !transfersEnabled
                        ? (transfers?.reason ?? "Verified SPL transfers are not configured.")
                        : !isRoundExpired
                          ? "Round is still active."
                          : "Settle expired round and pay jackpot to final buyer"
                    }
                    onClick={() => void handleSettleRound()}
                  >
                    {busyAction === "settle" ? "Settling Round…" : "Settle Expired Round"}
                  </button>
                </div>

                <div className="mt-4" aria-label="Verified purchases and payouts">
                  <h4 className="font-mono text-[11px] font-semibold tracking-wider text-[#a9e9df] uppercase">
                    Verified Purchases &amp; Payouts
                  </h4>
                  {historyError || history?.unavailable ? (
                    <p role="status" className="mt-2 text-xs text-[#ffb4a8]">
                      Some receipts could not be verified. Refresh to retry.
                    </p>
                  ) : null}
                  {history?.receipts.length ? (
                    <ul className="mt-2 space-y-1.5">
                      {history.receipts.map((receipt) => (
                        <li
                          key={receipt.id}
                          className="sunken-recess flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-xs"
                        >
                          <span className="font-mono text-[#fbf9ee]">
                            {receipt.kind === "purchase" ? "Ticket purchase" : "Jackpot payout"} · Round #
                            {receipt.roundId} · {formatBaseUnits(receipt.amountAtoms)}
                          </span>
                          <a
                            href={explorerTx(receipt.signature, receipt.network)}
                            target="_blank"
                            rel="noreferrer"
                            className="font-mono text-[#7ee95b] underline"
                          >
                            Finalized receipt
                          </a>
                        </li>
                      ))}
                    </ul>
                  ) : history && !history.unavailable ? (
                    <p className="mt-2 text-xs text-[#a9e9df]">No verified purchases or payouts yet.</p>
                  ) : !historyError && !history ? (
                    <p role="status" className="mt-2 text-xs text-[#a9e9df]">
                      Checking receipts…
                    </p>
                  ) : null}
                </div>

                {data.recentSettledRounds.length > 0 ? (
                  <div className="mt-4">
                    <h4 className="font-mono text-[11px] font-semibold tracking-wider text-[#a9e9df] uppercase">
                      Recent Settled Rounds
                    </h4>
                    <ul className="mt-2 space-y-1.5">
                      {data.recentSettledRounds.slice(0, 3).map((settled) => (
                        <li
                          key={settled.roundId}
                          className="sunken-recess flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-1.5 font-mono text-xs"
                        >
                          <span className="text-[#fbf9ee]">
                            Round #{settled.roundId} · {settled.winnerLabel ?? "No winner"}
                          </span>
                          <span className="text-[#7ee95b] tabular-nums">
                            {formatBaseUnits(settled.potAtoms)}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>

              <div className="mt-4 space-y-1 border-t border-[#8fd8d1]/20 pt-3">
                <p className="break-all font-mono text-[11px] text-[#a9e9df]">
                  Mint: {round.mint}
                </p>
                {!transfersEnabled && transfers?.reason ? (
                  <p className="text-[11px] leading-relaxed text-[#ffb4a8]">{transfers.reason}</p>
                ) : (
                  <p className="text-[11px] leading-relaxed text-[#a9e9df]">
                    Every ticket purchase, dividend claim, and jackpot payout verifies finalized SPL settlement on{" "}
                    {transfers?.network ?? "solana"} before committing PostgreSQL accounting.
                  </p>
                )}
              </div>
            </article>
          </div>
        )}
      </div>
    </section>
  );
}
