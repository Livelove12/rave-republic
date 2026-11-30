import type { AutomationAdapters } from "./automation.server.ts";
import { createMainnetVaultAdapters, readMainnetVaultConfig } from "./mainnet-vault-adapter.server.ts";
import { PAYMENT_BLOCKER } from "./readiness.ts";
import { heliusWagerRpc } from "../solana/helius-wagers.server.ts";
import { readWagerPrice } from "../solana/wager-prices.server.ts";

/** Returns the active Mainnet House-Vault adapter when explicitly configured,
 * otherwise remains fail-closed with no mock signer or treasury fallback. */
export function paymentAdapters(): AutomationAdapters {
  const transaction: AutomationAdapters["transaction"] = async (work) => {
    const { withSqlTransaction } = await import("../db.ts");
    return withSqlTransaction(work);
  };

  const mainnetCfg = readMainnetVaultConfig();
  if (mainnetCfg) {
    return createMainnetVaultAdapters(mainnetCfg, transaction!);
  }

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
      transaction,
    },
    baskets: {
      enabled: false, network: null, escrowProgram: null, onchainIdempotency: false,
      rpc: blocked, verifySettlement: blocked, submitWithdrawal: blocked, confirmWithdrawal: blocked,
      readPrice: token => readWagerPrice(token, heliusWagerRpc(token.network)),
      transaction,
    },
    directPayouts: {
      enabled: false,
      network: null,
      transaction,
      broadcastDirectPayout: blocked,
      confirmDirectPayout: blocked,
    },
    directEpochClaims: {
      enabled: false,
      mint: "",
      decimals: 6,
      epochTreasuryPubkey: "",
      transaction,
      broadcastAndConfirmEpochClaim: blocked,
    },
    exchangeBidEscrow: {
      enabled: false,
      network: null,
      bidEscrowPubkey: "",
      epochTreasuryPubkey: "",
      mint: "",
      decimals: 6,
      transaction,
      readLiveSplBalance: blocked,
      broadcastAndConfirmBidEscrowDeposit: blocked,
      releaseBidEscrowSplit: blocked,
      refundCancelledBidEscrow: blocked,
    },
    directTreasury: {
      mint: "",
      decimals: 6,
      centralBankTreasuryPubkey: "",
      transaction,
      readLiveSplBalance: blocked,
      broadcastAndConfirmTransfer: blocked,
    },
    directBacking: {
      enabled: false,
      mint: "",
      decimals: 6,
      roomBackingEscrowPubkey: "",
      transaction,
      readLiveSplBalance: blocked,
      broadcastAndConfirmStake: blocked,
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
      readPrice: token => readWagerPrice(token, heliusWagerRpc(token.network)),
      verifyDeposit: blocked,
      transaction,
    },
  };
}
