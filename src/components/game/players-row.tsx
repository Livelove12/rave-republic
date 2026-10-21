import { COLOR_HEX, SPACES } from "@/lib/game/board.ts";
import type { GameState } from "@/lib/game/types.ts";
import { money } from "@/lib/utils.ts";
import { DicePair } from "./dice.tsx";
import { TokenGlyph } from "./token-glyph.tsx";

const MOSAIC: number[][] = [
  [1, 3],
  [6, 8, 9],
  [11, 13, 14],
  [16, 18, 19],
  [21, 23, 24],
  [26, 27, 29],
  [31, 32, 34],
  [37, 39],
  [5, 15, 25, 35],
  [12, 28],
];

function Mosaic({ state, ownerId }: { state: GameState; ownerId: string }) {
  const left = MOSAIC.filter((_, i) => i % 2 === 0);
  const right = MOSAIC.filter((_, i) => i % 2 === 1);
  return (
    <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-1">
      {[left, right].map((col, ci) => (
        <div key={ci} className="flex flex-col gap-1">
          {col.map((ids) => (
            <div key={ids.join("-")} className="flex gap-0.5">
              {ids.map((id) => {
                const space = SPACES[id]!;
                const lot = state.lots[id];
                const owned = lot?.ownerId === ownerId;
                const fill = space.color ? COLOR_HEX[space.color] : "#1a1a14";
                return (
                  <span
                    key={id}
                    title={space.name}
                    className={`h-2.5 w-3 rounded-[1px] border border-ink/30 ${owned && lot?.mortgaged ? "mortgaged" : ""}`}
                    style={{ background: owned ? fill : "transparent" }}
                  />
                );
              })}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

export function PlayersRow({
  state,
  selfId,
  controlId,
  shaking,
  canRoll,
  canEnd,
  jailPay,
  jailCard,
  onRoll,
  onEnd,
  onJailPay,
  onJailCard,
}: {
  state: GameState;
  selfId: string;
  controlId: string;
  shaking: boolean;
  canRoll: boolean;
  canEnd: boolean;
  jailPay: boolean;
  jailCard: boolean;
  onRoll: () => void;
  onEnd: () => void;
  onJailPay: () => void;
  onJailCard: () => void;
}) {
  return (
    <div className="flex min-h-0 flex-col gap-1.5 overflow-y-auto px-2 pt-2">
      {state.players.map((p) => {
        const active = state.players[state.currentPlayerIndex]?.id === p.id && !p.bankrupt;
        const mine = p.id === selfId;
        return (
          <article
            key={p.id}
            className={`rounded-md px-2 py-1.5 ${p.bankrupt ? "opacity-50" : ""} ${active ? "player-pod player-pod-active" : "player-pod"}`}
          >
            <div className="flex items-center gap-2">
              <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full ${active ? "gold-ring" : "gold-ring-wait"}`}>
                <TokenGlyph token={p.token} className="h-6 w-6" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="font-display truncate text-sm tracking-wide uppercase">
                  {p.name}
                  {mine && <span className="ml-1 text-[10px] text-gold">You</span>}
                  {p.bankrupt && <span className="ml-1 text-[10px] text-danger">Bankrupt</span>}
                  {p.inJail && !p.bankrupt && <span className="ml-1 text-[10px] text-jail">Jail</span>}
                </p>
                <p className="cash-read font-mono text-xl leading-none">{money(p.cash)}</p>
              </div>
              {active && state.lastDice && state.phase !== "awaiting_roll" && (
                <DicePair values={state.lastDice} total={state.lastDiceTotal} shaking={shaking} compact />
              )}
              {active && state.phase === "awaiting_roll" && (
                <span className="font-mono text-[10px] tracking-wide text-muted uppercase">To roll</span>
              )}
            </div>
            {!p.bankrupt && <Mosaic state={state} ownerId={p.id} />}
            {active && p.id === controlId && (canRoll || canEnd || jailPay || jailCard) && (
              <div className="mt-2 flex gap-1.5">
                {canRoll && (
                  <button type="button" className="machine-btn min-h-11 flex-1 rounded-md text-xs" onClick={onRoll}>
                    Roll
                  </button>
                )}
                {jailPay && (
                  <button type="button" className="buy-btn min-h-11 flex-1 rounded-md text-xs" onClick={onJailPay}>
                    Pay $50
                  </button>
                )}
                {jailCard && (
                  <button type="button" className="machine-btn min-h-11 flex-1 rounded-md text-xs" onClick={onJailCard}>
                    Use card
                  </button>
                )}
                {canEnd && (
                  <button type="button" className="bar-end min-h-11 flex-1 rounded-md text-xs" onClick={onEnd}>
                    Done
                  </button>
                )}
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
}
