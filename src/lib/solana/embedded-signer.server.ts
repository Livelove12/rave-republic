import { randomUUID } from "node:crypto";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { requireRealPlayer } from "../player/accounts.server.ts";
import { createPrivyProvider, privyConfiguration } from "../player/privy.server.ts";
import { isSolanaAddress, type SolanaNetwork } from "./network.ts";
import {
  createAssociatedTokenAccountIdempotentIx,
  createMemoIx,
  createTransferCheckedIx,
  deriveAssociatedTokenAddress,
  parseSolanaSecretKey,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "./spl-transfer.ts";

export type EmbeddedSignerErrorCode =
  | "EMBEDDED_WALLET_NOT_READY"
  | "WALLET_SEPARATION_VIOLATION"
  | "GAS_SPONSORSHIP_FORBIDDEN"
  | "RELAYER_NOT_CONFIGURED"
  | "INSUFFICIENT_USER_SOL_FOR_GAS"
  | "INVALID_SPLIT_PARAMS"
  | "INVALID_MEMO"
  | "PRIVY_SIGNING_UNAVAILABLE"
  | "SIGNER_PROVIDER_UNAVAILABLE";

export class EmbeddedSignerError extends Error {
  readonly code: EmbeddedSignerErrorCode;

  constructor(code: EmbeddedSignerErrorCode, message: string) {
    super(message);
    this.name = "EmbeddedSignerError";
    this.code = code;
  }
}

/**
 * Non-custodial custody invariant:
 * - Idle `cleared_funds` live 100% on-chain in the player's own Privy embedded Solana wallet.
 * - Only active in-flight stakes sit temporarily in isolated protocol escrows until settlement.
 */
export const NON_CUSTODIAL_BOUNDARY = {
  idleFundsCustody: "player_embedded_wallet",
  inflightEscrowScopes: ["room_escrow", "backing_escrow", "exchange_bid_escrow"],
} as const;

export const ESTIMATED_SOL_BASE_FEE_LAMPORTS = 5_000n;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

export type SponsoredGasActionType =
  | "match_payout"
  | "backing_payout"
  | "exchange_instant_buy"
  | "exchange_bid_accept"
  | "bank_right_buy"
  | "foreclosure"
  | "epoch_claim";

export type UserPaidGasActionType =
  | "external_wallet_withdrawal"
  | "send_to_external_wallet"
  | "exchange_bid_cancel"
  | "exchange_bid_escrow"
  | "room_escrow_entry"
  | "backing_escrow_entry"
  | "mortgage_disburse";

export type EmbeddedSignerActionType = SponsoredGasActionType | UserPaidGasActionType;

export const SPONSORED_GAS_ACTIONS: ReadonlySet<string> = new Set<SponsoredGasActionType>([
  "match_payout",
  "backing_payout",
  "exchange_instant_buy",
  "exchange_bid_accept",
  "bank_right_buy",
  "foreclosure",
  "epoch_claim",
]);

const SOLANA_CAIP2_BY_NETWORK: Record<SolanaNetwork, string> = {
  "mainnet-beta": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  devnet: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
};

export type EmbeddedWalletProviderName = "privy" | "turnkey" | "openfort";

export const SUPPORTED_EMBEDDED_PROVIDERS: ReadonlySet<EmbeddedWalletProviderName> = new Set([
  "privy",
  "turnkey",
  "openfort",
]);

export interface EmbeddedCustodyCapabilities {
  custody: "non_custodial_ed25519";
  keyExportable: true;
  externalTransferGate: "none";
  provider: EmbeddedWalletProviderName;
}

export interface ProvisionedEmbeddedWallet {
  provider: EmbeddedWalletProviderName;
  appId: string;
  providerUserId: string;
  providerWalletId: string;
  address: string;
  keyExportSupported: true;
  zeroWithdrawalGate: true;
}

export interface EmbeddedWalletSignRequest {
  wallet: EmbeddedWalletRecord;
  serializedTransactionBase64: string;
  network: SolanaNetwork;
  idempotencyKey: string;
  /** Optional provider-scoped session/delegation token (Turnkey / Openfort / Privy session signers). */
  sessionToken?: string;
}

/**
 * Provider-agnostic non-custodial Ed25519 embedded wallet signer adapter.
 * Compatible with Privy, Turnkey, and Openfort Solana session signers.
 */
export interface EmbeddedWalletSignerAdapter {
  readonly provider: EmbeddedWalletProviderName;
  provisionWallet(playerId: string): Promise<ProvisionedEmbeddedWallet>;
  signTransaction(request: EmbeddedWalletSignRequest): Promise<{ signedTransactionBase64: string }>;
  describeCustodyCapabilities(): EmbeddedCustodyCapabilities;
}

export interface EmbeddedWalletRecord {
  playerId: string;
  provider: EmbeddedWalletProviderName;
  providerWalletId: string;
  address: string;
  status: "ready";
}

/**
 * Resolve an active player's provisioned non-custodial embedded Solana wallet from `player_embedded_wallets`.
 * Fails closed unless status is `'ready'` and verifies separation from external `verified_wallets`.
 */
export async function resolvePlayerEmbeddedWallet(
  sql: Pick<Sql, "query">,
  playerId: string,
): Promise<EmbeddedWalletRecord> {
  requireRealPlayer(playerId);

  const [row] = await sql.query<{
    player_id: string;
    provider: string;
    provider_wallet_id: string | null;
    address: string | null;
    status: string;
  }>(
    `SELECT e.player_id, e.provider, e.provider_wallet_id, e.address, e.status
       FROM player_embedded_wallets e
       JOIN player_accounts p USING (player_id)
      WHERE e.player_id = $1
        AND p.status = 'active'`,
    [playerId],
  );

  if (
    !row ||
    row.status !== "ready" ||
    !SUPPORTED_EMBEDDED_PROVIDERS.has(row.provider as EmbeddedWalletProviderName) ||
    !row.provider_wallet_id ||
    !row.address ||
    !isSolanaAddress(row.address)
  ) {
    throw new EmbeddedSignerError(
      "EMBEDDED_WALLET_NOT_READY",
      "Player embedded Solana wallet is not provisioned and ready.",
    );
  }

  const [externalOverlap] = await sql.query<{ pubkey: string }>(
    "SELECT pubkey FROM verified_wallets WHERE pubkey = $1 LIMIT 1",
    [row.address],
  );
  if (externalOverlap) {
    throw new EmbeddedSignerError(
      "WALLET_SEPARATION_VIOLATION",
      "Embedded wallet address conflicts with an external verified wallet.",
    );
  }

  return {
    playerId: row.player_id,
    provider: row.provider as EmbeddedWalletProviderName,
    providerWalletId: row.provider_wallet_id,
    address: row.address,
    status: "ready",
  };
}

/**
 * SOL Gas Sponsorship Guardrail.
 * - Sponsors fee (~5,000 lamports) ONLY for protocol-settled / revenue-generating flows:
 *   funded match payouts, matched Boardwalk Exchange trades (`exchange_instant_buy`,
 *   `exchange_bid_accept`), foreclosures, and 5-hour epoch claims.
 * - Strictly refuses sponsorship (`false`) for external withdrawals (`external_wallet_withdrawal`,
 *   `send_to_external_wallet`), cancelling open Exchange bids (`exchange_bid_cancel`),
 *   and all other/unknown actions to prevent relayer spam-drain attacks.
 */
export function shouldSponsorGas(actionType: EmbeddedSignerActionType | string): boolean {
  return SPONSORED_GAS_ACTIONS.has(actionType);
}

export interface SplFeeOffsetInput {
  recipientOwner: string;
  amountAtoms: bigint | string;
  createAtaIfMissing?: boolean;
}

export interface GasPayerPolicy {
  sponsored: boolean;
  mode: "protocol_sponsored" | "user_sol" | "user_spl_fee_offset";
  feePayer: string;
  estimatedFeeLamports: bigint;
  splFeeOffset: {
    recipientOwner: string;
    amountAtoms: bigint;
    createAtaIfMissing: boolean;
  } | null;
}

/**
 * Resolve the enforced Solana transaction feePayer and gas mode for an embedded-wallet operation.
 * Prevents relayer drain by rejecting sponsored/relayer feePayer overrides on user-paid actions
 * unless an explicit SPL fee offset transfer is included atomically in the transaction.
 */
export function resolveGasPayerPolicy(params: {
  actionType: EmbeddedSignerActionType | string;
  userEmbeddedPubkey: string;
  protocolRelayerPubkey?: string;
  requestedFeePayer?: string;
  userSolBalanceLamports?: bigint;
  minSolLamports?: bigint;
  splFeeOffset?: SplFeeOffsetInput | null;
}): GasPayerPolicy {
  if (!isSolanaAddress(params.userEmbeddedPubkey)) {
    throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Invalid user embedded Solana public key.");
  }

  if (shouldSponsorGas(params.actionType)) {
    const feePayer = params.requestedFeePayer ?? params.protocolRelayerPubkey;
    if (!feePayer || !isSolanaAddress(feePayer)) {
      throw new EmbeddedSignerError(
        "RELAYER_NOT_CONFIGURED",
        `Sponsored action '${params.actionType}' requires a valid protocol relayer feePayer.`,
      );
    }
    return {
      sponsored: true,
      mode: "protocol_sponsored",
      feePayer,
      estimatedFeeLamports: ESTIMATED_SOL_BASE_FEE_LAMPORTS,
      splFeeOffset: null,
    };
  }

  if (params.splFeeOffset) {
    if (
      !isSolanaAddress(params.splFeeOffset.recipientOwner) ||
      params.splFeeOffset.recipientOwner === params.userEmbeddedPubkey
    ) {
      throw new EmbeddedSignerError(
        "INVALID_SPLIT_PARAMS",
        "SPL gas fee offset recipient must be a valid distinct Solana address.",
      );
    }
    let offsetAtoms: bigint;
    try {
      offsetAtoms =
        typeof params.splFeeOffset.amountAtoms === "bigint"
          ? params.splFeeOffset.amountAtoms
          : BigInt(params.splFeeOffset.amountAtoms);
    } catch {
      throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Invalid SPL gas fee offset amount.");
    }
    if (offsetAtoms <= 0n || offsetAtoms > MAX_U64) {
      throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "SPL gas fee offset must fit in positive u64 atoms.");
    }
    const feePayer = params.requestedFeePayer ?? params.protocolRelayerPubkey;
    if (!feePayer || !isSolanaAddress(feePayer)) {
      throw new EmbeddedSignerError(
        "RELAYER_NOT_CONFIGURED",
        "Relayer feePayer is required when broadcasting with an SPL gas fee offset.",
      );
    }
    return {
      sponsored: false,
      mode: "user_spl_fee_offset",
      feePayer,
      estimatedFeeLamports: ESTIMATED_SOL_BASE_FEE_LAMPORTS,
      splFeeOffset: {
        recipientOwner: params.splFeeOffset.recipientOwner,
        amountAtoms: offsetAtoms,
        createAtaIfMissing: params.splFeeOffset.createAtaIfMissing ?? true,
      },
    };
  }

  if (params.requestedFeePayer && params.requestedFeePayer !== params.userEmbeddedPubkey) {
    throw new EmbeddedSignerError(
      "GAS_SPONSORSHIP_FORBIDDEN",
      `Action '${params.actionType}' is not gas-sponsored; user embedded wallet must pay SOL fee or supply an SPL fee offset.`,
    );
  }

  const minSol = params.minSolLamports ?? ESTIMATED_SOL_BASE_FEE_LAMPORTS;
  if (params.userSolBalanceLamports !== undefined && params.userSolBalanceLamports < minSol) {
    throw new EmbeddedSignerError(
      "INSUFFICIENT_USER_SOL_FOR_GAS",
      `Embedded wallet requires at least ${minSol.toString()} lamports to pay transaction gas.`,
    );
  }

  return {
    sponsored: false,
    mode: "user_sol",
    feePayer: params.userEmbeddedPubkey,
    estimatedFeeLamports: ESTIMATED_SOL_BASE_FEE_LAMPORTS,
    splFeeOffset: null,
  };
}

const MEMO_TOKEN_RE = /^[A-Za-z0-9._:@/-]{1,128}$/;

/** Format canonical on-chain Solana Memo v2 payload tagging `action_type` and `idempotency_key`. */
export function formatEconomyActionMemo(params: {
  actionType: EmbeddedSignerActionType | string;
  idempotencyKey: string;
  extra?: Record<string, string | number | boolean>;
}): string {
  const actionType = params.actionType.trim();
  const idempotencyKey = params.idempotencyKey.trim();
  if (!MEMO_TOKEN_RE.test(actionType) || !MEMO_TOKEN_RE.test(idempotencyKey)) {
    throw new EmbeddedSignerError(
      "INVALID_MEMO",
      "action_type and idempotency_key must match safe ASCII token format (1-128 chars).",
    );
  }

  const parts = [`rave:v1`, `action_type=${actionType}`, `idempotency_key=${idempotencyKey}`];
  if (params.extra) {
    const keys = Object.keys(params.extra).sort();
    for (const key of keys) {
      const val = String(params.extra[key]);
      if (!MEMO_TOKEN_RE.test(key) || !MEMO_TOKEN_RE.test(val)) {
        throw new EmbeddedSignerError("INVALID_MEMO", `Invalid memo extra field '${key}'.`);
      }
      parts.push(`${key}=${val}`);
    }
  }

  const memo = parts.join("|");
  if (Buffer.byteLength(memo, "utf8") > 512) {
    throw new EmbeddedSignerError("INVALID_MEMO", "Memo payload exceeds 512 UTF-8 bytes.");
  }
  return memo;
}

/** Parse a `rave:v1` economy action memo payload back into structured fields. */
export function parseEconomyActionMemo(memo: string): {
  version: "v1";
  actionType: string;
  idempotencyKey: string;
  extra: Record<string, string>;
} | null {
  const parts = memo.split("|");
  if (parts[0] !== "rave:v1") return null;

  let actionType = "";
  let idempotencyKey = "";
  const extra: Record<string, string> = {};

  for (const part of parts.slice(1)) {
    const eq = part.indexOf("=");
    if (eq <= 0) return null;
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    if (k === "action_type") actionType = v;
    else if (k === "idempotency_key") idempotencyKey = v;
    else extra[k] = v;
  }

  if (!actionType || !idempotencyKey) return null;
  return { version: "v1", actionType, idempotencyKey, extra };
}

/**
 * Partition an exact token atom total across basis-point legs summing to 10,000 bps.
 * Assigns any truncation remainder to leg `0` (primary recipient) with zero dust loss.
 */
export function computeBpsSplits(
  totalAtoms: bigint | string,
  legs: ReadonlyArray<{ recipientOwner: string; bps: number; label?: string }>,
): Array<{ recipientOwner: string; amountAtoms: bigint; bps: number; label?: string }> {
  let total: bigint;
  try {
    total = typeof totalAtoms === "bigint" ? totalAtoms : BigInt(totalAtoms);
  } catch {
    throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Invalid totalAtoms for BPS split.");
  }

  if (total <= 0n || legs.length === 0) {
    throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "BPS split requires positive totalAtoms and >= 1 leg.");
  }

  let bpsSum = 0;
  for (const leg of legs) {
    if (!isSolanaAddress(leg.recipientOwner)) {
      throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Invalid recipientOwner in BPS split.");
    }
    if (!Number.isInteger(leg.bps) || leg.bps <= 0 || leg.bps > 10_000) {
      throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Each BPS split leg must use integer bps in 1..10000.");
    }
    bpsSum += leg.bps;
  }
  if (bpsSum !== 10_000) {
    throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", `BPS legs must sum to 10000 (got ${bpsSum}).`);
  }

  const computed: Array<{ recipientOwner: string; amountAtoms: bigint; bps: number; label?: string }> = [];
  let allocated = 0n;
  for (let i = 1; i < legs.length; i++) {
    const leg = legs[i]!;
    const share = (total * BigInt(leg.bps)) / 10_000n;
    if (share <= 0n) {
      throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Split amount too small to produce positive leg share.");
    }
    allocated += share;
    computed.push({ recipientOwner: leg.recipientOwner, amountAtoms: share, bps: leg.bps, label: leg.label });
  }

  const primary = total - allocated;
  if (primary <= 0n || primary > MAX_U64) {
    throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Primary BPS leg overflow or non-positive amount.");
  }

  const first = legs[0]!;
  return [{ recipientOwner: first.recipientOwner, amountAtoms: primary, bps: first.bps, label: first.label }, ...computed];
}

export interface SplSplitLegInput {
  recipientOwner: string;
  amountAtoms: bigint | string;
  label?: string;
  createAtaIfMissing?: boolean;
}

export interface BuildSplSplitTransactionParams {
  actionType: EmbeddedSignerActionType | string;
  idempotencyKey: string;
  sourceOwner: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  splits: ReadonlyArray<SplSplitLegInput>;
  expectedTotalAtoms?: bigint | string;
  recentBlockhash: string;
  protocolRelayerPubkey?: string;
  requestedFeePayer?: string;
  userSolBalanceLamports?: bigint;
  minSolLamports?: bigint;
  splFeeOffset?: SplFeeOffsetInput | null;
  createRecipientAtas?: boolean;
  memoExtra?: Record<string, string | number | boolean>;
}

export interface BuiltSplSplitTransaction {
  transaction: Transaction;
  feePayer: string;
  gasPolicy: GasPayerPolicy;
  sourceAta: string;
  transfers: Array<{
    recipientOwner: string;
    destinationAta: string;
    amountAtoms: bigint;
    label?: string;
  }>;
  totalTransferredAtoms: bigint;
  memo: string;
  estimatedSolFeeLamports: bigint;
}

/**
 * Assemble a multi-instruction SPL Token / Token-2022 `TransferChecked` split transaction
 * (e.g., 98% Seller / 2% Epoch Treasury) with idempotent recipient ATA setup, gas sponsorship
 * guardrail enforcement, and a signed Solana Memo v2 tag for `action_type` & `idempotency_key`.
 */
export function buildSplSplitTransaction(params: BuildSplSplitTransactionParams): BuiltSplSplitTransaction {
  const tokenProgram = params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID;
  if (tokenProgram !== SPL_TOKEN_PROGRAM_ID && tokenProgram !== TOKEN_2022_PROGRAM_ID) {
    throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Unsupported SPL token program.");
  }
  if (!isSolanaAddress(params.sourceOwner) || !isSolanaAddress(params.mint) || !isSolanaAddress(params.recentBlockhash)) {
    throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Invalid Solana source, mint, or recentBlockhash.");
  }
  if (!Number.isInteger(params.decimals) || params.decimals < 0 || params.decimals > 255) {
    throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Invalid SPL token decimals.");
  }
  if (params.splits.length === 0) {
    throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "At least one split transfer leg is required.");
  }

  let primarySplitTotal = 0n;
  const normalizedLegs: Array<{
    recipientOwner: string;
    amountAtoms: bigint;
    label?: string;
    createAtaIfMissing: boolean;
  }> = [];

  for (const leg of params.splits) {
    if (!isSolanaAddress(leg.recipientOwner) || leg.recipientOwner === params.sourceOwner) {
      throw new EmbeddedSignerError(
        "INVALID_SPLIT_PARAMS",
        "Each split recipientOwner must be a valid Solana address distinct from sourceOwner.",
      );
    }
    let amount: bigint;
    try {
      amount = typeof leg.amountAtoms === "bigint" ? leg.amountAtoms : BigInt(leg.amountAtoms);
    } catch {
      throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Invalid split transfer amount.");
    }
    if (amount <= 0n || amount > MAX_U64) {
      throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Split amount must fit in positive u64 atoms.");
    }
    primarySplitTotal += amount;
    normalizedLegs.push({
      recipientOwner: leg.recipientOwner,
      amountAtoms: amount,
      label: leg.label,
      createAtaIfMissing: leg.createAtaIfMissing ?? (params.createRecipientAtas ?? true),
    });
  }

  if (params.expectedTotalAtoms !== undefined) {
    const expected =
      typeof params.expectedTotalAtoms === "bigint" ? params.expectedTotalAtoms : BigInt(params.expectedTotalAtoms);
    if (primarySplitTotal !== expected) {
      throw new EmbeddedSignerError(
        "INVALID_SPLIT_PARAMS",
        `Split legs sum to ${primarySplitTotal.toString()}, expected ${expected.toString()}.`,
      );
    }
  }

  const gasPolicy = resolveGasPayerPolicy({
    actionType: params.actionType,
    userEmbeddedPubkey: params.sourceOwner,
    protocolRelayerPubkey: params.protocolRelayerPubkey,
    requestedFeePayer: params.requestedFeePayer,
    userSolBalanceLamports: params.userSolBalanceLamports,
    minSolLamports: params.minSolLamports,
    splFeeOffset: params.splFeeOffset,
  });

  if (gasPolicy.splFeeOffset) {
    normalizedLegs.push({
      recipientOwner: gasPolicy.splFeeOffset.recipientOwner,
      amountAtoms: gasPolicy.splFeeOffset.amountAtoms,
      label: "spl_gas_offset",
      createAtaIfMissing: gasPolicy.splFeeOffset.createAtaIfMissing,
    });
  }

  const memo = formatEconomyActionMemo({
    actionType: params.actionType,
    idempotencyKey: params.idempotencyKey,
    extra: params.memoExtra,
  });

  const sourceAta = deriveAssociatedTokenAddress(params.sourceOwner, params.mint, tokenProgram);
  const tx = new Transaction({
    feePayer: new PublicKey(gasPolicy.feePayer),
    recentBlockhash: params.recentBlockhash,
  });

  const createdAtaOwners = new Set<string>();
  for (const leg of normalizedLegs) {
    if (!leg.createAtaIfMissing || createdAtaOwners.has(leg.recipientOwner)) continue;
    createdAtaOwners.add(leg.recipientOwner);
    tx.add(
      createAssociatedTokenAccountIdempotentIx({
        payer: gasPolicy.feePayer,
        owner: leg.recipientOwner,
        mint: params.mint,
        tokenProgram,
      }),
    );
  }

  const transfers: BuiltSplSplitTransaction["transfers"] = [];
  let totalTransferredAtoms = 0n;
  for (const leg of normalizedLegs) {
    const destinationAta = deriveAssociatedTokenAddress(leg.recipientOwner, params.mint, tokenProgram);
    tx.add(
      createTransferCheckedIx({
        source: sourceAta,
        mint: params.mint,
        destination: destinationAta,
        owner: params.sourceOwner,
        amount: leg.amountAtoms,
        decimals: params.decimals,
        tokenProgram,
      }),
    );
    transfers.push({
      recipientOwner: leg.recipientOwner,
      destinationAta,
      amountAtoms: leg.amountAtoms,
      ...(leg.label ? { label: leg.label } : {}),
    });
    totalTransferredAtoms += leg.amountAtoms;
  }

  tx.add(createMemoIx(memo, params.sourceOwner));

  return {
    transaction: tx,
    feePayer: gasPolicy.feePayer,
    gasPolicy,
    sourceAta,
    transfers,
    totalTransferredAtoms,
    memo,
    estimatedSolFeeLamports: gasPolicy.estimatedFeeLamports,
  };
}

/**
 * Read optional dedicated protocol SOL gas relayer keypair from environment.
 * Returns `null` (fail closed) if absent or malformed.
 */
export function readGasRelayerConfig(
  env: Record<string, string | undefined> = process.env,
): { keypair: Keypair; pubkey: string } | null {
  const raw = env.SOLANA_GAS_RELAYER_SECRET_KEY?.trim();
  if (!raw) return null;
  try {
    const keypair = Keypair.fromSecretKey(parseSolanaSecretKey(raw));
    return { keypair, pubkey: keypair.publicKey.toBase58() };
  } catch {
    return null;
  }
}

/**
 * Co-sign (when `feePayer !== wallet.address`) and request Privy server-side signing of an
 * embedded-wallet SPL split transaction. Never run inside `withSqlTransaction()`.
 */
export async function signEmbeddedSplitTransactionWithPrivy(params: {
  wallet: EmbeddedWalletRecord;
  built: BuiltSplSplitTransaction;
  relayerKeypair?: Keypair | null;
  network?: SolanaNetwork;
  privyConfig?: { appId: string; appSecret: string } | null;
  fetcher?: typeof fetch;
  idempotencyKey: string;
}): Promise<{
  signedTransactionBase64: string;
  feePayer: string;
  sponsored: boolean;
  mode: GasPayerPolicy["mode"];
  memo: string;
}> {
  const tx = Transaction.from(
    params.built.transaction.serialize({ requireAllSignatures: false, verifySignatures: false }),
  );

  if (params.built.gasPolicy.feePayer !== params.wallet.address) {
    if (
      !params.relayerKeypair ||
      params.relayerKeypair.publicKey.toBase58() !== params.built.gasPolicy.feePayer
    ) {
      throw new EmbeddedSignerError(
        "RELAYER_NOT_CONFIGURED",
        "Matching relayer keypair is required to co-sign relayer-fee-paid transaction.",
      );
    }
    tx.partialSign(params.relayerKeypair);
  } else if (params.built.gasPolicy.mode !== "user_sol") {
    throw new EmbeddedSignerError("GAS_SPONSORSHIP_FORBIDDEN", "Unexpected gas mode for user feePayer.");
  }

  const config =
    params.privyConfig ??
    (() => {
      const cfg = privyConfiguration();
      return cfg ? { appId: cfg.appId, appSecret: cfg.appSecret } : null;
    })();
  if (!config?.appId || !config?.appSecret) {
    throw new EmbeddedSignerError("PRIVY_SIGNING_UNAVAILABLE", "Privy embedded signing credentials are not configured.");
  }

  const unsignedBase64 = Buffer.from(
    tx.serialize({ requireAllSignatures: false, verifySignatures: false }),
  ).toString("base64");

  const network = params.network ?? "mainnet-beta";
  const fetcher = params.fetcher ?? fetch;

  let response: Response;
  try {
    response = await fetcher(
      `https://api.privy.io/v1/wallets/${encodeURIComponent(params.wallet.providerWalletId)}/rpc`,
      {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
        headers: {
          Authorization: `Basic ${Buffer.from(`${config.appId}:${config.appSecret}`).toString("base64")}`,
          "privy-app-id": config.appId,
          "privy-idempotency-key": params.idempotencyKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          method: "signTransaction",
          caip2: SOLANA_CAIP2_BY_NETWORK[network],
          params: {
            transaction: unsignedBase64,
            encoding: "base64",
          },
        }),
      },
    );
  } catch {
    throw new EmbeddedSignerError("PRIVY_SIGNING_UNAVAILABLE", "Privy embedded wallet signing request failed.");
  }

  if (!response.ok) {
    await response.body?.cancel();
    throw new EmbeddedSignerError("PRIVY_SIGNING_UNAVAILABLE", "Privy embedded wallet signing rejected.");
  }

  let parsed: { data?: { signed_transaction?: unknown } } | null = null;
  try {
    parsed = (await response.json()) as { data?: { signed_transaction?: unknown } };
  } catch {
    throw new EmbeddedSignerError("PRIVY_SIGNING_UNAVAILABLE", "Privy returned an unreadable signing response.");
  }

  const signed = parsed?.data?.signed_transaction;
  if (typeof signed !== "string" || !signed.trim()) {
    throw new EmbeddedSignerError("PRIVY_SIGNING_UNAVAILABLE", "Privy response omitted signed_transaction.");
  }

  return {
    signedTransactionBase64: signed.trim(),
    feePayer: params.built.feePayer,
    sponsored: params.built.gasPolicy.sponsored,
    mode: params.built.gasPolicy.mode,
    memo: params.built.memo,
  };
}

function hasValidSignatureFor(tx: Transaction, pubkey: PublicKey): boolean {
  const entry = tx.signatures.find((s) => s.publicKey.equals(pubkey));
  return Boolean(entry?.signature && entry.signature.length === 64 && entry.signature.some((b) => b !== 0));
}

/**
 * Create a Privy non-custodial Ed25519 embedded wallet adapter.
 */
export function createPrivyEmbeddedSignerAdapter(options: {
  appId: string;
  appSecret: string;
  policyId?: string;
  fetcher?: typeof fetch;
}): EmbeddedWalletSignerAdapter {
  const fetcher = options.fetcher ?? fetch;
  return {
    provider: "privy",
    describeCustodyCapabilities: () => ({
      custody: "non_custodial_ed25519",
      keyExportable: true,
      externalTransferGate: "none",
      provider: "privy",
    }),
    async provisionWallet(playerId: string): Promise<ProvisionedEmbeddedWallet> {
      if (!options.policyId) {
        throw new EmbeddedSignerError(
          "SIGNER_PROVIDER_UNAVAILABLE",
          "Privy policy ID is required to provision embedded Solana wallets.",
        );
      }
      try {
        const provider = createPrivyProvider(
          { appId: options.appId, appSecret: options.appSecret, policyId: options.policyId },
          fetcher,
        );
        const wallet = await provider.ensureWallet(playerId);
        if (!isSolanaAddress(wallet.address)) {
          throw new Error("Invalid Solana address");
        }
        return {
          provider: "privy",
          appId: wallet.appId,
          providerUserId: wallet.userId,
          providerWalletId: wallet.walletId,
          address: wallet.address,
          keyExportSupported: true,
          zeroWithdrawalGate: true,
        };
      } catch {
        throw new EmbeddedSignerError(
          "SIGNER_PROVIDER_UNAVAILABLE",
          "Privy embedded wallet provisioning is unavailable.",
        );
      }
    },
    async signTransaction(request: EmbeddedWalletSignRequest): Promise<{ signedTransactionBase64: string }> {
      let response: Response;
      try {
        response = await fetcher(
          `https://api.privy.io/v1/wallets/${encodeURIComponent(request.wallet.providerWalletId)}/rpc`,
          {
            method: "POST",
            redirect: "error",
            cache: "no-store",
            signal: AbortSignal.timeout(8_000),
            headers: {
              Authorization: `Basic ${Buffer.from(`${options.appId}:${options.appSecret}`).toString("base64")}`,
              "privy-app-id": options.appId,
              "privy-idempotency-key": request.idempotencyKey,
              ...(request.sessionToken ? { "privy-authorization-signature": request.sessionToken } : {}),
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              method: "signTransaction",
              caip2: SOLANA_CAIP2_BY_NETWORK[request.network],
              params: {
                transaction: request.serializedTransactionBase64,
                encoding: "base64",
              },
            }),
          },
        );
      } catch {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Privy embedded signing request failed.");
      }

      if (!response.ok) {
        await response.body?.cancel();
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Privy embedded signing rejected.");
      }

      let parsed: { data?: { signed_transaction?: unknown } } | null = null;
      try {
        parsed = (await response.json()) as { data?: { signed_transaction?: unknown } };
      } catch {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Privy returned unreadable signing response.");
      }

      const signed = parsed?.data?.signed_transaction;
      if (typeof signed !== "string" || !signed.trim()) {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Privy omitted signed_transaction.");
      }
      return { signedTransactionBase64: signed.trim() };
    },
  };
}

/**
 * Create a Turnkey non-custodial Ed25519 embedded wallet adapter (sub-org Ed25519 session signers).
 */
export function createTurnkeyEmbeddedSignerAdapter(config: {
  organizationId: string;
  stampHeader: string;
  stampValue: string;
  apiBaseUrl?: string;
  fetcher?: typeof fetch;
}): EmbeddedWalletSignerAdapter {
  const baseUrl = (config.apiBaseUrl ?? "https://api.turnkey.com").replace(/\/+$/, "");
  const fetcher = config.fetcher ?? fetch;
  return {
    provider: "turnkey",
    describeCustodyCapabilities: () => ({
      custody: "non_custodial_ed25519",
      keyExportable: true,
      externalTransferGate: "none",
      provider: "turnkey",
    }),
    async provisionWallet(playerId: string): Promise<ProvisionedEmbeddedWallet> {
      let response: Response;
      try {
        response = await fetcher(`${baseUrl}/public/v1/submit/create_sub_organization`, {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(8_000),
          headers: {
            "Content-Type": "application/json",
            [config.stampHeader]: config.stampValue,
          },
          body: JSON.stringify({
            type: "ACTIVITY_TYPE_CREATE_SUB_ORGANIZATION_V7",
            organizationId: config.organizationId,
            timestampMs: String(Date.now()),
            parameters: {
              subOrganizationName: `rave-${playerId}`,
              wallet: {
                walletName: `rave-sol-${playerId}`,
                accounts: [
                  {
                    curve: "CURVE_ED25519",
                    pathFormat: "PATH_FORMAT_BIP32",
                    path: "m/44'/501'/0'/0'",
                    addressFormat: "ADDRESS_FORMAT_SOLANA",
                  },
                ],
              },
            },
          }),
        });
      } catch {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Turnkey provisioning request failed.");
      }

      if (!response.ok) {
        await response.body?.cancel();
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Turnkey provisioning rejected.");
      }

      type TurnkeyProvisionResponse = {
        activity?: {
          result?: {
            createSubOrganizationResultV7?: {
              subOrganizationId?: unknown;
              wallet?: { walletId?: unknown; addresses?: unknown[] };
            };
          };
        };
      };
      let parsed: TurnkeyProvisionResponse | null = null;
      try {
        parsed = (await response.json()) as TurnkeyProvisionResponse;
      } catch {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Turnkey returned unreadable provisioning payload.");
      }

      const res = parsed?.activity?.result?.createSubOrganizationResultV7;
      const subOrgId = typeof res?.subOrganizationId === "string" ? res.subOrganizationId.trim() : "";
      const walletId = typeof res?.wallet?.walletId === "string" ? res.wallet.walletId.trim() : "";
      const address = typeof res?.wallet?.addresses?.[0] === "string" ? res.wallet.addresses[0].trim() : "";
      if (!subOrgId || !walletId || !isSolanaAddress(address)) {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Turnkey returned invalid Solana wallet identity.");
      }

      return {
        provider: "turnkey",
        appId: config.organizationId,
        providerUserId: subOrgId,
        providerWalletId: walletId,
        address,
        keyExportSupported: true,
        zeroWithdrawalGate: true,
      };
    },
    async signTransaction(request: EmbeddedWalletSignRequest): Promise<{ signedTransactionBase64: string }> {
      let response: Response;
      try {
        response = await fetcher(`${baseUrl}/public/v1/submit/sign_transaction`, {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(8_000),
          headers: {
            "Content-Type": "application/json",
            [config.stampHeader]: request.sessionToken ?? config.stampValue,
            "X-Idempotency-Key": request.idempotencyKey,
          },
          body: JSON.stringify({
            type: "ACTIVITY_TYPE_SIGN_TRANSACTION_V2",
            organizationId: config.organizationId,
            timestampMs: String(Date.now()),
            parameters: {
              signWith: request.wallet.address,
              unsignedTransaction: request.serializedTransactionBase64,
              type: "TRANSACTION_TYPE_SOLANA",
            },
          }),
        });
      } catch {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Turnkey signing request failed.");
      }

      if (!response.ok) {
        await response.body?.cancel();
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Turnkey signing rejected.");
      }

      type TurnkeySignResponse = {
        activity?: { result?: { signTransactionResult?: { signedTransaction?: unknown } } };
      };
      let parsed: TurnkeySignResponse | null = null;
      try {
        parsed = (await response.json()) as TurnkeySignResponse;
      } catch {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Turnkey returned unreadable signing response.");
      }

      const signed = parsed?.activity?.result?.signTransactionResult?.signedTransaction;
      if (typeof signed !== "string" || !signed.trim()) {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Turnkey omitted signedTransaction.");
      }
      return { signedTransactionBase64: signed.trim() };
    },
  };
}

/**
 * Create an Openfort non-custodial Ed25519 embedded wallet adapter (Solana session signers).
 */
export function createOpenfortEmbeddedSignerAdapter(config: {
  apiKey: string;
  appId?: string;
  apiBaseUrl?: string;
  fetcher?: typeof fetch;
}): EmbeddedWalletSignerAdapter {
  const baseUrl = (config.apiBaseUrl ?? "https://api.openfort.xyz").replace(/\/+$/, "");
  const fetcher = config.fetcher ?? fetch;
  return {
    provider: "openfort",
    describeCustodyCapabilities: () => ({
      custody: "non_custodial_ed25519",
      keyExportable: true,
      externalTransferGate: "none",
      provider: "openfort",
    }),
    async provisionWallet(playerId: string): Promise<ProvisionedEmbeddedWallet> {
      let response: Response;
      try {
        response = await fetcher(`${baseUrl}/v1/players`, {
          method: "POST",
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(8_000),
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            "Content-Type": "application/json",
            "Idempotency-Key": `rave-sol-player:${playerId}`,
          },
          body: JSON.stringify({
            name: playerId,
            chainType: "solana",
            custody: "non_custodial",
          }),
        });
      } catch {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Openfort provisioning request failed.");
      }

      if (!response.ok) {
        await response.body?.cancel();
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Openfort provisioning rejected.");
      }

      type OpenfortProvisionResponse = {
        id?: unknown;
        account?: { id?: unknown; address?: unknown };
      };
      let parsed: OpenfortProvisionResponse | null = null;
      try {
        parsed = (await response.json()) as OpenfortProvisionResponse;
      } catch {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Openfort returned unreadable provisioning payload.");
      }

      const providerUserId = typeof parsed?.id === "string" ? parsed.id.trim() : "";
      const providerWalletId = typeof parsed?.account?.id === "string" ? parsed.account.id.trim() : "";
      const address = typeof parsed?.account?.address === "string" ? parsed.account.address.trim() : "";
      if (!providerUserId || !providerWalletId || !isSolanaAddress(address)) {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Openfort returned invalid Solana wallet identity.");
      }

      return {
        provider: "openfort",
        appId: config.appId?.trim() || "openfort",
        providerUserId,
        providerWalletId,
        address,
        keyExportSupported: true,
        zeroWithdrawalGate: true,
      };
    },
    async signTransaction(request: EmbeddedWalletSignRequest): Promise<{ signedTransactionBase64: string }> {
      let response: Response;
      try {
        response = await fetcher(
          `${baseUrl}/v1/accounts/${encodeURIComponent(request.wallet.providerWalletId)}/sign`,
          {
            method: "POST",
            redirect: "error",
            cache: "no-store",
            signal: AbortSignal.timeout(8_000),
            headers: {
              Authorization: `Bearer ${config.apiKey}`,
              "Content-Type": "application/json",
              "Idempotency-Key": request.idempotencyKey,
              ...(request.sessionToken ? { "x-openfort-session-token": request.sessionToken } : {}),
            },
            body: JSON.stringify({
              chainType: "solana",
              caip2: SOLANA_CAIP2_BY_NETWORK[request.network],
              encoding: "base64",
              transaction: request.serializedTransactionBase64,
            }),
          },
        );
      } catch {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Openfort signing request failed.");
      }

      if (!response.ok) {
        await response.body?.cancel();
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Openfort signing rejected.");
      }

      type OpenfortSignResponse = {
        signedTransaction?: unknown;
        data?: { signedTransaction?: unknown };
      };
      let parsed: OpenfortSignResponse | null = null;
      try {
        parsed = (await response.json()) as OpenfortSignResponse;
      } catch {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Openfort returned unreadable signing response.");
      }

      const signed =
        typeof parsed?.signedTransaction === "string"
          ? parsed.signedTransaction
          : typeof parsed?.data?.signedTransaction === "string"
            ? parsed.data.signedTransaction
            : "";
      if (!signed.trim()) {
        throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Openfort omitted signedTransaction.");
      }
      return { signedTransactionBase64: signed.trim() };
    },
  };
}

/**
 * Resolve the configured provider-agnostic embedded wallet signer adapter from environment
 * (`EMBEDDED_WALLET_PROVIDER`: `privy` | `turnkey` | `openfort`). Fails closed (`null`) if unconfigured.
 */
export function createEmbeddedWalletAdapter(options?: {
  provider?: EmbeddedWalletProviderName;
  env?: Record<string, string | undefined>;
  fetcher?: typeof fetch;
}): EmbeddedWalletSignerAdapter | null {
  const env = options?.env ?? process.env;
  const requested = (options?.provider ?? env.EMBEDDED_WALLET_PROVIDER?.trim().toLowerCase() ?? "privy") as EmbeddedWalletProviderName;

  if (requested === "turnkey") {
    const organizationId = env.TURNKEY_ORGANIZATION_ID?.trim();
    const stampValue = env.TURNKEY_API_STAMP?.trim();
    if (!organizationId || !stampValue) return null;
    return createTurnkeyEmbeddedSignerAdapter({
      organizationId,
      stampHeader: env.TURNKEY_STAMP_HEADER?.trim() || "X-Stamp",
      stampValue,
      apiBaseUrl: env.TURNKEY_API_BASE_URL?.trim() || undefined,
      fetcher: options?.fetcher,
    });
  }

  if (requested === "openfort") {
    const apiKey = env.OPENFORT_API_KEY?.trim() || env.OPENFORT_SECRET_KEY?.trim();
    if (!apiKey) return null;
    return createOpenfortEmbeddedSignerAdapter({
      apiKey,
      appId: env.OPENFORT_APP_ID?.trim() || undefined,
      apiBaseUrl: env.OPENFORT_API_BASE_URL?.trim() || undefined,
      fetcher: options?.fetcher,
    });
  }

  if (requested === "privy") {
    const appId = env.PRIVY_APP_ID?.trim();
    const appSecret = env.PRIVY_APP_SECRET?.trim();
    const policyId = env.PRIVY_GAME_WALLET_POLICY_ID?.trim();
    if (env.PRIVY_EMBEDDED_WALLETS_ENABLED !== "true" || !appId || !appSecret) return null;
    return createPrivyEmbeddedSignerAdapter({
      appId,
      appSecret,
      policyId,
      fetcher: options?.fetcher,
    });
  }

  return null;
}

/**
 * Durable, leased non-custodial Ed25519 wallet provisioning wired to `provision_player_identity()`
 * (`0021_player_identity.sql`) and `player_embedded_wallets` (`0022_embedded_wallets.sql`).
 * Executes provider HTTP provisioning strictly OUTSIDE `transaction(...)` and enforces
 * `guard_game_external_wallet_separation()` against `verified_wallets`.
 */
export async function provisionPlayerEmbeddedWallet(
  sql: Pick<Sql, "query">,
  transaction: <T>(work: (tx: Pick<Sql, "query">) => Promise<T>) => Promise<T>,
  playerId: string,
  adapter: EmbeddedWalletSignerAdapter,
): Promise<EmbeddedWalletRecord> {
  requireRealPlayer(playerId);

  const [existing] = await sql.query<{ status: string }>(
    `SELECT e.status
       FROM player_embedded_wallets e
       JOIN player_accounts p USING (player_id)
      WHERE e.player_id = $1 AND p.status = 'active'`,
    [playerId],
  );
  if (!existing) {
    throw new EmbeddedSignerError("EMBEDDED_WALLET_NOT_READY", "Player account is unavailable.");
  }
  if (existing.status === "ready") {
    return resolvePlayerEmbeddedWallet(sql, playerId);
  }
  if (existing.status === "revoked") {
    throw new EmbeddedSignerError("EMBEDDED_WALLET_NOT_READY", "Player embedded wallet is revoked.");
  }

  const leaseId = randomUUID();
  const claimed = await sql.query<{ player_id: string }>(
    `UPDATE player_embedded_wallets e
        SET status = 'provisioning',
            lease_id = $2,
            retry_at = clock_timestamp() + interval '90 seconds',
            updated_at = clock_timestamp()
       FROM player_accounts p
      WHERE e.player_id = $1
        AND p.player_id = e.player_id
        AND p.status = 'active'
        AND e.address IS NULL
        AND (e.status = 'pending' OR (e.status IN ('retry', 'provisioning') AND e.retry_at <= clock_timestamp()))
     RETURNING e.player_id`,
    [playerId, leaseId],
  );
  if (!claimed.length) {
    return resolvePlayerEmbeddedWallet(sql, playerId);
  }

  let provisioned: ProvisionedEmbeddedWallet;
  try {
    provisioned = await adapter.provisionWallet(playerId);
    if (!isSolanaAddress(provisioned.address)) {
      throw new Error("Invalid Solana address");
    }
  } catch (err) {
    await sql.query(
      `UPDATE player_embedded_wallets
          SET status = 'retry',
              lease_id = NULL,
              error_code = 'provider_unavailable',
              retry_at = clock_timestamp() + interval '60 seconds',
              updated_at = clock_timestamp()
        WHERE player_id = $1 AND status = 'provisioning' AND lease_id = $2`,
      [playerId, leaseId],
    );
    if (err instanceof EmbeddedSignerError) throw err;
    throw new EmbeddedSignerError("SIGNER_PROVIDER_UNAVAILABLE", "Embedded wallet provider provisioning failed.");
  }

  await transaction(async (tx) => {
    const [activePlayer] = await tx.query<{ player_id: string }>(
      "SELECT player_id FROM player_accounts WHERE player_id = $1 AND status = 'active' FOR UPDATE",
      [playerId],
    );
    if (!activePlayer) {
      throw new EmbeddedSignerError("EMBEDDED_WALLET_NOT_READY", "Player account is no longer active.");
    }

    const [externalCollision] = await tx.query<{ pubkey: string }>(
      "SELECT pubkey FROM verified_wallets WHERE pubkey = $1 LIMIT 1",
      [provisioned.address],
    );
    if (externalCollision) {
      await tx.query(
        `UPDATE player_embedded_wallets
            SET status = 'retry',
                lease_id = NULL,
                error_code = 'ownership_conflict',
                retry_at = clock_timestamp() + interval '60 seconds',
                updated_at = clock_timestamp()
          WHERE player_id = $1 AND lease_id = $2`,
        [playerId, leaseId],
      );
      throw new EmbeddedSignerError(
        "WALLET_SEPARATION_VIOLATION",
        "Provisioned embedded wallet address collides with an external verified wallet.",
      );
    }

    const updated = await tx.query<{ player_id: string }>(
      `UPDATE player_embedded_wallets
          SET provider_app_id = $3,
              provider_user_id = $4,
              provider_wallet_id = $5,
              address = $6,
              status = 'ready',
              lease_id = NULL,
              retry_at = NULL,
              error_code = NULL,
              updated_at = clock_timestamp()
        WHERE player_id = $1
          AND lease_id = $2
          AND status = 'provisioning'
          AND address IS NULL
       RETURNING player_id`,
      [
        playerId,
        leaseId,
        provisioned.appId,
        provisioned.providerUserId,
        provisioned.providerWalletId,
        provisioned.address,
      ],
    );

    if (updated.length > 0) {
      await tx.query(
        "INSERT INTO player_embedded_wallet_events(player_id, kind) VALUES ($1, 'provisioned')",
        [playerId],
      );
    }
  });

  return resolvePlayerEmbeddedWallet(sql, playerId);
}

export type BuildAndSponsorSplTransferParams = {
  actionType: EmbeddedSignerActionType | string;
  idempotencyKey: string;
  sourceOwner: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  recentBlockhash: string;
  /**
   * Optional fee-payer sponsorship toggle. Defaults to `shouldSponsorGas(actionType)`.
   * - `false`: forces user-paid SOL (`feePayer === sourceOwner`), never touching relayer.
   * - `true`: uses relayer feePayer on sponsored actions (or atomic `splFeeOffset` on user-paid actions so 0-SOL holders are never stuck).
   */
  sponsorGas?: boolean;
  protocolRelayerPubkey?: string;
  relayerKeypair?: Keypair | null;
  userSolBalanceLamports?: bigint;
  minSolLamports?: bigint;
  splFeeOffset?: SplFeeOffsetInput | null;
  createRecipientAtas?: boolean;
  memoExtra?: Record<string, string | number | boolean>;
  expectedTotalAtoms?: bigint | string;
} & (
  | {
      destinationOwner: string;
      amountAtoms: bigint | string;
      label?: string;
      splits?: never;
    }
  | {
      splits: ReadonlyArray<SplSplitLegInput>;
      destinationOwner?: never;
      amountAtoms?: never;
      label?: never;
    }
);

export interface SponsoredSplTransferResult extends BuiltSplSplitTransaction {
  relayerCoSigned: boolean;
  serializedTransactionBase64: string;
}

/**
 * Build a single `TransferChecked` or multi-instruction split transfer (e.g. 98% seller / 2% epoch treasury)
 * with on-chain Memo v2 tagging (`action_type` + `idempotency_key`) and optional relayer SOL fee-payer sponsorship.
 * When `relayerKeypair` is supplied and matches `feePayer`, partially co-signs the transaction immediately so
 * players holding SPL tokens with 0 SOL can submit directly via Privy, Turnkey, or Openfort session signers.
 */
export function buildAndSponsorSplTransfer(
  params: BuildAndSponsorSplTransferParams,
): SponsoredSplTransferResult {
  const splits: ReadonlyArray<SplSplitLegInput> =
    "splits" in params && Array.isArray(params.splits)
      ? params.splits
      : [
          {
            recipientOwner: params.destinationOwner,
            amountAtoms: params.amountAtoms,
            label: params.label,
          },
        ];

  const relayerPubkey = params.relayerKeypair?.publicKey.toBase58() ?? params.protocolRelayerPubkey;

  let built: BuiltSplSplitTransaction;

  if (params.sponsorGas === false) {
    // Explicit user-paid SOL gas mode (even if actionType is normally protocol-sponsored).
    const tokenProgram = params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID;
    if (tokenProgram !== SPL_TOKEN_PROGRAM_ID && tokenProgram !== TOKEN_2022_PROGRAM_ID) {
      throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Unsupported SPL token program.");
    }
    if (!isSolanaAddress(params.sourceOwner) || !isSolanaAddress(params.mint) || !isSolanaAddress(params.recentBlockhash)) {
      throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Invalid Solana source, mint, or recentBlockhash.");
    }
    if (!Number.isInteger(params.decimals) || params.decimals < 0 || params.decimals > 255) {
      throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Invalid SPL token decimals.");
    }
    if (splits.length === 0) {
      throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "At least one transfer leg is required.");
    }

    const minSol = params.minSolLamports ?? ESTIMATED_SOL_BASE_FEE_LAMPORTS;
    if (params.userSolBalanceLamports !== undefined && params.userSolBalanceLamports < minSol) {
      throw new EmbeddedSignerError(
        "INSUFFICIENT_USER_SOL_FOR_GAS",
        `Embedded wallet requires at least ${minSol.toString()} lamports to pay transaction gas.`,
      );
    }

    const memo = formatEconomyActionMemo({
      actionType: params.actionType,
      idempotencyKey: params.idempotencyKey,
      extra: params.memoExtra,
    });

    const sourceAta = deriveAssociatedTokenAddress(params.sourceOwner, params.mint, tokenProgram);
    const tx = new Transaction({
      feePayer: new PublicKey(params.sourceOwner),
      recentBlockhash: params.recentBlockhash,
    });

    let totalTransferredAtoms = 0n;
    const normalized: Array<{ recipientOwner: string; amountAtoms: bigint; label?: string; createAtaIfMissing: boolean }> = [];
    for (const leg of splits) {
      if (!isSolanaAddress(leg.recipientOwner) || leg.recipientOwner === params.sourceOwner) {
        throw new EmbeddedSignerError(
          "INVALID_SPLIT_PARAMS",
          "Each transfer recipientOwner must be a valid Solana address distinct from sourceOwner.",
        );
      }
      const amount = typeof leg.amountAtoms === "bigint" ? leg.amountAtoms : BigInt(leg.amountAtoms);
      if (amount <= 0n || amount > MAX_U64) {
        throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Transfer amount must fit in positive u64 atoms.");
      }
      totalTransferredAtoms += amount;
      normalized.push({
        recipientOwner: leg.recipientOwner,
        amountAtoms: amount,
        label: leg.label,
        createAtaIfMissing: leg.createAtaIfMissing ?? (params.createRecipientAtas ?? true),
      });
    }

    if (params.expectedTotalAtoms !== undefined) {
      const expected =
        typeof params.expectedTotalAtoms === "bigint" ? params.expectedTotalAtoms : BigInt(params.expectedTotalAtoms);
      if (totalTransferredAtoms !== expected) {
        throw new EmbeddedSignerError(
          "INVALID_SPLIT_PARAMS",
          `Split legs sum to ${totalTransferredAtoms.toString()}, expected ${expected.toString()}.`,
        );
      }
    }

    const createdAtas = new Set<string>();
    for (const leg of normalized) {
      if (!leg.createAtaIfMissing || createdAtas.has(leg.recipientOwner)) continue;
      createdAtas.add(leg.recipientOwner);
      tx.add(
        createAssociatedTokenAccountIdempotentIx({
          payer: params.sourceOwner,
          owner: leg.recipientOwner,
          mint: params.mint,
          tokenProgram,
        }),
      );
    }

    const transfers: BuiltSplSplitTransaction["transfers"] = [];
    for (const leg of normalized) {
      const destinationAta = deriveAssociatedTokenAddress(leg.recipientOwner, params.mint, tokenProgram);
      tx.add(
        createTransferCheckedIx({
          source: sourceAta,
          mint: params.mint,
          destination: destinationAta,
          owner: params.sourceOwner,
          amount: leg.amountAtoms,
          decimals: params.decimals,
          tokenProgram,
        }),
      );
      transfers.push({
        recipientOwner: leg.recipientOwner,
        destinationAta,
        amountAtoms: leg.amountAtoms,
        ...(leg.label ? { label: leg.label } : {}),
      });
    }

    tx.add(createMemoIx(memo, params.sourceOwner));

    built = {
      transaction: tx,
      feePayer: params.sourceOwner,
      gasPolicy: {
        sponsored: false,
        mode: "user_sol",
        feePayer: params.sourceOwner,
        estimatedFeeLamports: ESTIMATED_SOL_BASE_FEE_LAMPORTS,
        splFeeOffset: null,
      },
      sourceAta,
      transfers,
      totalTransferredAtoms,
      memo,
      estimatedSolFeeLamports: ESTIMATED_SOL_BASE_FEE_LAMPORTS,
    };
  } else {
    const requestedFeePayer =
      params.sponsorGas === true && !shouldSponsorGas(params.actionType) && !params.splFeeOffset
        ? relayerPubkey ?? "relayer_requested_without_offset"
        : undefined;

    if (requestedFeePayer === "relayer_requested_without_offset") {
      throw new EmbeddedSignerError(
        "GAS_SPONSORSHIP_FORBIDDEN",
        `Action '${params.actionType}' cannot be gas-sponsored without an atomic SPL fee offset.`,
      );
    }

    built = buildSplSplitTransaction({
      actionType: params.actionType,
      idempotencyKey: params.idempotencyKey,
      sourceOwner: params.sourceOwner,
      mint: params.mint,
      decimals: params.decimals,
      tokenProgram: params.tokenProgram,
      splits,
      expectedTotalAtoms: params.expectedTotalAtoms,
      recentBlockhash: params.recentBlockhash,
      protocolRelayerPubkey: relayerPubkey,
      requestedFeePayer,
      userSolBalanceLamports: params.userSolBalanceLamports,
      minSolLamports: params.minSolLamports,
      splFeeOffset: params.splFeeOffset,
      createRecipientAtas: params.createRecipientAtas,
      memoExtra: params.memoExtra,
    });
  }

  let relayerCoSigned = false;
  if (built.feePayer !== params.sourceOwner && params.relayerKeypair) {
    if (params.relayerKeypair.publicKey.toBase58() !== built.feePayer) {
      throw new EmbeddedSignerError(
        "RELAYER_NOT_CONFIGURED",
        "Supplied relayerKeypair does not match resolved transaction feePayer.",
      );
    }
    built.transaction.partialSign(params.relayerKeypair);
    relayerCoSigned = true;
  }

  const serializedTransactionBase64 = Buffer.from(
    built.transaction.serialize({ requireAllSignatures: false, verifySignatures: false }),
  ).toString("base64");

  return {
    ...built,
    relayerCoSigned,
    serializedTransactionBase64,
  };
}

/**
 * Zero-withdrawal-gate non-custodial external transfer builder.
 * Players retain full custody of idle SPL tokens in their embedded Solana wallet and can send
 * directly to Phantom, Solflare, or any external Solana address at any time.
 */
export function buildSelfCustodyExternalTransfer(params: {
  sourceEmbeddedPubkey: string;
  externalDestinationPubkey: string;
  mint: string;
  decimals: number;
  amountAtoms: bigint | string;
  idempotencyKey: string;
  recentBlockhash: string;
  tokenProgram?: string;
  userSolBalanceLamports?: bigint;
  protocolRelayerPubkey?: string;
  relayerKeypair?: Keypair | null;
  splFeeOffset?: SplFeeOffsetInput | null;
  createRecipientAtas?: boolean;
}): SponsoredSplTransferResult {
  return buildAndSponsorSplTransfer({
    actionType: "send_to_external_wallet",
    idempotencyKey: params.idempotencyKey,
    sourceOwner: params.sourceEmbeddedPubkey,
    destinationOwner: params.externalDestinationPubkey,
    amountAtoms: params.amountAtoms,
    label: "external_self_custody_exit",
    mint: params.mint,
    decimals: params.decimals,
    tokenProgram: params.tokenProgram,
    recentBlockhash: params.recentBlockhash,
    userSolBalanceLamports: params.userSolBalanceLamports,
    protocolRelayerPubkey: params.protocolRelayerPubkey,
    relayerKeypair: params.relayerKeypair,
    splFeeOffset: params.splFeeOffset,
    createRecipientAtas: params.createRecipientAtas,
  });
}

/**
 * Provider-agnostic signing pipeline for Privy, Turnkey, and Openfort embedded Ed25519 signers.
 * Preserves any existing relayer partial co-signature (or applies `relayerKeypair.partialSign` if
 * not yet co-signed) strictly outside SQL transactions.
 */
export async function signEmbeddedSplitTransaction(params: {
  wallet: EmbeddedWalletRecord;
  built: BuiltSplSplitTransaction;
  adapter: EmbeddedWalletSignerAdapter;
  relayerKeypair?: Keypair | null;
  network?: SolanaNetwork;
  idempotencyKey: string;
  sessionToken?: string;
}): Promise<{
  signedTransactionBase64: string;
  provider: EmbeddedWalletProviderName;
  feePayer: string;
  sponsored: boolean;
  mode: GasPayerPolicy["mode"];
  memo: string;
}> {
  const tx = Transaction.from(
    params.built.transaction.serialize({ requireAllSignatures: false, verifySignatures: false }),
  );

  if (params.built.gasPolicy.feePayer !== params.wallet.address) {
    const feePayerKey = new PublicKey(params.built.gasPolicy.feePayer);
    if (!hasValidSignatureFor(tx, feePayerKey)) {
      if (
        !params.relayerKeypair ||
        params.relayerKeypair.publicKey.toBase58() !== params.built.gasPolicy.feePayer
      ) {
        throw new EmbeddedSignerError(
          "RELAYER_NOT_CONFIGURED",
          "Matching relayer keypair is required to co-sign relayer-fee-paid transaction.",
        );
      }
      tx.partialSign(params.relayerKeypair);
    }
  } else if (params.built.gasPolicy.mode !== "user_sol") {
    throw new EmbeddedSignerError("GAS_SPONSORSHIP_FORBIDDEN", "Unexpected gas mode for user feePayer.");
  }

  const serializedTransactionBase64 = Buffer.from(
    tx.serialize({ requireAllSignatures: false, verifySignatures: false }),
  ).toString("base64");

  const signed = await params.adapter.signTransaction({
    wallet: params.wallet,
    serializedTransactionBase64,
    network: params.network ?? "mainnet-beta",
    idempotencyKey: params.idempotencyKey,
    sessionToken: params.sessionToken,
  });

  return {
    signedTransactionBase64: signed.signedTransactionBase64,
    provider: params.adapter.provider,
    feePayer: params.built.feePayer,
    sponsored: params.built.gasPolicy.sponsored,
    mode: params.built.gasPolicy.mode,
    memo: params.built.memo,
  };
}
