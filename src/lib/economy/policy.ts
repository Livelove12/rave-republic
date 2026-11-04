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

export type RevenuePool = keyof typeof ECONOMY_POLICY.revenueBps;
export type BankClass = keyof typeof ECONOMY_POLICY.bank;
export type RevenueAllocation = Record<RevenuePool, bigint> & { remainder: bigint };
