import { assetValue } from "../game/rules.ts";
import { bankruptcyEndingReached, validVoluntaryForfeit } from "../game/end-game.ts";
import { STARTING_CASH, type GameState } from "../game/types.ts";
import type { SolanaNetwork } from "../solana/network.ts";
import type { WagerPrice } from "../solana/wager-prices.server.ts";
import { assertEqualUsd, positive, type Fraction } from "./wager-values.ts";
import { addUsd, exactUsd, lotUsd, type ExactUsd } from "./basket-values.ts";

export interface BasketLot {
  id: string; userId: string; network: SolanaNetwork; mint: string; symbol: string; decimals: number;
  tokenAtoms: string; usdMicros: string; price: WagerPrice; conversionRate: Fraction;
  signature: string; acceptedAt: number; startingUnits: number;
  escrowProgram: string; vaultTokenAccount: string; vaultOwner: string;
}
export interface BasketPlan {
  version: "holdings-basket-v1"; matchId: string; roomId: string; revision: number; stateHash: string; winnerId: string;
  feePolicy: PayoutFeePolicy;
  holdings: Array<{ userId: string; finalUnits: string; eligibleUnits: string; forfeitedUnits: string; forfeitureSnapshot: unknown; reason: string }>;
  totalEligibleUnits: string; acceptedUsd: ExactUsd;
  pools: Array<{ lot: BasketLot; allocatedAtoms: string; remainingAtoms: string; feeAtoms: "0";
    allocations: Array<{ userId: string; atoms: string; referenceUsd: ExactUsd }> }>;
}

/** Agreed payout policy: 0.3% on real-money exits (withdrawal, marketplace and
 * peer protocol transfers), 20% Bank / 20% buyback-burn / 60% team-business.
 * Entry is never charged, and a win is credited to the in-game wallet in full.
 * Versioned: changing the rate is a new version recorded before the game, never
 * a retroactive deduction. */
export const PAYOUT_FEE = {
  version: "payout-fee-v1", settlementBps: 0, withdrawalBps: 30,
  splitBps: { bank: 2000, buyback: 2000, team: 6000 },
} as const;
export type PayoutFeePolicy = {
  version: typeof PAYOUT_FEE.version; settlementBps: 0; withdrawalBps: 30;
  splitBps: { bank: 2000; buyback: 2000; team: 6000 };
};

/** Uses the existing engine's asset valuation and winner/tie ordering. The
 * pool-share payout is separate from the practice GC rank-weighted rewards. */
export function planBasketSettlement(input: {
  matchId: string; roomId: string; revision: number; stateHash: string; state: GameState; lots: BasketLot[];
}): BasketPlan {
  const { state } = input;
  if (state.phase !== "game_over" || state.players.length < 2 || state.players.length > 5 || !state.winnerId) throw new Error("Completed funded game required");
  if (new Set(state.players.map(p => p.id)).size !== state.players.length || state.players.some(p => p.isBot)) throw new Error("Funded human game identities required");
  const alive = state.players.filter(p => !p.bankrupt && !p.forfeited);
  const timed = state.mode === "timed" && state.timedEndsAt !== null && state.lastUpdated >= state.timedEndsAt;
  const turns = (state.houseRules.turnLimit ?? 0) > 0 && (state.turnsPlayed ?? 0) >= state.houseRules.turnLimit! * state.players.length;
  if (alive.length !== 1 && !timed && !turns && !bankruptcyEndingReached(state)) throw new Error("Game ending does not match existing engine rules");
  const ranked = [...alive].sort((a, b) => assetValue(state, b) - assetValue(state, a));
  if (ranked[0]?.id !== state.winnerId) throw new Error("Winner does not match authoritative holdings");
  const holdings = state.players.map(player => {
    const raw = assetValue(state, player), forfeited = player.voluntaryForfeit?.holdings.total ?? player.inactivity?.forfeitedHoldings ?? 0;
    if (![raw, forfeited].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error("Invalid final holdings");
    if (player.forfeited && !player.bankrupt) throw new Error("Forfeiture cleanup is incomplete");
    if (player.voluntaryForfeit && !validVoluntaryForfeit(state, player)) throw new Error("Voluntary forfeiture record is inconsistent");
    if (player.forfeited && !player.voluntaryForfeit && (!player.inactivity || player.inactivity.consecutiveAutoTurns < 3 || player.inactivity.forfeitedHoldings !== player.inactivity.holdings.total
      || !Number.isSafeInteger(player.inactivity.forfeitedAt) || player.inactivity.holdings.capturedAt > player.inactivity.forfeitedAt!)) throw new Error("Original forfeiture valuation is missing or inconsistent");
    return { userId: player.id, finalUnits: String(raw), eligibleUnits: player.bankrupt || player.forfeited ? "0" : String(raw),
      forfeitedUnits: player.forfeited ? String(forfeited) : "0", forfeitureSnapshot: player.forfeited ? player.voluntaryForfeit ?? player.inactivity?.holdings ?? null : null,
      reason: player.forfeited ? "forfeited" : player.bankrupt ? "bankrupt" : "eligible" };
  });
  const total = holdings.reduce((sum, h) => sum + BigInt(h.eligibleUnits), 0n);
  if (!total) throw new Error("No eligible holdings; pool must remain reserved for reconciliation");
  if (input.lots.length !== state.players.length || new Set(input.lots.map(l => l.id)).size !== input.lots.length || new Set(input.lots.map(l => l.userId)).size !== input.lots.length
    || state.players.some(p => !input.lots.some(l => l.userId === p.id))) throw new Error("Accepted deposits do not match the funded game");
  let acceptedUsd = exactUsd(0n);
  const pools = [...input.lots].sort((a, b) => a.id.localeCompare(b.id)).map(lot => {
    if (lot.startingUnits !== STARTING_CASH || lot.usdMicros !== input.lots[0]!.usdMicros) throw new Error("Game entry terms mismatch");
    assertEqualUsd(lot.tokenAtoms, lot.decimals, lot.price.price, lot.usdMicros);
    if (lot.price.mint !== lot.mint || positive(lot.conversionRate.numerator) * positive(lot.price.price.numerator) !== positive(lot.conversionRate.denominator) * positive(lot.price.price.denominator)) throw new Error("Original deposit conversion record mismatch");
    acceptedUsd = addUsd(acceptedUsd, exactUsd(positive(lot.usdMicros)));
    const allocations = holdings.filter(h => BigInt(h.eligibleUnits) > 0n).sort((a, b) => a.userId.localeCompare(b.userId)).map(h => {
      const atoms = (positive(lot.tokenAtoms) * BigInt(h.eligibleUnits) / total).toString();
      return { userId: h.userId, atoms, referenceUsd: lotUsd(atoms, lot.tokenAtoms, lot.usdMicros) };
    });
    const allocated = allocations.reduce((sum, a) => sum + BigInt(a.atoms), 0n);
    // Indivisible atoms stay explicitly in escrow. They are not a hidden fee or
    // awarded to the winner by an undocumented tie-break/rounding policy.
    return { lot, allocations, allocatedAtoms: allocated.toString(), remainingAtoms: (positive(lot.tokenAtoms) - allocated).toString(), feeAtoms: "0" as const };
  });
  return { version: "holdings-basket-v1", matchId: input.matchId, roomId: input.roomId, revision: input.revision, stateHash: input.stateHash, winnerId: state.winnerId,
    feePolicy: { ...PAYOUT_FEE, splitBps: { ...PAYOUT_FEE.splitBps } }, holdings, totalEligibleUnits: total.toString(), acceptedUsd, pools };
}
