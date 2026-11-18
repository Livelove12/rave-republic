import { useEffect, useRef, useState, type CSSProperties } from "react";
import type { GameState } from "@/lib/game/types.ts";
import { money } from "@/lib/utils.ts";
import { playSound } from "@/lib/game/sound.ts";

interface Flight {
  id: number;
  amount: number;
  name: string;
  x: number;
  y: number;
  dx: number;
  dy: number;
}

/** Observes settled cash only. No actions, delays or optimistic balance changes. */
export function BankFlight({ state }: { state: GameState }) {
  const previous = useRef(state);
  const serial = useRef(0);
  const [flight, setFlight] = useState<Flight | null>(null);

  useEffect(() => {
    const before = previous.current;
    previous.current = state;
    if (before === state || before.startedAt !== state.startedAt || state.phase === "game_over") return;
    // Reconnects can combine unrelated transfers; only animate consecutive snapshots.
    if (state.revision !== (before.revision ?? 0) + 1) return;
    if (before.players.length !== state.players.length) return;
    const changes = state.players.map((player) => {
      const old = before.players.find((p) => p.id === player.id);
      return { player, old, delta: player.cash - (old?.cash ?? player.cash) };
    });
    if (changes.some(({ player, old }) => !old || player.bankrupt !== old.bankrupt)) return;
    const changed = changes.filter(({ delta }) => delta !== 0);
    // Player-to-player payments have two or more changed balances.
    if (changed.length !== 1 || changed[0]!.delta >= 0) return;
    const { player, delta } = changed[0]!;
    const visible = (element: Element) => {
      const r = element.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
    };
    const source = [...document.querySelectorAll("[data-cash-player]")].find((el) => el.getAttribute("data-cash-player") === player.id && visible(el));
    const banks = [...document.querySelectorAll("[data-cash-bank]")];
    const sized = (element: Element) => { const r = element.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const bank = banks.find(visible) ?? banks.find(sized);
    const board = document.querySelector(".classic-board-center");
    if (!bank || !(source ?? board)) return;
    const from = (source ?? board)!.getBoundingClientRect();
    const to = bank.getBoundingClientRect();
    const clampX = (x: number) => Math.max(44, Math.min(innerWidth - 44, x));
    const clampY = (y: number) => Math.max(24, Math.min(innerHeight - 24, y));
    const x = clampX(from.left + from.width / 2);
    const y = clampY(from.top + Math.min(from.height / 2, 38));
    setFlight({ id: ++serial.current, amount: -delta, name: player.name, x, y,
      dx: clampX(to.left + to.width / 2) - x, dy: clampY(to.top + to.height / 2) - y });
    playSound("cash");
  }, [state]);

  useEffect(() => {
    if (!flight) return;
    const timer = window.setTimeout(() => setFlight(null), 2200);
    return () => window.clearTimeout(timer);
  }, [flight]);

  if (!flight) return null;
  return (
    <div key={flight.id} className="classic-bank-flight" role="status" aria-label={`${flight.name} paid ${money(flight.amount)} to the Bank`}
      style={{ left: flight.x, top: flight.y, "--cash-dx": `${flight.dx}px`, "--cash-dy": `${flight.dy}px` } as CSSProperties}>
      <span className="classic-bank-flight-label" aria-hidden="true">{money(flight.amount)} → Bank</span>
      {[0, 1, 2, 3, 4].map((i) => <span key={i} className="classic-banknote" aria-hidden="true" style={{ animationDelay: `${i * 110}ms` }}><b>$</b><small>RAVE REPUBLIC</small></span>)}
    </div>
  );
}
