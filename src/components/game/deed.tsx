import { COLOR_HEX, SPACES, mortgageValue } from "@/lib/game/board.ts";
import { calcRent, playerById } from "@/lib/game/rules.ts";
import type { GameState, Space } from "@/lib/game/types.ts";
import { money } from "@/lib/utils.ts";

function headerFor(space: Space): { background: string; dark: boolean } {
  if (space.color) {
    const background = COLOR_HEX[space.color];
    return {
      background,
      dark: space.color === "yellow" || space.color === "lightblue",
    };
  }
  switch (space.kind) {
    case "railroad":
      return { background: "#202020", dark: true };
    case "utility":
      return { background: "#545c58", dark: true };
    case "tax":
      return { background: "#252525", dark: true };
    case "chance":
      return { background: "#d94f8a", dark: true };
    case "chest":
      return { background: "#2e7fb4", dark: true };
    default:
      return { background: "#0d4744", dark: true };
  }
}

export function Deed({
  state,
  spaceId,
  onBuy,
  onAuction,
  canBuy,
  canAuction,
  dense,
  onClose,
}: {
  state: GameState;
  spaceId: number | null;
  onBuy?: () => void;
  onAuction?: () => void;
  canBuy?: boolean;
  canAuction?: boolean;
  dense?: boolean;
  onClose?: () => void;
}) {
  const space = spaceId != null ? SPACES[spaceId] : undefined;
  if (!space) {
    return (
      <article className="classic-deed-empty">
        <strong>Property deed</strong>
        <span>Select a space on the board.</span>
      </article>
    );
  }
  const lot = state.lots[space.id];
  const owner = lot?.ownerId ? playerById(state, lot.ownerId) : undefined;
  const houses = lot?.houses ?? 0;
  const { background, dark } = headerFor(space);
  const hasActions = Boolean((canBuy && space.price != null) || canAuction || onClose);

  return (
    <article className={`classic-deed ${dense ? "is-dense" : ""}`}>
      <header className={`classic-deed-head ${dark ? "is-dark" : ""}`} style={{ background }}>
        <p className="classic-deed-kicker">Title Deed</p>
        <h2 className="classic-deed-title">{space.name}</h2>
      </header>

      <div className="classic-deed-body">
        {space.kind === "property" && space.rents && (
          <div className="classic-deed-rents">
            <div className={`classic-deed-row ${houses === 0 ? "is-current" : ""}`}>
              <span>Rent</span>
              <span className="is-money">{money(space.rents[0])}</span>
            </div>
            <div className="classic-deed-row">
              <span>With color set</span>
              <span className="is-money">{money(space.rents[0] * 2)}</span>
            </div>
            {["With 1 House", "With 2 Houses", "With 3 Houses", "With 4 Houses", "With HOTEL"].map((label, i) => {
              const current = houses >= 5 ? i === 4 : houses === i + 1;
              return (
                <div key={label} className={`classic-deed-row ${current ? "is-current" : ""}`}>
                  <span>{label}</span>
                  <span className="is-money">{money(space.rents![i + 1] ?? 0)}</span>
                </div>
              );
            })}
            <div className="classic-deed-row">
              <span>Mortgage Value</span>
              <span className="is-money">{money(mortgageValue(space))}</span>
            </div>
            <div className="classic-deed-row">
              <span>Houses cost</span>
              <span className="is-money">{money(space.houseCost ?? 0)} each</span>
            </div>
            <div className="classic-deed-row">
              <span>Hotels, plus 4 houses</span>
              <span className="is-money">{money(space.houseCost ?? 0)} each</span>
            </div>
            <div className="classic-deed-row is-total">
              <span>Price</span>
              <span className="is-money">{money(space.price ?? 0)}</span>
            </div>
          </div>
        )}

        {space.kind === "railroad" && (
          <div className="classic-deed-rents">
            <div className="classic-deed-row">
              <span>Rent</span>
              <span className="is-money">$25</span>
            </div>
            <div className="classic-deed-row">
              <span>If 2 railroads owned</span>
              <span className="is-money">$50</span>
            </div>
            <div className="classic-deed-row">
              <span>If 3 railroads owned</span>
              <span className="is-money">$100</span>
            </div>
            <div className="classic-deed-row">
              <span>If 4 railroads owned</span>
              <span className="is-money">$200</span>
            </div>
            <div className="classic-deed-row is-total">
              <span>Price</span>
              <span className="is-money">{money(space.price ?? 0)}</span>
            </div>
            <div className="classic-deed-row">
              <span>Mortgage Value</span>
              <span className="is-money">{money(mortgageValue(space))}</span>
            </div>
          </div>
        )}

        {space.kind === "utility" && (
          <>
            <p className="classic-deed-note">
              If one utility is owned, rent is 4× the amount shown on the dice. If both utilities are owned, rent is 10×
              the amount shown on the dice.
            </p>
            <div className="classic-deed-rents">
              <div className="classic-deed-row">
                <span>One utility</span>
                <span className="is-money">4× dice</span>
              </div>
              <div className="classic-deed-row">
                <span>Both utilities</span>
                <span className="is-money">10× dice</span>
              </div>
              <div className="classic-deed-row is-total">
                <span>Price</span>
                <span className="is-money">{money(space.price ?? 0)}</span>
              </div>
              <div className="classic-deed-row">
                <span>Mortgage Value</span>
                <span className="is-money">{money(mortgageValue(space))}</span>
              </div>
            </div>
          </>
        )}

        {space.kind === "tax" && (
          <div className="classic-deed-rents">
            <div className="classic-deed-row is-total">
              <span>Tax</span>
              <span className="is-money">{money(space.tax ?? 0)}</span>
            </div>
            <p className="classic-deed-note">
              Pay the bank the amount shown on this space. Taxes may feed the Free Parking jackpot when that house rule
              is open.
            </p>
          </div>
        )}

        {(space.kind === "chance" || space.kind === "chest") && (
          <p className="classic-deed-note">
            {space.kind === "chance"
              ? "Chance cards can move you, pay you, fine you, or send you to jail. Follow the instruction on the card."
              : "Community Chest cards can pay you, fine you, or award a Get Out of Jail Free card. Follow the card."}
          </p>
        )}

        {space.kind === "tax" || space.kind === "chance" || space.kind === "chest" ? null : (
          <p className="classic-deed-note">
            If a player owns all the sites of any color group, the rent is doubled on unimproved sites in that group.
          </p>
        )}

        {owner && (
          <p className="classic-deed-owner">
            Owner: {owner.name}
            {lot?.mortgaged ? " · Mortgaged" : ""}
            {lot?.houses ? ` · ${lot.houses >= 5 ? "Hotel" : `${lot.houses} house${lot.houses === 1 ? "" : "s"}`}` : ""}
          </p>
        )}

        {lot?.ownerId && !lot.mortgaged && space.price != null && (
          <p className="classic-deed-foot">Current rent {money(calcRent(state, space.id, state.lastDiceTotal || 7))}</p>
        )}

        <p className="classic-deed-foot">
          © 2026 Rave Republic. The Late-Night Property Trading Game.
        </p>
      </div>

      {hasActions && (
        <div className="classic-deed-actions">
          {canBuy && space.price != null && (
            <button type="button" className="classic-btn classic-btn--green" onClick={onBuy}>
              Buy for {money(space.price)}
            </button>
          )}
          {canAuction && (
            <button type="button" className="classic-btn" onClick={onAuction}>
              Auction
            </button>
          )}
          {onClose && (
            <button type="button" className="classic-btn" onClick={onClose}>
              Close
            </button>
          )}
        </div>
      )}
    </article>
  );
}
