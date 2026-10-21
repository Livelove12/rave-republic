import type { GameState } from "@/lib/game/types.ts";
import { useEffect, useRef, useState } from "react";

function clock(from: number, to: number): string {
  const s = Math.max(0, Math.floor((to - from) / 1000));
  const hh = String(Math.floor(s / 3600)).padStart(2, "0");
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function History({ state }: { state: GameState }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state.log.length]);

  return (
    <section className="flex min-h-36 flex-1 flex-col overflow-hidden px-2 pb-2">
      <div className="mb-1 flex items-center justify-between">
        <h2 className="font-display text-xs tracking-[0.28em] text-[#d7f6ff] uppercase">History</h2>
        <span className="font-mono text-xs text-[#b6f27a] tabular-nums">{clock(state.startedAt, now)}</span>
      </div>
      <div ref={scroller} className="history-well min-h-0 flex-1 space-y-1 overflow-y-auto rounded-sm px-2 py-1.5">
        {[...state.log].reverse().map((row) => (
          <p key={row.id} className="log-row border-b border-white/10 pb-1 text-[11px] leading-snug">
            <span className="mr-1.5 font-mono text-[10px] text-[#9fd7ea] tabular-nums">{clock(state.startedAt, row.at)}</span>
            {row.text}
          </p>
        ))}
        {state.log.length === 0 && <p className="text-xs text-muted">The ledger is empty.</p>}
      </div>
    </section>
  );
}
