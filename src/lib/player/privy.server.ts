import { createHash } from "node:crypto";
import { z } from "zod";
import { decodeWalletPublicKey } from "../solana/wallet-proof.ts";

/** Server-only, documented Privy REST boundaries. No browser wallet SDK or keys. */
export type ProviderWallet = {
  appId: string; userId: string; walletId: string; address: string;
  provider?: "privy" | "openfort" | "turnkey";
};
export type GameWalletProvider = { ensureWallet(playerId: string): Promise<ProviderWallet> };
type Config = { appId: string; appSecret: string; policyId: string };

export function privyConfiguration(): Config | null {
  const env = process.env;
  if (env.PRIVY_EMBEDDED_WALLETS_ENABLED !== "true") return null;
  const appId = env.PRIVY_APP_ID?.trim();
  const appSecret = env.PRIVY_APP_SECRET?.trim();
  const policyId = env.PRIVY_GAME_WALLET_POLICY_ID?.trim();
  if (!appId || !appSecret || !policyId) return null;
  return { appId, appSecret, policyId };
}

const linkedAccount = z.object({
  type: z.string(), custom_user_id: z.string().optional(), id: z.string().nullable().optional(),
  address: z.string().optional(), chain_type: z.string().optional(),
  wallet_client_type: z.string().optional(), connector_type: z.string().optional(),
  imported: z.boolean().optional(), user_can_sign: z.boolean().optional(),
});
const userSchema = z.object({ id: z.string().min(1), linked_accounts: z.array(linkedAccount), is_guest: z.literal(false) });
const walletSchema = z.object({
  id: z.string().min(1), address: z.string(), chain_type: z.literal("solana"),
  policy_ids: z.array(z.string()), additional_signers: z.array(z.unknown()),
  external_id: z.string().nullable().optional(),
});
const policySchema = z.object({
  id: z.string(), chain_type: z.literal("solana"),
  rules: z.array(z.object({ method: z.string(), action: z.string(), conditions: z.array(z.unknown()) })),
});

/** No RPC/spending/export permission is introduced by the identity rollout. */
function assertLockedPolicy(value: unknown, policyId: string) {
  const policy = policySchema.parse(value);
  if (policy.id !== policyId || policy.rules.some(rule => rule.action !== "DENY") ||
      !policy.rules.some(rule => rule.method === "*" && rule.action === "DENY" && rule.conditions.length === 0)) {
    throw new Error("Unapproved game wallet policy");
  }
}

/** Safe for lost replies beyond Privy's 24h idempotency window: external IDs are unique per app. */
export function gameWalletExternalId(playerId: string): string {
  return `game_${createHash("sha256").update(playerId).digest("hex").slice(0, 56)}`;
}

export function createPrivyProvider(config: Config, fetcher: typeof fetch = fetch): GameWalletProvider {
  // Never attach a raw provider response, thrown fetch error, or credentials to logs/errors.
  async function request(path: string, body?: unknown, allowMissing = false, key?: string): Promise<unknown | null> {
    const response = await fetcher(`https://api.privy.io/v1${path}`, {
      method: body === undefined ? "GET" : "POST", redirect: "error", cache: "no-store",
      signal: AbortSignal.timeout(8_000),
      headers: {
        Authorization: `Basic ${Buffer.from(`${config.appId}:${config.appSecret}`).toString("base64")}`,
        "privy-app-id": config.appId, "Content-Type": "application/json",
        ...(key ? { "privy-idempotency-key": key } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 404 && allowMissing) { await response.body?.cancel(); return null; }
    if (!response.ok) { await response.body?.cancel(); throw new Error("Wallet provider unavailable"); }
    return response.json();
  }
  const lookup = (playerId: string) => request("/users/custom_auth/id", { custom_user_id: playerId }, true);

  return {
    async ensureWallet(playerId) {
      try {
        await request(`/policies/${encodeURIComponent(config.policyId)}`).then(p => assertLockedPolicy(p, config.policyId));
        let rawUser = await lookup(playerId);
        if (!rawUser) {
          try {
            rawUser = await request("/users", {
              linked_accounts: [{ type: "custom_auth", custom_user_id: playerId }],
              wallets: [{ chain_type: "solana", policy_ids: [config.policyId] }],
            });
          } catch {
            // A concurrent creation or a lost success response must reconcile by
            // the immutable custom-auth subject, never by email or wallet address.
            rawUser = await lookup(playerId);
          }
        }
        let user = userSchema.parse(rawUser);
        const assertSubject = () => {
          if (!user.linked_accounts.some(a => a.type === "custom_auth" && a.custom_user_id === playerId)) {
            throw new Error("Wallet provider identity mismatch");
          }
        };
        assertSubject();
        const externalId = gameWalletExternalId(playerId);
        const embeddedAccounts = () => user.linked_accounts.filter(a => a.type === "wallet" && a.chain_type === "solana");
        if (embeddedAccounts().length === 0) {
          // Account may predate this integration. Deterministic external_id also
          // reconciles a wallet created successfully before our process died.
          const path = `/wallets/ext_wal_${externalId}`;
          let wallet = await request(path, undefined, true);
          if (!wallet) {
            try {
              wallet = await request("/wallets", {
                owner: { user_id: user.id }, chain_type: "solana",
                external_id: externalId, policy_ids: [config.policyId],
              }, false, externalId);
            } catch {
              wallet = await request(path, undefined, true);
              if (!wallet) throw new Error("Wallet provisioning requires reconciliation");
            }
          }
          // Never trust an external ID as ownership proof. Read the user's
          // provider-verified account list after creation/reconciliation.
          user = userSchema.parse(await lookup(playerId));
          assertSubject();
        }
        const accounts = embeddedAccounts();
        if (accounts.length !== 1) throw new Error("Ambiguous provider wallet identity");
        const account = accounts[0];
        if (!account.id || !account.address || account.imported !== false || account.user_can_sign !== true ||
            account.connector_type !== "embedded" || !["privy", "privy-v2"].includes(account.wallet_client_type ?? "")) {
          throw new Error("Not a provider-created user wallet");
        }
        const wallet = walletSchema.parse(await request(`/wallets/${encodeURIComponent(account.id)}`));
        if (wallet.id !== account.id || wallet.address !== account.address || wallet.additional_signers.length !== 0 ||
            wallet.policy_ids.length !== 1 || wallet.policy_ids[0] !== config.policyId) {
          throw new Error("Wallet controls do not match");
        }
        decodeWalletPublicKey(wallet.address);
        return { appId: config.appId, userId: user.id, walletId: wallet.id, address: wallet.address };
      } catch {
        // Not even provider error strings enter app state, telemetry or logs.
        throw new Error("Game wallet setup is temporarily unavailable");
      }
    },
  };
}
