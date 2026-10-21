import { clockActor, legalActions } from "@/lib/game/engine.ts";
import { assetValue, currentPlayer } from "@/lib/game/rules.ts";
import { botAction, useSession } from "@/lib/game/session.ts";
import { SHOT_CLOCK_MS, type GameState } from "@/lib/game/types.ts";
import type { Payout } from "@/lib/rave/settlement.ts";
import { money } from "@/lib/utils.ts";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Board } from "./board.tsx";
import { CardModal } from "./card-modal.tsx";
import { Deed } from "./deed.tsx";
import { History } from "./history.tsx";
import { AuctionPanel, BuildSheet, DebtBanner, MortgageChoicePanel, MortgageSheet, Overlay, TradeSheet } from "./modals.tsx";
import { ActionBar } from "./action-bar.tsx";
import { PlayersRow } from "./players-row.tsx";
import { PlayConsole } from "./play-console.tsx";

const COACH_KEY = "rave_coach_v1";

function readCoach(): { buy: boolean; auction: boolean; end: boolean } {
  if (typeof window === "undefined") return { buy: false, auction: false, end: false };
  try {
    const raw = localStorage.getItem(COACH_KEY);
    if (!raw) return { buy: false, auction: false, end: false };
    const parsed = JSON.parse(raw) as { buy?: boolean; auction?: boolean; end?: boolean };
    return { buy: !!parsed.buy, auction: !!parsed.auction, end: !!parsed.end };
  } catch {
    return { buy: false, auction: false, end: false };
  }
}

function localHuman(state: GameState, selfId: string): string {
  const id = clockActor(state);
  const player = id ? state.players.find((p) => p.id === id) : undefined;
  return player && !player.isBot ? player.id : selfId;
}

function ShotClock({ state, selfId }: { state: GameState; selfId: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 200);
    return () => window.clearInterval(id);
  }, []);
  if (!state.turnDeadline || state.phase === "game_over" || state.phase === "lobby") return null;
  const left = Math.max(0, state.turnDeadline - now);
  const pct = Math.min(100, (left / SHOT_CLOCK_MS) * 100);
  const actorId = clockActor(state);
  const actor = state.players.find((p) => p.id === actorId);
  const mine = actorId === selfId;
  const urgent = left < 10_000;
  return (
    <div className="px-2 pt-2 sm:px-3">
      <div className="mb-1 flex items-center justify-between text-[10px] tracking-[0.18em] uppercase">
        <span className={urgent ? "text-danger" : "text-muted"}>{mine ? "Your shot" : `${actor?.name ?? "Player"}'s shot`}</span>
        <span className={`font-mono ${urgent ? "text-danger" : "text-gold"}`}>{Math.ceil(left / 1000)}s</span>
      </div>
      <div className="h-1 overflow-hidden rounded-full bg-felt-3">
        <div className={`h-full ${urgent ? "bg-danger" : "bg-gold"}`} style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

function FirstRollCoach({ state, selfId }: { state: GameState; selfId: string }) {
  const [seen, setSeen] = useState(readCoach);
  const mine =
    (state.phase === "awaiting_buy" && currentPlayer(state).id === selfId) ||
    (state.phase === "auction" && state.auction?.awaitingId === selfId) ||
    (state.phase === "post_move" && currentPlayer(state).id === selfId);
  const step = !mine
    ? null
    : !seen.buy && state.phase === "awaiting_buy"
      ? "buy"
      : !seen.auction && state.phase === "auction"
        ? "auction"
        : !seen.end && state.phase === "post_move"
          ? "end"
          : null;
  if (!step) return null;
  const copy = {
    buy: "This deed is unowned. Buy it at list price, or send it to auction.",
    auction: "Bid in steps of $10, or pass. The high bidder takes it.",
    end: "Houses, mortgages, and trades happen now. Then end the turn. The bar is a 45s shot clock.",
  }[step];
  const label = step === "buy" ? "1 / 3" : step === "auction" ? "2 / 3" : "3 / 3";
  return (
    <div className="mx-2 mt-2 rounded-lg border border-gold/40 bg-felt-2 px-3 py-2 sm:mx-3">
      <p className="text-[10px] tracking-[0.22em] text-gold uppercase">First roll · {label}</p>
      <p className="mt-1 text-sm leading-snug">{copy}</p>
      <button
        type="button"
        className="bar-btn mt-2 min-h-11 rounded-md px-3 text-xs"
        onClick={() => {
          const next = { ...seen, [step]: true };
          setSeen(next);
          try {
            localStorage.setItem(COACH_KEY, JSON.stringify(next));
          } catch {
            /* private mode */
          }
        }}
      >
        Got it
      </button>
    </div>
  );
}

export function Table({
  onQuit,
  payouts,
  houseCut,
  pot,
  demoStake,
  hotseat,
}: {
  onQuit: () => void;
  payouts?: Payout[];
  houseCut?: number;
  pot?: number;
  /** Fixed pretend stake. Present only on the no-account demo. */
  demoStake?: number;
  /** More than one human on this device. */
  hotseat?: boolean;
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
  const lastError = useSession((s) => s.lastError);
  const transport = useSession((s) => s.transport);
  const tickRemote = useSession((s) => s.tickRemote);
  const [menu, setMenu] = useState(false);
  const [sheet, setSheet] = useState<null | "build" | "sell" | "mortgage" | "unmortgage" | "trade">(null);
  const [shaking, setShaking] = useState(false);
  const [phoneLog, setPhoneLog] = useState(false);
  const botTimer = useRef<number | null>(null);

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
    if (!state || state.phase === "game_over" || animating) return;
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
  }, [state, dispatch, animating, transport, tickRemote]);

  useEffect(() => {
    if (!state?.turnDeadline || state.phase === "game_over" || animating) return;
    const wait = state.turnDeadline - Date.now() + 1200;
    const t = window.setTimeout(() => {
      send({ type: "shot_clock" });
    }, Math.max(0, wait));
    return () => window.clearTimeout(t);
  }, [state?.turnDeadline, state?.seq, state?.phase, animating, dispatch]);

  if (!state) return null;
  const acting = hotseat ? localHuman(state, selfId) : selfId;
  const legal = legalActions(state, acting);
  function send(action: Parameters<typeof dispatch>[0]) {
    dispatch(action, acting);
  }
  const canBuy = legal.some((a) => a.type === "buy");
  const canAuction = legal.some((a) => a.type === "decline_buy");
  const jailPay = legal.some((a) => a.type === "jail_pay");
  const jailCard = legal.some((a) => a.type === "jail_use_card");
  const winner = state.winnerId ? state.players.find((p) => p.id === state.winnerId) : null;
  const jackpot = state.houseRules.freeParkingJackpot;

  function roll() {
    setShaking(true);
    window.setTimeout(() => setShaking(false), 420);
    if (legal.some((a) => a.type === "jail_roll")) send({ type: "jail_roll" });
    else send({ type: "roll" });
  }

  const turnIsMine = state.players[state.currentPlayerIndex]?.id === acting;
  const canRoll = !canBuy && legal.some((a) => a.type === "roll" || a.type === "jail_roll");
  const canEnd = legal.some((a) => a.type === "end_turn");
  const canBuild = legal.some((a) => a.type === "build");
  const canMortgage = legal.some((a) => a.type === "mortgage");
  const canTrade = (state.phase === "post_move" || state.phase === "awaiting_roll" || state.phase === "jail_turn") && turnIsMine;
  const landed = state.landedSpaceId ?? selected;
  const showBuy = state.phase === "awaiting_buy";
  let stage: ReactNode = null;
  if (state.phase === "game_over") {
    const worth = winner ? assetValue(state, winner) : 0;
    stage = (
      <div className="flex h-full items-center justify-center">
        <div className="w-full max-w-sm rounded-md bg-felt-2 px-4 py-5 text-center shadow-xl">
          <p className="font-display text-lg leading-snug">
            {winner?.name ?? "Nobody"} wins with {money(winner?.cash ?? 0)} in cash and properties valued at {money(worth)}.
          </p>
          <ol className="mt-3 space-y-1 text-left font-mono text-xs">
            {(payouts && payouts.length
              ? [...payouts].sort((a, b) => a.rank - b.rank)
              : [...state.players]
                  .sort((a, b) => Number(a.bankrupt) - Number(b.bankrupt))
                  .map((p, i) => ({ userId: p.id, rank: i + 1, gc: 0, isBot: p.isBot }))
            ).map((p) => (
              <li key={p.userId} className="flex justify-between gap-3">
                <span>
                  {p.rank}. {state.players.find((x) => x.id === p.userId)?.name ?? p.userId}
                </span>
                <span className="text-gold">{p.gc ? `+${p.gc} GC` : "—"}</span>
              </li>
            ))}
          </ol>
          {typeof pot === "number" && (
            <p className="mt-2 text-xs text-muted">
              Pot {pot.toLocaleString()} GC{typeof houseCut === "number" ? ` · house ${houseCut.toLocaleString()} GC` : ""}
            </p>
          )}
          {demoStake != null && (
            <p className="mt-2 text-xs text-muted">Demo stake of {demoStake} play chips stays here. No GC moves.</p>
          )}
          <button type="button" className="buy-btn mt-4 min-h-11 rounded-md px-8" onClick={onQuit}>
            OK
          </button>
        </div>
      </div>
    );
  } else if (state.phase === "auction") {
    stage = (
      <AuctionPanel
        state={state}
        selfId={acting}
        onBid={(amount) => send({ type: "auction_bid", amount })}
        onPass={() => send({ type: "auction_pass" })}
      />
    );
  } else if (state.phase === "mortgage_decision") {
    stage = (
      <MortgageChoicePanel
        state={state}
        selfId={acting}
        onKeep={() => send({ type: "mortgage_keep" })}
        onLift={() => send({ type: "mortgage_lift" })}
        onSurrender={() => send({ type: "mortgage_surrender" })}
      />
    );
  } else if (state.phase === "awaiting_debt") {
    stage = (
      <DebtBanner
        state={state}
        selfId={acting}
        onPay={() => send({ type: "pay_debt" })}
        onBankrupt={() => send({ type: "declare_bankruptcy" })}
      />
    );
  } else if (state.trade && state.trade.toId === acting) {
    stage = (
      <div className="flex h-full flex-col justify-center rounded-sm bg-felt-2 p-4">
        <p className="font-display text-sm tracking-[0.2em] text-gold uppercase">Trade</p>
        <p className="mt-2 text-sm">{state.players.find((p) => p.id === state.trade!.fromId)?.name} offered a deal.</p>
        <div className="mt-4 flex gap-2">
          <button type="button" className="buy-btn min-h-11 flex-1 rounded-md" onClick={() => send({ type: "respond_trade", accept: true })}>
            Accept
          </button>
          <button type="button" className="bar-btn min-h-11 flex-1 rounded-md" onClick={() => send({ type: "respond_trade", accept: false })}>
            Decline
          </button>
        </div>
      </div>
    );
  } else if (sheet === "build" || sheet === "sell") {
    stage = (
      <div className="grid h-full min-h-0 grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <BuildSheet
          state={state}
          selfId={acting}
          embedded
          focus={sheet}
          onBuild={(spaceId) => send({ type: "build", spaceId })}
          onSell={(spaceId) => send({ type: "sell_building", spaceId })}
          onClose={() => setSheet(null)}
        />
        <Deed state={state} spaceId={selected} dense />
      </div>
    );
  } else if (sheet === "mortgage" || sheet === "unmortgage") {
    stage = (
      <MortgageSheet
        state={state}
        selfId={acting}
        embedded
        focus={sheet}
        onMortgage={(spaceId) => send({ type: "mortgage", spaceId })}
        onUnmortgage={(spaceId) => send({ type: "unmortgage", spaceId })}
        onClose={() => setSheet(null)}
      />
    );
  } else if (sheet === "trade") {
    stage = (
      <TradeSheet
        state={state}
        selfId={acting}
        embedded
        onPropose={(payload) => {
          send({ type: "propose_trade", ...payload });
          setSheet(null);
        }}
        onClose={() => setSheet(null)}
      />
    );
  } else if (showBuy || selected != null) {
    stage = (
      <div className="mx-auto h-full max-w-xs">
        <Deed
          state={state}
          spaceId={showBuy ? landed : selected}
          dense
          canBuy={canBuy}
          canAuction={canAuction}
          onBuy={() => send({ type: "buy" })}
          onAuction={() => send({ type: "decline_buy" })}
        />
      </div>
    );
  }

  return (
    <div className="game-desk flex min-h-dvh flex-col overflow-x-hidden lg:grid lg:h-dvh lg:grid-cols-[minmax(0,1fr)_300px] lg:grid-rows-[minmax(0,1fr)_auto] lg:overflow-hidden">
      <div className="flex min-h-0 flex-col p-2 lg:h-full lg:p-3 lg:pr-0">
        <PlayConsole
          slot="head"
          state={state}
          selfId={selfId}
          acting={acting}
          shaking={shaking}
          canBuy={canBuy}
          canAuction={canAuction}
          canBuild={canBuild}
          canMortgage={canMortgage}
          canTrade={canTrade}
          canRoll={canRoll}
          canEnd={canEnd}
          showLog={phoneLog}
          onToggleLog={() => setPhoneLog((v) => !v)}
          onMenu={() => setMenu(true)}
          onRoll={roll}
          onEnd={() => send({ type: "end_turn" })}
          onBuy={() => send({ type: "buy" })}
          onAuction={() => send({ type: "decline_buy" })}
          onBuild={() => setSheet("build")}
          onMortgage={() => setSheet("mortgage")}
          onTrade={() => setSheet("trade")}
          spaceId={showBuy ? landed : selected}
        />
        <div className="board-slot relative">
          <div className="board-fit">
            <Board state={state} displayed={displayed} selected={selected} onSelect={setSelected} />
            {stage && (
              <div className="board-center-card hidden lg:block">
                <div className="event-frame h-full overflow-hidden rounded-sm">
                  <div className="event-frame-inner h-full overflow-hidden">{stage}</div>
                </div>
              </div>
            )}
          </div>
          {stage && (
            <div className={`z-20 mt-2 h-80 w-full lg:hidden ${showBuy ? "hidden" : ""}`}>
              <div className="event-frame h-full overflow-hidden rounded-sm">
                <div className="event-frame-inner h-full overflow-hidden">{stage}</div>
              </div>
            </div>
          )}
        </div>
        <PlayConsole
          slot="tail"
          state={state}
          selfId={selfId}
          acting={acting}
          shaking={shaking}
          canBuy={canBuy}
          canAuction={canAuction}
          canBuild={canBuild}
          canMortgage={canMortgage}
          canTrade={canTrade}
          canRoll={canRoll}
          canEnd={canEnd}
          showLog={phoneLog}
          onToggleLog={() => setPhoneLog((v) => !v)}
          onMenu={() => setMenu(true)}
          onRoll={roll}
          onEnd={() => send({ type: "end_turn" })}
          onBuy={() => send({ type: "buy" })}
          onAuction={() => send({ type: "decline_buy" })}
          onBuild={() => setSheet("build")}
          onMortgage={() => setSheet("mortgage")}
          onTrade={() => setSheet("trade")}
          spaceId={showBuy ? landed : selected}
        />
        {lastError && <p className="mt-1 text-center text-xs text-danger">{lastError}</p>}
      </div>

      <aside className="hidden min-h-72 flex-col lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:flex lg:h-full lg:min-h-0">
        <PlayersRow
          state={state}
          selfId={selfId}
          controlId={acting}
          shaking={shaking}
          canRoll={canRoll}
          canEnd={canEnd}
          jailPay={jailPay}
          jailCard={jailCard}
          onRoll={roll}
          onEnd={() => send({ type: "end_turn" })}
          onJailPay={() => send({ type: "jail_pay" })}
          onJailCard={() => send({ type: "jail_use_card" })}
        />
        <div className="bank-plate mx-2 my-1 flex min-h-11 items-center justify-between rounded-md px-3">
          <span className="text-lg">Bank</span>
          <span className="text-right font-mono text-[10px] leading-tight tracking-normal text-cream/90">
            {state.housesBank} houses
            <br />
            {state.hotelsBank} hotels{state.pot > 0 ? ` · ${money(state.pot)}` : ""}
          </span>
        </div>
        <History state={state} />
        {demoStake != null && (
          <p className="mx-2 mb-2 text-[10px] leading-relaxed tracking-[0.14em] text-gold uppercase">
            Demo · stake {demoStake} play chips · fixed · not real
          </p>
        )}
      </aside>

      <div className="lg:col-start-1 lg:row-start-2">
        <FirstRollCoach state={state} selfId={acting} />
        <ShotClock state={state} selfId={acting} />
        <div className="hidden lg:block">
          <ActionBar
            state={state}
            selfId={acting}
            onMenu={() => setMenu(true)}
            onBuild={() => setSheet("build")}
            onSell={() => setSheet("sell")}
            onMortgage={() => setSheet("mortgage")}
            onUnmortgage={() => setSheet("unmortgage")}
            onTrade={() => setSheet("trade")}
          />
        </div>
      </div>

      {state.pendingCard && currentPlayer(state).id === acting && (
        <CardModal card={state.pendingCard} onOk={() => send({ type: "acknowledge_card" })} />
      )}
      {menu && (
        <Overlay title="House rules" onClose={() => setMenu(false)}>
          <p className="text-xs tracking-[0.28em] text-gold uppercase">Hasbro floor</p>
          <ul className="mt-2 space-y-2 text-sm leading-relaxed text-ink/90">
            <li>Roll two dice. Doubles extra turn. Three doubles: jail.</li>
            <li>Unowned lots can be bought or sent to auction.</li>
            <li>Full color set doubles rent, then houses must be built evenly.</li>
            <li>Jail: doubles, $50, or a Get Out card. Third turn you must pay.</li>
            <li>Mortgage for half price; unmortgage costs that plus 10%.</li>
            <li>Last player standing wins. Timed mode scores net worth.</li>
            <li>45 seconds on the shot clock. Miss it and the table plays the safe move.</li>
            <li>Broke to the bank: every deed is auctioned, unmortgaged.</li>
          </ul>
          <p className="mt-5 text-xs tracking-[0.28em] text-gold uppercase">House jackpot</p>
          <ul className="mt-2 space-y-2 text-sm leading-relaxed text-ink/90">
            {jackpot ? (
              <>
                <li>Taxes and some card fines feed Free Parking.</li>
                <li>Landing on Free Parking collects the pot — currently ${state.pot.toLocaleString()}.</li>
              </>
            ) : (
              <li>Jackpot is off this table. Free Parking is just a rest.</li>
            )}
            <li>MM is match cash and dies at the door. GC is what you take home.</li>
          </ul>
          <button type="button" className="bar-end mt-5 min-h-11 w-full rounded-lg py-3" onClick={onQuit}>
            {demoStake != null ? "Leave demo" : "Quit to lobby"}
          </button>
        </Overlay>
      )}
    </div>
  );
}
