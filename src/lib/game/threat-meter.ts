import { SPACES, RAILROADS, UTILITIES, groupIds } from "./board.ts";
import type { GameState } from "./types.ts";

export type NextRollDanger = {
  dangerPct: number;
  safePct: number;
  worstRent: number;
  level: "low" | "med" | "high";
};

/** Exact 2d6 distribution: face total and number of ways to roll it. */
const ROLL_WEIGHTS: ReadonlyArray<readonly [number, number]> = [
  [2, 1],
  [3, 2],
  [4, 3],
  [5, 4],
  [6, 5],
  [7, 6],
  [8, 5],
  [9, 4],
  [10, 3],
  [11, 2],
  [12, 1],
];

const TOTAL_WEIGHT = 36;

/**
 * Estimate the chance that the player's next roll walks into a hostile,
 * unmortgaged deed or a forced payment, plus the worst single hit they could
 * take. Board geometry only — no chance/chest cards are modelled.
 */
export function computeNextRollDanger(state: GameState, playerId: string): NextRollDanger {
  const player = state.players.find((p) => p.id === playerId && !p.bankrupt);
  if (!player) {
    return { dangerPct: 0, safePct: 100, worstRent: 0, level: "low" };
  }

  let dangerWeight = 0;
  let worstRent = 0;

  for (const [roll, weight] of ROLL_WEIGHTS) {
    const sq = (player.position + roll) % 40;
    const space = SPACES[sq];
    const lot = state.lots[sq];
    if (!space) continue;

    if (space.kind === "go_to_jail") {
      dangerWeight += weight;
      continue;
    }

    if (space.kind === "tax") {
      const fee = space.tax ?? 0;
      dangerWeight += weight;
      if (fee > worstRent) worstRent = fee;
      continue;
    }

    if (lot && lot.ownerId && lot.ownerId !== player.id && !lot.mortgaged) {
      const ownerAlive = state.players.some((p) => p.id === lot.ownerId && !p.bankrupt);
      if (!ownerAlive) continue;

      let rent = 0;
      if (space.kind === "property" && space.rents) {
        let r = space.rents[lot.houses] ?? space.rents[0];
        if (
          lot.houses === 0 &&
          space.color &&
          groupIds(space.color).every((id) => state.lots[id]?.ownerId === lot.ownerId)
        ) {
          r *= 2;
        }
        rent = r;
      } else if (space.kind === "railroad") {
        const rrCount = RAILROADS.filter((id) => state.lots[id]?.ownerId === lot.ownerId).length;
        rent = 25 * (1 << Math.max(0, rrCount - 1));
      } else if (space.kind === "utility") {
        const uCount = UTILITIES.filter((id) => state.lots[id]?.ownerId === lot.ownerId).length;
        rent = roll * (uCount >= 2 ? 10 : 4);
      }

      dangerWeight += weight;
      if (rent > worstRent) worstRent = rent;
    }
  }

  const dangerPct = Math.round((dangerWeight / TOTAL_WEIGHT) * 100);
  const safePct = Math.max(0, 100 - dangerPct);
  const level: NextRollDanger["level"] = dangerPct >= 35 ? "high" : dangerPct >= 18 ? "med" : "low";

  return { dangerPct, safePct, worstRent, level };
}
