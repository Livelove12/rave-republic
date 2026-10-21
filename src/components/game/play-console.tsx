import { COLOR_HEX, SPACES } from "@/lib/game/board.ts";
import type { GameState } from "@/lib/game/types.ts";
import { money } from "@/lib/utils.ts";
import { useEffect, useState } from "react";
import { Deed } from "./deed.tsx";
import { DicePair } from "./dice.tsx";
import { TokenGlyph } from "./token-glyph.tsx";

function elapsed(from: number, to: number): string {
  const s = Math.max(0, Math.floor((to - from) / 1000));
  const hh = String(Math.floor(s / 3600)).padStart(2, "0");
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

function chips(state: GameState, ownerId: string): string[] {
  const fills: string[] = [];
  state.lots.forEach((lot, spaceId) => {
    if (!lot || lot.ownerId !== ownerId || fills.length >= 5) return;
    const space = SPACES[spaceId];
    if (!space) return;
    fills.push(space.color ? COLOR_HEX[space.color] : "#1a1a14");
  });
  while (fills.length < 5) fills.push("transparent");
  return fills;
}

export function PlayConsole({
  state,
  selfId,
  acting,
  shaking,
  slot,
  canBuy,
  canAuction,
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
  onBuy,
  onAuction,
  onBuild,
  onMortgage,
  onTrade,
  spaceId,
}: {
  state: GameState;
  selfId: string;
  acting: string;
  shaking: boolean;
  slot: "head" | "tail";
  canBuy: boolean;
  canAuction: boolean;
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
  onBuy: () => void;
  onAuction: () => void;
  onBuild: () => void;
  onMortgage: () => void;
  onTrade: () => void;
  spaceId: number | null;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const turn = state.players[state.currentPlayerIndex];
  const mine = turn?.id === acting;
  const line = state.log[state.log.length - 1]?.text ?? "The table is open.";
  const space = spaceId != null ? SPACES[spaceId] : undefined;

  if (slot === "head") {
    return (
      <div className="mb-2 space-y-2 lg:hidden">
        <div className="pod-arch-header flex items-center justify-between rounded-lg px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="h-2.5 w-2.5 shrink-0 rounded-full bg-cyan-300" />
            <span className="truncate text-xs font-black tracking-wide text-white uppercase">Turn: {turn?.name ?? "—"}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className="sunken-recess rounded px-2 py-0.5 font-mono text-[11px] font-bold text-cyan-200">{elapsed(state.startedAt, now)}</span>
            <button type="button" className="slate-btn min-h-11 rounded px-3 text-[10px] font-black uppercase" onClick={onMenu}>
              Menu
            </button>
          </div>
        </div>

        <div className={`grid gap-1.5 ${state.players.length > 3 ? "grid-cols-2" : "grid-cols-3"}`}>
          {state.players.map((p) => {
            const active = p.id === turn?.id && !p.bankrupt;
            return (
              <article key={p.id} className={`player-pod rounded-lg p-1.5 ${active ? "player-pod-active" : "opacity-90"} ${p.bankrupt ? "opacity-40" : ""}`}>
                <div className="flex items-center justify-between gap-1">
                  <span className="sunken-recess flex h-7 w-7 items-center justify-center rounded-md">
                    <TokenGlyph token={p.token} className="h-4 w-4" />
                  </span>
                  <span className="text-[9px] font-black text-cyan-200 uppercase">{p.id === selfId ? "You" : p.isBot ? "AI" : "P"}</span>
                </div>
                <p className="mt-1 truncate text-[11px] font-black text-white">{p.name}</p>
                <p className="cash-read font-mono text-xs">{p.bankrupt ? "Out" : money(p.cash)}</p>
                <div className="mt-1 flex gap-0.5 border-t border-white/20 pt-1">
                  {chips(state, p.id).map((fill, i) => (
                    <span key={i} className="h-2 w-2 rounded-[1px] border border-white/20" style={{ background: fill }} />
                  ))}
                </div>
              </article>
            );
          })}
        </div>

        <div className="sunken-recess flex items-center justify-between gap-2 rounded-lg px-3 py-2">
          <div className="min-w-0">
            <p className="text-[10px] font-extrabold tracking-wider text-cyan-200 uppercase">Current action</p>
            <p className="truncate text-xs font-extrabold text-white">{line}</p>
          </div>
          {state.lastDice ? (
            <DicePair values={state.lastDice} total={state.lastDiceTotal} shaking={shaking} compact />
          ) : (
            <span className="text-[10px] font-bold text-slate-300 uppercase">No roll</span>
          )}
        </div>
      </div>
    );
  }

  const forSale = state.phase === "awaiting_buy" && mine && space;
  const recent = state.log.slice(-3).reverse();

  return (
    <div className="mt-2 space-y-2 lg:hidden">
      {forSale && (
        <section className="pod-panel rounded-xl p-2.5">
          <div className="pod-arch-header mb-2 flex items-center justify-between rounded-lg px-3 py-1">
            <span className="text-xs font-black tracking-widest text-cyan-100 uppercase">For sale</span>
            <span className="sunken-recess rounded px-2 py-0.5 font-mono text-xs font-black text-[#b6f27a]">{money(space.price ?? 0)}</span>
          </div>
          <Deed state={state} spaceId={space.id} dense />
          <div className="mt-2 grid grid-cols-2 gap-2">
            <button type="button" className="aqua-btn min-h-11 rounded-lg text-xs font-black uppercase" disabled={!canBuy} onClick={onBuy}>
              Buy {money(space.price ?? 0)}
            </button>
            <button type="button" className="slate-btn min-h-11 rounded-lg text-xs font-black text-cyan-100 uppercase" disabled={!canAuction} onClick={onAuction}>
              Auction
            </button>
          </div>
        </section>
      )}

      {(canRoll || canEnd) && mine && (
        <div className="grid grid-cols-2 gap-2">
          {canRoll && (
            <button type="button" className="aqua-btn min-h-11 rounded-lg text-sm font-black uppercase" onClick={onRoll}>
              Roll
            </button>
          )}
          {canEnd && (
            <button type="button" className="slate-btn min-h-11 rounded-lg text-sm font-black uppercase" onClick={onEnd}>
              Done
            </button>
          )}
        </div>
      )}

      <section className="sunken-recess rounded-xl p-2">
        <div className="mb-1.5 flex items-center justify-between px-0.5">
          <span className="text-[10px] font-black tracking-wider text-slate-200 uppercase">Property console</span>
          <span className="text-[9px] font-bold text-cyan-300 uppercase">
            {state.housesBank} houses · {state.hotelsBank} hotels
          </span>
        </div>
        <div className="grid grid-cols-4 gap-1.5">
          <button type="button" className="slate-btn min-h-11 rounded-md text-[10px] font-black uppercase" disabled={!canBuild} onClick={onBuild}>
            Build
          </button>
          <button type="button" className="slate-btn min-h-11 rounded-md text-[10px] font-black uppercase" disabled={!canMortgage} onClick={onMortgage}>
            Mortgage
          </button>
          <button type="button" className="slate-btn min-h-11 rounded-md text-[10px] font-black uppercase" disabled={!canTrade} onClick={onTrade}>
            Trade
          </button>
          <button type="button" className="slate-btn min-h-11 rounded-md text-[10px] font-black uppercase" onClick={onToggleLog}>
            History
          </button>
        </div>
        <div className="sunken-recess mt-2 space-y-0.5 rounded-md p-1.5 font-mono text-[10px]">
          {(showLog ? [...state.log].reverse() : recent).map((row) => (
            <p key={row.id} className="flex gap-1.5 text-slate-200">
              <span className="shrink-0 text-cyan-300">{elapsed(state.startedAt, row.at)}</span>
              <span className="truncate">{row.text}</span>
            </p>
          ))}
          {state.log.length === 0 && <p className="text-slate-400">No moves yet.</p>}
        </div>
      </section>
    </div>
  );
}
