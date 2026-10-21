import type { ReactNode } from "react";
import { COLOR_HEX, SPACES, cellGrid, groupIds, shortName, spaceEdge } from "@/lib/game/board.ts";
import type { GameState, Player } from "@/lib/game/types.ts";
import { TokenGlyph, TOKEN_COLOR } from "./token-glyph.tsx";

function housesOn(count: number) {
  if (count <= 0) return null;
  if (count >= 5) {
    return <span className="absolute top-0.5 right-0.5 h-2 w-3 rounded-[1px] bg-red-700" title="Hotel" />;
  }
  return (
    <span className="absolute top-0.5 right-0.5 flex gap-px">
      {Array.from({ length: count }).map((_, i) => (
        <span key={i} className="h-1.5 w-1.5 rounded-[1px] bg-emerald-700" />
      ))}
    </span>
  );
}

function CellIcon({ kind }: { kind: string }) {
  if (kind === "chance") {
    return (
      <span className="mx-auto mt-0.5 flex h-5 w-5 items-center justify-center rounded-full bg-orange-500 text-[11px] font-bold text-white">
        ?
      </span>
    );
  }
  if (kind === "chest") {
    return (
      <svg viewBox="0 0 24 24" className="mx-auto mt-0.5 h-5 w-5 text-sky-800">
        <rect x="4" y="8" width="16" height="10" rx="1.5" fill="currentColor" />
        <path d="M4 10h16M12 10v8" stroke="#dbeafe" strokeWidth="1.4" />
      </svg>
    );
  }
  if (kind === "railroad") {
    return (
      <svg viewBox="0 0 24 24" className="mx-auto h-5 w-5 text-zinc-800">
        <rect x="6" y="5" width="12" height="10" rx="2" fill="currentColor" />
        <circle cx="8" cy="18" r="2" fill="currentColor" />
        <circle cx="16" cy="18" r="2" fill="currentColor" />
      </svg>
    );
  }
  if (kind === "utility") {
    return (
      <svg viewBox="0 0 24 24" className="mx-auto h-5 w-5 text-amber-500">
        <path d="M13 2 4 14h7l-1 8 10-14h-7l1-6Z" fill="currentColor" />
      </svg>
    );
  }
  if (kind === "tax") {
    return <span className="mx-auto text-[10px] font-bold tracking-wide text-zinc-700">TAX</span>;
  }
  return null;
}

function Piece({ player, live }: { player: Player; live: boolean }) {
  return (
    <span
      title={player.name}
      className={`board-token flex items-center justify-center rounded-full bg-zinc-900/90 ${live ? "token-hop" : ""}`}
      style={{ boxShadow: `0 0 0 2px ${TOKEN_COLOR[player.token]}` }}
    >
      <TokenGlyph token={player.token} className="h-4 w-4 sm:h-5 sm:w-5" />
    </span>
  );
}

export function Board({
  state,
  displayed,
  selected,
  onSelect,
  center,
}: {
  state: GameState;
  displayed: Record<string, number>;
  selected: number | null;
  onSelect: (id: number) => void;
  center?: ReactNode;
}) {
  const turn = state.players[state.currentPlayerIndex];
  const occupants: Record<number, Player[]> = {};
  for (const p of state.players) {
    if (p.bankrupt) continue;
    const pos = displayed[p.id] ?? p.position;
    (occupants[pos] ??= []).push(p);
  }

  return (
    <div className="board-grid relative mx-auto">
      {SPACES.map((space) => {
        const grid = cellGrid(space.id);
        const edge = spaceEdge(space.id);
        const lot = state.lots[space.id];
        const isCorner = space.id % 10 === 0;
        const selectedHere = selected === space.id;
        const here = occupants[space.id] ?? [];
        const jailed = space.kind === "jail" ? here.filter((p) => p.inJail) : [];
        const visiting = here.filter((p) => !(space.kind === "jail" && p.inJail));
        const turnHere = Boolean(turn && !turn.bankrupt && !turn.inJail && (displayed[turn.id] ?? turn.position) === space.id);
        return (
          <button
            key={space.id}
            type="button"
            className={`cell ${lot?.mortgaged ? "mortgaged" : ""} ${selectedHere ? "ring-2 ring-gold ring-inset" : ""} ${turnHere ? "cell-turn" : ""}`}
            style={{ gridColumn: grid.column, gridRow: grid.row }}
            data-edge={isCorner ? "bottom" : edge}
            onClick={() => onSelect(space.id)}
            aria-label={space.name}
          >
            <div className="cell-inner">
              {space.color && (
                <span className="strip relative" style={{ background: COLOR_HEX[space.color] }}>
                  {lot?.ownerId && (
                    <span className="absolute bottom-0.5 left-0.5 flex gap-px">
                      {groupIds(space.color).map((id) => (
                        <span
                          key={id}
                          className={`h-1 w-1 rounded-full ${state.lots[id]?.ownerId === lot.ownerId ? "bg-zinc-900" : "bg-white/50"}`}
                        />
                      ))}
                    </span>
                  )}
                  {housesOn(lot?.houses ?? 0)}
                </span>
              )}
              <div className="cell-copy">
              {space.kind !== "go" && space.kind !== "jail" && space.kind !== "free_parking" && space.kind !== "go_to_jail" && (
                <span className="font-display text-[7px] leading-tight font-semibold tracking-wide text-zinc-800 uppercase sm:text-[8px]">
                  {shortName(space.name)}
                </span>
              )}
              {space.kind === "free_parking" && (
                <span className="font-display text-[8px] leading-tight font-bold tracking-wide text-zinc-900 uppercase">
                  Free
                  <br />
                  Parking
                </span>
              )}
              {space.kind === "go_to_jail" && (
                <span className="font-display text-[8px] leading-tight font-bold tracking-wide text-red-800 uppercase">
                  Go to
                  <br />
                  jail
                </span>
              )}
              {space.kind === "go" && (
                <>
                  <span className="text-[7px] leading-tight text-zinc-800">Collect $200 as you pass</span>
                  <span className="font-display text-sm leading-none font-bold text-red-700 sm:text-lg">GO</span>
                </>
              )}
              {space.kind === "jail" && (
                <span className="grid h-full w-full grid-cols-[1fr_2fr] grid-rows-[2fr_1fr]">
                  <span className="flex items-center justify-center text-[7px] font-bold tracking-wide text-zinc-800 uppercase [writing-mode:vertical-rl]">
                    Visit
                  </span>
                  <span className="flex items-center justify-center bg-orange-400 text-[10px] font-bold text-zinc-900">JAIL</span>
                  <span className="col-start-2 flex items-center justify-center text-[7px] font-bold tracking-wide text-zinc-800 uppercase">
                    Visit
                  </span>
                </span>
              )}
              {space.kind !== "go" && space.kind !== "jail" && <CellIcon kind={space.kind === "utility" ? "utility" : space.kind} />}
              </div>
              {space.price != null && space.kind !== "tax" && <span className="tile-price">${space.price}</span>}
              {space.kind === "tax" && <span className="tile-price">Pay ${space.tax ?? 0}</span>}
            </div>
            {visiting.length > 0 && (
              <span className="pointer-events-none absolute bottom-0.5 left-0.5 z-10 flex flex-wrap">
                {visiting.map((p) => (
                  <Piece key={`${p.id}-${space.id}`} player={p} live={p.id === turn?.id} />
                ))}
              </span>
            )}
            {jailed.length > 0 && (
              <span className="pointer-events-none absolute top-[18%] right-[8%] z-20 flex flex-col">
                {jailed.map((p) => (
                  <Piece key={p.id} player={p} live={p.id === turn?.id} />
                ))}
              </span>
            )}
          </button>
        );
      })}
      <div
        className="relative flex flex-col items-center justify-center overflow-hidden"
        style={{ gridColumn: "2 / 11", gridRow: "2 / 11", background: "transparent" }}
      >
        {!center && (
          <>
            <div className="pointer-events-none absolute top-[18%] left-[14%] flex h-[22%] w-[34%] rotate-45 flex-col items-center justify-center rounded-md border-2 border-black bg-[#ff9a3c] text-[10px] font-bold text-white shadow-md sm:text-xs">
              Chance
              <span className="text-lg leading-none">?</span>
            </div>
            <div className="pointer-events-none absolute right-[12%] bottom-[16%] flex h-[22%] w-[36%] -rotate-45 flex-col items-center justify-center rounded-md border-2 border-black bg-[#4987ff] text-[10px] font-bold text-white shadow-md sm:text-xs">
              Community
              <span className="text-lg leading-none">Chest</span>
            </div>
            <div className="relative z-10 -rotate-[32deg] border-4 border-[#8b1e22] bg-white/60 px-3 py-1 text-center sm:px-5">
              <p className="font-display text-2xl leading-none font-extrabold tracking-[0.18em] text-[#8b1e22] uppercase sm:text-5xl">Rave</p>
            </div>
            {state.houseRules.freeParkingJackpot && state.pot > 0 && (
              <p className="relative z-10 mt-2 font-mono text-[10px] text-zinc-900 tabular-nums">Pot ${state.pot.toLocaleString()}</p>
            )}
          </>
        )}
        {center && <div className="relative z-10 h-full w-full overflow-hidden p-2">{center}</div>}
      </div>
    </div>
  );
}
