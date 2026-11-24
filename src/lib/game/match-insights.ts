import { COLOR_HEX, SPACES } from "./board.ts";
import { assetValue, hasMonopoly, ownedSpaceIds } from "./rules.ts";
import type { ColorGroup, GameState, PropertyActivity } from "./types.ts";

export const REACTIONS = { applause: "👏 Nice move", surprise: "😮 Wow", respect: "🤝 Well played", unlucky: "🎲 Tough roll" } as const;
export type Reaction = keyof typeof REACTIONS;
export interface MatchCounters { rentPaid: number; rentCollected: number; purchased: number; traded: number; auctionWins: number }
export interface MatchInsights {
  fromStart: boolean;
  since: number;
  nextId: number;
  players: Record<string, MatchCounters>;
  reactions: Record<string, number>;
  activity: Array<{ id: number; at: number; text: string; players: string[]; spaceId?: number }>;
}
export const emptyCounters = (): MatchCounters => ({ rentPaid: 0, rentCollected: 0, purchased: 0, traded: 0, auctionWins: 0 });
export function insights(g: GameState, now: number, fromStart = false): MatchInsights {
  return g.insights ??= { fromStart, since: now, nextId: 0, players: {}, reactions: {}, activity: [] };
}
export function counters(g: GameState, id: string, now: number) {
  return insights(g, now).players[id] ??= emptyCounters();
}
export function activity(g: GameState, now: number, text: string, players: string[], spaceId?: number) {
  const h = insights(g, now);
  h.activity.push({ id: ++h.nextId, at: now, text, players, ...(spaceId == null ? {} : { spaceId }) });
  if (h.activity.length > 200) h.activity.shift();
}
export function propertyActivity(g: GameState, spaceId: number, e: PropertyActivity) {
  const name = SPACES[spaceId]!.name;
  if (e.kind === "rent") {
    counters(g, e.fromId, e.at).rentPaid += e.amount;
    counters(g, e.toId, e.at).rentCollected += e.amount;
    activity(g, e.at, `${e.fromName} paid ${e.toName} $${e.amount} rent on ${name}${e.recovered ? " (bankruptcy recovery)" : ""}.`, [e.fromId, e.toId], spaceId);
  } else if (e.kind === "owner") {
    activity(g, e.at, `${name}: ${e.fromName} → ${e.toName}.`, [e.fromId, e.toId].filter((id): id is string => !!id), spaceId);
  } else {
    const owner = g.lots[spaceId]?.ownerId;
    activity(g, e.at, `${name}: ${e.kind === "mortgage" ? e.mortgaged ? "mortgaged" : "mortgage cleared" : e.after === 5 ? "hotel built" : `${e.after} houses`}.`, owner ? [owner] : [], spaceId);
  }
}
/** Holdings are always derived, never copied into a competing ownership cache.
 * Traded counts deeds entering OR leaving a player's portfolio, once per deal. */
export function standings(g: GameState) {
  const rows = g.players.map((p, seat) => ({
    id: p.id, name: p.name, username: p.username, seat, bankrupt: p.bankrupt,
    cash: p.cash, netWorth: assetValue(g, p), properties: ownedSpaceIds(g, p.id).length,
    districts: (Object.keys(COLOR_HEX) as ColorGroup[]).filter((c) => hasMonopoly(g, p.id, c)).length,
    ...emptyCounters(), ...g.insights?.players[p.id], rank: 0,
  })).sort((a, b) => Number(a.bankrupt) - Number(b.bankrupt) || b.netWorth - a.netWorth || a.seat - b.seat);
  rows.forEach((r, i) => { const prev = rows[i - 1]; r.rank = prev && prev.bankrupt === r.bankrupt && prev.netWorth === r.netWorth ? prev.rank : i + 1; });
  return rows;
}

export function matchNotice(g: GameState, selfId: string): string | null {
  if (g.trade?.toId === selfId) return "Trade offer received — accept or decline before the decision clock expires.";
  if (g.auction?.remaining.includes(selfId)) return g.auction.awaitingId === selfId
    ? `Your auction decision: ${SPACES[g.auction.spaceId]!.name}. Bid or pass.`
    : `You are eligible for the ${SPACES[g.auction.spaceId]!.name} auction. Waiting for the current bidder.`;
  const recent = g.insights?.activity.filter((e) => e.players.includes(selfId)).at(-1);
  return recent?.text ?? null;
}
