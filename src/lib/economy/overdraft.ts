/** Real-asset game-wallet accounting, never practice GC or an external wallet.
 * Amounts are smallest units of ONE mint. The trusted server supplies balances
 * and persists every transition atomically with the match settlement.
 */
export const OVERDRAFT_POLICY = {
  maxBps: 2_000n,
  interestBps: 200n,
  unlockRequired: false,
} as const;

export interface GameWallet {
  /** Unreserved settled game proceeds only; excludes rewards and loan principal. */
  eligible: bigint;
  /** Collateral unavailable to withdrawals, purchases, staking and gameplay. */
  reserved: bigint;
  overdraft: Readonly<{ matchId: string; principal: bigint; interest: bigint }> | null;
}

function amount(value: bigint): void {
  if (typeof value !== "bigint" || value < 0n) throw new Error("Invalid game-wallet amount");
}

function validate(wallet: GameWallet): void {
  amount(wallet.eligible);
  amount(wallet.reserved);
  if (wallet.overdraft) {
    amount(wallet.overdraft.principal);
    amount(wallet.overdraft.interest);
    if (!wallet.overdraft.matchId.trim() || !wallet.overdraft.principal ||
        wallet.reserved < wallet.overdraft.principal + wallet.overdraft.interest)
      throw new Error("Unbacked overdraft");
  }
}

export function quoteOverdraft(wallet: GameWallet, principal?: bigint) {
  validate(wallet);
  if (wallet.overdraft) throw new Error("Overdraft already open");
  const maximum = wallet.eligible * OVERDRAFT_POLICY.maxBps / 10_000n;
  const requested = principal ?? maximum;
  amount(requested);
  if (!requested || requested > maximum) throw new Error("Overdraft exceeds 20% of eligible game-wallet funds");
  // Round up fractional atoms so tiny loans cannot evade the interest charge.
  const interest = (requested * OVERDRAFT_POLICY.interestBps + 9_999n) / 10_000n;
  const reserve = requested + interest;
  if (reserve > wallet.eligible) throw new Error("Insufficient repayment collateral");
  return Object.freeze({ principal: requested, interest, reserve });
}

/** Loan proceeds are returned separately for gameplay; never credit eligible. */
export function reserveOverdraft(wallet: GameWallet, matchId: string, principal?: bigint) {
  if (typeof matchId !== "string" || !matchId.trim()) throw new Error("Match required");
  const quote = quoteOverdraft(wallet, principal);
  return Object.freeze({
    gameplayPrincipal: quote.principal,
    wallet: Object.freeze({
      eligible: wallet.eligible - quote.reserve,
      reserved: wallet.reserved + quote.reserve,
      overdraft: Object.freeze({ matchId, principal: quote.principal, interest: quote.interest }),
    }),
  });
}

/** Repayment consumes pre-existing collateral even if this game's payout is zero.
 * Caller must consume a verified settlement receipt exactly once in the same DB
 * transaction. This function does not send tokens or authenticate a game result.
 */
export function settleOverdraft(wallet: GameWallet, matchId: string, payout: bigint) {
  validate(wallet);
  amount(payout);
  const loan = wallet.overdraft;
  if (!loan || loan.matchId !== matchId) throw new Error("Matching open overdraft required");
  return Object.freeze({
    principalRepaid: loan.principal,
    interestPaid: loan.interest,
    wallet: Object.freeze({
      eligible: wallet.eligible + payout,
      reserved: wallet.reserved - loan.principal - loan.interest,
      overdraft: null,
    }),
  });
}

/** Only for a verified cancellation before the loan is used in gameplay. */
export function cancelOverdraft(wallet: GameWallet, matchId: string): GameWallet {
  validate(wallet);
  const loan = wallet.overdraft;
  if (!loan || loan.matchId !== matchId) throw new Error("Matching open overdraft required");
  const reserve = loan.principal + loan.interest;
  return Object.freeze({ eligible: wallet.eligible + reserve, reserved: wallet.reserved - reserve, overdraft: null });
}
