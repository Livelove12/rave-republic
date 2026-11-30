import { COLOR_HEX, RAILROADS, SPACES, UTILITIES, groupIds, shortName } from "@/lib/game/board.ts";
import type { ColorGroup, GameState } from "@/lib/game/types.ts";
import { money } from "@/lib/utils.ts";
import { useState, type CSSProperties } from "react";

const GROUPS: Array<{ color: ColorGroup; label: string }> = [
  { color: "brown", label: "Brown" },
  { color: "lightblue", label: "Light blue" },
  { color: "pink", label: "Pink" },
  { color: "orange", label: "Orange" },
  { color: "red", label: "Red" },
  { color: "yellow", label: "Yellow" },
  { color: "green", label: "Green" },
  { color: "darkblue", label: "Dark blue" },
];

function Card({
  state,
  id,
  band,
  onPick,
  onTrade,
  canTrade,
}: {
  state: GameState;
  id: number;
  band: string;
  onPick: (id: number) => void;
  onTrade?: (id: number) => void;
  canTrade?: boolean;
}) {
  const space = SPACES[id]!;
  const lot = state.lots[id];
  const houses = lot?.houses ?? 0;
  const income = state.propertyHistory?.spaces[id];
  const status =
    houses >= 5 ? "Hotel" : houses > 0 ? `${houses} house${houses === 1 ? "" : "s"}` : space.color ? "No houses" : "Owned";
  return (
    <div>
    <button
      type="button"
      className={`classic-holdings-card ${lot?.mortgaged ? "is-mortgaged" : ""}`}
      onClick={() => onPick(id)}
      aria-label={`${space.name}${lot?.mortgaged ? ", mortgaged" : ""}`}
    >
      <span className="classic-holdings-card-band" style={{ background: band }} />
      <span className="classic-holdings-card-name">{shortName(space.name)}</span>
      <span className="classic-holdings-card-price">{money(space.price ?? 0)}</span>
      <span className="classic-holdings-income">{income ? `${money(income.rentCollected)} ${state.propertyHistory?.fromStart ? "match rent" : "recorded rent"}` : "Rent not tracked"}</span>
      <span className="classic-holdings-card-foot">
        {lot?.mortgaged ? "Mortgaged" : status}
      </span>
    </button>
    {onTrade ? <button type="button" className="classic-btn classic-btn--tiny w-full" aria-label={`Trade ${space.name}`}
      disabled={!canTrade || (space.color ? groupIds(space.color).some(i => (state.lots[i]?.houses ?? 0) > 0) : houses > 0)}
      onClick={() => onTrade(id)}>Trade</button> : null}
    </div>
  );
}

/**
 * The player's own deeds, grouped the way the board colors them: every color
 * set in board order, then railroads and utilities. Clicking a card selects
 * that space so the full title deed opens on the table.
 */
export function HoldingsSheet({
  state,
  playerId: initialPlayerId,
  onPick,
  onClose,
  onTrade,
  canTrade,
}: {
  state: GameState;
  playerId: string;
  onPick: (spaceId: number) => void;
  onClose: () => void;
  onTrade?: (spaceId: number) => void;
  canTrade?: boolean;
}) {
  const [playerId, setPlayerId] = useState(initialPlayerId);
  const player = state.players.find((p) => p.id === playerId);
  const owned = SPACES.filter((s) => state.lots[s.id]?.ownerId === playerId);
  const value = owned.reduce((sum, s) => sum + (s.price ?? 0), 0);
  const sets = GROUPS.filter((g) => groupIds(g.color).every((id) => state.lots[id]?.ownerId === playerId)).length;

  return (
    <div className="classic-holdings">
      <header className="classic-holdings-head">
        <div className="classic-holdings-titles">
          <h2 className="classic-holdings-title">Holdings</h2>
          <p className="classic-holdings-sub">
            {player?.name ?? "Player"} · {owned.length} deed{owned.length === 1 ? "" : "s"} · {money(value)}
            {sets > 0 ? ` · ${sets} full set${sets === 1 ? "" : "s"}` : ""}
          </p>
        </div>
        <button type="button" className="classic-btn classic-btn--tiny" onClick={onClose}>
          Close
        </button>
      </header>
      <label className="classic-trade-partner">
        <span>Player holdings</span>
        <select className="classic-trade-select" value={playerId} onChange={e => setPlayerId(e.target.value)}>
          {state.players.map(p => <option key={p.id} value={p.id}>{p.name}{p.id === initialPlayerId ? " (You)" : ""}</option>)}
        </select>
      </label>
      {onTrade && !canTrade ? <p className="text-xs px-3">Trade on your turn when no other decision is pending.</p> : null}

      <div className="classic-holdings-scroll">
        {owned.length === 0 ? (
          <p className="classic-holdings-empty">
            No deeds yet. Buy a lot when you land on it, or work a trade for the colors you want.
          </p>
        ) : null}

        {GROUPS.map(({ color, label }) => {
          const ids = groupIds(color).filter((id) => state.lots[id]?.ownerId === playerId);
          if (!ids.length) return null;
          const complete = ids.length === groupIds(color).length;
          return (
            <section key={color} className="classic-holdings-group">
              <div className="classic-holdings-group-head">
                <span className="classic-holdings-swatch" style={{ background: COLOR_HEX[color] }} aria-hidden="true" />
                <span className="classic-holdings-group-name">{label}</span>
                <span className={`classic-holdings-group-meta ${complete ? "is-set" : ""}`}>
                  {ids.length}/{groupIds(color).length}
                  {complete ? " · full set" : ""}
                </span>
              </div>
              <div className="classic-holdings-cards" style={{ "--holding-columns": Math.max(2, ids.length) } as CSSProperties}>
                {ids.map((id) => (
                  <Card key={id} state={state} id={id} band={COLOR_HEX[color]} onPick={onPick} onTrade={onTrade} canTrade={canTrade} />
                ))}
              </div>
            </section>
          );
        })}

        {(() => {
          const rails = RAILROADS.filter((id) => state.lots[id]?.ownerId === playerId);
          if (!rails.length) return null;
          return (
            <section className="classic-holdings-group">
              <div className="classic-holdings-group-head">
                <span className="classic-holdings-swatch classic-holdings-swatch--rail" aria-hidden="true" />
                <span className="classic-holdings-group-name">Railroads</span>
                <span className="classic-holdings-group-meta">
                  {rails.length}/{RAILROADS.length}
                </span>
              </div>
              <div className="classic-holdings-cards" style={{ "--holding-columns": Math.max(2, rails.length) } as CSSProperties}>
                {rails.map((id) => (
                  <Card key={id} state={state} id={id} band="#e8e2ce" onPick={onPick} onTrade={onTrade} canTrade={canTrade} />
                ))}
              </div>
            </section>
          );
        })()}

        {(() => {
          const utils = UTILITIES.filter((id) => state.lots[id]?.ownerId === playerId);
          if (!utils.length) return null;
          return (
            <section className="classic-holdings-group">
              <div className="classic-holdings-group-head">
                <span className="classic-holdings-swatch classic-holdings-swatch--util" aria-hidden="true" />
                <span className="classic-holdings-group-name">Utilities</span>
                <span className="classic-holdings-group-meta">
                  {utils.length}/{UTILITIES.length}
                </span>
              </div>
              <div className="classic-holdings-cards" style={{ "--holding-columns": Math.max(2, utils.length) } as CSSProperties}>
                {utils.map((id) => (
                  <Card key={id} state={state} id={id} band="#f2c14b" onPick={onPick} onTrade={onTrade} canTrade={canTrade} />
                ))}
              </div>
            </section>
          );
        })()}
      </div>
    </div>
  );
}
