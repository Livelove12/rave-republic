import { SPACES, isOwnable } from "@/lib/game/board.ts";
import { clockActor, evaluateTradeFairness, legalActions } from "@/lib/game/engine.ts";
import { bankruptcyTarget, forfeitQuote } from "@/lib/game/end-game.ts";
import { assetValue, currentPlayer } from "@/lib/game/rules.ts";
import { botAction, useSession } from "@/lib/game/session.ts";
import { SHOT_CLOCK_MS, type GameState } from "@/lib/game/types.ts";
import type { Payout } from "@/lib/rave/settlement.ts";
import type { ClearingReceiptView } from "@/lib/rave/types.ts";
import { money } from "@/lib/utils.ts";
import { useEffect, useRef, useState, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { Board } from "./board.tsx";
import { BoardViewport } from "./board-viewport.tsx";
import { CardModal } from "./card-modal.tsx";
import { BoardDice } from "./board-dice.tsx";
import { BankFlight } from "./bank-flight.tsx";
import { Deed } from "./deed.tsx";
import { PropertyInspector } from "./property-inspector.tsx";
import { MatchPanel } from "./match-panel.tsx";
import { History } from "./history.tsx";
import { HoldingsSheet } from "./holdings.tsx";
import { AuctionPanel, BuildSheet, DebtBanner, MortgageChoicePanel, MortgageSheet, Overlay, TradeSheet } from "./modals.tsx";
import { ActionBar } from "./action-bar.tsx";
import { PlayersRow } from "./players-row.tsx";
import { PlayConsole } from "./play-console.tsx";
import { MobileFeedSheet, type MobileFeedTab } from "./mobile-feed-sheet.tsx";
import { ClassicLogo } from "./classic/classic-chrome.tsx";
import { RaveBaron } from "./classic/mascot.tsx";
import { TokenGlyph } from "./token-glyph.tsx";
import { TransferScene } from "./transfer-scene.tsx";
import { playSound } from "@/lib/game/sound.ts";
import { matchRecap } from "@/lib/game/match-insights.ts";
import { practiceRematch } from "@/lib/game/rematch.ts";
import { saveGame } from "@/lib/game/save.ts";

function TokenPlate({ token }: { token: Parameters<typeof TokenGlyph>[0]["token"] }) {
  return (
    <span className="classic-stage-token">
      <TokenGlyph token={token} className="classic-stage-token-glyph" />
    </span>
  );
}

function TurnStage({
  state,
  mode,
  canRoll,
  canEnd,
  jailPay,
  jailCard,
  onRoll,
  onEnd,
  onJailPay,
  onJailCard,
  canBurnExchangeJailCard,
  onBurnExchangeJailCard,
  onClose,
}: {
  state: GameState;
  mode: "intro" | "roll" | "end";
  canRoll: boolean;
  canEnd: boolean;
  jailPay: boolean;
  jailCard: boolean;
  onRoll: () => void;
  onEnd: () => void;
  onJailPay: () => void;
  onJailCard: () => void;
  canBurnExchangeJailCard?: boolean;
  onBurnExchangeJailCard?: () => void;
  onClose?: () => void;
}) {
  const p = currentPlayer(state);
  const inJail = p.inJail;
  return (
    <div className="classic-stage-window">
      <h2 className="classic-stage-title">{mode === "intro" ? `${p.name} starts first.` : p.name}</h2>
      <div className="classic-stage-turn">
        <TokenPlate token={p.token} />
        {mode === "intro" ? (
          <button type="button" className="classic-btn" onClick={onClose}>
            Close
          </button>
        ) : mode === "roll" ? (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, justifyContent: "center" }}>
            <button type="button" className="classic-btn classic-btn--green" onClick={onRoll} disabled={!canRoll}>
              {inJail ? "Roll For Doubles" : "Roll Dice"}
            </button>
            {jailPay ? (
              <button type="button" className="classic-btn" onClick={onJailPay}>
                Pay $50
              </button>
            ) : null}
            {jailCard ? (
              <button type="button" className="classic-btn" onClick={onJailCard}>
                Use Card
              </button>
            ) : null}
            {inJail && canBurnExchangeJailCard && onBurnExchangeJailCard ? (
              <button
                type="button"
                className="classic-btn classic-btn--gold-orange"
                onClick={onBurnExchangeJailCard}
              >
                Burn Exchange Jail Card (Free Exit)
              </button>
            ) : null}
          </div>
        ) : (
          <button type="button" className="classic-btn classic-btn--green" onClick={onEnd} disabled={!canEnd}>
            End Turn
          </button>
        )}
      </div>
    </div>
  );
}

function SaleStage({
  state,
  spaceId,
  canBuy,
  canAuction,
  onBuy,
  onAuction,
}: {
  state: GameState;
  spaceId: number | null;
  canBuy: boolean;
  canAuction: boolean;
  onBuy: () => void;
  onAuction: () => void;
}) {
  const space = spaceId != null ? SPACES[spaceId] : undefined;
  return (
    <div className="classic-stage-window classic-stage-window--sale">
      <h2 className="classic-stage-title">For Sale</h2>
      <div className="classic-sale-price">{money(space?.price ?? 0)}</div>
      <div className="classic-sale-deed">
        <Deed state={state} spaceId={spaceId} />
      </div>
      <div className="classic-sale-actions">
        <button type="button" className="classic-btn classic-btn--green" onClick={onBuy} disabled={!canBuy}>
          Buy
        </button>
        <button type="button" className="classic-btn" onClick={onAuction} disabled={!canAuction}>
          Auction
        </button>
      </div>
    </div>
  );
}

function GameOverStage({
  state,
  winner,
  onQuit,
  clearingReceipt,
  onRematch,
}: {
  state: GameState;
  winner: GameState["players"][number] | null;
  onQuit: () => void;
  clearingReceipt?: ClearingReceiptView | null;
  onRematch?: (() => void) | null;
}) {
  const worth = winner ? assetValue(state, winner) : 0;
  const target = bankruptcyTarget(state);
  const survivors = state.players.filter((p) => !p.bankrupt).length;
  const recap = matchRecap(state);
  const shownEntitlements =
    clearingReceipt && clearingReceipt.userEntitlements.length > 0
      ? clearingReceipt.userEntitlements
      : clearingReceipt?.entitlements ?? [];
  return (
    <div className="classic-stage-window">
      <div className="classic-victory-sparks" aria-hidden="true">
        {Array.from({ length: 16 }, (_, i) => (
          <span
            key={i}
            style={{
              left: `${4 + ((i * 37) % 92)}%`,
              top: `${6 + ((i * 53) % 82)}%`,
              animationDelay: `${(i % 7) * 170}ms`,
              animationDuration: `${1500 + (i % 5) * 240}ms`,
            }}
          />
        ))}
      </div>
      <h2 className="classic-stage-title">Game Over</h2>
      <div style={{ padding: "0 22px 18px", textAlign: "center", overflowY: "auto", maxHeight: "100%" }}>
        <p style={{ fontSize: 14, lineHeight: 1.35 }}>
          <strong>{winner?.name ?? "Nobody"}{winner && !winner.isBot && winner.username ? ` (@${winner.username})` : ""}</strong> wins with {money(winner?.cash ?? 0)} in cash and properties valued at{" "}
          {money(Math.max(0, worth - (winner?.cash ?? 0)))}.
        </p>
        {target > 0 && survivors > 1 ? (
          <p style={{ marginTop: 6, fontSize: 12, opacity: 0.9 }}>
            Ended after {target} {target === 1 ? "bankruptcy / forfeit" : "bankruptcies / forfeits"} — highest net worth wins.
          </p>
        ) : null}
        <ol style={{ margin: "12px auto 0", maxWidth: 270, textAlign: "left", fontSize: 12, lineHeight: 1.5 }}>
          {[...state.players]
            .sort((a, b) => Number(a.bankrupt) - Number(b.bankrupt) || assetValue(state, b) - assetValue(state, a))
            .map((p, i) => (
              <li key={p.id} style={{ display: "flex", justifyContent: "space-between", gap: 10 }}>
                <span>
                  {i + 1}. {p.name}{!p.isBot && p.username ? ` (@${p.username})` : ""}
                </span>
                <span style={{ color: "#8ff06d", fontWeight: 700 }}>{p.forfeited ? "Forfeited" : p.bankrupt ? "Out" : money(assetValue(state, p))}</span>
              </li>
            ))}
        </ol>
        <section aria-label="Match recap" className="account-panel-inset mt-3 rounded-lg p-3 text-left text-xs">
          <h3 className="font-display text-gold">Turning points</h3>
          {recap.length ? recap.map(line => <p key={line} className="mt-2">{line}</p>) : <p className="mt-2">No milestones recorded for this match.</p>}
        </section>
        {onRematch ? <button type="button" className="classic-btn classic-btn--green mt-3" onClick={onRematch}>Run It Back</button> : null}

        {clearingReceipt ? (
          <>
            <section
              className="account-panel-inset mt-3 rounded-lg p-3 text-left"
              aria-label="Clearinghouse Receipt"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#8ed8d1]/20 pb-1.5">
                <h3 className="font-display text-xs tracking-wider text-[#fbf9ee] uppercase">
                  Clearinghouse Receipt
                </h3>
                <span className="font-mono text-[10px] font-semibold text-[#8ef06a]">
                  {clearingReceipt.clearingMode === "friend_clearing" ? "Friend Clearing" : "Public Clearing"}
                </span>
              </div>

              <dl className="mt-2 space-y-1.5 font-mono text-[11px] tabular-nums">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[#a9e9df]/80">Room Mode</dt>
                  <dd className="font-semibold text-[#fbf9ee]">
                    {clearingReceipt.clearingMode === "friend_clearing" ? "Friend Clearing" : "Public Clearing"} (
                    {clearingReceipt.clearingFeePercent}% Fee)
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[#a9e9df]/80">Total Escrowed Pot</dt>
                  <dd className="font-semibold text-[#fbf9ee]">{clearingReceipt.totalEscrowedPotUsd}</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-[#a9e9df]/80">Clearing Fee ({clearingReceipt.clearingFeePercent}%)</dt>
                  <dd className="text-[#d9f3ec]">{clearingReceipt.clearingFeeUsd}</dd>
                </div>
              </dl>

              {clearingReceipt.outcomeStatus === "voided-early-forfeit" ? (
                <p className="mt-2 rounded border border-[#ffb4a8]/35 bg-[#1b0c0c]/60 px-2.5 py-2 text-[11px] leading-snug text-[#ffb4a8]">
                  Match ended before the Minimum Round Floor ({clearingReceipt.completedRounds}/
                  {clearingReceipt.requiredRounds} full rounds). Zero basket_entitlements minted —{" "}
                  {clearingReceipt.refundQueuedCount} SPL deposit refund(s) queued.
                </p>
              ) : (
                <div className="mt-2 border-t border-[#8ed8d1]/20 pt-2">
                  <div className="flex items-center justify-between gap-2 font-mono text-[11px] tabular-nums">
                    <span className="text-[#a9e9df]/80">Net SPL basket_entitlements</span>
                    <strong className="text-[#8ef06a]">{clearingReceipt.netDistributableUsd}</strong>
                  </div>
                  {shownEntitlements.length > 0 ? (
                    <ul className="mt-1 space-y-0.5 font-mono text-[11px] text-[#fbf9ee] tabular-nums">
                      {shownEntitlements.map((entry, idx) => (
                        <li key={`${entry.symbol}-${idx}`} className="flex items-center justify-between gap-2">
                          <span>
                            {clearingReceipt.userEntitlements.length > 0 ? "Your credit" : "Winner allocation"} ·{" "}
                            {entry.symbol}
                          </span>
                          <span className="font-semibold text-[#8ef06a]">
                            {entry.quantity} {entry.symbol} ({entry.referenceUsd})
                          </span>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                  <p className="mt-1 font-mono text-[10px] text-[#a9e9df]/85">
                    {clearingReceipt.outcomeStatus === "credited"
                      ? "Status: Credited to basket_entitlements"
                      : "Status: Frozen in settlement plan — awaiting verifier credit"}
                  </p>
                </div>
              )}
            </section>

            {clearingReceipt.centralBankStatement ? (() => {
              const cb = clearingReceipt.centralBankStatement;
              return (
                <section
                  className="account-panel-inset mt-2.5 rounded-lg p-3 text-left"
                  aria-label="Central Bank Statement"
                  data-testid="central-bank-statement"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#8ed8d1]/20 pb-1.5">
                    <h3 className="font-display text-xs tracking-wider text-[#fbf9ee] uppercase">
                      Central Bank Statement
                    </h3>
                    <span className="font-mono text-[10px] font-semibold text-[#a9e9df]">
                      Two-Way Netting
                    </span>
                  </div>

                  <dl className="mt-2 space-y-1.5 font-mono text-[11px] tabular-nums">
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-[#a9e9df]/80">Room Exchange Rate</dt>
                      <dd className="font-semibold text-[#fbf9ee]">
                        {cb.startingUnits.toLocaleString()} MM = {cb.exchangeRateTokens}
                      </dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-[#a9e9df]/80">Escrowed Pot</dt>
                      <dd className="font-semibold text-[#fbf9ee]">{cb.escrowedPotDisplay}</dd>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-[#a9e9df]/80">Final Board Net Worth</dt>
                      <dd className="font-semibold text-[#8ef06a]">
                        {cb.finalBoardNetWorthDisplay} ({money(cb.finalBoardUnits)} MM)
                      </dd>
                    </div>
                  </dl>

                  {cb.outcome === "players_beat_bank" ? (
                    <>
                      <div className="cb-outcome-stamp cb-outcome-stamp--emerald" data-testid="central-bank-outcome-stamp">
                        PLAYERS BEAT THE BANK (+{cb.deltaDisplay} Top-Up)
                      </div>
                      {cb.solvencyCapApplied ? (
                        <p className="mt-1.5 text-center font-mono text-[10px] text-[#ffe66a]">
                          {cb.maxMatchTopupPercent}% per-match solvency cap applied
                        </p>
                      ) : null}
                    </>
                  ) : cb.outcome === "bank_collected" ? (
                    <div className="cb-outcome-stamp cb-outcome-stamp--gold" data-testid="central-bank-outcome-stamp">
                      THE BANK COLLECTED (+{cb.deltaDisplay} Surplus to Rights Holders)
                    </div>
                  ) : cb.outcome === "stalling_fallback" ? (
                    <div className="cb-outcome-stamp cb-outcome-stamp--muted" data-testid="central-bank-outcome-stamp">
                      ACTIVE-BOARD UNMET — 0 TOP-UP (ESCROWED POT ONLY)
                    </div>
                  ) : (
                    <div className="cb-outcome-stamp cb-outcome-stamp--even" data-testid="central-bank-outcome-stamp">
                      EVEN SETTLEMENT — 0 BANK NETTING DELTA
                    </div>
                  )}
                </section>
              );
            })() : null}
          </>
        ) : null}

        <button type="button" className="classic-btn" style={{ marginTop: 14, minWidth: 130 }} onClick={onQuit}>
          OK
        </button>
      </div>
    </div>
  );
}

function localHuman(state: GameState, selfId: string): string {
  const id = clockActor(state);
  const player = id ? state.players.find((p) => p.id === id) : undefined;
  return player && !player.isBot ? player.id : selfId;
}

export function Table({
  onQuit,
  payouts,
  houseCut,
  pot,
  demoStake,
  wagerEntryUsd,
  hasExchangeJailCard,
  clearingReceipt,
  hotseat,
  spectator = false,
  onRematch,
}: {
  onQuit: () => void;
  payouts?: Payout[];
  houseCut?: number;
  pot?: number;
  /** Fixed pretend stake. Present only on the no-account demo. */
  demoStake?: number;
  /** Display-only USD entry, never converted into engine cash or practice GC. */
  wagerEntryUsd?: string;
  hasExchangeJailCard?: boolean;
  clearingReceipt?: ClearingReceiptView | null;
  /** More than one human on this device. */
  hotseat?: boolean;
  spectator?: boolean;
  onRematch?: (() => void) | null;
}) {
  const state = useSession((s) => s.state);
  const selfId = useSession((s) => s.selfId);
  const selected = useSession((s) => s.selectedSpace);
  const displayed = useSession((s) => s.displayed);
  const dispatch = useSession((s) => s.dispatch);
  const setSelected = useSession((s) => s.setSelected);
  const setDisplayed = useSession((s) => s.setDisplayed);
  const setAnimating = useSession((s) => s.setAnimating);
  const animating = useSession((s) => s.animating);
  const pending = useSession((s) => s.pending);
  const lastError = useSession((s) => s.lastError);
  const transport = useSession((s) => s.transport);
  const tickRemote = useSession((s) => s.tickRemote);
  const [menu, setMenu] = useState(false);
  const [confirmForfeit, setConfirmForfeit] = useState(false);
  const [confirmExchangeJailCard, setConfirmExchangeJailCard] = useState(false);
  const [exchangeJailToast, setExchangeJailToast] = useState<string | null>(null);
  const burnPendingRef = useRef(false);
  const [sheet, setSheet] = useState<null | "build" | "sell" | "mortgage" | "unmortgage" | "trade" | "holdings">(null);
  const [mobileFeedTab, setMobileFeedTab] = useState<MobileFeedTab | null>(null);
  const [tradeDeed, setTradeDeed] = useState<number | undefined>();
  const [shaking, setShaking] = useState(false);
  const [phoneLog, setPhoneLog] = useState(false);
  const [inspecting, setInspecting] = useState<number | null>(null);
  const botTimer = useRef<number | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => { if (sheet) setInspecting(null); }, [sheet]);
  const managingDebt = useRef<string | null>(null);
  useEffect(() => {
    const debtor = state?.pendingDebt?.playerId ?? null;
    if (managingDebt.current && managingDebt.current !== debtor) setSheet(null);
    managingDebt.current = debtor;
  }, [state?.pendingDebt?.playerId]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!state?.lastPath || state.lastPath.length < 2) return;
    const path = state.lastPath;
    const end = path[path.length - 1]!;
    const current = state.players[state.currentPlayerIndex];
    const mover = current && current.position === end ? current : state.players.find((p) => p.position === end && !p.bankrupt);
    if (!mover) return;
    setDisplayed(mover.id, path[0]!);
    setAnimating(true);
    let i = 0;
    const t = window.setInterval(() => {
      i += 1;
      setDisplayed(mover.id, path[Math.min(i, path.length - 1)]!);
      if (i >= path.length - 1) {
        window.clearInterval(t);
        setAnimating(false);
      }
    }, 170);
    return () => window.clearInterval(t);
  }, [state?.seq, setAnimating, setDisplayed]);

  useEffect(() => {
    if (spectator || !state || state.phase === "game_over" || animating) return;
    const job = botAction(state);
    if (!job) return;
    botTimer.current = window.setTimeout(() => {
      if (job.action.type === "roll" || job.action.type === "jail_roll") {
        setShaking(true);
        window.setTimeout(() => setShaking(false), 420);
      }
      if (transport) tickRemote();
      else dispatch(job.action, job.actorId);
    }, state.phase === "awaiting_debt" ? 280 : 700);
    return () => {
      if (botTimer.current) window.clearTimeout(botTimer.current);
    };
  }, [state, dispatch, animating, transport, tickRemote, spectator]);

  useEffect(() => {
    if (spectator || !state?.turnDeadline || state.phase === "game_over" || animating || pending) return;
    const wait = state.turnDeadline - Date.now() + 1200;
    const t = window.setTimeout(() => {
      dispatch({ type: "shot_clock" });
    }, Math.max(0, wait));
    return () => window.clearTimeout(t);
  }, [state?.turnDeadline, state?.seq, state?.phase, animating, pending, dispatch, spectator]);

  // Cues follow the reducer revision, so bots, remote seats and hotseat all sound alike.
  const cues = useRef({ seq: -1, dice: "", card: "", debt: "", winner: "", jailed: [] as string[] });
  useEffect(() => {
    if (!state) return;
    const seen = cues.current;
    const rollId = state.log.find((entry) => entry.text.includes(" rolls "))?.id ?? "";
    const dice = state.lastDice ? `${rollId}:${state.lastDice.join(",")}` : "";
    const card = state.pendingCard ? `${state.pendingCard.deck}:${state.pendingCard.cardId}` : "";
    const debt = state.pendingDebt ? `${state.pendingDebt.playerId}:${state.pendingDebt.amount}` : "";
    const winner = state.winnerId ?? "";
    const jailed = state.players.filter((p) => p.inJail).map((p) => p.id);
    if (seen.seq === -1) {
      Object.assign(seen, { seq: state.seq, dice, card, debt, winner, jailed });
      return;
    }
    if (seen.seq === state.seq) return;
    seen.seq = state.seq;
    if (dice && dice !== seen.dice) {
      playSound("dice");
      setShaking(true);
      window.setTimeout(() => setShaking(false), 480);
    }
    if (card && card !== seen.card) playSound("card");
    if (debt && debt !== seen.debt) playSound("alert");
    if (winner && winner !== seen.winner) playSound("win");
    if (jailed.some((id) => !seen.jailed.includes(id))) playSound("jail");
    Object.assign(seen, { dice, card, debt, winner, jailed });
  }, [state]);

  if (!state) {
    return (
      <div className="classic-setup" style={{ display: "grid", placeItems: "center" }}>
        <div style={{ textAlign: "center" }}>
          <ClassicLogo variant="hero" />
          <p style={{ marginTop: 18, fontSize: 12, letterSpacing: "0.2em", textTransform: "uppercase" }}>Loading the table…</p>
        </div>
      </div>
    );
  }

  const acting = hotseat ? localHuman(state, selfId) : selfId;
  const legal = legalActions(state, acting);
  const busy = pending || animating || shaking;
  function send(action: Parameters<typeof dispatch>[0]) {
    if (spectator) return;
    dispatch(action, acting);
  }
  function inspectSpace(id: number) {
    if (sheet === "build" || sheet === "sell") {
      setSelected(id);
      return;
    }
    setInspecting(isOwnable(SPACES[id]!) ? id : null);
    setSheet(null);
    setSelected(id);
    window.requestAnimationFrame(() => {
      if (!window.matchMedia("(max-width: 1024px)").matches) return;
      stageRef.current?.scrollIntoView({ block: "nearest", behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    });
  }
  /** Open Build/Sell with the first legal lot already on the deed card. */
  function openPropertySheet(next: "build" | "sell") {
    const target =
      next === "build"
        ? legal.find((a) => a.type === "build")
        : legal.find((a) => a.type === "sell_building");
    if (target) setSelected(target.spaceId);
    setSheet(next);
  }
  const canBuy = !busy && legal.some((a) => a.type === "buy");
  const canAuction = !busy && legal.some((a) => a.type === "decline_buy");
  const jailPay = legal.some((a) => a.type === "jail_pay");
  const jailCard = legal.some((a) => a.type === "jail_use_card");
  const canBurnExchangeJailCard = Boolean(
    wagerEntryUsd &&
      hasExchangeJailCard &&
      !busy &&
      state.phase === "jail_turn" &&
      currentPlayer(state).id === acting &&
      currentPlayer(state).inJail &&
      !currentPlayer(state).isBot,
  );
  const winner = (state.winnerId ? state.players.find((p) => p.id === state.winnerId) : null) ?? null;
  const jackpot = state.houseRules.freeParkingJackpot;

  useEffect(() => {
    if (confirmExchangeJailCard && !canBurnExchangeJailCard) {
      setConfirmExchangeJailCard(false);
    }
  }, [confirmExchangeJailCard, canBurnExchangeJailCard]);

  useEffect(() => {
    if (!burnPendingRef.current) return;
    if (lastError) {
      burnPendingRef.current = false;
      return;
    }
    const me = state.players.find((p) => p.id === acting);
    if (me && !me.inJail && state.phase === "awaiting_roll") {
      burnPendingRef.current = false;
      setExchangeJailToast("Get Out of Jail Free Card Burned — You're Free!");
    }
  }, [state, lastError, acting]);

  useEffect(() => {
    if (!exchangeJailToast) return;
    const timer = window.setTimeout(() => setExchangeJailToast(null), 4500);
    return () => window.clearTimeout(timer);
  }, [exchangeJailToast]);

  function roll() {
    if (busy || !legal.some((a) => a.type === "roll" || a.type === "jail_roll")) return;
    setInspecting(null);
    setSheet(null);
    setSelected(null);
    setShaking(true);
    window.setTimeout(() => setShaking(false), 420);
    if (legal.some((a) => a.type === "jail_roll")) send({ type: "jail_roll" });
    else send({ type: "roll" });
  }

  function endTurn() {
    if (busy || !legal.some((a) => a.type === "end_turn")) return;
    setInspecting(null);
    setSheet(null);
    setSelected(null);
    send({ type: "end_turn" });
  }

  function renamePlayer(id: string, name: string) {
    if (spectator) return;
    if (id !== selfId && id !== acting) return;
    const next = name.trim().slice(0, 18);
    if (next) dispatch({ type: "rename", name: next }, id);
  }

  const turnIsMine = state.players[state.currentPlayerIndex]?.id === acting;
  const canRoll = !busy && !canBuy && legal.some((a) => a.type === "roll" || a.type === "jail_roll");
  const canEnd = !busy && legal.some((a) => a.type === "end_turn");
  const canBuild = legal.some((a) => a.type === "build");
  const canMortgage = legal.some((a) => a.type === "mortgage");
  const canTrade = (state.phase === "post_move" || state.phase === "awaiting_roll" || state.phase === "jail_turn") && turnIsMine;
  const landed = state.landedSpaceId ?? selected;
  const showBuy = state.phase === "awaiting_buy" && turnIsMine;


  const isClearingRoom = Boolean(wagerEntryUsd);
  let stage: ReactNode = null;
  if (state.phase === "game_over") {
    stage = <GameOverStage state={state} winner={winner} onQuit={onQuit} clearingReceipt={clearingReceipt} onRematch={spectator ? undefined : onRematch !== undefined ? onRematch : !transport ? () => {
      const next = practiceRematch(state, Date.now(), crypto.getRandomValues(new Uint32Array(1))[0]!);
      useSession.getState().hydrate(next, selfId);
      saveGame(next);
    } : undefined} />;
  } else if (sheet === "holdings") {
    stage = (
      <div className="classic-stage-window classic-stage-window--sheet classic-stage-window--holdings">
        <HoldingsSheet
          state={state}
          playerId={acting}
          canTrade={canTrade && !busy}
          onTrade={spectator ? undefined : id => { setTradeDeed(id); setSheet("trade"); }}
          onPick={(id) => {
            inspectSpace(id);
            setSheet(null);
          }}
          onClose={() => setSheet(null)}
        />
      </div>
    );
  } else if (state.phase === "auction") {
    stage = (
      <div className="classic-stage-window classic-stage-window--sheet classic-stage-window--auction">
        <AuctionPanel
          state={state}
          selfId={acting}
          onBid={(amount) => send({ type: "auction_bid", amount })}
          onPass={() => send({ type: "auction_pass" })}
        />
      </div>
    );
  } else if (state.phase === "mortgage_decision") {
    stage = (
      <div className="classic-stage-window">
        <h2 className="classic-stage-title">Mortgage</h2>
        <div style={{ padding: "0 16px 16px" }}>
          <MortgageChoicePanel
            state={state}
            selfId={acting}
            onKeep={() => send({ type: "mortgage_keep" })}
            onLift={() => send({ type: "mortgage_lift" })}
            onSurrender={() => send({ type: "mortgage_surrender" })}
          />
        </div>
      </div>
    );
  } else if (state.phase === "awaiting_debt" && sheet !== "sell" && sheet !== "mortgage") {
    stage = (
      <div className="classic-stage-window">
        <h2 className="classic-stage-title">Payment Due</h2>
        <div style={{ padding: "0 16px 16px" }}>
          <DebtBanner
            state={state}
            selfId={acting}
            onPay={() => send({ type: "pay_debt" })}
            onBankrupt={() => send({ type: "declare_bankruptcy" })}
            onMortgage={() => setSheet("mortgage")}
            onSell={() => openPropertySheet("sell")}
          />
        </div>
      </div>
    );
  } else if (state.trade && state.trade.toId === acting) {
    const incomingFairness = isClearingRoom ? evaluateTradeFairness(state, state.trade) : null;
    stage = (
      <div className="classic-stage-window">
        <h2 className="classic-stage-title">Trade Offer</h2>
        <div style={{ padding: "0 18px 18px", textAlign: "center", overflowY: "auto", maxHeight: "100%" }}>
          <p style={{ fontSize: 13 }}>
            {state.players.find((p) => p.id === state.trade!.fromId)?.name} offered a deal.
          </p>
          <p className="mt-2 text-sm">You receive {money(state.trade.offerCash)}, {state.trade.offerProps.map((id) => SPACES[id]!.name).join(", ") || "no deeds"}, {state.trade.offerJailCards ?? 0} jail-free cards.</p>
          <p className="mt-1 text-sm">You give {money(state.trade.requestCash)}, {state.trade.requestProps.map((id) => SPACES[id]!.name).join(", ") || "no deeds"}, {state.trade.requestJailCards ?? 0} jail-free cards.</p>
          {incomingFairness ? (
            <div className="mt-3">
              {!incomingFairness.fair ? <p role="alert">This offer exceeds the funded room’s trade limits.</p> : null}
            </div>
          ) : null}
          <div style={{ marginTop: 14, display: "flex", gap: 8, justifyContent: "center" }}>
            <button
              type="button"
              className="classic-btn classic-btn--green"
              disabled={busy || Boolean(incomingFairness && !incomingFairness.fair)}
              onClick={() => send({ type: "respond_trade", accept: true })}
            >
              Accept
            </button>
            <button
              type="button"
              className={`classic-btn ${incomingFairness && !incomingFairness.fair ? "classic-btn--red" : ""}`}
              disabled={busy}
              onClick={() => send({ type: "respond_trade", accept: false })}
            >
              Decline
            </button>
          </div>
        </div>
      </div>
    );
  } else if (state.trade?.fromId === acting) {
    stage = <div className="classic-stage-window"><h2 className="classic-stage-title">Trade pending</h2><p>Waiting for {state.players.find((p) => p.id === state.trade!.toId)?.name}. The existing decision clock will decline an unanswered offer.</p><button type="button" className="classic-btn" disabled={busy} onClick={() => send({ type: "cancel_trade" })}>Withdraw offer</button></div>;
  } else if (sheet === "build" || sheet === "sell") {
    stage = (
      <div className="classic-stage-window classic-stage-window--sheet classic-stage-window--build">
        <div className="grid h-full min-h-0 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)]">
          <BuildSheet
            state={state}
            selfId={acting}
            embedded
            focus={sheet}
            onBuild={(spaceId) => { setSelected(spaceId); send({ type: "build", spaceId }); }}
            onSell={(spaceId) => { setSelected(spaceId); send({ type: "sell_building", spaceId }); }}
            onClose={() => { setSheet(null); setSelected(null); }}
            onSelect={(spaceId) => setSelected(spaceId)}
            selected={selected}
          />
          <Deed state={state} spaceId={selected} />
        </div>
      </div>
    );
  } else if (sheet === "mortgage" || sheet === "unmortgage") {
    stage = (
      <div className="classic-stage-window classic-stage-window--sheet">
        <MortgageSheet
          state={state}
          selfId={acting}
          embedded
          focus={sheet}
          onMortgage={(spaceId) => {
            send({ type: "mortgage", spaceId });
          }}
          onUnmortgage={(spaceId) => {
            send({ type: "unmortgage", spaceId });
          }}
          onClose={() => setSheet(null)}
        />
      </div>
    );
  } else if (sheet === "trade") {
    stage = (
      <div className="classic-stage-window classic-stage-window--sheet">
        <TradeSheet
          state={state}
          selfId={acting}
          embedded
          clearingRoom={isClearingRoom}
          initialDeed={tradeDeed}
          onPropose={(payload) => {
            send({ type: "propose_trade", ...payload });
            setSheet(null);
          }}
          onClose={() => setSheet(null)}
        />
      </div>
    );
  } else if (showBuy) {
    stage = (
      <SaleStage
        state={state}
        spaceId={landed}
        canBuy={canBuy}
        canAuction={canAuction}
        onBuy={() => {
          send({ type: "buy" });
          setSelected(null);
        }}
        onAuction={() => {
          send({ type: "decline_buy" });
          setSelected(null);
        }}
      />
    );
  } else if (selected != null) {
    stage = (
      <div className="classic-stage-window classic-stage-window--sale">
        <h2 className="classic-stage-title">Title Deed</h2>
        <div className="classic-sale-deed"><Deed state={state} spaceId={selected} onClose={() => setSelected(null)} /></div>
        {(canRoll || canEnd) && turnIsMine ? (
          <div className="classic-sale-actions">
            {canRoll ? (
              <button type="button" className="classic-btn classic-btn--green" onClick={roll}>
                Roll Dice
              </button>
            ) : null}
            {canEnd ? (
              <button type="button" className="classic-btn classic-btn--green" onClick={endTurn}>
                End Turn
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  } else if ((state.phase === "awaiting_roll" || state.phase === "jail_turn") && currentPlayer(state).inJail) {
    // Only the cell block needs a centre panel. Normal turns stay on the
    // action bar so the board's centre scene stays in view, as in the reference.
    stage = (
      <TurnStage
        state={state}
        mode="roll"
        canRoll={canRoll}
        canEnd={canEnd}
        jailPay={jailPay}
        jailCard={jailCard}
        onRoll={roll}
        onEnd={endTurn}
        onJailPay={() => send({ type: "jail_pay" })}
        onJailCard={() => send({ type: "jail_use_card" })}
        canBurnExchangeJailCard={canBurnExchangeJailCard}
        onBurnExchangeJailCard={() => setConfirmExchangeJailCard(true)}
      />
    );
  }

  // The richer document is opt-in inspection only. Automatic landing selection,
  // purchase prompts and normal turn stages retain their existing presentation.
  if (inspecting != null && state.phase !== "game_over") {
    stage = <div className="classic-stage-window classic-stage-window--inspector">
      <PropertyInspector state={state} spaceId={inspecting} actorId={acting} onBuild={(spaceId) => send({ type: "build", spaceId })} onSelect={inspectSpace} onClose={() => { setInspecting(null); setSelected(null); }} loading={busy} />
    </div>;
  }

  // On phones the stage sits under the board, so a freshly opened decision
  // panel must be brought into view rather than left below the fold.
  const stageKey = `${state.phase}:${sheet ?? ""}`;
  const hadStage = useRef(false);
  useEffect(() => {
    if (!hadStage.current) {
      hadStage.current = true;
      return;
    }
    if (!stageRef.current || !window.matchMedia("(max-width: 1023px)").matches) return;
    const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
    const frame = window.requestAnimationFrame(() => stageRef.current?.scrollIntoView({ block: "center", behavior }));
    return () => window.cancelAnimationFrame(frame);
  }, [stageKey]);

  const shotLeft = state.turnDeadline ? Math.max(0, state.turnDeadline - now) : 0;
  const shotPct = state.turnDeadline ? Math.min(100, (shotLeft / SHOT_CLOCK_MS) * 100) : 0;

  return (
    <div className="classic-desk" aria-busy={pending}>
      <BankFlight state={state} />
      <div className="classic-board-area">
        <PlayConsole
          slot="head"
          state={state}
          selfId={selfId}
          acting={acting}
          shaking={shaking}
          canBuild={canBuild}
          canMortgage={canMortgage}
          canTrade={canTrade}
          canRoll={canRoll}
          canEnd={canEnd}
          showLog={phoneLog}
          onToggleLog={() => setPhoneLog((v) => !v)}
          onMenu={() => setMenu(true)}
          onRoll={roll}
          onEnd={endTurn}
          onJailPay={() => send({ type: "jail_pay" })}
          onJailCard={() => send({ type: "jail_use_card" })}
          canBurnExchangeJailCard={canBurnExchangeJailCard}
          onBurnExchangeJailCard={() => setConfirmExchangeJailCard(true)}
          onBuild={() => openPropertySheet("build")}
          onMortgage={() => setSheet("mortgage")}
          onTrade={() => { setTradeDeed(undefined); setSheet("trade"); }}
          onHoldings={() => setSheet("holdings")}
          onRename={renamePlayer}
        />

        <div className="classic-board-frame">
          <BoardViewport selected={inspecting ?? selected} focusSpace={state.players[state.currentPlayerIndex]?.position ?? 0} onSelect={inspectSpace}>
            <Board
              state={state}
              displayed={displayed}
              selected={inspecting ?? selected}
              onSelect={inspectSpace}
              center={
                state.pendingCard && currentPlayer(state).id === acting ? (
                  <CardModal card={state.pendingCard} player={currentPlayer(state)} onOk={() => send({ type: "acknowledge_card" })} />
                ) : (
                  <BoardDice values={state.lastDice} rollId={state.log.find((entry) => entry.text.includes(" rolls "))?.id ?? ""} />
                )
              }
            />
          </BoardViewport>

          <TransferScene state={state} />

          {state.turnDeadline ? (
            <div className="classic-shotline" role="progressbar" aria-label="Decision time remaining" aria-valuemin={0} aria-valuemax={90} aria-valuenow={Math.ceil(shotLeft / 1000)}>
              <span style={{ width: `${shotPct}%` }} />
            </div>
          ) : null}

          {stage ? <div ref={stageRef} className="classic-stage-layer">{stage}</div> : null}
        </div>

        <PlayConsole
          slot="tail"
          state={state}
          selfId={selfId}
          acting={acting}
          shaking={shaking}
          canBuild={canBuild}
          canMortgage={canMortgage}
          canTrade={canTrade}
          canRoll={canRoll}
          canEnd={canEnd}
          canBuy={canBuy}
          canAuction={canAuction}
          buyPrice={landed != null ? (SPACES[landed]?.price ?? null) : null}
          onBuy={() => {
            send({ type: "buy" });
            setSelected(null);
          }}
          onAuction={() => {
            send({ type: "decline_buy" });
            setSelected(null);
          }}
          activeFeedTab={mobileFeedTab}
          onOpenFeed={(tab) => setMobileFeedTab((prev) => (prev === tab ? null : tab))}
          showLog={phoneLog}
          onToggleLog={() => setPhoneLog((v) => !v)}
          onMenu={() => setMenu(true)}
          onRoll={roll}
          onEnd={endTurn}
          onJailPay={() => send({ type: "jail_pay" })}
          onJailCard={() => send({ type: "jail_use_card" })}
          canBurnExchangeJailCard={canBurnExchangeJailCard}
          onBurnExchangeJailCard={() => setConfirmExchangeJailCard(true)}
          onBuild={() => openPropertySheet("build")}
          onMortgage={() => setSheet("mortgage")}
          onTrade={() => { setTradeDeed(undefined); setSheet("trade"); }}
          onHoldings={() => setSheet("holdings")}
          onRename={renamePlayer}
        />
      </div>

      <aside className="classic-rail">
        <PlayersRow state={state} selfId={selfId} shaking={shaking} onRename={renamePlayer} />
        <section className="classic-bank" aria-label="Bank" data-cash-bank>
          <span className="classic-bank-word">Bank</span>
          <span className="classic-bank-meta">
            {state.housesBank} houses · {state.hotelsBank} hotels
            {state.pot > 0 ? ` · ${money(state.pot)}` : ""}
          </span>
          <span className="classic-bank-arrow" aria-hidden="true" />
        </section>
        <History state={state} selfId={acting} />
        <div className="classic-rail-watermark" aria-hidden="true">
          <RaveBaron />
        </div>
      </aside>

      <ActionBar
        state={state}
        selfId={acting}
        onMenu={() => setMenu(true)}
        onBuild={() => openPropertySheet("build")}
        onSell={() => openPropertySheet("sell")}
        onMortgage={() => setSheet("mortgage")}
        onUnmortgage={() => setSheet("unmortgage")}
        onTrade={() => { setTradeDeed(undefined); setSheet("trade"); }}
        onHoldings={() => setSheet("holdings")}
        onRoll={roll}
        onEnd={endTurn}
        onJailPay={() => send({ type: "jail_pay" })}
        onJailCard={() => send({ type: "jail_use_card" })}
        canBurnExchangeJailCard={canBurnExchangeJailCard}
        onBurnExchangeJailCard={() => setConfirmExchangeJailCard(true)}
      />

      <MobileFeedSheet
        openTab={mobileFeedTab}
        onTabChange={setMobileFeedTab}
        state={state}
        selfId={selfId}
        acting={acting}
        canBuild={canBuild}
        canMortgage={canMortgage}
        canTrade={canTrade}
        onBuild={() => openPropertySheet("build")}
        onMortgage={() => setSheet("mortgage")}
        onTrade={() => {
          setTradeDeed(undefined);
          setSheet("trade");
        }}
        onHoldings={() => setSheet("holdings")}
      />

      {exchangeJailToast ? (
        <div
          className="classic-toast classic-toast--enamel"
          role="status"
          data-testid="exchange-jail-burn-toast"
        >
          {exchangeJailToast}
        </div>
      ) : null}
      {lastError && <div className="classic-toast">{lastError}</div>}

      <Dialog.Root open={confirmExchangeJailCard} onOpenChange={setConfirmExchangeJailCard}>
        <Dialog.Portal>
          <Dialog.Overlay className="classic-dialog-overlay" />
          <Dialog.Content
            className="classic-dialog-content classic-panel max-w-md p-5 sm:p-6"
            data-testid="exchange-jail-confirm-dialog"
          >
            <Dialog.Title className="font-[family-name:var(--font-display)] text-xl font-bold tracking-[0.04em] uppercase text-[#d9f3ec]">
              Burn Exchange Jail Card
            </Dialog.Title>
            <Dialog.Description className="mt-1 text-xs text-[#a9e9df]">
              Redeem your Boardwalk Exchange card for an instant $0 bail escape.
            </Dialog.Description>

            <div className="classic-exchange-jail-card mt-4">
              <div className="classic-exchange-jail-card-head">
                <p className="text-[9px] font-black tracking-[0.2em] uppercase opacity-95">
                  Chance Collectible
                </p>
                <p className="mt-0.5 font-[family-name:var(--font-display)] text-lg font-bold tracking-[0.05em] uppercase">
                  Get Out of Jail Free
                </p>
              </div>
              <div className="classic-exchange-jail-card-body space-y-2">
                <span className="classic-exchange-jail-stamp">BURN ON USE • MAX 10 SUPPLY</span>
                <p className="text-xs font-semibold leading-relaxed text-[#13231b]">
                  Valid once in a live funded clearing room. Escapes Jail with zero $50 MM bail fine.
                </p>
              </div>
            </div>

            <div className="sunken-recess mt-4 rounded-lg border border-[#ffe66a]/40 p-3 text-xs leading-relaxed text-[#ffe66a]">
              This card will be permanently burned (1 of 10 global supply) to release you immediately.
            </div>

            <div className="mt-4 flex flex-wrap justify-end gap-2">
              <button
                type="button"
                className="classic-btn"
                onClick={() => setConfirmExchangeJailCard(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={busy}
                className="classic-btn classic-btn--gold-orange"
                onClick={() => {
                  burnPendingRef.current = true;
                  setConfirmExchangeJailCard(false);
                  send({ type: "use_exchange_jail_card" });
                }}
              >
                Confirm &amp; Burn Card
              </button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {menu && (
        <Overlay title="House Rules" onClose={() => { setMenu(false); setConfirmForfeit(false); }}>
          <MatchPanel state={state} selfId={acting} busy={busy} send={send} />
          <p className="text-xs tracking-[0.28em] text-gold uppercase">Rave floor</p>
          <ul className="mt-2 space-y-2 text-sm leading-relaxed">
            <li>Roll two dice. Doubles earn another roll. Three doubles go to jail.</li>
            <li>Unowned lots can be bought or sent to auction.</li>
            <li>A full color set doubles rent, then houses must be built evenly.</li>
            <li>Jail: doubles, $50, or a Get Out card. On the third turn you must pay.</li>
            <li>Mortgage for half price. Unmortgage costs that plus interest.</li>
            <li>{bankruptcyTarget(state) ? `End after ${bankruptcyTarget(state)} bankruptcies / forfeits. Highest remaining net worth wins; seat order breaks ties.` : "Last man standing wins."} Timed and turn limits score net worth.</li>
            <li>90 seconds on the shot clock. The table plays the safe move when it runs out.</li>
            <li>Broke to the bank: every deed is auctioned, unmortgaged.</li>
          </ul>
          <p className="mt-5 text-xs tracking-[0.28em] text-gold uppercase">Free Parking</p>
          <ul className="mt-2 space-y-2 text-sm leading-relaxed">
            {jackpot ? (
              <>
                <li>Taxes and some card fines feed the Free Parking pot.</li>
                <li>Landing on Free Parking collects the pot — currently {money(state.pot)}.</li>
              </>
            ) : (
              <li>The jackpot is off this table. Free Parking is just a rest.</li>
            )}
            <li>{wagerEntryUsd ? "Dollar amounts on the board are virtual Monopoly money, not withdrawable USD. Token settlement requires independent escrow verification." : "MM is match cash and dies at the door. GC is what you take home."}</li>
          </ul>
          {wagerEntryUsd ? <p className="mt-3 text-xs text-muted">Verified entry {wagerEntryUsd} per player. Accepted token conversion rates are permanently recorded.</p> : typeof pot === "number" ? (
            <p className="mt-3 text-xs text-muted">
              Table pot {pot.toLocaleString()} GC{typeof houseCut === "number" ? ` · house ${houseCut.toLocaleString()} GC` : ""}
            </p>
          ) : null}
          {demoStake != null ? <p className="mt-1 text-xs text-muted">Demo stake {demoStake} play chips. Not real.</p> : null}
          {(() => {
            const me = state.players.find(player => player.id === acting);
            if (!me || me.bankrupt || me.isBot || state.phase === "game_over") return null;
            const quote = forfeitQuote(state, me, now);
            return <section className="mt-5 rounded-lg border border-[#8ed8d1]/40 p-3" aria-label="Forfeit game">
              <p className="text-sm">Forfeit liquidates your cash, deeds at mortgage value and buildings at half cost. Mortgaged deeds pay nothing again. You leave play; assets return to the bank.</p>
              <p className="mt-2 text-sm tabular-nums">Current total: {money(quote.holdings.total)} MM. {quote.recipientIds.length === 1 ? "The remaining player" : `Each of ${quote.recipientIds.length} remaining players`} and the bank gets {money(quote.share)}; {quote.remainder} MM change stays with the bank.</p>
              {confirmForfeit ? <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" className="classic-btn" onClick={() => setConfirmForfeit(false)}>Keep playing</button>
                <button type="button" className="classic-btn classic-btn--red" disabled={busy} onClick={() => {
                  send({ type: "forfeit" }); setConfirmForfeit(false); setMenu(false);
                }}>Confirm forfeit</button>
              </div> : <button type="button" className="classic-btn classic-btn--red mt-3" disabled={busy} onClick={() => setConfirmForfeit(true)}>Forfeit game</button>}
            </section>;
          })()}
          <button type="button" className="classic-btn classic-btn--red mt-5 w-full" onClick={onQuit}>
            {demoStake != null ? "Leave demo" : "Quit to lobby"}
          </button>
        </Overlay>
      )}

      {payouts && payouts.length > 0 && state.phase === "game_over" ? (
        <div style={{ display: "none" }} aria-hidden="true">
          {payouts.map((p) => (
            <span key={p.userId}>{p.rank}</span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
