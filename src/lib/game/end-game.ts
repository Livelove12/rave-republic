import { isOwnable, mortgageValue, SPACES } from "./board.ts";
import type { GameState, HoldingsSnapshot, Player } from "./types.ts";

/** Clamp against actual starting seats, never the number of survivors. */
export function bankruptcyTarget(g: GameState): number {
  const limit = g.houseRules.bankruptcyLimit ?? 0;
  return Number.isInteger(limit) && limit > 0 ? Math.min(limit, 4, Math.max(1, g.players.length - 1)) : 0;
}

export function bankruptcyEndingReached(g: GameState): boolean {
  const target = bankruptcyTarget(g);
  return target > 0 && g.players.filter(p => p.bankrupt).length >= target;
}

/** Existing mortgages have already released their cash: they cannot pay twice.
 * Buildings use the bank's half-cost sale price; jail cards have no cash price. */
export function liquidationValue(holdings: HoldingsSnapshot): number {
  return holdings.cash + holdings.deeds.reduce((sum, deed) => {
    const space = SPACES[deed.spaceId]!;
    return sum + (deed.mortgaged ? 0 : mortgageValue(space)) + deed.houses * Math.floor((space.houseCost ?? 0) / 2);
  }, 0);
}

export function forfeitQuote(g: GameState, p: Player, now: number): NonNullable<Player["voluntaryForfeit"]> {
  const holdings: HoldingsSnapshot = {
    capturedAt: now, cash: p.cash, total: 0, jailFreeCards: p.jailFreeCards,
    deeds: g.lots.flatMap((lot, spaceId) => lot?.ownerId === p.id ? [{ spaceId, houses: lot.houses, mortgaged: lot.mortgaged }] : []),
  };
  holdings.total = liquidationValue(holdings);
  const recipientIds = g.players.filter(other => other.id !== p.id && !other.bankrupt).map(other => other.id);
  const entities = recipientIds.length + 1;
  const share = Math.floor(holdings.total / entities);
  const remainder = holdings.total % entities;
  return { holdings, recipientIds, share, bankShare: share + remainder, remainder };
}

export function validVoluntaryForfeit(g: GameState, p: Player): boolean {
  const record = p.voluntaryForfeit;
  if (!record || !p.forfeited || !p.bankrupt || p.cash !== 0 || p.jailFreeCards !== 0 || g.lots.some(lot => lot?.ownerId === p.id)) return false;
  const { holdings, recipientIds, share, bankShare, remainder } = record;
  if (![holdings.cash, holdings.total, holdings.capturedAt, share, bankShare, remainder].every(n => Number.isSafeInteger(n) && n >= 0)
    || holdings.capturedAt < g.startedAt || holdings.capturedAt > g.lastUpdated
    || !recipientIds.length || new Set(recipientIds).size !== recipientIds.length
    || recipientIds.some(id => id === p.id || !g.players.some(other => other.id === id))) return false;
  if (new Set(holdings.deeds.map(deed => deed.spaceId)).size !== holdings.deeds.length
    || holdings.deeds.some(deed => !Number.isInteger(deed.spaceId) || !SPACES[deed.spaceId] || !isOwnable(SPACES[deed.spaceId]!)
      || !Number.isInteger(deed.houses) || deed.houses < 0 || deed.houses > 5 || typeof deed.mortgaged !== "boolean"
      || (deed.mortgaged && deed.houses > 0))) return false;
  const entities = recipientIds.length + 1;
  return liquidationValue(holdings) === holdings.total && share === Math.floor(holdings.total / entities)
    && remainder === holdings.total % entities && bankShare === share + remainder;
}
