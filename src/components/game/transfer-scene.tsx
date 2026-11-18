import { useEffect, useRef, useState } from "react";
import { playSound } from "@/lib/game/sound.ts";
import type { GameState } from "@/lib/game/types.ts";
import { money } from "@/lib/utils.ts";
import { TokenGlyph } from "./token-glyph.tsx";

interface RentEvent {
  key: string;
  at: number;
  amount: number;
  fromId: string;
  toId: string;
  fromName: string;
  toName: string;
}

function rentEvents(state: GameState): RentEvent[] {
  const history = state.propertyHistory;
  if (!history) return [];
  const out: RentEvent[] = [];
  for (const [spaceId, slot] of Object.entries(history.spaces)) {
    for (const entry of slot.activity) {
      if (entry.kind !== "rent") continue;
      out.push({
        key: `${spaceId}:${entry.id}:${entry.at}`,
        at: entry.at,
        amount: entry.amount,
        fromId: entry.fromId,
        toId: entry.toId,
        fromName: entry.fromName,
        toName: entry.toName,
      });
    }
  }
  return out.sort((a, b) => a.at - b.at);
}

/** A short, non-blocking rent scene: payer token, banknotes in flight, payee token.
 * The board never waits on it; players and bots keep their turn. */
export function TransferScene({ state }: { state: GameState }) {
  const seen = useRef<Set<string> | null>(null);
  const [queue, setQueue] = useState<RentEvent[]>([]);
  const [current, setCurrent] = useState<RentEvent | null>(null);

  if (seen.current === null) {
    seen.current = new Set(rentEvents(state).map((event) => event.key));
  }

  useEffect(() => {
    if (!state.propertyHistory) return;
    const fresh: RentEvent[] = [];
    for (const event of rentEvents(state)) {
      if (seen.current!.has(event.key)) continue;
      seen.current!.add(event.key);
      fresh.push(event);
    }
    if (fresh.length) setQueue((rest) => [...rest, ...fresh]);
  }, [state.seq, state.propertyHistory]);

  useEffect(() => {
    if (current || queue.length === 0) return;
    const [next, ...rest] = queue;
    setQueue(rest);
    setCurrent(next!);
    playSound("cash");
  }, [queue, current]);

  useEffect(() => {
    if (!current) return;
    const timer = window.setTimeout(() => setCurrent(null), 3400);
    return () => window.clearTimeout(timer);
  }, [current]);

  if (!current) return null;
  const payer = state.players.find((player) => player.id === current.fromId);
  const payee = state.players.find((player) => player.id === current.toId);
  if (!payer || !payee) return null;

  return (
    <div className="classic-transfer-scene" aria-live="polite">
      <article className="classic-transfer-card" aria-label="Rent paid">
        <p className="classic-transfer-kicker">Pay rent</p>
        <p className="classic-transfer-amount">{money(current.amount)}</p>
        <div className="classic-transfer-row">
          <span className="classic-transfer-token">
            <span className="classic-token-plate">
              <TokenGlyph token={payer.token} className="classic-token-plate-glyph" />
            </span>
            <small>{current.fromName}</small>
          </span>
          <span className="classic-transfer-arrow" aria-hidden="true" />
          <span className="classic-transfer-token">
            <span className="classic-token-plate">
              <TokenGlyph token={payee.token} className="classic-token-plate-glyph" />
            </span>
            <small>{current.toName}</small>
          </span>
        </div>
        <div className="classic-transfer-notes" aria-hidden="true">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <span key={i} style={{ animationDelay: `${i * 110}ms` }} />
          ))}
        </div>
        <button type="button" className="classic-btn classic-btn--tiny" onClick={() => setCurrent(null)}>
          OK
        </button>
      </article>
    </div>
  );
}
