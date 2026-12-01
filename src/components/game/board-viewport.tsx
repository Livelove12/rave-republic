import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { SPACES } from "@/lib/game/board.ts";

/** Native two-axis scrolling keeps browser pinch zoom and page scrolling intact.
 * Gestures inspect the board only; they never dispatch a gameplay action. */
export function BoardViewport({ children, selected, focusSpace, onSelect }: {
  children: ReactNode;
  selected: number | null;
  focusSpace: number;
  onSelect: (id: number) => void;
}) {
  const [enlarged, setEnlarged] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches,
  );
  const viewport = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ x: number; y: number; moved: boolean } | null>(null);
  const id = useId();
  const focus = useRef(focusSpace);
  focus.current = selected ?? focusSpace;

  useEffect(() => {
    const view = viewport.current;
    if (!view) return;
    if (!enlarged) {
      view.scrollTo(0, 0);
      return;
    }
    const tile = view.querySelector<HTMLElement>(`[data-space-id="${focus.current}"]`);
    if (!tile) return;
    const tileRect = tile.getBoundingClientRect();
    const viewRect = view.getBoundingClientRect();
    view.scrollTo({
      left: view.scrollLeft + tileRect.left - viewRect.left - (view.clientWidth - tileRect.width) / 2,
      top: view.scrollTop + tileRect.top - viewRect.top - (view.clientHeight - tileRect.height) / 2,
      behavior: "smooth",
    });
  }, [enlarged, focusSpace, selected]);

  return (
    <>
      <div className="classic-board-tools" aria-label="Board navigation">
        <button type="button" className="classic-btn" aria-pressed={enlarged} aria-controls={id} onClick={() => setEnlarged((v) => !v)}>
          {enlarged ? "Fit board" : "Enlarge board"}
        </button>
        <label>
          <span className="sr-only">Inspect a board space</span>
          <select value={selected ?? ""} onChange={(e) => onSelect(Number(e.target.value))}>
            <option value="" disabled>Inspect a space…</option>
            {SPACES.map((space) => <option key={space.id} value={space.id}>{space.name}</option>)}
          </select>
        </label>
        <p id={`${id}-hint`}>{enlarged ? "Drag to explore · tap a space for details" : "Enlarge for easier taps, or choose a space"}</p>
      </div>
      <div
        id={id}
        ref={viewport}
        className={`classic-board-viewport${enlarged ? " is-enlarged" : ""}`}
        role="region"
        aria-label="Game board"
        aria-describedby={`${id}-hint`}
        tabIndex={0}
        onPointerDownCapture={(e) => { gesture.current = e.pointerType === "touch" ? { x: e.clientX, y: e.clientY, moved: false } : null; }}
        onPointerMoveCapture={(e) => {
          const start = gesture.current;
          if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) start.moved = true;
        }}
        onPointerCancelCapture={() => { if (gesture.current) gesture.current.moved = true; }}
        onClickCapture={(e) => {
          // A drag/cancel must never open a deed on its trailing click.
          if (e.detail !== 0 && gesture.current?.moved) {
            e.preventDefault();
            e.stopPropagation();
          }
          gesture.current = null;
        }}
      >
        <div className="classic-board-shell">{children}</div>
      </div>
    </>
  );
}
