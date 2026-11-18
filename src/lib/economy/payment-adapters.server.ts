import type { AutomationAdapters } from "./automation.server.ts";
import { PAYMENT_BLOCKER } from "./readiness.ts";
import { heliusWagerRpc } from "../solana/helius-wagers.server.ts";
import { readWagerPrice } from "../solana/wager-prices.server.ts";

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
    overdrafts: {
      enabled: false, asset: null, onchainIdempotency: false,
      submit: blocked, confirm: blocked,
      transaction: async work => {
        const { withSqlTransaction } = await import("../db.ts");
        return withSqlTransaction(work);
      },
    },
    baskets: {
      enabled: false, network: null, escrowProgram: null, onchainIdempotency: false,
      rpc: blocked, verifySettlement: blocked, submitWithdrawal: blocked, confirmWithdrawal: blocked,
      readPrice: (token, now) => readWagerPrice(token, heliusWagerRpc(token.network), now),
      transaction: async work => {
        const { withSqlTransaction } = await import("../db.ts");
        return withSqlTransaction(work);
      },
    },
    wagering: {
      enabled: false,
      network: null,
      escrowProgram: null,
      supportsMultiAssetEscrow: false,
      rpc: blocked,
      onchainIdempotency: false,
      submitRefund: blocked,
      confirmRefund: blocked,
      readPrice: (token, now) => readWagerPrice(token, heliusWagerRpc(token.network), now),
      verifyDeposit: blocked,
      transaction: async (work) => {
        const { withSqlTransaction } = await import("../db.ts");
        return withSqlTransaction(work);
      },
    },
  };
}
