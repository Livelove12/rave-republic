import { CARD_BY_ID } from "@/lib/game/cards.ts";
import type { PendingCard } from "@/lib/game/types.ts";
import { RaveBaronBadge, RaveBaronJail } from "./classic/mascot.tsx";

export function CardModal({ card, onOk }: { card: PendingCard; onOk: () => void }) {
  const def = CARD_BY_ID[card.cardId];
  if (!def) return null;
  const chance = card.deck === "chance";
  const keep = def.effect.kind === "jail_free";
  const jail = def.effect.kind === "jail";

  return (
    <div className="classic-card-overlay">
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
  );
}
