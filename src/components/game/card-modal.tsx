import { CARD_BY_ID } from "@/lib/game/cards.ts";
import type { PendingCard, Player } from "@/lib/game/types.ts";
import { RaveBaronBadge, RaveBaronJail } from "./classic/mascot.tsx";
import { TokenGlyph } from "./token-glyph.tsx";

export function CardModal({ card, player, onOk }: { card: PendingCard; player?: Player; onOk: () => void }) {
  const def = CARD_BY_ID[card.cardId];
  if (!def) return null;
  const chance = card.deck === "chance";
  const keep = def.effect.kind === "jail_free";
  const jail = def.effect.kind === "jail";

  return (
    <div className="classic-card-overlay">
      <div className="classic-card-frame">
        {player ? (
          <header className="classic-card-player">
            <span className="classic-token-plate">
              <TokenGlyph token={player.token} className="classic-token-plate-glyph" />
            </span>
            <span className="classic-card-player-name">{player.name}</span>
          </header>
        ) : null}
        <article className="classic-card" role="dialog" aria-modal="true" aria-label={`${chance ? "Chance" : "Community Chest"} card`}>
          <header className={`classic-card-head ${chance ? "classic-card-head--chance" : "classic-card-head--chest"}`}>
            {chance ? "Chance" : "Community Chest"}
          </header>
          <div className="classic-card-art">
            {jail ? (
              <RaveBaronJail className="classic-card-art-badge" />
            ) : (
              <RaveBaronBadge className="classic-card-art-badge" />
            )}
          </div>
          <h2 className="classic-card-title">{def.title}</h2>
          <p className="classic-card-copy">{def.body}</p>
          {keep && <span className="classic-card-keep">Keep this card</span>}
          <div className="classic-card-actions">
            <button type="button" className="classic-btn" onClick={onOk}>
              OK
            </button>
          </div>
        </article>
      </div>
    </div>
  );
}
