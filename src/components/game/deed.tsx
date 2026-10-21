import { COLOR_HEX, SPACES, mortgageValue } from "@/lib/game/board.ts";
import { calcRent, playerById } from "@/lib/game/rules.ts";
import type { GameState } from "@/lib/game/types.ts";
import { money } from "@/lib/utils.ts";

export function Deed({
  state,
  spaceId,
  onBuy,
  onAuction,
  canBuy,
  canAuction,
  dense,
}: {
  state: GameState;
  spaceId: number | null;
  onBuy?: () => void;
  onAuction?: () => void;
  canBuy?: boolean;
  canAuction?: boolean;
  dense?: boolean;
}) {
  const space = spaceId != null ? SPACES[spaceId] : undefined;
  if (!space) {
    return (
      <article className="flex h-full min-h-40 flex-col justify-center rounded-xl bg-cream p-5 text-center text-zinc-500">
        <p className="font-display text-sm tracking-[0.2em] uppercase">Property deed</p>
        <p className="mt-2 text-sm">Select a space on the board.</p>
      </article>
    );
  }
  const lot = state.lots[space.id];
  const owner = lot?.ownerId ? playerById(state, lot.ownerId) : undefined;
  const header = space.color ? COLOR_HEX[space.color] : "#1a1a14";

  return (
    <article className={`flex h-full min-h-0 flex-col overflow-hidden bg-cream text-zinc-900 shadow-lg ${dense ? "rounded-sm" : "rounded-xl"}`}>
      <header className={`text-center ${dense ? "px-2 py-1.5" : "px-4 py-3"}`} style={{ background: header, color: space.color === "yellow" || space.color === "lightblue" ? "#1a1a14" : "#f7f4ea" }}>
        <p className="text-[10px] tracking-[0.28em] uppercase opacity-80">Title deed</p>
        <h2 className={`font-display leading-tight font-semibold tracking-wide uppercase ${dense ? "text-sm" : "text-lg"}`}>{space.name}</h2>
      </header>
      <div className={`flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto ${dense ? "px-2 py-1.5 text-xs" : "gap-2 px-4 py-3 text-sm"}`}>
        {space.kind === "property" && space.rents && (
          <ul className="space-y-0.5 font-mono text-xs tabular-nums">
            <li className="flex justify-between border-b border-zinc-200 py-0.5">
              <span>Rent</span>
              <span>{money(space.rents[0])}</span>
            </li>
            <li className="flex justify-between border-b border-zinc-200 py-0.5">
              <span>With color set</span>
              <span>{money(space.rents[0] * 2)}</span>
            </li>
            {["With 1 house", "With 2 houses", "With 3 houses", "With 4 houses", "With hotel"].map((label, i) => (
              <li key={label} className="flex justify-between border-b border-zinc-200 py-0.5">
                <span>{label}</span>
                <span>{money(space.rents![i + 1] ?? 0)}</span>
              </li>
            ))}
            <li className="flex justify-between pt-1">
              <span>Houses cost</span>
              <span>{money(space.houseCost ?? 0)} each</span>
            </li>
            <li className="flex justify-between font-semibold">
              <span>Price</span>
              <span>{money(space.price ?? 0)}</span>
            </li>
          </ul>
        )}
        {space.kind === "railroad" && (
          <ul className="space-y-0.5 font-mono text-xs tabular-nums">
            <li className="flex justify-between">Rent <span>$25</span></li>
            <li className="flex justify-between">2 railroads <span>$50</span></li>
            <li className="flex justify-between">3 railroads <span>$100</span></li>
            <li className="flex justify-between">4 railroads <span>$200</span></li>
          </ul>
        )}
        {space.kind === "utility" && (
          <p className="text-xs leading-relaxed text-zinc-600">
            If one utility is owned, rent is 4× the dice. If both, 10× the dice.
          </p>
        )}
        {space.price != null && (
          <p className="font-mono text-xs text-zinc-600 tabular-nums">
            Mortgage value {money(mortgageValue(space))}
          </p>
        )}
        {owner && (
          <p className="text-xs">
            Owner <span className="font-semibold">{owner.name}</span>
            {lot?.mortgaged && (
              <span className="ml-2 rounded-full bg-zinc-800 px-2 py-0.5 text-[10px] tracking-wide text-cream uppercase">
                Mortgaged
              </span>
            )}
          </p>
        )}
        {lot?.ownerId && !lot.mortgaged && space.price != null && (
          <p className="font-mono text-xs tabular-nums">Current rent {money(calcRent(state, space.id, state.lastDiceTotal || 7))}</p>
        )}
        <div className="mt-auto flex gap-2 pt-2">
          {canBuy && space.price != null && (
            <button type="button" className="buy-btn min-h-11 flex-1 rounded-md py-2.5 text-sm" onClick={onBuy}>
              Buy for {money(space.price)}
            </button>
          )}
          {canAuction && (
            <button type="button" className="auction-btn min-h-11 flex-1 rounded-md py-2.5 text-sm" onClick={onAuction}>
              Auction
            </button>
          )}
        </div>
      </div>
    </article>
  );
}
