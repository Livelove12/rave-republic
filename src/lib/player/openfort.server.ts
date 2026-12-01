import Openfort from "@openfort/openfort-node";
import { decodeWalletPublicKey } from "../solana/wallet-proof.ts";
import type { GameWalletProvider } from "./privy.server.ts";

/** Server-only Openfort credentials. No browser SDK, session token or keys. */
export type OpenfortConfig = { secretKey: string; walletSecret: string; appId: string };

export function openfortConfiguration(env: Record<string, string | undefined> = process.env): OpenfortConfig | null {
  const requested = env.EMBEDDED_WALLET_PROVIDER?.trim().toLowerCase();
  if (requested && requested !== "openfort") return null;
  const secretKey = (env.OPENFORT_SECRET_KEY || env.OPENFORT_API_KEY)?.trim();
  const walletSecret = env.OPENFORT_WALLET_SECRET?.trim();
  if (!secretKey || !walletSecret) return null;
  return { secretKey, walletSecret, appId: env.OPENFORT_APP_ID?.trim() || "openfort" };
}

export function createOpenfortProvider(config: OpenfortConfig): GameWalletProvider {
  // Never attach credentials or raw SDK errors to thrown errors or logs.
  const openfort = new Openfort(config.secretKey, { walletSecret: config.walletSecret });
  return {
    async ensureWallet(playerId) {
      try {
        const account = await openfort.accounts.solana.backend.create();
        const walletId = typeof account?.id === "string" ? account.id.trim() : "";
        const address = typeof account?.address === "string" ? account.address.trim() : "";
        if (!walletId) throw new Error("Wallet provider returned no account");
        decodeWalletPublicKey(address);
        return { provider: "openfort", appId: config.appId, userId: `openfort:${playerId}`, walletId, address };
      } catch {
        // Not even provider error strings enter app state, telemetry or logs.
        throw new Error("Wallet provider unavailable");
      }
    },
  };
}
