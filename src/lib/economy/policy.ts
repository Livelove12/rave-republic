/** Approved rules only. No token supply, token price, match fee or APY inferred. */
export const ECONOMY_POLICY = {
  version: 1,
  bankSupplyReserveBps: 1_000,
  deductBankExpensesBeforeRewards: true,
  rewardEpochMs: 5 * 60 * 60 * 1_000,
  revenueBps: { bank: 4_000, mayor: 500, community: 2_500, house: 3_000 },
  bank: {
    apex: { supply: 30, rewardBps: 4_000 },
    executive: { supply: 30, rewardBps: 3_000 },
    department: { supply: 40, rewardBps: 3_000 },
  },
  mayorSupply: 2,
  communityLifetimeSupply: 200,
  loansEnabled: false,
  dailyBonusEnabled: false,
  tokenTransactionsEnabled: false,
} as const;

/** Per-pool, per-player card earning multiplier, in basis points.
 * A player holding 1–2 cards in a pool earns the full equal share. At 3+ cards
 * the first three earn 95% of their share and every card from the 4th onward
 * earns a flat 98%. Pools are counted separately: three Apex plus one Mayor is
 * an Apex group of three and a Mayor group of one. The unearned remainder stays
 * reserved in that pool; no other player's share is reduced.
 */
export function cardEarningBps(index: number, cards: number): number {
  if (!Number.isSafeInteger(index) || !Number.isSafeInteger(cards) || cards < 1 || index < 0 || index >= cards)
    throw new Error("Invalid card earning position");
  if (cards < 3) return 10_000;
  return index < 3 ? 9_500 : 9_800;
}

export type RevenuePool = keyof typeof ECONOMY_POLICY.revenueBps;
export type BankClass = keyof typeof ECONOMY_POLICY.bank;
export type RevenueAllocation = Record<RevenuePool, bigint> & { remainder: bigint };
