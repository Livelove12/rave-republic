import { createHash, timingSafeEqual } from "node:crypto";
import type { Sql } from "../db.ts";
import { TREASURY_PDA } from "../solana/encoding.ts";
import { readLiveSplTokenBalanceServer } from "../solana/external-rpc.server.ts";
import { isWagerSignature } from "../solana/helius-wagers.server.ts";
import { isSolanaAddress, type SolanaNetwork } from "../solana/network.ts";
import { MAINNET_USDC_MINT, MAINNET_USDT_MINT } from "../solana/spl-transfer.ts";
import { readGasRelayerConfig } from "../solana/embedded-signer.server.ts";
import { EconomyFundsError } from "./feature-purchases.server.ts";
import { readMainnetVaultConfig } from "./mainnet-vault-adapter.server.ts";
import {
  consumeClearedEconomySpend,
  getUsableClearedAllowance,
  ProvenanceAllowanceError,
  recordHeliusOutboundExit,
  type ClearedAllowanceSnapshot,
} from "./provenance-allowance.server.ts";

type Database = Pick<Sql, "query">;

export interface HeliusTokenTransfer {
  fromUserAccount?: string | null;
  toUserAccount?: string | null;
  fromTokenAccount?: string | null;
  toTokenAccount?: string | null;
  mint?: string | null;
  tokenAmount?: number | string | null;
  decimals?: number | null;
  rawTokenAmount?: {
    tokenAmount?: string | null;
    decimals?: number | null;
  } | null;
}

export interface HeliusEnhancedTransaction {
  signature?: string | null;
  slot?: number | null;
  timestamp?: number | null;
  transactionError?: unknown;
  tokenTransfers?: HeliusTokenTransfer[] | null;
}

export interface HeliusWebhookSummary {
  processed: number;
  recorded: number;
  duplicates: number;
  ignored: number;
}

export interface ClearedEconomyEligibilityResult {
  userId: string;
  embeddedPubkey: string;
  mint: string;
  liveOnChainSplBalanceAtoms: bigint;
  allowanceUsableAtoms: bigint;
  usableAtoms: bigint;
  usableClearedAtoms: bigint;
  requestedAtoms: bigint;
}

export type OnchainReceiptActionType =
  | "match_payout"
  | "exchange_trade"
  | "exchange_instant_buy"
  | "exchange_bid_accept"
  | "bank_right_buy"
  | "mortgage_disburse"
  | "foreclosure"
  | "backing_bet"
  | "backing_payout"
  | "epoch_claim";

export interface ConsumeProvenanceAllowanceResult {
  consumed: boolean;
  txSignature: string;
  spentAtoms: bigint;
  allowance: ClearedAllowanceSnapshot;
}

const DEFAULT_MINT_DECIMALS = new Map<string, number>([
  [MAINNET_USDC_MINT, 6],
  [MAINNET_USDT_MINT, 6],
  ["4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", 6],
  ["E93QG5hCWT3aEzU1gxQRyWhWCr6Ld4kGu8xi3LiT1F9L", 6],
]);

/**
 * Constant-time Helius webhook Authorization header check.
 * Fails closed unless a configured secret (>= 16 chars) matches exact header or `Bearer <secret>`.
 */
export function verifyHeliusWebhookAuth(
  header: string | null,
  secret: string | undefined = process.env.HELIUS_WEBHOOK_SECRET?.trim(),
): boolean {
  if (!secret || secret.length < 16 || !header || header.length > 1024) {
    return false;
  }
  const supplied = createHash("sha256").update(header.trim()).digest();
  const exactExpected = createHash("sha256").update(secret).digest();
  const bearerExpected = createHash("sha256").update(`Bearer ${secret}`).digest();
  return timingSafeEqual(supplied, exactExpected) || timingSafeEqual(supplied, bearerExpected);
}

/**
 * Collects all known protocol-controlled escrow, vault, relayer, and treasury Solana addresses.
 * Transfers from an embedded wallet TO any other address are classified as external exits.
 */
export async function collectProtocolEscrowAddresses(
  sql: Database,
  options?: {
    env?: Record<string, string | undefined>;
    extraProtocolAddresses?: ReadonlyArray<string>;
  },
): Promise<Set<string>> {
  const env = options?.env ?? process.env;
  const known = new Set<string>();
  const addIfValid = (candidate: string | null | undefined) => {
    if (typeof candidate === "string") {
      const trimmed = candidate.trim();
      if (isSolanaAddress(trimmed)) known.add(trimmed);
    }
  };

  addIfValid(TREASURY_PDA);
  addIfValid(env.SOLANA_FEE_WALLET_ADDRESS);
  addIfValid(env.SOLANA_VAULT_ADDRESS);
  addIfValid(env.SOLANA_GAS_RELAYER_ADDRESS);
  if (env.RAVE_PROTOCOL_ESCROW_ADDRESSES) {
    for (const part of env.RAVE_PROTOCOL_ESCROW_ADDRESSES.split(",")) {
      addIfValid(part);
    }
  }

  try {
    const vaultCfg = readMainnetVaultConfig(env);
    if (vaultCfg) {
      addIfValid(vaultCfg.vaultPubkey);
      addIfValid(vaultCfg.feeWalletPubkey);
    }
  } catch {
    // Ignore vault env conflicts during webhook address harvesting; fail closed in signer paths.
  }
  const relayerCfg = readGasRelayerConfig(env);
  if (relayerCfg) {
    addIfValid(relayerCfg.pubkey);
  }

  if (options?.extraProtocolAddresses) {
    for (const addr of options.extraProtocolAddresses) {
      addIfValid(addr);
    }
  }

  const [regs] = await sql.query<{
    has_asset_cfg: boolean;
    has_room_terms: boolean;
    has_deposits: boolean;
  }>(
    `SELECT
       to_regclass('economy_asset_config') IS NOT NULL AS has_asset_cfg,
       to_regclass('room_wager_terms') IS NOT NULL AS has_room_terms,
       to_regclass('wager_deposits') IS NOT NULL AS has_deposits`,
  );

  if (regs?.has_asset_cfg) {
    const rows = await sql.query<{ escrow_program: string }>(
      "SELECT DISTINCT escrow_program FROM economy_asset_config",
    );
    for (const r of rows) addIfValid(r.escrow_program);
  }
  if (regs?.has_room_terms) {
    const rows = await sql.query<{ escrow_program: string }>(
      "SELECT DISTINCT escrow_program FROM room_wager_terms",
    );
    for (const r of rows) addIfValid(r.escrow_program);
  }
  if (regs?.has_deposits) {
    const rows = await sql.query<{ vault_owner: string | null }>(
      "SELECT DISTINCT receipt->>'vaultOwner' AS vault_owner FROM wager_deposits WHERE receipt ? 'vaultOwner'",
    );
    for (const r of rows) addIfValid(r.vault_owner);
  }

  return known;
}

function expandScientificDecimal(raw: string): string | null {
  const match = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(raw.trim());
  if (!match) return null;
  const intPart = match[1]!;
  const fracPart = match[2] ?? "";
  const exp = match[3] ? Number.parseInt(match[3], 10) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 40) return null;

  const digits = `${intPart}${fracPart}`;
  const decimalPos = intPart.length + exp;
  if (decimalPos <= 0) {
    return `0.${"0".repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${digits}${"0".repeat(decimalPos - digits.length)}`;
  }
  return `${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

/**
 * Convert a Helius `tokenTransfer` entry into exact integer SPL atoms using
 * `rawTokenAmount.tokenAmount` first, then fixed decimal string scaling.
 */
export function parseHeliusTransferAtoms(
  transfer: HeliusTokenTransfer,
  fallbackDecimals: number,
): bigint {
  const raw = transfer.rawTokenAmount?.tokenAmount;
  if (typeof raw === "string" && /^\d{1,78}$/.test(raw.trim())) {
    return BigInt(raw.trim());
  }

  const rawAmt = transfer.tokenAmount;
  if (rawAmt === null || rawAmt === undefined) return 0n;
  const strAmt = typeof rawAmt === "number" ? (Number.isFinite(rawAmt) ? String(rawAmt) : "") : rawAmt.trim();
  if (!strAmt || strAmt.startsWith("-")) return 0n;

  const expanded = expandScientificDecimal(strAmt);
  if (!expanded) return 0n;

  const decimals = transfer.rawTokenAmount?.decimals ?? transfer.decimals ?? fallbackDecimals;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    return 0n;
  }

  const [wholePart = "0", fracPart = ""] = expanded.split(".");
  const normalizedFrac = fracPart.slice(0, decimals).padEnd(decimals, "0");
  const combined = `${wholePart}${normalizedFrac}`.replace(/^0+/, "") || "0";
  return BigInt(combined);
}

/**
 * Process a Helius Enhanced Transaction Webhook payload for monitored `player_embedded_wallets`.
 * Inserts into `helius_outbound_events` first (`ON CONFLICT DO NOTHING`) inside the transaction
 * so retried/duplicate webhook deliveries never double-decrement `cleared_provenance_allowance`.
 */
export async function processHeliusOutboundWebhook(
  sql: Database,
  payload: HeliusEnhancedTransaction | HeliusEnhancedTransaction[],
  options?: {
    now?: number;
    protocolAddresses?: ReadonlySet<string>;
    extraProtocolAddresses?: ReadonlyArray<string>;
    env?: Record<string, string | undefined>;
    transaction?: <T>(work: (tx: Database) => Promise<T>) => Promise<T>;
  },
): Promise<HeliusWebhookSummary> {
  const events = Array.isArray(payload) ? payload : [payload];
  const now = options?.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new Error("Invalid webhook processing timestamp");
  }

  const summary: HeliusWebhookSummary = {
    processed: events.length,
    recorded: 0,
    duplicates: 0,
    ignored: 0,
  };
  if (events.length === 0) return summary;

  const protocolAddresses = options?.protocolAddresses
    ? new Set(options.protocolAddresses)
    : await collectProtocolEscrowAddresses(sql, {
        env: options?.env,
        extraProtocolAddresses: options?.extraProtocolAddresses,
      });

  const mintDecimals = new Map<string, number>(DEFAULT_MINT_DECIMALS);
  const [tokReg] = await sql.query<{ has_tokens: boolean }>(
    "SELECT to_regclass('wager_supported_tokens') IS NOT NULL AS has_tokens",
  );
  if (tokReg?.has_tokens) {
    const tokenRows = await sql.query<{ mint: string; decimals: number }>(
      "SELECT mint, decimals FROM wager_supported_tokens",
    );
    for (const t of tokenRows) {
      if (isSolanaAddress(t.mint) && Number.isInteger(t.decimals)) {
        mintDecimals.set(t.mint, Number(t.decimals));
      }
    }
  }

  const candidateSenders = new Set<string>();
  for (const ev of events) {
    if (!ev || ev.transactionError != null || !Array.isArray(ev.tokenTransfers)) continue;
    for (const tr of ev.tokenTransfers) {
      if (typeof tr?.fromUserAccount === "string" && isSolanaAddress(tr.fromUserAccount)) {
        candidateSenders.add(tr.fromUserAccount);
      }
    }
  }

  if (candidateSenders.size === 0) {
    summary.ignored = events.length;
    return summary;
  }

  const embeddedRows = await sql.query<{ address: string }>(
    `SELECT address
       FROM player_embedded_wallets
      WHERE address = ANY($1::text[])
        AND status IN ('ready', 'revoked')`,
    [[...candidateSenders]],
  );
  const monitoredEmbedded = new Set(embeddedRows.map((r) => r.address));

  if (monitoredEmbedded.size === 0) {
    summary.ignored = events.length;
    return summary;
  }

  const runTx = options?.transaction ?? (async <T>(work: (tx: Database) => Promise<T>) => work(sql));

  for (const ev of events) {
    if (
      !ev ||
      ev.transactionError != null ||
      typeof ev.signature !== "string" ||
      !isWagerSignature(ev.signature) ||
      !Array.isArray(ev.tokenTransfers) ||
      ev.tokenTransfers.length === 0
    ) {
      summary.ignored++;
      continue;
    }

    // Aggregate outbound external transfers in this tx by (embeddedPubkey, mint)
    const legs = new Map<string, { embeddedPubkey: string; mint: string; amountAtoms: bigint }>();
    for (const tr of ev.tokenTransfers) {
      const fromOwner = tr?.fromUserAccount ?? null;
      const toOwner = tr?.toUserAccount ?? null;
      const mint = tr?.mint ?? null;
      if (!fromOwner || !monitoredEmbedded.has(fromOwner)) continue;
      if (!mint || !isSolanaAddress(mint)) continue;
      // Same-owner self-transfers or protocol-bound escrow/treasury transfers stay internal.
      if (toOwner === fromOwner) continue;
      if (toOwner && protocolAddresses.has(toOwner)) continue;

      const atoms = parseHeliusTransferAtoms(tr, mintDecimals.get(mint) ?? 6);
      if (atoms <= 0n) continue;

      const key = `${fromOwner}\0${mint}`;
      const existing = legs.get(key) ?? { embeddedPubkey: fromOwner, mint, amountAtoms: 0n };
      existing.amountAtoms += atoms;
      legs.set(key, existing);
    }

    if (legs.size === 0) {
      summary.ignored++;
      continue;
    }

    const orderedLegs = [...legs.values()].sort(
      (a, b) => a.embeddedPubkey.localeCompare(b.embeddedPubkey) || a.mint.localeCompare(b.mint),
    );
    const eventTimeMs =
      typeof ev.timestamp === "number" && Number.isFinite(ev.timestamp) && ev.timestamp > 0
        ? ev.timestamp < 10_000_000_000
          ? Math.trunc(ev.timestamp * 1000)
          : Math.trunc(ev.timestamp)
        : now;

    const txSig = ev.signature;
    const outcome = await runTx(async (txSql) => {
      if (orderedLegs.length === 1) {
        const leg = orderedLegs[0]!;
        return recordHeliusOutboundExit(txSql, {
          txSignature: txSig,
          embeddedPubkey: leg.embeddedPubkey,
          mint: leg.mint,
          amountAtoms: leg.amountAtoms,
          processedAt: eventTimeMs,
        });
      }

      // Multi-leg transaction: use primary tx_signature insert as atomic idempotency gate,
      // then apply each aggregated (embeddedPubkey, mint) deduction once.
      const primary = orderedLegs[0]!;
      const inserted = await txSql.query<{ tx_signature: string }>(
        `INSERT INTO helius_outbound_events (tx_signature, embedded_pubkey, mint, amount_atoms, processed_at)
         VALUES ($1, $2, $3, $4::numeric, $5)
         ON CONFLICT (tx_signature) DO NOTHING
         RETURNING tx_signature`,
        [
          txSig,
          primary.embeddedPubkey,
          primary.mint,
          primary.amountAtoms.toString(),
          eventTimeMs,
        ],
      );
      if (inserted.length === 0) {
        return { recorded: false };
      }

      for (const leg of orderedLegs) {
        const rows = await txSql.query<{ user_id: string }>(
          `SELECT user_id
             FROM cleared_provenance_allowance
            WHERE embedded_pubkey = $1 AND mint = $2
            ORDER BY user_id COLLATE "C"
            FOR UPDATE`,
          [leg.embeddedPubkey, leg.mint],
        );
        for (const r of rows) {
          await txSql.query(
            `UPDATE cleared_provenance_allowance
                SET total_exited_external_atoms = total_exited_external_atoms + $3::numeric,
                    updated_at = GREATEST(updated_at, $4::bigint)
              WHERE user_id = $1 AND mint = $2`,
            [r.user_id, leg.mint, leg.amountAtoms.toString(), eventTimeMs],
          );
        }
      }
      return { recorded: true };
    });

    if (outcome.recorded) {
      summary.recorded++;
    } else {
      summary.duplicates++;
    }
  }

  return summary;
}

/**
 * HTTP request handler for `/api/webhooks/helius-outbound`.
 * Authenticates Helius Authorization header, parses Enhanced Transaction payloads,
 * and delegates to `processHeliusOutboundWebhook` with DB transactions kept RPC-free.
 */
export async function handleHeliusOutboundWebhook(
  request: Request,
  deps?: {
    secret?: string;
    sql?: Database;
    transaction?: <T>(work: (tx: Database) => Promise<T>) => Promise<T>;
    extraProtocolAddresses?: ReadonlyArray<string>;
    now?: number;
  },
): Promise<Response> {
  const respond = (data: unknown, status: number) =>
    Response.json(data, { status, headers: { "Cache-Control": "no-store" } });

  if (request.method.toUpperCase() !== "POST") {
    return respond({ error: "Method not allowed" }, 405);
  }

  const secret = deps?.secret ?? process.env.HELIUS_WEBHOOK_SECRET?.trim();
  if (!secret || secret.length < 16) {
    return respond({ error: "Helius webhook authorization is not configured" }, 503);
  }

  if (!verifyHeliusWebhookAuth(request.headers.get("authorization"), secret)) {
    return respond({ error: "Unauthorized" }, 401);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return respond({ error: "Malformed JSON webhook payload" }, 400);
  }

  if (!body || (typeof body !== "object" && !Array.isArray(body))) {
    return respond({ error: "Invalid Helius Enhanced Transaction payload" }, 400);
  }

  try {
    let sql = deps?.sql;
    let transaction = deps?.transaction;
    if (!sql || !transaction) {
      const dbMod = await import("../db.ts");
      sql = sql ?? (await dbMod.getSql());
      transaction = transaction ?? dbMod.withSqlTransaction;
    }

    const summary = await processHeliusOutboundWebhook(
      sql,
      body as HeliusEnhancedTransaction | HeliusEnhancedTransaction[],
      {
        now: deps?.now,
        extraProtocolAddresses: deps?.extraProtocolAddresses,
        transaction,
      },
    );
    return respond({ ok: true, ...summary }, 200);
  } catch (error) {
    console.error("[helius-webhook] Outbound webhook processing failed", error);
    return respond({ error: "Webhook processing failed" }, 500);
  }
}

/**
 * Query the live on-chain SPL Token + Token-2022 balance (in exact base atoms) held by
 * a player's embedded Solana wallet for `mint` via `external-rpc.server.ts`.
 * Strictly call outside DB transactions.
 */
export async function readLiveOnChainSplBalanceAtoms(
  embeddedPubkey: string,
  mint: string,
  network: SolanaNetwork = "mainnet-beta",
  fallbackRpcUrl?: string,
): Promise<bigint> {
  if (!isSolanaAddress(embeddedPubkey) || !isSolanaAddress(mint)) {
    throw new EconomyFundsError("UNCLEARED_FUNDS_RESTRICTED: Invalid Solana wallet or mint address");
  }
  return readLiveSplTokenBalanceServer({
    address: embeddedPubkey,
    mint,
    network,
    fallbackRpcUrl,
  });
}

/**
 * Strict Non-Custodial Provenance Gatekeeper.
 * Computes `usable_cleared_atoms = min(liveOnChainSplBalance, max(0, total_cleared_in - total_spent_in_economy - total_exited_external))`
 * and rejects with `UNCLEARED_FUNDS_RESTRICTED` if `requestedAtoms > usable_cleared_atoms`.
 */
export async function assertClearedEconomyEligibility(
  sql: Database,
  userId: string,
  mint: string,
  requestedAtoms: bigint | string,
  options?: {
    network?: SolanaNetwork;
    fallbackRpcUrl?: string;
    liveOnChainSplBalanceAtoms?: bigint | string;
    readLiveSplBalance?: (embeddedPubkey: string, mint: string) => Promise<bigint>;
  },
): Promise<ClearedEconomyEligibilityResult> {
  if (typeof userId !== "string" || !userId.trim() || !isSolanaAddress(mint)) {
    throw new EconomyFundsError("UNCLEARED_FUNDS_RESTRICTED: Valid userId and SPL mint are required");
  }

  let requested: bigint;
  try {
    requested = typeof requestedAtoms === "bigint" ? requestedAtoms : BigInt(requestedAtoms);
  } catch {
    throw new EconomyFundsError("UNCLEARED_FUNDS_RESTRICTED: Requested atoms must be a positive integer");
  }
  if (requested <= 0n) {
    throw new EconomyFundsError("UNCLEARED_FUNDS_RESTRICTED: Requested economy spend must exceed 0 atoms");
  }

  let snapshot: ClearedAllowanceSnapshot;
  try {
    snapshot = await getUsableClearedAllowance(sql, userId, mint);
  } catch (err) {
    if (err instanceof ProvenanceAllowanceError && err.code === "ALLOWANCE_RECORD_NOT_FOUND") {
      throw new EconomyFundsError(
        "UNCLEARED_FUNDS_RESTRICTED: Direct outside deposits to the embedded wallet cannot bypass the Monopoly board — only tokens backed by finished match settlement signatures are eligible for the economy",
      );
    }
    throw new EconomyFundsError(
      err instanceof Error
        ? `UNCLEARED_FUNDS_RESTRICTED: ${err.message}`
        : "UNCLEARED_FUNDS_RESTRICTED: Unable to verify cleared provenance allowance",
    );
  }

  const [embReg] = await sql.query<{ has_embedded: boolean }>(
    "SELECT to_regclass('player_embedded_wallets') IS NOT NULL AS has_embedded",
  );
  if (embReg?.has_embedded) {
    const [embRow] = await sql.query<{ address: string | null; status: string }>(
      "SELECT address, status FROM player_embedded_wallets WHERE player_id = $1",
      [userId],
    );
    if (embRow && (embRow.status !== "ready" || embRow.address !== snapshot.embeddedPubkey)) {
      throw new EconomyFundsError(
        "UNCLEARED_FUNDS_RESTRICTED: Embedded wallet must be active and match your verified cleared settlement wallet before spending in the economy",
      );
    }
  }

  let liveBalance: bigint;
  if (options?.liveOnChainSplBalanceAtoms !== undefined) {
    liveBalance =
      typeof options.liveOnChainSplBalanceAtoms === "bigint"
        ? options.liveOnChainSplBalanceAtoms
        : BigInt(options.liveOnChainSplBalanceAtoms);
  } else if (options?.readLiveSplBalance) {
    liveBalance = await options.readLiveSplBalance(snapshot.embeddedPubkey, mint);
  } else {
    liveBalance = await readLiveOnChainSplBalanceAtoms(
      snapshot.embeddedPubkey,
      mint,
      options?.network ?? "mainnet-beta",
      options?.fallbackRpcUrl,
    );
  }

  if (liveBalance < 0n) {
    liveBalance = 0n;
  }

  const allowanceUsableAtoms = snapshot.usableAllowanceAtoms > 0n ? snapshot.usableAllowanceAtoms : 0n;
  const usableAtoms = liveBalance < allowanceUsableAtoms ? liveBalance : allowanceUsableAtoms;

  if (requested > usableAtoms) {
    throw new EconomyFundsError(
      `UNCLEARED_FUNDS_RESTRICTED: Direct outside deposits to the embedded wallet cannot bypass the Monopoly board — only tokens backed by finished match settlement signatures are eligible for the economy (requested ${requested.toString()} atoms > usable cleared ${usableAtoms.toString()}; on-chain: ${liveBalance.toString()}, allowance: ${allowanceUsableAtoms.toString()})`,
    );
  }

  return {
    userId,
    embeddedPubkey: snapshot.embeddedPubkey,
    mint,
    liveOnChainSplBalanceAtoms: liveBalance,
    allowanceUsableAtoms,
    usableAtoms,
    usableClearedAtoms: usableAtoms,
    requestedAtoms: requested,
  };
}

/**
 * Atomically consume `spentAtoms` from `cleared_provenance_allowance` inside the caller's
 * confirmation transaction once an on-chain economy transaction confirms.
 * When `options.slot` is provided, uses `onchain_economy_receipts(tx_signature)` (`ON CONFLICT DO NOTHING`)
 * as an atomic idempotency gate so duplicate confirmation replays never double-consume allowance.
 */
export async function consumeProvenanceAllowance(
  sql: Database,
  userId: string,
  mint: string,
  spentAtoms: bigint | string,
  txSignature: string,
  options?: {
    slot?: number;
    actionType?: OnchainReceiptActionType;
    now?: number;
  },
): Promise<ConsumeProvenanceAllowanceResult> {
  if (typeof userId !== "string" || !userId.trim() || !isSolanaAddress(mint)) {
    throw new EconomyFundsError("UNCLEARED_FUNDS_RESTRICTED: Valid userId and SPL mint are required");
  }
  if (typeof txSignature !== "string" || !isWagerSignature(txSignature)) {
    throw new EconomyFundsError("UNCLEARED_FUNDS_RESTRICTED: Valid confirmed Solana transaction signature is required");
  }

  let spent: bigint;
  try {
    spent = typeof spentAtoms === "bigint" ? spentAtoms : BigInt(spentAtoms);
  } catch {
    throw new EconomyFundsError("UNCLEARED_FUNDS_RESTRICTED: Spent atoms must be a positive integer");
  }
  if (spent <= 0n) {
    throw new EconomyFundsError("UNCLEARED_FUNDS_RESTRICTED: Spent atoms must exceed 0");
  }

  const now = options?.now ?? Date.now();
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new EconomyFundsError("UNCLEARED_FUNDS_RESTRICTED: Invalid consumption timestamp");
  }

  await sql.query("SELECT pg_advisory_xact_lock(hashtext('provenance-spend:' || $1)::bigint)", [txSignature]);

  if (options?.slot !== undefined) {
    if (!Number.isSafeInteger(options.slot) || options.slot <= 0) {
      throw new EconomyFundsError("UNCLEARED_FUNDS_RESTRICTED: Positive confirmed Solana slot is required");
    }
    const actionType = options.actionType ?? "exchange_instant_buy";
    const insertedReceipt = await sql.query<{ receipt_id: string }>(
      `INSERT INTO onchain_economy_receipts (
         action_type, user_id, mint, amount_atoms, tx_signature, slot, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (tx_signature) DO NOTHING
       RETURNING receipt_id::text AS receipt_id`,
      [actionType, userId, mint, spent.toString(), txSignature, options.slot, now],
    );
    if (insertedReceipt.length === 0) {
      const existingAllowance = await getUsableClearedAllowance(sql, userId, mint);
      return {
        consumed: false,
        txSignature,
        spentAtoms: spent,
        allowance: existingAllowance,
      };
    }
  }

  try {
    const allowance = await consumeClearedEconomySpend(sql, {
      userId,
      mint,
      amountAtoms: spent,
      now,
    });
    return {
      consumed: true,
      txSignature,
      spentAtoms: spent,
      allowance,
    };
  } catch (err) {
    if (err instanceof ProvenanceAllowanceError) {
      throw new EconomyFundsError(
        `UNCLEARED_FUNDS_RESTRICTED: Direct outside deposits to the embedded wallet cannot bypass the Monopoly board — ${err.message}`,
      );
    }
    throw err;
  }
}
