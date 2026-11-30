import { COLOR_HEX, SPACES } from "@/lib/game/board.ts";
import type { GameState, Player } from "@/lib/game/types.ts";
import { money } from "@/lib/utils.ts";
import { useState } from "react";
import { DicePair } from "./dice.tsx";
import { PlayerName } from "./player-name.tsx";
import { TokenGlyph, TOKEN_LABEL } from "./token-glyph.tsx";

const PROPERTY_GROUPS: Array<{ color: keyof typeof COLOR_HEX; label: string }> = [
  { color: "brown", label: "Brown" },
  { color: "lightblue", label: "Light blue" },
  { color: "pink", label: "Pink" },
  { color: "orange", label: "Orange" },
  { color: "red", label: "Red" },
  { color: "yellow", label: "Yellow" },
  { color: "green", label: "Green" },
  { color: "darkblue", label: "Dark blue" },
];

function groupIds(color: string): number[] {
  return SPACES.filter((s) => s.color === color).map((s) => s.id);
}

function MosaicCell({
  state,
  ownerId,
  id,
  border,
  ownedFill,
}: {
  state: GameState;
  ownerId: string;
  id: number;
  border: string;
  ownedFill: string;
}) {
  const lot = state.lots[id];
  const owned = lot?.ownerId === ownerId;
  return (
    <span
      title={SPACES[id]!.name}
      className={[
        "classic-mosaic-cell",
        owned ? "is-owned" : "",
        owned && lot?.mortgaged ? "is-mortgaged" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      style={{ borderColor: border, background: owned ? ownedFill : "transparent" }}
    />
  );
}

function MosaicGroup({
  state,
  ownerId,
  ids,
  color,
}: {
  state: GameState;
  ownerId: string;
  ids: number[];
  color: string;
}) {
  return (
    <div className="classic-mosaic-group" aria-label="Property group">
      {ids.map((id) => (
        <MosaicCell key={id} state={state} ownerId={ownerId} id={id} border={color} ownedFill={color} />
      ))}
    </div>
  );
}

function Mosaic({ state, ownerId }: { state: GameState; ownerId: string }) {
  return (
    <div className="classic-mosaic" aria-label="Properties owned">
      {[0, 1].map((row) => (
        <div key={row} className="classic-mosaic-row">
          {PROPERTY_GROUPS.slice(row * 4, row * 4 + 4).map(({ color }) => (
            <MosaicGroup key={color} state={state} ownerId={ownerId} ids={groupIds(color)} color={COLOR_HEX[color]} />
          ))}
        </div>
      ))}
      <div className="classic-mosaic-row classic-mosaic-row--special">
        <MosaicGroup state={state} ownerId={ownerId} ids={[12, 28]} color="#f5faf1" />
        <MosaicGroup state={state} ownerId={ownerId} ids={[5, 15, 25, 35]} color="#f5faf1" />
        <span />
        <span />
      </div>
    </div>
  );
}

function counts(state: GameState, ownerId: string): { houses: number; hotels: number } {
  let houses = 0;
  let hotels = 0;
  for (const lot of state.lots) {
    if (!lot || lot.ownerId !== ownerId) continue;
    if (lot.houses >= 5) hotels += 1;
    else houses += lot.houses;
  }
  return { houses, hotels };
}

function TokenPlate({ player }: { player: Player }) {
  return (
    <span className="classic-token-plate" title={TOKEN_LABEL[player.token]}>
      <TokenGlyph token={player.token} className="classic-token-plate-glyph" />
    </span>
  );
}

import { AutoTurnBadge } from "./auto-turn-badge.tsx";

export function PlayersRow({
  state,
  selfId,
  shaking,
  onRename,
}: {
  state: GameState;
  selfId: string;
  shaking: boolean;
  onRename: (playerId: string, name: string) => void;
}) {
  const activeId = state.players[state.currentPlayerIndex]?.id;
  const [openId, setOpenId] = useState<string | null>(null);

  return (
    <div className="classic-players">
      {state.players.map((p) => {
        const active = p.id === activeId && !p.bankrupt;
        const mine = p.id === selfId;
        const { houses, hotels } = counts(state, p.id);
        if (active) {
          return (
            <article key={p.id} data-cash-player={p.id} className={`classic-player-active ${p.bankrupt ? "is-bankrupt" : ""} ${p.inJail ? "is-jailed" : ""}`}>
              <div className="classic-player-top">
                <TokenPlate player={p} />
                <div className="classic-player-id">
                  <p className="classic-player-name">
                    <PlayerName name={p.name} editable={mine} onRename={(next) => onRename(p.id, next)} />
                    {!p.isBot && p.username ? <span className="classic-you">@{p.username}</span> : null}
                    {mine ? <span className="classic-you">(You)</span> : null}
                    {p.inJail ? <span className="classic-jail-chip">In Jail</span> : null}
                    <AutoTurnBadge player={p} />
                  </p>
                  <p className="classic-player-cash">{p.bankrupt ? "Out" : money(p.cash)}</p>
                </div>
                {state.lastDice && state.phase !== "awaiting_roll" ? (
                  <div className="classic-player-dice">
                    <DicePair values={state.lastDice} total={state.lastDiceTotal} shaking={shaking} compact />
                  </div>
                ) : null}
              </div>

              <Mosaic state={state} ownerId={p.id} />

              <div className="classic-buildings">
                <span className="classic-buildings-item">
                  <span className="classic-house-icon" aria-hidden="true" />
                  <span>{houses}</span>
                </span>
                <span className="classic-buildings-item">
                  <span className="classic-hotel-icon" aria-hidden="true" />
                  <span>{hotels}</span>
                </span>
                <span className="classic-player-worth">
                  {p.isBot ? "Computer" : mine ? "Your seat" : "Player"}
                  {p.bankrupt ? " · Out" : p.inJail ? " · Jail" : ""}
                </span>
              </div>
            </article>
          );
        }

        const open = openId === p.id;
        return (
          <article
            key={p.id}
            data-cash-player={p.id}
            className={`classic-player-compact ${p.bankrupt ? "is-bankrupt" : ""} ${p.inJail ? "is-jailed" : ""} ${open ? "is-open" : ""}`}
          >
            <div
              className="classic-compact-head"
              onClick={(event) => {
                if ((event.target as HTMLElement).closest("button, input")) return;
                setOpenId(open ? null : p.id);
              }}
            >
              <TokenPlate player={p} />
              <p className="classic-compact-name">
                <PlayerName name={p.name} editable={mine} onRename={(next) => onRename(p.id, next)} />
                {!p.isBot && p.username ? <span className="classic-you">@{p.username}</span> : null}
                {mine ? <span className="classic-you">(You)</span> : null}
                {p.inJail ? <span className="classic-jail-chip">In Jail</span> : null}
                <AutoTurnBadge player={p} />
              </p>
              <p className="classic-compact-cash">{p.bankrupt ? "Out" : money(p.cash)}</p>
              <button
                type="button"
                className="classic-compact-toggle"
                aria-expanded={open}
                aria-controls={`compact-${p.id}`}
                aria-label={`${open ? "Collapse" : "Expand"} ${p.name}`}
                onClick={() => setOpenId(open ? null : p.id)}
              />
            </div>
            {open ? (
              <div className="classic-compact-body" id={`compact-${p.id}`}>
                <Mosaic state={state} ownerId={p.id} />
                <div className="classic-buildings">
                  <span className="classic-buildings-item">
                    <span className="classic-house-icon" aria-hidden="true" />
                    <span>{houses}</span>
                  </span>
                  <span className="classic-buildings-item">
                    <span className="classic-hotel-icon" aria-hidden="true" />
                    <span>{hotels}</span>
                  </span>
                  <span className="classic-player-worth">
                    {p.isBot ? "Computer" : mine ? "Your seat" : "Player"}
                    {p.bankrupt ? " · Out" : p.inJail ? " · Jail" : ""}
                  </span>
                </div>
              </div>
            ) : null}
          </article>
        );
      })}
    </div>
  );
}
