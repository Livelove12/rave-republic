import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { getFreeParkingOverview, getFreeParkingReceipts } from "@/lib/economy/free-parking-api.ts";
import { explorerTx } from "@/lib/solana/network.ts";
import type { FreeParkingOverview } from "@/lib/economy/free-parking.server.ts";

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

export function FreeParking() {
  const { user, isPending } = useCurrentUserState();
  const accountId = user && !user.isDevFallback ? user.id : null;
  const [data, setData] = useState<FreeParkingOverview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [history, setHistory] = useState<Awaited<ReturnType<typeof getFreeParkingReceipts>> | null>(null);
  const [historyError, setHistoryError] = useState(false);
  const [selectedQty, setSelectedQty] = useState<number>(1);
  const [now, setNow] = useState(() => Date.now());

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
        if (active) setData(value);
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
  const seconds = round ? Math.max(0, Math.ceil((round.endsAt - now) / 1000)) : 0;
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
            <span className={`wallet-pill ${round && !round.expired ? "wallet-pill--ok" : ""}`}>
              {round
                ? `Round #${round.roundId} · ${round.expired || seconds === 0 ? "Awaiting Settlement" : "Live"}`
                : "Transfer Settlement Pending"}
            </span>
            {accountId ? (
              <button
                type="button"
                className="classic-btn classic-btn--tiny"
                disabled={loading}
                onClick={() => setAttempt((n) => n + 1)}
              >
                {loading ? "Syncing…" : "Refresh jackpot"}
              </button>
            ) : null}
          </div>
        </div>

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
                    Ticket Batch Preview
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
                  disabled
                  title="Ticket purchases require verified SPL token transfers to be connected."
                >
                  Buy {selectedQty} Ticket{selectedQty === 1 ? "" : "s"} (Awaiting SPL Transfer Link)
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
                    disabled
                    title="Dividend claims require verified SPL payout transfers."
                  >
                    Claim Dividends
                  </button>
                  <button
                    type="button"
                    className="classic-btn min-h-9 w-full text-xs"
                    disabled
                    title="Round settlement requires verified SPL jackpot payout transfers."
                  >
                    Settle Expired Round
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
                <p className="text-[11px] leading-relaxed text-[#a9e9df]">
                  Ticket purchases, dividend claims, and jackpot payouts stay disabled until verified SPL token
                  transfers are connected.
                </p>
              </div>
            </article>
          </div>
        )}
      </div>
    </section>
  );
}
