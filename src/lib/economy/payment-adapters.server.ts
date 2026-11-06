import type { AutomationAdapters } from "./automation.server.ts";
import { PAYMENT_BLOCKER } from "./readiness.ts";

/** There is deliberately no mock signer or generic treasury-transfer fallback.
 * Replace this only with the reviewed escrow program's verifier/dispatcher once
 * its deployment, mint, instruction ABI and settlement authority are approved.
 */
export function paymentAdapters(): AutomationAdapters {
  const blocked = async (): Promise<never> => { throw new Error(PAYMENT_BLOCKER); };
  return {
    enabled: false,
    asset: null,
    onchainIdempotency: false,
    verifySettlement: blocked,
    submitWithdrawal: blocked,
    confirmWithdrawal: blocked,
    discoverSettlements: blocked,
  };
}
