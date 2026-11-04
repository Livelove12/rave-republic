import { assetValue } from "../game/rules.ts";
import type { GameState } from "../game/types.ts";
import { TIERS, type StakeTier } from "./constants.ts";

export interface Payout {
  userId: string;
  rank: number;
  gc: number;
  netWorth: number;
  isBot: boolean;
}

/** Split a pot across finishing humans. Bots take nothing. Rank 1 gets the largest share. */
export function splitPot(pot: number, humanCount: number): number[] {
  if (pot <= 0 || humanCount <= 0) return [];
  if (humanCount === 1) return [pot];
  const weights = [50, 28, 15, 7, 4].slice(0, humanCount);
  const sum = weights.reduce((a, b) => a + b, 0);
  const raw = weights.map((w) => Math.floor((pot * w) / sum));
  let leftover = pot - raw.reduce((a, b) => a + b, 0);
  for (let i = 0; leftover > 0; i++, leftover--) raw[i % raw.length]! += 1;
  return raw;
}

export function matchPot(tier: StakeTier, humanCount: number): { pot: number; house: number } {
  const def = TIERS[tier];
  const gross = def.protocolPool > 0 ? def.protocolPool : def.entryGc * humanCount;
  const house = Math.floor((gross * def.houseBps) / 10_000);
  return { pot: gross - house, house };
}

export function rankPlayers(state: GameState): Array<{ id: string; netWorth: number; bankrupt: boolean; isBot: boolean }> {
  return [...state.players]
    .map((p) => ({
      id: p.id,
      netWorth: p.bankrupt ? -1 : assetValue(state, p),
      bankrupt: p.bankrupt,
      isBot: p.isBot,
    }))
    .sort((a, b) => {
      if (a.bankrupt !== b.bankrupt) return a.bankrupt ? 1 : -1;
      return b.netWorth - a.netWorth;
    });
}

export function computePayouts(state: GameState, tier: StakeTier): Payout[] {
  const ranked = rankPlayers(state);
  const humans = ranked.filter((p) => !p.isBot);
  const { pot } = matchPot(tier, humans.length);
  const shares = splitPot(pot, humans.length);
  return ranked.map((p, i) => {
    const humanIndex = humans.findIndex((h) => h.id === p.id);
    return {
      userId: p.id,
      rank: i + 1,
      gc: humanIndex >= 0 ? (shares[humanIndex] ?? 0) : 0,
      netWorth: Math.max(0, p.netWorth),
      isBot: p.isBot,
    };
  });
}
