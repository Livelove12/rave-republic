import { CARD_BY_ID } from "@/lib/game/cards.ts";
import type { PendingCard } from "@/lib/game/types.ts";

export function CardModal({ card, onOk }: { card: PendingCard; onOk: () => void }) {
  const def = CARD_BY_ID[card.cardId];
  if (!def) return null;
  const chance = card.deck === "chance";
  const keep = def.effect.kind === "jail_free";
  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-[#18262b]/55 p-4">
      <article className="event-frame w-full max-w-md">
        <div className="event-frame-inner rounded-sm p-6">
          <p className="font-display text-xs tracking-[0.3em] uppercase">{chance ? "Chance" : "Community chest"}</p>
          <h2 className="font-display mt-3 text-2xl tracking-wide uppercase">{def.title}</h2>
          <p className="mt-3 text-sm leading-relaxed">{def.body}</p>
          {keep && <p className="mt-4 text-xs font-semibold tracking-wide text-[#b6f27a] uppercase">Keep this card</p>}
          <button type="button" className="aqua-btn mt-6 min-h-11 w-full rounded-lg py-3" onClick={onOk}>
            OK
          </button>
        </div>
      </article>
    </div>
  );
}
