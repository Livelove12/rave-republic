export const PAYMENT_BLOCKER = "Real token payments require your new token mint and a deployed, reviewed escrow adapter. Practice GC and browser-reported results cannot fund this account.";

/** Supplying a token address alone must not turn a practice ledger into custody. */
export function paymentReadiness() {
  return { enabled: false as const, reason: PAYMENT_BLOCKER };
}

export function assertPaymentReadiness(): never {
  throw new Error(PAYMENT_BLOCKER);
}
