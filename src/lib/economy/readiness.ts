export const PAYMENT_BLOCKER =
  "Real token payments require your new token mint and a deployed, reviewed escrow adapter. Practice GC and browser-reported results cannot fund this account.";

/**
 * Synchronously detect whether opt-in Mainnet House-Vault mode is configured.
 * Strictly fails closed when any required secret or flag is missing.
 */
export function isMainnetVaultConfigured(
  env: Record<string, string | undefined> = typeof process !== "undefined" ? process.env : {},
): boolean {
  return Boolean(
    env.SOLANA_MAINNET_VAULT_ENABLED === "true" &&
      env.HELIUS_API_KEY?.trim() &&
      env.JUPITER_API_KEY?.trim() &&
      env.SOLANA_VAULT_SECRET_KEY?.trim() &&
      env.SOLANA_FEE_WALLET_ADDRESS?.trim(),
  );
}

/** Supplying a token address alone must not turn a practice ledger into custody. */
export function paymentReadiness() {
  if (isMainnetVaultConfigured()) {
    return {
      enabled: true as const,
      reason: "Mainnet SPL vault active (USDC, USDT & approved WL tokens).",
    };
  }
  return { enabled: false as const, reason: PAYMENT_BLOCKER };
}

export function assertPaymentReadiness(): void {
  if (!isMainnetVaultConfigured()) {
    throw new Error(PAYMENT_BLOCKER);
  }
}
