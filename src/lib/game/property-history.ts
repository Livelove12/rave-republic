import { isOwnable, SPACES } from "./board.ts";
import type { Action, GameState, PropertyActivity, PropertyHistory } from "./types.ts";

/** Only recent receipts live in the room snapshot; cumulative match totals are
 * independent of this cap. Authenticated action history remains append-only. */
export const PROPERTY_ACTIVITY_LIMIT = 24;

export function newPropertyHistory(now: number, fromStart = true): PropertyHistory {
  return { trackingSince: now, fromStart, nextId: 0, spaces: Object.fromEntries(SPACES.filter(isOwnable).map((s) => [s.id, { rentCollected: 0, paymentCount: 0, activity: [] }])) };
}

function history(g: GameState, now: number) {
  // Never invent earlier totals for a saved match created before this feature.
  return g.propertyHistory ??= newPropertyHistory(now, false);
}

type ActivityInput = PropertyActivity extends infer E ? E extends PropertyActivity ? Omit<E, "id"> : never : never;
function append(h: PropertyHistory, spaceId: number, entry: ActivityInput) {
  const property = h.spaces[spaceId];
  if (!property) return;
  property.activity.unshift({ ...entry, id: ++h.nextId } as PropertyActivity);
  property.activity.length = Math.min(property.activity.length, PROPERTY_ACTIVITY_LIMIT);
}

export function recordRentReceipt(g: GameState, spaceId: number | undefined, fromId: string, toId: string, amount: number, now: number, recovered = false) {
  if (spaceId == null || !SPACES[spaceId] || !isOwnable(SPACES[spaceId]!) || amount <= 0) return;
  const from = g.players.find((p) => p.id === fromId);
  const to = g.players.find((p) => p.id === toId);
  if (!from || !to || to.bankrupt || fromId === toId) return;
  const h = history(g, now), property = h.spaces[spaceId]!;
  const total = property.rentCollected + amount;
  if (!Number.isSafeInteger(amount) || !Number.isSafeInteger(total)) throw new Error("Invalid match rent total");
  property.rentCollected = total;
  property.paymentCount += 1;
  append(h, spaceId, { kind: "rent", at: now, amount, fromId, toId, fromName: from.name, toName: to.name, recovered });
}

export function recordPropertyChanges(before: GameState, after: GameState, action: Action["type"], now: number) {
  const h = history(after, now);
  const name = (g: GameState, id: string | null) => id ? g.players.find((p) => p.id === id)?.name ?? "Former player" : "Bank";
  for (const space of SPACES.filter(isOwnable)) {
    const old = action === "start" ? null : before.lots[space.id];
    const next = after.lots[space.id];
    if (!next) continue;
    const fromId = old?.ownerId ?? null, toId = next.ownerId;
    if (fromId !== toId) append(h, space.id, { kind: "owner", at: now, fromId, toId, fromName: name(before, fromId), toName: name(after, toId), via: action });
    if ((old?.houses ?? 0) !== next.houses) append(h, space.id, { kind: "buildings", at: now, before: old?.houses ?? 0, after: next.houses });
    if ((old?.mortgaged ?? false) !== next.mortgaged) append(h, space.id, { kind: "mortgage", at: now, mortgaged: next.mortgaged });
  }
}
