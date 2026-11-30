import type { GameState } from "@/lib/game/types.ts";
import { legalActions } from "@/lib/game/engine.ts";
import { matchNotice } from "@/lib/game/match-insights.ts";
import { money } from "@/lib/utils.ts";
import { useEffect, useState } from "react";
import { DicePair } from "./dice.tsx";
import { ClassicLogo } from "./classic/classic-chrome.tsx";
import { PlayerName } from "./player-name.tsx";
import { SoundToggle } from "./sound-toggle.tsx";
import { TokenGlyph } from "./token-glyph.tsx";
import { AutoTurnBadge } from "./auto-turn-badge.tsx";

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
  canBuild,
  canMortgage,
  canTrade,
  canRoll,
  canEnd,
  showLog,
  onToggleLog,
  onMenu,
  onRoll,
  onEnd,
  onJailPay,
  onJailCard,
  canBurnExchangeJailCard,
  onBurnExchangeJailCard,
  onBuild,
  onMortgage,
  onTrade,
  onHoldings,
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
  const recent = state.log.slice(0, 4);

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

  return (
    <div className="classic-mobile-console lg:hidden">
      <div className="classic-mobile-actions">
        {(canRoll || canEnd) && mine ? (
          <div className="classic-mobile-action-row">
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
              <button
                type="button"
                className="classic-btn classic-btn--gold-orange"
                onClick={onBurnExchangeJailCard}
              >
                Burn Exchange Jail Card (Free Exit)
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="classic-mobile-action-grid">
          <button type="button" className="classic-btn" onClick={onHoldings}>
            Holdings
          </button>
          <button type="button" className="classic-btn" disabled={!canBuild} onClick={onBuild}>
            Build
          </button>
          <button type="button" className="classic-btn" disabled={!canMortgage} onClick={onMortgage}>
            Mortgage
          </button>
          <button type="button" className="classic-btn" disabled={!canTrade} onClick={onTrade}>
            Trade
          </button>
          <button type="button" className={`classic-btn ${showLog ? "is-on" : ""}`} aria-expanded={showLog} onClick={onToggleLog}>
            History
          </button>
        </div>

        {showLog ? (
          <div className="classic-mobile-log">
            {(state.log.length ? [...state.log].reverse() : []).map((row) => (
              <p key={row.id}>
                <span>{elapsed(state.startedAt, row.at)}</span> {row.text}
              </p>
            ))}
            {state.log.length === 0 ? <p>No moves yet.</p> : null}
          </div>
        ) : (
          <div className="classic-mobile-log">
            {recent.map((row) => (
              <p key={row.id}>
                <span>{elapsed(state.startedAt, row.at)}</span> {row.text}
              </p>
            ))}
            {state.log.length === 0 ? <p>No moves yet.</p> : null}
          </div>
        )}

        <div className="classic-mobile-foot">
          <span data-cash-bank aria-label="Bank building supply">
            {state.housesBank} houses · {state.hotelsBank} hotels
          </span>
          <span>{money(state.pot || 0)} free parking</span>
        </div>
      </div>
    </div>
  );
}
