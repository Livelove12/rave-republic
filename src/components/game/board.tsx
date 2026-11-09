import type { ReactNode } from "react";
import { COLOR_HEX, SPACES, cellGrid, spaceEdge } from "@/lib/game/board.ts";
import type { GameState, Player, Space } from "@/lib/game/types.ts";
import { RaveBaron } from "./classic/mascot.tsx";
import { GoArrowIcon, JailBarsIcon, SpaceIcon } from "./classic/icons.tsx";
import { TokenGlyph, TOKEN_COLOR } from "./token-glyph.tsx";

function Houses({ count }: { count: number }) {
  if (count <= 0) return null;
  if (count >= 5) {
    return (
      <span className="classic-houses" title="Hotel">
        <span className="classic-hotel" />
      </span>
    );
  }
  return (
    <span className="classic-houses" title={`${count} house${count === 1 ? "" : "s"}`}>
      {Array.from({ length: count }).map((_, i) => (
        <span key={i} className="classic-house" />
      ))}
    </span>
  );
}

function Piece({ player, live }: { player: Player; live: boolean }) {
  return (
    <span
      title={player.name}
      className={`classic-piece ${live ? "classic-piece-live" : ""}`}
      style={{ boxShadow: `0 0 0 1.5px ${TOKEN_COLOR[player.token]}, 0 2px 3px rgba(0,0,0,.45)` }}
    >
      <TokenGlyph token={player.token} className="classic-piece-glyph" />
    </span>
  );
}

function Corner({ space }: { space: Space }) {
  if (space.kind === "go") {
    return (
      <span className="corner corner-go">
        <span className="corner-go-copy">
          Collect $200 salary
          <br />
          as you pass
        </span>
        <span className="corner-go-word">GO</span>
        <GoArrowIcon className="corner-go-arrow" />
      </span>
    );
  }
  if (space.kind === "jail") {
    return (
      <span className="corner corner-jail">
        <span className="corner-jail-side">Just Visiting</span>
        <span className="corner-jail-middle">
          <span className="corner-jail-sign">In Jail</span>
          <JailBarsIcon className="corner-jail-art" />
        </span>
        <span className="corner-jail-bottom">Just Visiting</span>
      </span>
    );
  }
  if (space.kind === "free_parking") {
    return (
      <span className="corner corner-free">
        <span className="corner-free-art">
          <SpaceIcon space={space} className="corner-free-car" />
        </span>
        <span className="corner-free-word">Free Parking</span>
      </span>
    );
  }
  return (
    <span className="corner corner-gojail">
      <span className="corner-gojail-word">Go To Jail</span>
      <GoArrowIcon className="corner-gojail-arrow" />
    </span>
  );
}

function TileFace({ space, isCorner }: { space: Space; isCorner: boolean }) {
  if (isCorner) return <Corner space={space} />;
  const icon =
    space.kind !== "property" ? <SpaceIcon space={space} className="classic-tile-icon" /> : null;
  return (
    <>
      <span className="classic-tile-name">{space.name.replace(" Railroad", " RR")}</span>
      {icon}
      {space.kind === "tax" ? (
        <span className="classic-tile-price">Pay ${space.tax ?? 0}</span>
      ) : space.price != null ? (
        <span className="classic-tile-price">${space.price}</span>
      ) : (
        <span className="classic-tile-price" />
      )}
    </>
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
    <div className="classic-board">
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
            data-space-id={space.id}
            type="button"
            className={[
              "classic-cell",
              `classic-cell--${edge}`,
              isCorner ? "classic-cell--corner" : "",
              lot?.mortgaged ? "classic-cell--mortgaged" : "",
              selectedHere ? "classic-cell--selected" : "",
              turnHere ? "classic-cell--turn" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            style={{ gridColumn: grid.column, gridRow: grid.row }}
            onClick={() => onSelect(space.id)}
            aria-label={space.name}
            aria-pressed={selectedHere}
          >
            <span className="classic-cell-inner">
              {space.color && (
                <span className="classic-color-strip" style={{ background: COLOR_HEX[space.color] }}>
                  {lot?.ownerId ? (
                    <span
                      className="classic-owner-pin"
                      style={{ background: TOKEN_COLOR[state.players.find((p) => p.id === lot.ownerId)?.token ?? "shoe"] }}
                    />
                  ) : null}
                  <Houses count={lot?.houses ?? 0} />
                </span>
              )}
              <span className={`classic-cell-face ${space.color ? "classic-cell-face--lot" : ""}`}>
                <TileFace space={space} isCorner={isCorner} />
              </span>
            </span>
            {visiting.length > 0 && (
              <span className="classic-pieces">
                {visiting.map((p) => (
                  <Piece key={`${p.id}-${space.id}`} player={p} live={p.id === turn?.id} />
                ))}
              </span>
            )}
            {jailed.length > 0 && (
              <span className="classic-pieces classic-pieces--jail">
                {jailed.map((p) => (
                  <Piece key={p.id} player={p} live={p.id === turn?.id} />
                ))}
              </span>
            )}
          </button>
        );
      })}

      <div className="classic-board-center">
        <div className="classic-center-scene" aria-hidden="true">
          <span className="classic-center-glow" />
          <span className="classic-diamond classic-diamond--blue">
            <span>?</span>
          </span>
          <span className="classic-diamond classic-diamond--orange">
            <span>?</span>
          </span>
          <RaveBaron className="classic-center-baron" />
          <div className="classic-center-banner">
            <span className="classic-center-banner-word">RAVE REPUBLIC</span>
            <span className="classic-center-banner-tag">The Late-Night Property Trading Game</span>
          </div>
          <span className="classic-center-fine">
            The Rave Republic name and logo, the distinctive design of the game board, the four corner squares, and the
            distinctive elements of the board are trademarks of Rave Republic. © 2026 Rave Republic. All rights reserved.
          </span>
          {state.houseRules.freeParkingJackpot && state.pot > 0 ? (
            <span className="classic-center-pot">Jackpot ${state.pot.toLocaleString()}</span>
          ) : null}
        </div>
        {center ? <div className="classic-center-stage">{center}</div> : null}
      </div>

    </div>
  );
}
