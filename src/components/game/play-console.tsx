import type { GameState } from "@/lib/game/types.ts";
import { legalActions } from "@/lib/game/engine.ts";
import { matchNotice } from "@/lib/game/match-insights.ts";
import { computeNextRollDanger } from "@/lib/game/threat-meter.ts";
import { money } from "@/lib/utils.ts";
import { useEffect, useState } from "react";
import { DicePair } from "./dice.tsx";
import { ClassicLogo } from "./classic/classic-chrome.tsx";
import type { MobileFeedTab } from "./mobile-feed-sheet.tsx";
import { PlayerName } from "./player-name.tsx";
import { SoundToggle } from "./sound-toggle.tsx";
import { TokenGlyph } from "./token-glyph.tsx";
import { AutoTurnBadge } from "./auto-turn-badge.tsx";

const FEED_TABS: ReadonlyArray<{ id: MobileFeedTab; label: string }> = [
  { id: "deeds", label: "Deeds" },
  { id: "backing", label: "Backing" },
  { id: "rivalries", label: "Rivalries" },
];

function elapsed(from: number, to: number): string {
  const s = Math.max(0, Math.floor((to - from) / 1000));
  const hh = String(Math.floor(s / 3600)).padStart(2, "0");
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function MatchClock({ state }: { state: GameState }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (state.phase === "game_over") return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [state.phase]);
  return <span className="classic-mobile-clock">{elapsed(state.startedAt, state.phase === "game_over" ? state.lastUpdated : now)}</span>;
}

export function PlayConsole({
  state,
  selfId,
  acting,
  shaking,
  slot,
  canRoll,
  canEnd,
  canBuy,
  canAuction,
  buyPrice,
  onBuy,
  onAuction,
  activeFeedTab,
  onOpenFeed,
  onMenu,
  onRoll,
  onEnd,
  onJailPay,
  onJailCard,
  canBurnExchangeJailCard,
  onBurnExchangeJailCard,
  onRename,
}: {
  state: GameState;
  selfId: string;
  acting: string;
  shaking: boolean;
  slot: "head" | "tail";
  canBuild: boolean;
  canMortgage: boolean;
  canTrade: boolean;
  canRoll: boolean;
  canEnd: boolean;
  canBuy?: boolean;
  canAuction?: boolean;
  buyPrice?: number | null;
  onBuy?: () => void;
  onAuction?: () => void;
  activeFeedTab?: MobileFeedTab | null;
  onOpenFeed?: (tab: MobileFeedTab) => void;
  showLog: boolean;
  onToggleLog: () => void;
  onMenu: () => void;
  onRoll: () => void;
  onEnd: () => void;
  onJailPay: () => void;
  onJailCard: () => void;
  canBurnExchangeJailCard?: boolean;
  onBurnExchangeJailCard?: () => void;
  onBuild: () => void;
  onMortgage: () => void;
  onTrade: () => void;
  onHoldings: () => void;
  onRename: (playerId: string, name: string) => void;
}) {
  const turn = state.players[state.currentPlayerIndex];
  const mine = turn?.id === acting;
  const legal = legalActions(state, acting);
  const jailPay = legal.some((a) => a.type === "jail_pay");
  const jailCard = legal.some((a) => a.type === "jail_use_card");
  const line = matchNotice(state, acting) ?? state.log[0]?.text ?? "The table is open.";

  if (slot === "head") {
    return (
      <div className="classic-mobile-console lg:hidden">
        <div className="classic-mobile-head">
          <ClassicLogo variant="bar" />
          <span className="classic-mobile-turn">
            Turn · {turn?.name ?? "—"}
            {turn && !turn.isBot && turn.username ? ` (@${turn.username})` : ""}
            {turn?.inJail ? " · Jail" : ""}
          </span>
          <MatchClock state={state} />
          <SoundToggle compact />
          <button type="button" className="classic-btn classic-btn--tiny classic-mobile-menu" onClick={onMenu}>
            Menu
          </button>
        </div>

        <div className="classic-mobile-players">
          {state.players.map((p) => {
            const active = p.id === turn?.id && !p.bankrupt;
            return (
              <article
                key={p.id}
                data-cash-player={p.id}
                className={`classic-mobile-player ${active ? "is-active" : ""} ${p.bankrupt ? "is-bankrupt" : ""}`}
              >
                <div className="classic-mobile-player-top">
                  <span className="classic-token-plate" title={p.name}>
                    <TokenGlyph token={p.token} className="classic-token-plate-glyph" />
                  </span>
                  <span className="classic-mobile-player-name">
                    <PlayerName name={p.name} editable={p.id === selfId} onRename={(next) => onRename(p.id, next)} />
                    {!p.isBot && p.username ? ` @${p.username}` : ""}
                    {p.id === selfId ? " (You)" : ""}
                    <AutoTurnBadge player={p} />
                  </span>
                </div>
                <span className="classic-mobile-player-cash">{p.bankrupt ? "Out" : money(p.cash)}</span>
              </article>
            );
          })}
        </div>

        <div className="classic-mobile-ticker">
          <span role="status">{line}</span>
          {state.lastDice ? <DicePair values={state.lastDice} total={state.lastDiceTotal} shaking={shaking} compact /> : null}
        </div>
      </div>
    );
  }

  const me = state.players.find((p) => p.id === acting) ?? turn;
  const danger = computeNextRollDanger(state, me?.id ?? acting);

  return (
    <div className="classic-mobile-thumb-dock lg:hidden" data-testid="mobile-thumb-dock">
      <div className="classic-mobile-dock-top">
        <span
          className={`classic-mobile-cash-danger is-${danger.level}`}
          data-testid="mobile-cash-danger-pill"
          title={danger.worstRent > 0 ? `Max next-roll hit: ${money(danger.worstRent)}` : "Safe next roll"}
        >
          {me ? money(me.cash) : "$0"} · {danger.dangerPct}% risk
        </span>
        <div className="classic-mobile-dock-tabs">
          {FEED_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`classic-mobile-dock-tab ${activeFeedTab === tab.id ? "is-on" : ""}`}
              aria-pressed={activeFeedTab === tab.id}
              onClick={() => onOpenFeed?.(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      <div className="classic-mobile-dock-actions">
        {mine && (canBuy || canAuction) ? (
          <>
            <button type="button" className="classic-btn classic-btn--green" disabled={!canBuy} onClick={onBuy}>
              Buy {buyPrice ? money(buyPrice) : ""}
            </button>
            <button type="button" className="classic-btn" disabled={!canAuction} onClick={onAuction}>
              Auction
            </button>
          </>
        ) : mine && (canRoll || canEnd) ? (
          <>
            {canRoll ? (
              <button type="button" className="classic-btn classic-btn--green" onClick={onRoll}>
                {turn?.inJail ? "Roll For Doubles" : "Roll Dice"}
              </button>
            ) : null}
            {canEnd ? (
              <button type="button" className="classic-btn classic-btn--green" onClick={onEnd}>
                End Turn
              </button>
            ) : null}
            {turn?.inJail && jailPay ? (
              <button type="button" className="classic-btn" onClick={onJailPay}>
                Pay $50
              </button>
            ) : null}
            {turn?.inJail && jailCard ? (
              <button type="button" className="classic-btn" onClick={onJailCard}>
                Use Card
              </button>
            ) : null}
            {turn?.inJail && canBurnExchangeJailCard && onBurnExchangeJailCard ? (
              <button type="button" className="classic-btn classic-btn--gold-orange" onClick={onBurnExchangeJailCard}>
                Free Exit
              </button>
            ) : null}
          </>
        ) : (
          <>
            <span className="classic-mobile-dock-status">Waiting: {turn?.name ?? "—"}</span>
            <button type="button" className="classic-btn" onClick={() => onOpenFeed?.("deeds")}>
              Deeds
            </button>
            <button type="button" className="classic-btn" onClick={onMenu}>
              Menu
            </button>
          </>
        )}
      </div>
    </div>
  );
}
