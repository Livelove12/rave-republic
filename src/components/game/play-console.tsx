import type { GameState } from "@/lib/game/types.ts";
import { money } from "@/lib/utils.ts";
import { useEffect, useState } from "react";
import { DicePair } from "./dice.tsx";
import { ClassicLogo } from "./classic/classic-chrome.tsx";
import { PlayerName } from "./player-name.tsx";
import { TokenGlyph } from "./token-glyph.tsx";

function elapsed(from: number, to: number): string {
  const s = Math.max(0, Math.floor((to - from) / 1000));
  const hh = String(Math.floor(s / 3600)).padStart(2, "0");
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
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
  onBuild: () => void;
  onMortgage: () => void;
  onTrade: () => void;
  onHoldings: () => void;
  onRename: (playerId: string, name: string) => void;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const turn = state.players[state.currentPlayerIndex];
  const mine = turn?.id === acting;
  const line = state.log[state.log.length - 1]?.text ?? "The table is open.";
  const recent = state.log.slice(-4).reverse();

  if (slot === "head") {
    return (
      <div className="classic-mobile-console lg:hidden">
        <div className="classic-mobile-head">
          <ClassicLogo variant="bar" />
          <span className="classic-mobile-turn">
            Turn · {turn?.name ?? "—"}
            {turn?.inJail ? " · Jail" : ""}
          </span>
          <span className="classic-mobile-clock">{elapsed(state.startedAt, now)}</span>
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
                className={`classic-mobile-player ${active ? "is-active" : ""} ${p.bankrupt ? "is-bankrupt" : ""}`}
              >
                <div className="classic-mobile-player-top">
                  <span className="classic-token-plate" title={p.name}>
                    <TokenGlyph token={p.token} className="classic-token-plate-glyph" />
                  </span>
                  <span className="classic-mobile-player-name">
                    <PlayerName name={p.name} editable={p.id === selfId} onRename={(next) => onRename(p.id, next)} />
                    {p.id === selfId ? " (You)" : ""}
                  </span>
                </div>
                <span className="classic-mobile-player-cash">{p.bankrupt ? "Out" : money(p.cash)}</span>
              </article>
            );
          })}
        </div>

        <div className="classic-mobile-ticker">
          <span>{line}</span>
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
          </div>
        ) : (
          <div className="classic-mobile-action-row">
            <button type="button" className="classic-btn" onClick={onHoldings}>
              Holdings
            </button>
          </div>
        )}

        <div className="classic-mobile-action-grid">
          <button type="button" className="classic-btn" disabled={!canBuild} onClick={onBuild}>
            Build
          </button>
          <button type="button" className="classic-btn" disabled={!canMortgage} onClick={onMortgage}>
            Mortgage
          </button>
          <button type="button" className="classic-btn" disabled={!canTrade} onClick={onTrade}>
            Trade
          </button>
          <button type="button" className={`classic-btn ${showLog ? "is-on" : ""}`} onClick={onToggleLog}>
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
          <span>
            {state.housesBank} houses · {state.hotelsBank} hotels
          </span>
          <span>{money(state.pot || 0)} free parking</span>
        </div>
      </div>
    </div>
  );
}
