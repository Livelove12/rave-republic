import { randomUUID } from "node:crypto";
import type { Sql } from "../db.ts";
import { requireRealPlayer } from "./accounts.server.ts";
import { normalizeUsername } from "./usernames.ts";
import { decodeWalletPublicKey } from "../solana/wallet-proof.ts";
import { createPrivyProvider, privyConfiguration, type GameWalletProvider, type ProviderWallet } from "./privy.server.ts";
import { createOpenfortProvider, openfortConfiguration } from "./openfort.server.ts";

type Db = Pick<Sql, "query">;
type Transaction = <T>(work: (sql: Db) => Promise<T>) => Promise<T>;
export type GameWalletState = {
  status: "pending" | "provisioning" | "ready" | "retry" | "revoked";
  providerConfigured: boolean;
};

/** Public status deliberately excludes addresses and every provider identifier. */
export async function readGameWalletState(sql: Db, playerId: string, configured: boolean): Promise<GameWalletState> {
  requireRealPlayer(playerId);
  const [row] = await sql.query<{ status: GameWalletState["status"] }>(
    "SELECT e.status FROM player_embedded_wallets e JOIN player_accounts p USING(player_id) WHERE e.player_id=$1 AND p.status='active'", [playerId],
  );
  if (!row) throw new Error("Player account is unavailable");
  return { status: row.status, providerConfigured: configured };
}

/** Explicit provider selection wins; otherwise Privy, then Openfort, then none. */
export function defaultGameWalletProvider(): GameWalletProvider | null {
  const requested = process.env.EMBEDDED_WALLET_PROVIDER?.trim().toLowerCase();
  if (requested === "openfort") {
    const c = openfortConfiguration();
    return c ? createOpenfortProvider(c) : null;
  }
  if (requested === "privy") {
    const c = privyConfiguration();
    return c ? createPrivyProvider(c) : null;
  }
  if (requested) return null;
  const privy = privyConfiguration();
  if (privy) return createPrivyProvider(privy);
  const openfort = openfortConfiguration();
  return openfort ? createOpenfortProvider(openfort) : null;
}

export function isGameWalletProviderConfigured(): boolean {
  return Boolean(defaultGameWalletProvider());
}

/** Called only with server-verified provider data inside the lease transaction. */
async function recordWallet(sql: Db, playerId: string, lease: string, wallet: ProviderWallet) {
  decodeWalletPublicKey(wallet.address);
  const rows = await sql.query(
    `UPDATE player_embedded_wallets SET provider=$7,provider_app_id=$3,provider_user_id=$4,provider_wallet_id=$5,address=$6,
      status='ready',lease_id=NULL,retry_at=NULL,error_code=NULL,updated_at=clock_timestamp()
     WHERE player_id=$1 AND lease_id=$2 AND status='provisioning' AND address IS NULL RETURNING player_id`,
    [playerId, lease, wallet.appId, wallet.userId, wallet.walletId, wallet.address, wallet.provider ?? "privy"],
  );
  if (rows.length) await sql.query("INSERT INTO player_embedded_wallet_events(player_id,kind) VALUES($1,'provisioned')", [playerId]);
}

/** Durable, leased provisioning; no transaction or DB lock is held during HTTP. */
export async function ensureGameWallet(
  sql: Db, transaction: Transaction, playerId: string,
  provider: GameWalletProvider | null = defaultGameWalletProvider(),
): Promise<GameWalletState> {
  requireRealPlayer(playerId);
  const state = await readGameWalletState(sql, playerId, Boolean(provider));
  if (!provider || state.status === "ready" || state.status === "revoked") return state;
  const lease = randomUUID();
  const claimed = await sql.query(
    `UPDATE player_embedded_wallets e SET status='provisioning',lease_id=$2,retry_at=clock_timestamp()+interval '90 seconds',updated_at=clock_timestamp()
     FROM player_accounts p WHERE e.player_id=$1 AND p.player_id=e.player_id AND p.status='active' AND e.address IS NULL
       AND (e.status='pending' OR (e.status IN ('retry','provisioning') AND e.retry_at<=clock_timestamp())) RETURNING e.player_id`,
    [playerId, lease],
  );
  if (!claimed.length) return readGameWalletState(sql, playerId, true);
  try {
    const wallet = await provider.ensureWallet(playerId);
    await transaction(async local => {
      // Suspension during HTTP cannot create an active ownership record.
      const [player] = await local.query("SELECT player_id FROM player_accounts WHERE player_id=$1 AND status='active' FOR UPDATE", [playerId]);
      if (!player) throw new Error("Player unavailable");
      await recordWallet(local, playerId, lease, wallet);
    });
  } catch {
    // Persist only an allowlisted code, never thrown errors (may contain secrets).
    await sql.query(
      `UPDATE player_embedded_wallets SET status='retry',lease_id=NULL,error_code='provider_unavailable',
       retry_at=clock_timestamp()+interval '60 seconds',updated_at=clock_timestamp()
       WHERE player_id=$1 AND status='provisioning' AND lease_id=$2`, [playerId, lease],
    );
  }
  return readGameWalletState(sql, playerId, true);
}

/** Auth hooks are best effort; the durable intent survives crashes/provider outages. */
export async function provisionGameWalletAfterAuthentication(playerId: string): Promise<void> {
  if (!isGameWalletProviderConfigured()) return;
  try {
    const { getSql, withSqlTransaction } = await import("../db.ts");
    await ensureGameWallet(await getSql(), withSqlTransaction, playerId);
  } catch {
    // Do not turn an unavailable provider into a failed login or log credentials.
  }
}

export type SendTarget = { kind: "external"; address: string } | { kind: "player"; username: string; playerId: string; walletId: string };
/** Server-only resolution, not a public address directory and never a transaction authorization. */
export async function resolveGameWalletSendTarget(sql: Db, senderId: string, input: { kind: "external"; address: string } | { kind: "player"; username: string }): Promise<SendTarget> {
  requireRealPlayer(senderId);
  const state = await readGameWalletState(sql, senderId, true);
  if (state.status !== "ready") throw new Error("Your game wallet is not ready");
  if (input.kind === "external") {
    decodeWalletPublicKey(input.address);
    const [gameWallet] = await sql.query("SELECT 1 FROM player_embedded_wallets WHERE address=$1", [input.address]);
    if (gameWallet) throw new Error("Use a player's username to send to a game wallet");
    return { kind: "external", address: input.address };
  }
  const username = normalizeUsername(input.username);
  const [recipient] = await sql.query<{ player_id: string; provider_wallet_id: string }>(
    `SELECT p.player_id,e.provider_wallet_id FROM player_accounts p JOIN player_embedded_wallets e USING(player_id)
     WHERE p.status='active' AND p.username_chosen AND p.username=$1 AND e.status='ready'`, [username],
  );
  if (!recipient || recipient.player_id === senderId) throw new Error("Choose another player's current username");
  return { kind: "player", username, playerId: recipient.player_id, walletId: recipient.provider_wallet_id };
}
