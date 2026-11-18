import type { GameState } from "@/lib/game/types.ts";
import { matchNotice } from "@/lib/game/match-insights.ts";
import { useEffect, useRef, useState } from "react";

function clock(from: number, to: number): string {
  const s = Math.max(0, Math.floor((to - from) / 1000));
  const hh = String(Math.floor(s / 3600)).padStart(2, "0");
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function History({ state, selfId }: { state: GameState; selfId?: string }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = 0;
  }, [state.log.length]);

  function nudge(dir: -1 | 1) {
    const el = scroller.current;
    if (el) el.scrollBy({ top: dir * 72, behavior: "smooth" });
  }

  return (
    <section className="classic-history">
      <header className="classic-history-head">
        <h2>History</h2>
        <span className="classic-history-clock">{clock(state.startedAt, now)}</span>
      </header>
      <div className="classic-history-body">
        <div ref={scroller} className="classic-history-scroll">
          {selfId && matchNotice(state, selfId) ? <p className="classic-history-row" role="status">{matchNotice(state, selfId)}</p> : null}
          {[...state.log].reverse().map((row) => (
            <p key={row.id} className="classic-history-row">
              <span className="classic-history-time">{clock(state.startedAt, row.at)}</span>
              <span>{row.text}</span>
            </p>
          ))}
          {state.log.length === 0 ? <p className="classic-history-empty">Welcome to Rave Republic</p> : null}
        </div>
        <div className="classic-history-arrows">
          <button type="button" aria-label="Scroll history up" onClick={() => nudge(-1)}>
            <span className="classic-triangle classic-triangle--up" />
          </button>
          <button type="button" aria-label="Scroll history down" onClick={() => nudge(1)}>
            <span className="classic-triangle classic-triangle--down" />
          </button>
        </div>
      </div>
    </section>
  );
}
