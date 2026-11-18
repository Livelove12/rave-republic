import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Die } from "./dice.tsx";

/** Oversized dice tossed onto the board centre, then cleared.
 * Purely decorative: turns never wait on it and reduced motion skips the tumble. */
export function BoardDice({ values, rollId }: { values: [number, number] | null; rollId: string | number }) {
  const key = values ? `${rollId}:${values.join("-")}` : "";
  const seen = useRef(key);
  const [showing, setShowing] = useState(false);

  useEffect(() => {
    if (!key || key === seen.current) return;
    seen.current = key;
    setShowing(true);
    const timer = window.setTimeout(() => setShowing(false), 1900);
    return () => window.clearTimeout(timer);
  }, [key]);

  if (!showing || !values) return null;
  return (
    <div key={key} className="classic-board-dice" aria-hidden="true">
      <span className="classic-board-die" style={{ "--tilt": "-13deg" } as CSSProperties}>
        <Die value={values[0]} />
      </span>
      <span className="classic-board-die" style={{ "--tilt": "10deg" } as CSSProperties}>
        <Die value={values[1]} />
      </span>
    </div>
  );
}
