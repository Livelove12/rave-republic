import type { Keypair } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { ECONOMY_POLICY } from "./policy.ts";
import { integer, positive } from "./wager-values.ts";
import {
  BANK_RIGHT_ASSET_KEYS,
  BoardwalkExchangeError,
  EXCHANGE_EPOCH_BUY_LIMITS,
  exchangeEpochFor,
  getAssetGuidePrice,
  getUserSellableBankRightCount,
  type BankRightAssetKey,
} from "./boardwalk-exchange.server.ts";
import { EconomyFundsError } from "./feature-purchases.server.ts";
import {
  assertUserCanAcquireJailCard,
  CENTRAL_BANK_EXCHANGE_USER_ID,
  JAIL_CARD_ASSET_KEY,
} from "./jail-card.server.ts";
import { assertClearedEconomyEligibility, consumeProvenanceAllowance } from "./provenance-gate.server.ts";
import {
  buildAndSponsorSplTransfer,
  buildSplSplitTransaction,
  resolvePlayerEmbeddedWallet,
  type BuiltSplSplitTransaction,
  type EmbeddedWalletRecord,
  type SponsoredSplTransferResult,
} from "../solana/embedded-signer.server.ts";
import { isWagerSignature } from "../solana/helius-wagers.server.ts";
import { isSolanaAddress } from "../solana/network.ts";
import { SPL_TOKEN_PROGRAM_ID } from "../solana/spl-transfer.ts";

type Database = Pick<Sql, "query">;

export const CREDIT_REPAYMENT_REPUTATION_BOOST = 15;
export const MODEL_B_FORECLOSURE_REPUTATION_PENALTY = 60;

export type CreditTierNumber = 1 | 2 | 3 | 4;
export type ModelBCollateralType = BankRightAssetKey | typeof JAIL_CARD_ASSET_KEY;
export type CreditModelType = "model_b_deed_mortgage";

export type CreditBureauErrorCode =
  | "CREDIT_POSITION_ALREADY_OPEN"
  | "CREDIT_INVALID_COLLATERAL"
  | "CREDIT_COLLATERAL_UNAVAILABLE"
  | "CREDIT_INSUFFICIENT_CLEARED_FUNDS"
  | "CREDIT_LIMIT_EXCEEDED"
  | "CREDIT_VAULT_INSUFFICIENT_RESERVE"
  | "CREDIT_INVALID_ROOM_ESCROW"
  | "CREDIT_LISTING_NOT_FOUND"
  | "CREDIT_LISTING_NOT_OPEN"
  | "CREDIT_SELF_LIQUIDATION_FORBIDDEN";

export class CreditBureauError extends Error {
  readonly code: CreditBureauErrorCode;
  constructor(code: CreditBureauErrorCode, message: string) {
    super(message);
    this.name = "CreditBureauError";
    this.code = code;
  }
}

export interface ModelBMortgageTerms {
  tier: CreditTierNumber;
  name: "Street Hustler" | "Landlord" | "Mogul" | "Central Banker";
  maxLtvPct: number;
  maxLtvBps: number;
  feeBpsPerEpoch: number;
  graceEpochs: number;
  foreclosureDiscountBps: number;
  maxModelBPct: number;
  maxModelBBps: number;
  modelBFeeBpsPerEpoch: number;
}

export type CreditTierTerms = ModelBMortgageTerms;

const MODEL_B_TERMS_BY_TIER: Readonly<Record<CreditTierNumber, ModelBMortgageTerms>> = {
  1: {
    tier: 1,
    name: "Street Hustler",
    maxLtvPct: 25,
    maxLtvBps: 2500,
    feeBpsPerEpoch: 600,
    graceEpochs: 1,
    foreclosureDiscountBps: 2000,
    maxModelBPct: 25,
    maxModelBBps: 2500,
    modelBFeeBpsPerEpoch: 600,
  },
  2: {
    tier: 2,
    name: "Landlord",
    maxLtvPct: 40,
    maxLtvBps: 4000,
    feeBpsPerEpoch: 400,
    graceEpochs: 1,
    foreclosureDiscountBps: 1800,
    maxModelBPct: 40,
    maxModelBBps: 4000,
    modelBFeeBpsPerEpoch: 400,
  },
  3: {
    tier: 3,
    name: "Mogul",
    maxLtvPct: 50,
    maxLtvBps: 5000,
    feeBpsPerEpoch: 250,
    graceEpochs: 2,
    foreclosureDiscountBps: 1500,
    maxModelBPct: 50,
    maxModelBBps: 5000,
    modelBFeeBpsPerEpoch: 250,
  },
  4: {
    tier: 4,
    name: "Central Banker",
    maxLtvPct: 60,
    maxLtvBps: 6000,
    feeBpsPerEpoch: 150,
    graceEpochs: 2,
    foreclosureDiscountBps: 1200,
    maxModelBPct: 60,
    maxModelBBps: 6000,
    modelBFeeBpsPerEpoch: 150,
  },
};

const COLLATERAL_PREFIX_TO_ASSET: Readonly<
  Record<"apex" | "executive" | "department", BankRightAssetKey>
> = {
  apex: "bank_right_apex",
  executive: "bank_right_executive",
  department: "bank_right_department",
};

const ASSET_KEY_TO_CATEGORY: Readonly<Record<BankRightAssetKey, "apex" | "executive" | "department">> = {
  bank_right_apex: "apex",
  bank_right_executive: "executive",
  bank_right_department: "department",
};

const RIGHT_CATEGORY_LABEL: Readonly<Record<ModelBCollateralType, string>> = {
  bank_right_apex: "Apex Right",
  bank_right_executive: "Executive Right",
  bank_right_department: "Department Right",
  get_out_of_jail_free: "Get Out of Jail Free Card",
};

function identifier(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256) {
    throw new Error(`Invalid ${label}`);
  }
  return value.trim();
}

function time(now: number): void {
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new Error("Invalid credit bureau timestamp");
  }
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

/**
 * Computes non-decreasing epoch-based accrued interest fee in base token atoms.
 * Bills at least 1 epoch immediately on origination so Model B mortgages carry their tier fee rate.
 */
export function computeAccruedCreditFeeAtoms(
  principalAtoms: bigint,
  feeBpsPerEpoch: number,
  createdAt: number,
  now: number,
  existingAccruedFeeAtoms = 0n,
): bigint {
  const elapsedMs = Math.max(0, now - createdAt);
  const epochsBillable = BigInt(Math.floor(elapsedMs / ECONOMY_POLICY.rewardEpochMs) + 1);
  const computed = (principalAtoms * BigInt(feeBpsPerEpoch) * epochsBillable) / 10_000n;
  return computed > existingAccruedFeeAtoms ? computed : existingAccruedFeeAtoms;
}

function parseBankRightId(rawId: string): {
  cardId: string;
  category: "apex" | "executive" | "department";
  assetKey: BankRightAssetKey;
} {
  const cardId = rawId.trim();
  const match = /^(apex|executive|department):([1-9]\d*|0|[A-Za-z0-9_-]+)$/.exec(cardId);
  if (!match) {
    throw new CreditBureauError(
      "CREDIT_INVALID_COLLATERAL",
      `CREDIT_INVALID_COLLATERAL: '${rawId}' is not a valid Bank Right deed ID (expected apex|executive|department:<serial>)`,
    );
  }
  const category = match[1] as "apex" | "executive" | "department";
  return {
    cardId,
    category,
    assetKey: COLLATERAL_PREFIX_TO_ASSET[category],
  };
}

function parseModelBCollateral(
  rawId: string,
  explicitType?: ModelBCollateralType,
): {
  collateralType: ModelBCollateralType;
  collateralAssetId: string;
  bankRightCategory: "apex" | "executive" | "department" | null;
} {
  const assetId = rawId.trim();
  if (!assetId || assetId.length > 128) {
    throw new CreditBureauError(
      "CREDIT_INVALID_COLLATERAL",
      "CREDIT_INVALID_COLLATERAL: Non-empty Bank Right deed ID or Get Out of Jail Free card ID is required",
    );
  }

  const rightMatch = /^(apex|executive|department):([1-9]\d*|0|[A-Za-z0-9_-]+)$/.exec(assetId);
  if (rightMatch) {
    const category = rightMatch[1] as "apex" | "executive" | "department";
    const assetKey = COLLATERAL_PREFIX_TO_ASSET[category];
    if (explicitType && explicitType !== assetKey) {
      throw new CreditBureauError(
        "CREDIT_INVALID_COLLATERAL",
        `CREDIT_INVALID_COLLATERAL: '${assetId}' does not match collateralType '${explicitType}'`,
      );
    }
    return {
      collateralType: assetKey,
      collateralAssetId: assetId,
      bankRightCategory: category,
    };
  }

  if (explicitType && explicitType !== JAIL_CARD_ASSET_KEY) {
    throw new CreditBureauError(
      "CREDIT_INVALID_COLLATERAL",
      `CREDIT_INVALID_COLLATERAL: '${assetId}' is not a valid '${explicitType}' deed ID`,
    );
  }

  return {
    collateralType: JAIL_CARD_ASSET_KEY,
    collateralAssetId: assetId,
    bankRightCategory: null,
  };
}

/**
 * Resolves the effective Credit Bureau Tier (1..4) from `wallets.banker_tier` and
 * `wallets.reputation_score`.
 */
export function resolveEffectiveBankerTier(
  bankerTier: number,
  reputationScore = 0,
): CreditTierNumber {
  const clampedBanker = Number.isFinite(bankerTier)
    ? Math.max(1, Math.min(4, Math.floor(bankerTier)))
    : 1;
  const repTier =
    reputationScore >= 250 ? 4 : reputationScore >= 100 ? 3 : reputationScore >= 30 ? 2 : 1;
  return Math.max(clampedBanker, repTier) as CreditTierNumber;
}

/**
 * Returns strict Model B Overcollateralized Mortgage terms scaled by Banker Tier (1..4):
 * - Tier 1 (Street Hustler): 25% LTV, 600 bps/epoch, 1 epoch grace, 20% foreclosure discount
 * - Tier 2 (Landlord): 40% LTV, 400 bps/epoch, 1 epoch grace, 18% discount
 * - Tier 3 (Mogul): 50% LTV, 250 bps/epoch, 2 epochs grace, 15% discount
 * - Tier 4 (Central Banker): 60% LTV, 150 bps/epoch, 2 epochs grace, 12% discount
 */
export function getModelBTerms(bankerTier: number): ModelBMortgageTerms {
  const clamped = Number.isFinite(bankerTier)
    ? (Math.max(1, Math.min(4, Math.floor(bankerTier))) as CreditTierNumber)
    : 1;
  return { ...MODEL_B_TERMS_BY_TIER[clamped] };
}

export const getCreditTermsForTier = getModelBTerms;

async function resolveOpenCreditEpoch(sql: Database, now: number): Promise<number> {
  let candidate = exchangeEpochFor(now);
  for (let i = 0; i < 64; i++) {
    const closed = await sql.query<{ start_at: string }>(
      "SELECT start_at::text FROM economy_epochs WHERE start_at = $1 FOR UPDATE",
      [candidate],
    );
    if (closed.length === 0) return candidate;
    candidate += ECONOMY_POLICY.rewardEpochMs;
  }
  return candidate;
}

export interface OpenModelBMortgageResult {
  mortgageId: string;
  positionId: string;
  userId: string;
  modelType: CreditModelType;
  bankerTierAtOpen: CreditTierNumber;
  collateralType: ModelBCollateralType;
  collateralAssetId: string;
  collateralRightId: string;
  principalAtoms: string;
  feeBpsPerEpoch: number;
  graceEpochs: number;
  foreclosureDiscountBps: number;
  dueEpochId: number;
  status: "active";
  targetRoomId: string | null;
  targetRoomEscrowPubkey: string | null;
  disbursementTxSignature: string | null;
  vaultAvailableReserveAtoms: string;
  collateralFrozen: true;
  createdAt: number;
}

export type OpenCreditPositionResult = OpenModelBMortgageResult;

export interface ModelBMortgageDisbursementRequest {
  actionType: "mortgage_disburse";
  idempotencyKey: string;
  borrowerUserId: string;
  centralBankVaultPubkey: string;
  targetRoomId: string;
  targetRoomEscrowPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram: string;
  principalAtoms: bigint;
  collateralType: ModelBCollateralType;
  collateralAssetId: string;
}

export interface ModelBMortgageDisbursementAdapter {
  mint: string;
  decimals: number;
  tokenProgram?: string;
  centralBankVaultPubkey: string;
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  broadcastAndConfirmDisbursement(
    request: ModelBMortgageDisbursementRequest,
  ): Promise<{ txSignature: string; slot: number }>;
}

/**
 * Builds the SPL `TransferChecked` + Memo v2 transaction funding a Model B mortgage
 * directly from the Central Bank Vault into the target Room Escrow address.
 */
export function buildModelBMortgageDisbursementTransaction(params: {
  centralBankVaultPubkey: string;
  targetRoomEscrowPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  principalAtoms: bigint | string;
  idempotencyKey: string;
  recentBlockhash: string;
  protocolRelayerPubkey?: string;
  targetRoomId: string;
  collateralAssetId: string;
}): BuiltSplSplitTransaction {
  return buildSplSplitTransaction({
    actionType: "mortgage_disburse",
    idempotencyKey: params.idempotencyKey,
    sourceOwner: params.centralBankVaultPubkey,
    mint: params.mint,
    decimals: params.decimals,
    tokenProgram: params.tokenProgram,
    splits: [
      {
        recipientOwner: params.targetRoomEscrowPubkey,
        amountAtoms: params.principalAtoms,
        label: "room_escrow_mortgage",
      },
    ],
    recentBlockhash: params.recentBlockhash,
    protocolRelayerPubkey: params.protocolRelayerPubkey ?? params.centralBankVaultPubkey,
    memoExtra: {
      room: params.targetRoomId,
      collateral: params.collateralAssetId.replace(/[^A-Za-z0-9._:@/-]/g, "_"),
    },
  });
}

async function lockAndValidateModelBCollateral(
  sql: Database,
  userId: string,
  parsed: ReturnType<typeof parseModelBCollateral>,
): Promise<void> {
  const [dupMortgage] = await sql.query<{ mortgage_id: string }>(
    `SELECT mortgage_id::text
       FROM model_b_mortgages
      WHERE collateral_asset_id = $1
        AND status IN ('active', 'foreclosure_listed')
      LIMIT 1
      FOR UPDATE`,
    [parsed.collateralAssetId],
  );
  if (dupMortgage) {
    throw new CreditBureauError(
      "CREDIT_COLLATERAL_UNAVAILABLE",
      `CREDIT_COLLATERAL_UNAVAILABLE: Collateral '${parsed.collateralAssetId}' is already frozen by an active mortgage`,
    );
  }

  if (parsed.collateralType === JAIL_CARD_ASSET_KEY) {
    const [card] = await sql.query<{ card_id: string; owner_user_id: string; status: string }>(
      `SELECT card_id, owner_user_id, status
         FROM jail_card_circulation
        WHERE card_id = $1
        FOR UPDATE`,
      [parsed.collateralAssetId],
    );
    if (!card || card.owner_user_id !== userId || card.status !== "held") {
      throw new CreditBureauError(
        "CREDIT_COLLATERAL_UNAVAILABLE",
        `CREDIT_COLLATERAL_UNAVAILABLE: Borrower does not hold an unencumbered '${parsed.collateralAssetId}' Get Out of Jail Free card`,
      );
    }
    return;
  }

  const category = parsed.bankRightCategory!;
  const assetKey = parsed.collateralType as BankRightAssetKey;

  const [odReg] = await sql.query<{ exists: boolean }>(
    "SELECT to_regclass('economy_overdrafts') IS NOT NULL AS exists",
  );
  if (odReg?.exists) {
    const [openOd] = await sql.query<{ id: string }>(
      "SELECT id FROM economy_overdrafts WHERE user_id = $1 AND status = 'reserved' LIMIT 1 FOR SHARE",
      [userId],
    );
    if (openOd) {
      throw new CreditBureauError(
        "CREDIT_COLLATERAL_UNAVAILABLE",
        "CREDIT_COLLATERAL_UNAVAILABLE: Existing active overdraft already encumbers borrower rights",
      );
    }
  }

  await sql.query(
    `SELECT e.epoch_start, e.card_id
       FROM economy_reward_entitlements e
      WHERE e.user_id = $1
        AND e.category = $2
        AND NOT EXISTS (SELECT 1 FROM economy_epochs ep WHERE ep.start_at = e.epoch_start)
      ORDER BY e.epoch_start ASC, e.card_id ASC
      FOR UPDATE`,
    [userId, category],
  );

  const [openCatSnap] = await sql.query<{ epoch_start: string | null }>(
    `SELECT MAX(e.epoch_start)::text AS epoch_start
       FROM economy_reward_entitlements e
      WHERE e.category = $1
        AND NOT EXISTS (SELECT 1 FROM economy_epochs ep WHERE ep.start_at = e.epoch_start)`,
    [category],
  );
  if (openCatSnap?.epoch_start != null) {
    const [ownedCard] = await sql.query<{ card_id: string }>(
      `SELECT card_id
         FROM economy_reward_entitlements
        WHERE epoch_start = $1::bigint
          AND card_id = $2
          AND user_id = $3
          AND category = $4`,
      [openCatSnap.epoch_start, parsed.collateralAssetId, userId, category],
    );
    if (!ownedCard) {
      throw new CreditBureauError(
        "CREDIT_COLLATERAL_UNAVAILABLE",
        `CREDIT_COLLATERAL_UNAVAILABLE: Borrower does not own '${parsed.collateralAssetId}' in the active entitlement snapshot`,
      );
    }
  }

  const sellable = await getUserSellableBankRightCount(sql, userId, assetKey);
  if (sellable < 1) {
    throw new CreditBureauError(
      "CREDIT_COLLATERAL_UNAVAILABLE",
      `CREDIT_COLLATERAL_UNAVAILABLE: Borrower has no unlocked '${parsed.collateralAssetId}' Bank Right available to pledge`,
    );
  }
}

async function prepareModelBMortgageInTx(
  sql: Database,
  input: {
    userId: string;
    requestedAtoms: string | bigint;
    collateralAssetId: string;
    collateralType?: ModelBCollateralType;
    targetRoomId?: string | null;
    targetRoomEscrowPubkey?: string | null;
    now: number;
  },
): Promise<{
  userId: string;
  requested: bigint;
  parsed: ReturnType<typeof parseModelBCollateral>;
  effectiveTier: CreditTierNumber;
  terms: ModelBMortgageTerms;
  dueEpochId: number;
  targetRoomId: string | null;
  targetRoomEscrowPubkey: string | null;
}> {
  const userId = identifier(input.userId, "userId");
  const requested = positive(
    typeof input.requestedAtoms === "bigint" ? input.requestedAtoms.toString() : input.requestedAtoms,
  );
  const parsed = parseModelBCollateral(input.collateralAssetId, input.collateralType);

  let targetRoomId: string | null = null;
  if (input.targetRoomId != null && input.targetRoomId.trim()) {
    targetRoomId = identifier(input.targetRoomId, "targetRoomId");
  }
  let targetRoomEscrowPubkey: string | null = null;
  if (input.targetRoomEscrowPubkey != null && input.targetRoomEscrowPubkey.trim()) {
    if (!isSolanaAddress(input.targetRoomEscrowPubkey.trim())) {
      throw new CreditBureauError(
        "CREDIT_INVALID_ROOM_ESCROW",
        "CREDIT_INVALID_ROOM_ESCROW: targetRoomEscrowPubkey must be a valid Solana address",
      );
    }
    targetRoomEscrowPubkey = input.targetRoomEscrowPubkey.trim();
  }

  await sql.query("SELECT pg_advisory_xact_lock(hashtext('credit-user:' || $1)::bigint)", [userId]);

  let rawBankerTier = 0;
  let reputationScore = 0;
  const [hasWallets] = await sql.query<{ exists: boolean }>(
    "SELECT to_regclass('wallets') IS NOT NULL AS exists",
  );
  if (hasWallets?.exists) {
    const [wallet] = await sql.query<{ banker_tier: number; reputation_score: number }>(
      `SELECT banker_tier, reputation_score
         FROM wallets
        WHERE user_id = $1
        ORDER BY user_id COLLATE "C"
        FOR UPDATE`,
      [userId],
    );
    if (wallet) {
      rawBankerTier = Number(wallet.banker_tier ?? 0);
      reputationScore = Number(wallet.reputation_score ?? 0);
    }
  }

  const [existingMortgage] = await sql.query<{ mortgage_id: string }>(
    `SELECT mortgage_id::text
       FROM model_b_mortgages
      WHERE user_id = $1 AND status IN ('active', 'foreclosure_listed')
      LIMIT 1
      FOR UPDATE`,
    [userId],
  );
  if (existingMortgage) {
    throw new CreditBureauError(
      "CREDIT_POSITION_ALREADY_OPEN",
      "CREDIT_POSITION_ALREADY_OPEN: User already holds an active or defaulted Model B mortgage",
    );
  }

  const effectiveTier = resolveEffectiveBankerTier(rawBankerTier, reputationScore);
  const terms = getModelBTerms(effectiveTier);

  await lockAndValidateModelBCollateral(sql, userId, parsed);

  const guidePrice = await getAssetGuidePrice(sql, parsed.collateralType);
  const maxBorrowAtoms = (BigInt(guidePrice.guidePriceAtoms) * BigInt(terms.maxLtvBps)) / 10_000n;
  if (requested > maxBorrowAtoms) {
    throw new CreditBureauError(
      "CREDIT_LIMIT_EXCEEDED",
      `CREDIT_LIMIT_EXCEEDED: Requested ${requested.toString()} atoms exceeds Tier ${effectiveTier} Model B ${terms.maxLtvPct}% LTV limit (${maxBorrowAtoms.toString()} atoms against Guide Price ${guidePrice.guidePriceAtoms})`,
    );
  }

  const [vault] = await sql.query<{ available_reserve_atoms: string }>(
    "SELECT available_reserve_atoms::text FROM central_bank_vault WHERE id = 1 FOR UPDATE",
  );
  if (!vault || BigInt(vault.available_reserve_atoms) < requested) {
    throw new CreditBureauError(
      "CREDIT_VAULT_INSUFFICIENT_RESERVE",
      "CREDIT_VAULT_INSUFFICIENT_RESERVE: Central Bank vault lacks sufficient available reserve to fund this Model B mortgage",
    );
  }

  const currentEpochId = await resolveOpenCreditEpoch(sql, input.now);
  const dueEpochId = currentEpochId + ECONOMY_POLICY.rewardEpochMs * terms.graceEpochs;

  return {
    userId,
    requested,
    parsed,
    effectiveTier,
    terms,
    dueEpochId,
    targetRoomId,
    targetRoomEscrowPubkey,
  };
}

async function commitModelBMortgageInTx(
  sql: Database,
  prepared: Awaited<ReturnType<typeof prepareModelBMortgageInTx>>,
  now: number,
  disbursement?: { txSignature: string; slot: number; mint: string },
): Promise<OpenModelBMortgageResult> {
  const [updatedVault] = await sql.query<{ available_reserve_atoms: string }>(
    `UPDATE central_bank_vault
        SET available_reserve_atoms = available_reserve_atoms - $1::numeric,
            updated_at = $2
      WHERE id = 1
      RETURNING available_reserve_atoms::text`,
    [prepared.requested.toString(), now],
  );

  const [hasRoomCols] = await sql.query<{ has_target_room: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'model_b_mortgages'
          AND column_name = 'target_room_id'
     ) AS has_target_room`,
  );

  const inserted = hasRoomCols?.has_target_room
    ? (
        await sql.query<{ mortgage_id: string; due_epoch_id: string; status: "active" }>(
          `INSERT INTO model_b_mortgages (
             user_id,
             banker_tier_at_open,
             collateral_type,
             collateral_asset_id,
             principal_atoms,
             accrued_fee_atoms,
             fee_bps_per_epoch,
             grace_epochs,
             foreclosure_discount_bps,
             due_epoch_id,
             status,
             created_at,
             target_room_id,
             target_room_escrow_pubkey,
             disbursement_tx_signature
           ) VALUES (
             $1, $2, $3, $4, $5::numeric, 0, $6, $7, $8, $9, 'active', $10, $11, $12, $13
           )
           RETURNING mortgage_id::text, due_epoch_id::text, status`,
          [
            prepared.userId,
            prepared.effectiveTier,
            prepared.parsed.collateralType,
            prepared.parsed.collateralAssetId,
            prepared.requested.toString(),
            prepared.terms.feeBpsPerEpoch,
            prepared.terms.graceEpochs,
            prepared.terms.foreclosureDiscountBps,
            prepared.dueEpochId,
            now,
            prepared.targetRoomId,
            prepared.targetRoomEscrowPubkey,
            disbursement?.txSignature ?? null,
          ],
        )
      )[0]!
    : (
        await sql.query<{ mortgage_id: string; due_epoch_id: string; status: "active" }>(
          `INSERT INTO model_b_mortgages (
             user_id,
             banker_tier_at_open,
             collateral_type,
             collateral_asset_id,
             principal_atoms,
             accrued_fee_atoms,
             fee_bps_per_epoch,
             grace_epochs,
             foreclosure_discount_bps,
             due_epoch_id,
             status,
             created_at
           ) VALUES (
             $1, $2, $3, $4, $5::numeric, 0, $6, $7, $8, $9, 'active', $10
           )
           RETURNING mortgage_id::text, due_epoch_id::text, status`,
          [
            prepared.userId,
            prepared.effectiveTier,
            prepared.parsed.collateralType,
            prepared.parsed.collateralAssetId,
            prepared.requested.toString(),
            prepared.terms.feeBpsPerEpoch,
            prepared.terms.graceEpochs,
            prepared.terms.foreclosureDiscountBps,
            prepared.dueEpochId,
            now,
          ],
        )
      )[0]!;

  if (disbursement) {
    await sql.query(
      `INSERT INTO onchain_economy_receipts (
         action_type, user_id, mint, amount_atoms, tx_signature, slot, created_at
       )
       VALUES ('mortgage_disburse', $1, $2, $3::numeric, $4, $5, $6)
       ON CONFLICT (tx_signature) DO NOTHING`,
      [
        prepared.userId,
        disbursement.mint,
        prepared.requested.toString(),
        disbursement.txSignature,
        disbursement.slot,
        now,
      ],
    );
  }

  return {
    mortgageId: inserted.mortgage_id,
    positionId: inserted.mortgage_id,
    userId: prepared.userId,
    modelType: "model_b_deed_mortgage",
    bankerTierAtOpen: prepared.effectiveTier,
    collateralType: prepared.parsed.collateralType,
    collateralAssetId: prepared.parsed.collateralAssetId,
    collateralRightId: prepared.parsed.collateralAssetId,
    principalAtoms: prepared.requested.toString(),
    feeBpsPerEpoch: prepared.terms.feeBpsPerEpoch,
    graceEpochs: prepared.terms.graceEpochs,
    foreclosureDiscountBps: prepared.terms.foreclosureDiscountBps,
    dueEpochId: Number(inserted.due_epoch_id),
    status: inserted.status,
    targetRoomId: prepared.targetRoomId,
    targetRoomEscrowPubkey: prepared.targetRoomEscrowPubkey,
    disbursementTxSignature: disbursement?.txSignature ?? null,
    vaultAvailableReserveAtoms: updatedVault!.available_reserve_atoms,
    collateralFrozen: true,
    createdAt: now,
  };
}

/**
 * Opens an overcollateralized Model B mortgage inside an active PostgreSQL transaction:
 * freezes the borrower's Bank Right or `'held'` `get_out_of_jail_free` card in `model_b_mortgages`,
 * reserves funds from `central_bank_vault`, and enforces reputation-scaled Guide Price LTV.
 * Never calls Solana RPC inside the database transaction.
 */
export async function openCreditPosition(
  sql: Database,
  userId: string,
  requestedAtoms: string | bigint,
  collateralAssetId: string,
  now = Date.now(),
  options?: {
    collateralType?: ModelBCollateralType;
    targetRoomId?: string | null;
    targetRoomEscrowPubkey?: string | null;
  },
): Promise<OpenModelBMortgageResult> {
  time(now);
  const prepared = await prepareModelBMortgageInTx(sql, {
    userId,
    requestedAtoms,
    collateralAssetId,
    collateralType: options?.collateralType,
    targetRoomId: options?.targetRoomId,
    targetRoomEscrowPubkey: options?.targetRoomEscrowPubkey,
    now,
  });
  return commitModelBMortgageInTx(sql, prepared, now);
}

/** Convenience entrypoint running `openCreditPosition()` inside `withSqlTransaction()`. */
export async function openCreditPositionTx(
  userId: string,
  requestedAtoms: string | bigint,
  collateralAssetId: string,
  now = Date.now(),
  options?: {
    collateralType?: ModelBCollateralType;
    targetRoomId?: string | null;
    targetRoomEscrowPubkey?: string | null;
  },
): Promise<OpenModelBMortgageResult> {
  const { withSqlTransaction } = await import("../db.ts");
  return withSqlTransaction((sql) =>
    openCreditPosition(sql, userId, requestedAtoms, collateralAssetId, now, options),
  );
}

/**
 * Non-custodial Model B Mortgage origination with direct Room Escrow funding:
 * 1. Short DB TX 1: validates tier LTV, freezes collateral check, and verifies Central Bank Vault reserve (0 RPC).
 * 2. Off-TX: broadcasts SPL `TransferChecked` directly from `centralBankVaultPubkey` to `targetRoomEscrowPubkey`.
 * 3. Short DB TX 2: inserts `'active'` row in `model_b_mortgages` (freezing collateral in Postgres), debits
 *    `central_bank_vault`, and logs `tx_signature` to `onchain_economy_receipts`.
 */
export async function openModelBMortgage(
  sql: Database,
  input: {
    userId: string;
    collateralAssetId: string;
    collateralType?: ModelBCollateralType;
    requestedAtoms: string | bigint;
    targetRoomId: string;
    targetRoomEscrowPubkey: string;
    idempotencyKey?: string;
  },
  adapter: ModelBMortgageDisbursementAdapter,
  now = Date.now(),
): Promise<OpenModelBMortgageResult> {
  time(now);
  if (!isSolanaAddress(adapter.mint) || !isSolanaAddress(adapter.centralBankVaultPubkey)) {
    throw new Error("Valid Solana mint and Central Bank Vault pubkey are required");
  }
  if (!isSolanaAddress(input.targetRoomEscrowPubkey)) {
    throw new CreditBureauError(
      "CREDIT_INVALID_ROOM_ESCROW",
      "CREDIT_INVALID_ROOM_ESCROW: targetRoomEscrowPubkey must be a valid Solana address",
    );
  }
  const targetRoomId = identifier(input.targetRoomId, "targetRoomId");
  const tokenProgram = adapter.tokenProgram ?? SPL_TOKEN_PROGRAM_ID;

  // Step 1 (Short DB TX 1): Underwriting & inventory validation (0 RPC).
  const prepared = await adapter.transaction((tx) =>
    prepareModelBMortgageInTx(tx, {
      userId: input.userId,
      requestedAtoms: input.requestedAtoms,
      collateralAssetId: input.collateralAssetId,
      collateralType: input.collateralType,
      targetRoomId,
      targetRoomEscrowPubkey: input.targetRoomEscrowPubkey,
      now,
    }),
  );

  // Step 2 (Off-transaction): Broadcast SPL mortgage principal directly into Room Escrow.
  const confirmed = await adapter.broadcastAndConfirmDisbursement({
    actionType: "mortgage_disburse",
    idempotencyKey:
      input.idempotencyKey?.trim() ||
      `mortgage-disburse:${prepared.userId}:${targetRoomId}:${prepared.parsed.collateralAssetId}:${now}`,
    borrowerUserId: prepared.userId,
    centralBankVaultPubkey: adapter.centralBankVaultPubkey,
    targetRoomId,
    targetRoomEscrowPubkey: input.targetRoomEscrowPubkey,
    mint: adapter.mint,
    decimals: adapter.decimals,
    tokenProgram,
    principalAtoms: prepared.requested,
    collateralType: prepared.parsed.collateralType,
    collateralAssetId: prepared.parsed.collateralAssetId,
  });

  if (!isWagerSignature(confirmed.txSignature) || !Number.isSafeInteger(confirmed.slot) || confirmed.slot < 1) {
    throw new Error("Model B mortgage disbursement returned invalid Solana signature or slot");
  }

  // Step 3 (Short DB TX 2): Re-validate collateral + reserve, freeze collateral in model_b_mortgages, log receipt.
  return adapter.transaction(async (tx) => {
    const lockedPrepared = await prepareModelBMortgageInTx(tx, {
      userId: input.userId,
      requestedAtoms: input.requestedAtoms,
      collateralAssetId: input.collateralAssetId,
      collateralType: input.collateralType,
      targetRoomId,
      targetRoomEscrowPubkey: input.targetRoomEscrowPubkey,
      now,
    });
    return commitModelBMortgageInTx(tx, lockedPrepared, now, {
      txSignature: confirmed.txSignature,
      slot: confirmed.slot,
      mint: adapter.mint,
    });
  });
}

export interface FirstLienSweepResult {
  userId: string;
  outcome: "no_credit" | "repaid_in_full" | "grace_partial_winnings";
  positionId: string | null;
  grossMatchWinningsAtoms: string;
  sweptToVaultAtoms: string;
  netCreditedToClearedFundsAtoms: string;
  accruedFeeAtoms: string;
  remainingDebtAtoms: string;
  reputationDelta: number;
  unlockedRightId: string | null;
}

/**
 * First-lien match winnings sweep executed against active/foreclosure_listed `model_b_mortgages`:
 * repays `principal + accrued_fee` first, boosting reputation on timely payoff & unfreezing the
 * mortgaged Bank Right or Get Out of Jail Free card. Never calls Solana RPC inside transactions.
 */
export async function applyFirstLienSweep(
  sql: Database,
  userIdInput: string,
  matchWinningsAtomsInput: string | bigint,
  now = Date.now(),
  options?: { rowsPreLocked?: boolean },
): Promise<FirstLienSweepResult> {
  time(now);
  const userId = identifier(userIdInput, "userId");
  const matchWinnings =
    typeof matchWinningsAtomsInput === "bigint"
      ? (() => {
          if (matchWinningsAtomsInput < 0n) {
            throw new Error("Match winnings must be a non-negative integer");
          }
          return matchWinningsAtomsInput;
        })()
      : integer(matchWinningsAtomsInput);

  if (!options?.rowsPreLocked) {
    await sql.query("SELECT pg_advisory_xact_lock(hashtext('credit-user:' || $1)::bigint)", [userId]);
  }

  const [hasWallets] = await sql.query<{ exists: boolean }>(
    "SELECT to_regclass('wallets') IS NOT NULL AS exists",
  );
  let walletExists = false;
  if (hasWallets?.exists) {
    const wRows = options?.rowsPreLocked
      ? await sql.query<{ user_id: string }>("SELECT user_id FROM wallets WHERE user_id = $1", [userId])
      : await sql.query<{ user_id: string }>(
          `SELECT user_id FROM wallets WHERE user_id = $1 ORDER BY user_id COLLATE "C" FOR UPDATE`,
          [userId],
        );
    walletExists = wRows.length > 0;
  }

  if (!options?.rowsPreLocked) {
    await sql.query("INSERT INTO economy_accounts(user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
  }
  const [acct] = options?.rowsPreLocked
    ? await sql.query<{ available: string; eligible_winnings: string }>(
        "SELECT available::text, eligible_winnings::text FROM economy_accounts WHERE user_id = $1",
        [userId],
      )
    : await sql.query<{ available: string; eligible_winnings: string }>(
        `SELECT available::text, eligible_winnings::text
           FROM economy_accounts
          WHERE user_id = $1
          ORDER BY user_id COLLATE "C"
          FOR UPDATE`,
        [userId],
      );
  const avail = BigInt(acct?.available ?? "0");
  const elig = BigInt(acct?.eligible_winnings ?? "0");
  const borrowerCleared = minBigInt(avail, elig) > 0n ? minBigInt(avail, elig) : 0n;

  const [openMortgage] = options?.rowsPreLocked
    ? await sql.query<{
        mortgage_id: string;
        collateral_asset_id: string;
        principal_atoms: string;
        accrued_fee_atoms: string;
        fee_bps_per_epoch: number;
        status: "active" | "foreclosure_listed";
        created_at: string;
      }>(
        `SELECT mortgage_id::text, collateral_asset_id, principal_atoms::text, accrued_fee_atoms::text,
                fee_bps_per_epoch, status, created_at::text
           FROM model_b_mortgages
          WHERE user_id = $1 AND status IN ('active', 'foreclosure_listed')
          LIMIT 1`,
        [userId],
      )
    : await sql.query<{
        mortgage_id: string;
        collateral_asset_id: string;
        principal_atoms: string;
        accrued_fee_atoms: string;
        fee_bps_per_epoch: number;
        status: "active" | "foreclosure_listed";
        created_at: string;
      }>(
        `SELECT mortgage_id::text, collateral_asset_id, principal_atoms::text, accrued_fee_atoms::text,
                fee_bps_per_epoch, status, created_at::text
           FROM model_b_mortgages
          WHERE user_id = $1 AND status IN ('active', 'foreclosure_listed')
          LIMIT 1
          FOR UPDATE`,
        [userId],
      );

  if (openMortgage) {
    const safeNow = Math.max(now, Number(openMortgage.created_at));
    const principal = BigInt(openMortgage.principal_atoms);
    const accruedFee = computeAccruedCreditFeeAtoms(
      principal,
      Number(openMortgage.fee_bps_per_epoch),
      Number(openMortgage.created_at),
      safeNow,
      BigInt(openMortgage.accrued_fee_atoms),
    );
    const totalDebt = principal + accruedFee;

    await sql.query("SELECT id FROM central_bank_vault WHERE id = 1 FOR UPDATE");

    if (matchWinnings + borrowerCleared >= totalDebt) {
      const shortfall = totalDebt > matchWinnings ? totalDebt - matchWinnings : 0n;
      const remainder = matchWinnings > totalDebt ? matchWinnings - totalDebt : 0n;

      if (shortfall > 0n) {
        await sql.query(
          `UPDATE economy_accounts
              SET available = available - $2::numeric,
                  eligible_winnings = eligible_winnings - $2::numeric
            WHERE user_id = $1`,
          [userId, shortfall.toString()],
        );
      } else if (remainder > 0n) {
        await sql.query(
          `UPDATE economy_accounts
              SET available = available + $2::numeric,
                  eligible_winnings = eligible_winnings + $2::numeric
            WHERE user_id = $1`,
          [userId, remainder.toString()],
        );
      }

      await sql.query(
        `UPDATE central_bank_vault
            SET available_reserve_atoms = available_reserve_atoms + $1::numeric,
                total_surplus_absorbed_atoms = total_surplus_absorbed_atoms + $2::numeric,
                updated_at = $3
          WHERE id = 1`,
        [totalDebt.toString(), accruedFee.toString(), safeNow],
      );

      await sql.query(
        `UPDATE model_b_mortgages
            SET accrued_fee_atoms = $2::numeric,
                status = 'repaid'
          WHERE mortgage_id = $1::uuid`,
        [openMortgage.mortgage_id, accruedFee.toString()],
      );

      if (openMortgage.status === "foreclosure_listed") {
        await sql.query(
          `UPDATE foreclosure_listings
              SET status = 'reclaimed', settled_at = $2
            WHERE position_id = $1::uuid AND status = 'open'`,
          [openMortgage.mortgage_id, safeNow],
        );
      }

      let repBoost = 0;
      if (openMortgage.status === "active" && walletExists) {
        repBoost = CREDIT_REPAYMENT_REPUTATION_BOOST;
        await sql.query(
          "UPDATE wallets SET reputation_score = reputation_score + $2 WHERE user_id = $1",
          [userId, repBoost],
        );
      }

      return {
        userId,
        outcome: "repaid_in_full",
        positionId: openMortgage.mortgage_id,
        grossMatchWinningsAtoms: matchWinnings.toString(),
        sweptToVaultAtoms: totalDebt.toString(),
        netCreditedToClearedFundsAtoms: remainder.toString(),
        accruedFeeAtoms: accruedFee.toString(),
        remainingDebtAtoms: "0",
        reputationDelta: repBoost,
        unlockedRightId: openMortgage.collateral_asset_id,
      };
    }

    // Winnings < totalDebt before/within grace window: accrue fee, keep collateral frozen, credit winnings.
    await sql.query(
      "UPDATE model_b_mortgages SET accrued_fee_atoms = $2::numeric WHERE mortgage_id = $1::uuid",
      [openMortgage.mortgage_id, accruedFee.toString()],
    );
    if (matchWinnings > 0n) {
      await sql.query(
        `UPDATE economy_accounts
            SET available = available + $2::numeric,
                eligible_winnings = eligible_winnings + $2::numeric
          WHERE user_id = $1`,
        [userId, matchWinnings.toString()],
      );
    }
    return {
      userId,
      outcome: "grace_partial_winnings",
      positionId: openMortgage.mortgage_id,
      grossMatchWinningsAtoms: matchWinnings.toString(),
      sweptToVaultAtoms: "0",
      netCreditedToClearedFundsAtoms: matchWinnings.toString(),
      accruedFeeAtoms: accruedFee.toString(),
      remainingDebtAtoms: totalDebt.toString(),
      reputationDelta: 0,
      unlockedRightId: null,
    };
  }

  if (matchWinnings > 0n) {
    await sql.query(
      `UPDATE economy_accounts
          SET available = available + $2::numeric,
              eligible_winnings = eligible_winnings + $2::numeric
        WHERE user_id = $1`,
      [userId, matchWinnings.toString()],
    );
  }
  return {
    userId,
    outcome: "no_credit",
    positionId: null,
    grossMatchWinningsAtoms: matchWinnings.toString(),
    sweptToVaultAtoms: "0",
    netCreditedToClearedFundsAtoms: matchWinnings.toString(),
    accruedFeeAtoms: "0",
    remainingDebtAtoms: "0",
    reputationDelta: 0,
    unlockedRightId: null,
  };
}

export interface OverdueMortgageListing {
  listingId: string;
  positionId: string;
  borrowerUserId: string;
  assetKey: ModelBCollateralType;
  collateralRightId: string;
  debtPayoffAtoms: string;
  discountBps: number;
  listedAt: number;
}

export interface SweepOverdueMortgagesResult {
  listedCount: number;
  listings: OverdueMortgageListing[];
}

/**
 * Transitions overdue active Model B mortgages (`now >= due_epoch_id`) onto `foreclosure_listings`
 * (`status = 'foreclosure_listed'`) and drops `wallets.reputation_score` by `MODEL_B_FORECLOSURE_REPUTATION_PENALTY`.
 */
export async function sweepOverdueMortgages(
  sql: Database,
  now = Date.now(),
): Promise<SweepOverdueMortgagesResult> {
  time(now);

  const overdueCandidates = await sql.query<{ user_id: string; mortgage_id: string }>(
    `SELECT user_id, mortgage_id::text
       FROM model_b_mortgages
      WHERE status = 'active'
        AND due_epoch_id <= $1
      ORDER BY user_id COLLATE "C", mortgage_id ASC`,
    [now],
  );
  if (overdueCandidates.length === 0) {
    return { listedCount: 0, listings: [] };
  }

  const userIds = [...new Set(overdueCandidates.map((r) => r.user_id))].sort((a, b) =>
    a.localeCompare(b),
  );
  const [hasWallets] = await sql.query<{ exists: boolean }>(
    "SELECT to_regclass('wallets') IS NOT NULL AS exists",
  );
  if (hasWallets?.exists && userIds.length > 0) {
    await sql.query(
      `SELECT user_id FROM wallets WHERE user_id = ANY($1::text[]) ORDER BY user_id COLLATE "C" FOR UPDATE`,
      [userIds],
    );
  }

  const mortgageIds = overdueCandidates.map((r) => r.mortgage_id);
  const lockedMortgages = await sql.query<{
    mortgage_id: string;
    user_id: string;
    collateral_type: ModelBCollateralType;
    collateral_asset_id: string;
    principal_atoms: string;
    accrued_fee_atoms: string;
    fee_bps_per_epoch: number;
    foreclosure_discount_bps: number;
    created_at: string;
  }>(
    `SELECT mortgage_id::text, user_id, collateral_type, collateral_asset_id,
            principal_atoms::text, accrued_fee_atoms::text, fee_bps_per_epoch,
            foreclosure_discount_bps, created_at::text
       FROM model_b_mortgages
      WHERE mortgage_id = ANY($1::uuid[])
        AND status = 'active'
        AND due_epoch_id <= $2
      ORDER BY mortgage_id ASC
      FOR UPDATE`,
    [mortgageIds, now],
  );

  const [hasColAssetCol] = await sql.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'foreclosure_listings'
          AND column_name = 'collateral_asset_id'
     ) AS exists`,
  );

  const listings: OverdueMortgageListing[] = [];
  for (const pos of lockedMortgages) {
    const safeNow = Math.max(now, Number(pos.created_at) + 1);
    const accruedFee = computeAccruedCreditFeeAtoms(
      BigInt(pos.principal_atoms),
      Number(pos.fee_bps_per_epoch),
      Number(pos.created_at),
      safeNow,
      BigInt(pos.accrued_fee_atoms),
    );
    const debtPayoff = BigInt(pos.principal_atoms) + accruedFee;

    if (hasWallets?.exists) {
      await sql.query(
        `UPDATE wallets
            SET reputation_score = GREATEST(0, reputation_score - $2)
          WHERE user_id = $1`,
        [pos.user_id, MODEL_B_FORECLOSURE_REPUTATION_PENALTY],
      );
    }

    await sql.query(
      `UPDATE model_b_mortgages
          SET accrued_fee_atoms = $2::numeric,
              status = 'foreclosure_listed'
        WHERE mortgage_id = $1::uuid`,
      [pos.mortgage_id, accruedFee.toString()],
    );

    const inserted = hasColAssetCol?.exists
      ? (
          await sql.query<{ listing_id: string }>(
            `INSERT INTO foreclosure_listings (
               position_id, borrower_user_id, asset_key, collateral_asset_id,
               debt_payoff_atoms, discount_bps, status, listed_at
             ) VALUES ($1::uuid, $2, $3, $4, $5::numeric, $6, 'open', $7)
             RETURNING listing_id::text`,
            [
              pos.mortgage_id,
              pos.user_id,
              pos.collateral_type,
              pos.collateral_asset_id,
              debtPayoff.toString(),
              pos.foreclosure_discount_bps,
              safeNow,
            ],
          )
        )[0]!
      : (
          await sql.query<{ listing_id: string }>(
            `INSERT INTO foreclosure_listings (
               position_id, borrower_user_id, asset_key,
               debt_payoff_atoms, discount_bps, status, listed_at
             ) VALUES ($1::uuid, $2, $3, $4::numeric, $5, 'open', $6)
             RETURNING listing_id::text`,
            [
              pos.mortgage_id,
              pos.user_id,
              pos.collateral_type,
              debtPayoff.toString(),
              pos.foreclosure_discount_bps,
              safeNow,
            ],
          )
        )[0]!;

    listings.push({
      listingId: inserted.listing_id,
      positionId: pos.mortgage_id,
      borrowerUserId: pos.user_id,
      assetKey: pos.collateral_type,
      collateralRightId: pos.collateral_asset_id,
      debtPayoffAtoms: debtPayoff.toString(),
      discountBps: Number(pos.foreclosure_discount_bps),
      listedAt: safeNow,
    });
  }

  return { listedCount: listings.length, listings };
}

export interface DirectTreasuryTransferRequest {
  actionType: "foreclosure" | "bank_right_buy";
  idempotencyKey: string;
  payerUserId: string;
  payerWallet: EmbeddedWalletRecord;
  centralBankTreasuryPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram: string;
  amountAtoms: bigint;
  assetKey: ModelBCollateralType;
  cardId: string;
  listingId?: string;
  sessionToken?: string;
}

export interface DirectTreasurySettlementAdapter {
  mint: string;
  decimals: number;
  tokenProgram?: string;
  centralBankTreasuryPubkey: string;
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  readLiveSplBalance?: (embeddedPubkey: string, mint: string) => Promise<bigint>;
  broadcastAndConfirmTransfer(
    request: DirectTreasuryTransferRequest,
  ): Promise<{ txSignature: string; slot: number }>;
}

export interface ExecuteForeclosureResult {
  listingId: string;
  positionId: string;
  borrowerUserId: string;
  liquidatorUserId: string;
  assetKey: ModelBCollateralType;
  collateralRightId: string;
  debtPayoffAtoms: string;
  discountBps: number;
  guidePriceAtoms: string;
  discountedGuidePriceAtoms: string;
  vaultAvailableReserveAtoms: string;
  liquidatorClearedRemainingAtoms: string;
  transferredOpenEntitlements: number;
  settledAt: number;
  txSignature: string;
  slot: number;
  liquidatorEmbeddedPubkey: string;
  centralBankTreasuryPubkey: string;
  custodialDeltaAtoms: "0";
}

export type ExecuteDirectForeclosureResult = ExecuteForeclosureResult;

/**
 * Builds a gas-sponsored SPL `TransferChecked` + Memo v2 transaction from a liquidator's
 * embedded Solana wallet directly to the Central Bank Vault for Foreclosure liquidation.
 */
export function buildDirectForeclosureTransaction(params: {
  liquidatorEmbeddedPubkey: string;
  centralBankTreasuryPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  debtPayoffAtoms: bigint | string;
  idempotencyKey: string;
  recentBlockhash: string;
  protocolRelayerPubkey?: string;
  relayerKeypair?: Keypair | null;
  listingId: string;
  assetKey: ModelBCollateralType;
}): SponsoredSplTransferResult {
  return buildAndSponsorSplTransfer({
    actionType: "foreclosure",
    idempotencyKey: params.idempotencyKey,
    sourceOwner: params.liquidatorEmbeddedPubkey,
    destinationOwner: params.centralBankTreasuryPubkey,
    amountAtoms: params.debtPayoffAtoms,
    label: "central_bank_foreclosure",
    mint: params.mint,
    decimals: params.decimals,
    tokenProgram: params.tokenProgram,
    recentBlockhash: params.recentBlockhash,
    sponsorGas: true,
    protocolRelayerPubkey: params.protocolRelayerPubkey,
    relayerKeypair: params.relayerKeypair,
    memoExtra: {
      asset: params.assetKey,
      listing: params.listingId,
    },
  });
}

/**
 * Builds a gas-sponsored SPL `TransferChecked` + Memo v2 transaction from a buyer's embedded
 * Solana wallet directly to the Central Bank / Epoch Treasury to purchase a Bank Right.
 */
export function buildDirectBankRightBuyTransaction(params: {
  buyerEmbeddedPubkey: string;
  centralBankTreasuryPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  priceAtoms: bigint | string;
  idempotencyKey: string;
  recentBlockhash: string;
  protocolRelayerPubkey?: string;
  relayerKeypair?: Keypair | null;
  assetKey: BankRightAssetKey;
  cardId: string;
}): SponsoredSplTransferResult {
  return buildAndSponsorSplTransfer({
    actionType: "bank_right_buy",
    idempotencyKey: params.idempotencyKey,
    sourceOwner: params.buyerEmbeddedPubkey,
    destinationOwner: params.centralBankTreasuryPubkey,
    amountAtoms: params.priceAtoms,
    label: "central_bank_right_buy",
    mint: params.mint,
    decimals: params.decimals,
    tokenProgram: params.tokenProgram,
    recentBlockhash: params.recentBlockhash,
    sponsorGas: true,
    protocolRelayerPubkey: params.protocolRelayerPubkey,
    relayerKeypair: params.relayerKeypair,
    memoExtra: {
      asset: params.assetKey,
      card: params.cardId,
    },
  });
}

function assertValidDirectTreasuryAdapter(adapter: DirectTreasurySettlementAdapter): {
  tokenProgram: string;
} {
  if (!isSolanaAddress(adapter.mint) || !isSolanaAddress(adapter.centralBankTreasuryPubkey)) {
    throw new Error("Valid Solana mint and Central Bank Vault address are required");
  }
  if (!Number.isInteger(adapter.decimals) || adapter.decimals < 0 || adapter.decimals > 18) {
    throw new Error("Invalid SPL token decimals for treasury settlement");
  }
  return { tokenProgram: adapter.tokenProgram ?? SPL_TOKEN_PROGRAM_ID };
}

/**
 * Non-custodial On-Chain Foreclosure Liquidation:
 * 1. Short DB TX 1: validates `'open'` listing in `foreclosure_listings` & `'foreclosure_listed'` row in
 *    `model_b_mortgages`, liquidator embedded wallet, Jail Card cap (if Jail Card), and payoff terms (0 RPC).
 * 2. Off-TX: verifies `assertClearedEconomyEligibility`, broadcasts gas-sponsored SPL transfer of
 *    `debt_payoff_atoms` from liquidator's embedded wallet to Central Bank Vault, awaits confirmation.
 * 3. Short DB TX 2: credits `central_bank_vault`, atomically transfers seized Bank Right or Jail Card
 *    at the tier's 12%–20% discount to `liquidatorUserId`, marks listing `'liquidated'` & mortgage
 *    `'foreclosed'`, logs `tx_signature` to `onchain_economy_receipts`, and updates provenance.
 */
export async function executeForeclosure(
  sql: Database,
  liquidatorUserIdInput: string,
  listingIdInput: string,
  adapter: DirectTreasurySettlementAdapter,
  options?: { now?: number; sessionToken?: string },
): Promise<ExecuteForeclosureResult> {
  const now = options?.now ?? Date.now();
  time(now);
  const { tokenProgram } = assertValidDirectTreasuryAdapter(adapter);
  const liquidatorUserId = identifier(liquidatorUserIdInput, "liquidatorUserId");
  const listingId = identifier(listingIdInput, "listingId");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(listingId)) {
    throw new CreditBureauError("CREDIT_LISTING_NOT_FOUND", "CREDIT_LISTING_NOT_FOUND: Invalid listing ID");
  }

  // Step 1 (Short DB TX 1): Preflight listing, mortgage, guide price, Jail Card cap, embedded wallet (0 RPC).
  const preflight = await adapter.transaction(async (tx) => {
    const liquidatorWallet = await resolvePlayerEmbeddedWallet(tx, liquidatorUserId);

    const [listing] = await tx.query<{
      listing_id: string;
      position_id: string;
      borrower_user_id: string;
      asset_key: ModelBCollateralType;
      debt_payoff_atoms: string;
      discount_bps: number;
      status: "open" | "liquidated" | "reclaimed";
      listed_at: string;
    }>(
      `SELECT listing_id::text, position_id::text, borrower_user_id, asset_key,
              debt_payoff_atoms::text, discount_bps, status, listed_at::text
         FROM foreclosure_listings
        WHERE listing_id = $1::uuid`,
      [listingId],
    );
    if (!listing) {
      throw new CreditBureauError(
        "CREDIT_LISTING_NOT_FOUND",
        "CREDIT_LISTING_NOT_FOUND: Foreclosure listing not found",
      );
    }
    if (listing.borrower_user_id === liquidatorUserId) {
      throw new CreditBureauError(
        "CREDIT_SELF_LIQUIDATION_FORBIDDEN",
        "CREDIT_SELF_LIQUIDATION_FORBIDDEN: Borrower cannot liquidate their own foreclosure listing",
      );
    }
    if (listing.status !== "open") {
      throw new CreditBureauError(
        "CREDIT_LISTING_NOT_OPEN",
        `CREDIT_LISTING_NOT_OPEN: Foreclosure listing is '${listing.status}' and cannot be liquidated`,
      );
    }

    const [mortgage] = await tx.query<{
      mortgage_id: string;
      collateral_type: ModelBCollateralType;
      collateral_asset_id: string;
      accrued_fee_atoms: string;
      status: string;
    }>(
      `SELECT mortgage_id::text, collateral_type, collateral_asset_id, accrued_fee_atoms::text, status
         FROM model_b_mortgages
        WHERE mortgage_id = $1::uuid`,
      [listing.position_id],
    );
    if (!mortgage || mortgage.status !== "foreclosure_listed") {
      throw new CreditBureauError(
        "CREDIT_LISTING_NOT_OPEN",
        "CREDIT_LISTING_NOT_OPEN: Backing Model B mortgage is missing or not listed for foreclosure",
      );
    }

    if (mortgage.collateral_type === JAIL_CARD_ASSET_KEY) {
      await assertUserCanAcquireJailCard(tx, liquidatorUserId, 1);
    }

    const guidePrice = await getAssetGuidePrice(tx, listing.asset_key);
    return {
      liquidatorWallet,
      listing,
      mortgage,
      guidePriceAtoms: guidePrice.guidePriceAtoms,
      debtPayoffAtoms: BigInt(listing.debt_payoff_atoms),
    };
  });

  // Step 2 (Off-transaction): Provenance gate + gas-sponsored Solana transfer to Central Bank Vault.
  await assertClearedEconomyEligibility(sql, liquidatorUserId, adapter.mint, preflight.debtPayoffAtoms, {
    readLiveSplBalance: adapter.readLiveSplBalance,
  });

  const confirmed = await adapter.broadcastAndConfirmTransfer({
    actionType: "foreclosure",
    idempotencyKey: `foreclosure:${listingId}:${liquidatorUserId}`,
    payerUserId: liquidatorUserId,
    payerWallet: preflight.liquidatorWallet,
    centralBankTreasuryPubkey: adapter.centralBankTreasuryPubkey,
    mint: adapter.mint,
    decimals: adapter.decimals,
    tokenProgram,
    amountAtoms: preflight.debtPayoffAtoms,
    assetKey: preflight.listing.asset_key,
    cardId: preflight.mortgage.collateral_asset_id,
    listingId,
    sessionToken: options?.sessionToken,
  });

  if (
    !isWagerSignature(confirmed.txSignature) ||
    !Number.isSafeInteger(confirmed.slot) ||
    confirmed.slot < 1
  ) {
    throw new Error("Direct foreclosure Solana confirmation returned invalid signature or slot");
  }

  // Step 3 (Short DB TX 2): Atomic Deed/Card seizure, receipt log, and provenance deduction (0 RPC).
  return adapter.transaction(async (tx) => {
    const orderedUsers = [preflight.listing.borrower_user_id, liquidatorUserId].sort((a, b) =>
      a.localeCompare(b),
    );
    const [hasWallets] = await tx.query<{ exists: boolean }>(
      "SELECT to_regclass('wallets') IS NOT NULL AS exists",
    );
    if (hasWallets?.exists) {
      await tx.query(
        `SELECT user_id FROM wallets WHERE user_id = ANY($1::text[]) ORDER BY user_id COLLATE "C" FOR UPDATE`,
        [orderedUsers],
      );
    }

    const [mortgage] = await tx.query<{
      mortgage_id: string;
      collateral_type: ModelBCollateralType;
      collateral_asset_id: string;
      accrued_fee_atoms: string;
      status: string;
    }>(
      `SELECT mortgage_id::text, collateral_type, collateral_asset_id, accrued_fee_atoms::text, status
         FROM model_b_mortgages
        WHERE mortgage_id = $1::uuid
        FOR UPDATE`,
      [preflight.listing.position_id],
    );
    const [listing] = await tx.query<{
      listing_id: string;
      position_id: string;
      borrower_user_id: string;
      asset_key: ModelBCollateralType;
      debt_payoff_atoms: string;
      discount_bps: number;
      status: "open" | "liquidated" | "reclaimed";
      listed_at: string;
    }>(
      `SELECT listing_id::text, position_id::text, borrower_user_id, asset_key,
              debt_payoff_atoms::text, discount_bps, status, listed_at::text
         FROM foreclosure_listings
        WHERE listing_id = $1::uuid
        FOR UPDATE`,
      [listingId],
    );
    if (!listing || listing.status !== "open" || !mortgage || mortgage.status !== "foreclosure_listed") {
      throw new CreditBureauError(
        "CREDIT_LISTING_NOT_OPEN",
        `CREDIT_LISTING_NOT_OPEN: Foreclosure listing is '${listing?.status ?? "missing"}' and cannot be liquidated`,
      );
    }

    const debtPayoff = BigInt(listing.debt_payoff_atoms);
    const safeNow = Math.max(now, Number(listing.listed_at));

    let transferredOpenEntitlements = 0;
    if (mortgage.collateral_type === JAIL_CARD_ASSET_KEY) {
      const [card] = await tx.query<{ card_id: string; owner_user_id: string }>(
        "SELECT card_id, owner_user_id FROM jail_card_circulation WHERE card_id = $1 FOR UPDATE",
        [mortgage.collateral_asset_id],
      );
      if (!card || card.owner_user_id !== listing.borrower_user_id) {
        throw new CreditBureauError(
          "CREDIT_COLLATERAL_UNAVAILABLE",
          `CREDIT_COLLATERAL_UNAVAILABLE: Mortgaged Jail Card '${mortgage.collateral_asset_id}' missing during foreclosure`,
        );
      }
      await tx.query(
        "UPDATE jail_card_circulation SET owner_user_id = $2, status = 'held' WHERE card_id = $1",
        [card.card_id, liquidatorUserId],
      );
      transferredOpenEntitlements = 1;
    } else {
      const category = parseBankRightId(mortgage.collateral_asset_id).category;
      const lockedEntitlements = await tx.query<{ epoch_start: string }>(
        `SELECT e.epoch_start::text
           FROM economy_reward_entitlements e
          WHERE e.card_id = $1
            AND e.user_id = $2
            AND e.category = $3
            AND NOT EXISTS (SELECT 1 FROM economy_epochs ep WHERE ep.start_at = e.epoch_start)
          ORDER BY e.epoch_start ASC
          FOR UPDATE`,
        [mortgage.collateral_asset_id, listing.borrower_user_id, category],
      );

      if (lockedEntitlements.length > 0) {
        const transferred = await tx.query<{ card_id: string }>(
          `UPDATE economy_reward_entitlements e
              SET user_id = $1
            WHERE e.card_id = $2
              AND e.user_id = $3
              AND e.category = $4
              AND NOT EXISTS (SELECT 1 FROM economy_epochs ep WHERE ep.start_at = e.epoch_start)
            RETURNING e.card_id`,
          [liquidatorUserId, mortgage.collateral_asset_id, listing.borrower_user_id, category],
        );
        transferredOpenEntitlements = transferred.length;
      }
    }

    await tx.query("SELECT id FROM central_bank_vault WHERE id = 1 FOR UPDATE");
    const [updatedVault] = await tx.query<{ available_reserve_atoms: string }>(
      `UPDATE central_bank_vault
          SET available_reserve_atoms = available_reserve_atoms + $1::numeric,
              total_surplus_absorbed_atoms = total_surplus_absorbed_atoms + $2::numeric,
              updated_at = $3
        WHERE id = 1
        RETURNING available_reserve_atoms::text`,
      [debtPayoff.toString(), mortgage.accrued_fee_atoms, safeNow],
    );

    await tx.query(
      `UPDATE foreclosure_listings
          SET status = 'liquidated',
              liquidator_user_id = $2,
              settled_at = $3
        WHERE listing_id = $1::uuid`,
      [listingId, liquidatorUserId, safeNow],
    );
    await tx.query(
      "UPDATE model_b_mortgages SET status = 'foreclosed' WHERE mortgage_id = $1::uuid",
      [mortgage.mortgage_id],
    );

    const provenance = await consumeProvenanceAllowance(
      tx,
      liquidatorUserId,
      adapter.mint,
      debtPayoff,
      confirmed.txSignature,
      {
        slot: confirmed.slot,
        actionType: "foreclosure",
        now: safeNow,
      },
    );

    const discountedGuidePrice =
      (BigInt(preflight.guidePriceAtoms) * BigInt(10_000 - Number(listing.discount_bps))) / 10_000n;

    return {
      listingId,
      positionId: mortgage.mortgage_id,
      borrowerUserId: listing.borrower_user_id,
      liquidatorUserId,
      assetKey: listing.asset_key,
      collateralRightId: mortgage.collateral_asset_id,
      debtPayoffAtoms: debtPayoff.toString(),
      discountBps: Number(listing.discount_bps),
      guidePriceAtoms: preflight.guidePriceAtoms,
      discountedGuidePriceAtoms: discountedGuidePrice.toString(),
      vaultAvailableReserveAtoms: updatedVault?.available_reserve_atoms ?? "0",
      liquidatorClearedRemainingAtoms: provenance.allowance.usableAllowanceAtoms.toString(),
      transferredOpenEntitlements,
      settledAt: safeNow,
      txSignature: confirmed.txSignature,
      slot: confirmed.slot,
      liquidatorEmbeddedPubkey: preflight.liquidatorWallet.address,
      centralBankTreasuryPubkey: adapter.centralBankTreasuryPubkey,
      custodialDeltaAtoms: "0",
    };
  });
}

export const executeDirectForeclosure = executeForeclosure;

export interface UnencumberedCollateralRight {
  cardId: string;
  collateralType: ModelBCollateralType;
  category: "apex" | "executive" | "department" | "jail_card";
  assetKey: ModelBCollateralType;
  guidePriceAtoms: string;
  maxBorrowAtoms: string;
  label: string;
}

export interface UserActiveCreditPositionView {
  positionId: string;
  modelType: CreditModelType;
  bankerTierAtOpen: CreditTierNumber;
  collateralType: ModelBCollateralType;
  principalAtoms: string;
  accruedFeeAtoms: string;
  totalPayoffAtoms: string;
  feeBpsPerEpoch: number;
  collateralRightId: string;
  graceEpochs: number;
  foreclosureDiscountBps: number;
  dueEpochId: number;
  status: "active" | "foreclosure_listed";
  createdAt: number;
}

export interface UserCreditBureauStatus {
  bankerTier: CreditTierNumber;
  rawBankerTier: number;
  reputationScore: number;
  terms: ModelBMortgageTerms;
  availableClearedAtoms: string;
  availableEconomyAtoms: string;
  maxModelBBorrowAtoms: string;
  activePosition: UserActiveCreditPositionView | null;
  unencumberedRights: UnencumberedCollateralRight[];
  vaultAvailableReserveAtoms: string;
}

export interface RepayCreditPositionResult {
  userId: string;
  outcome: "loan_repaid";
  positionId: string;
  paidAtoms: string;
  remainingDebtAtoms: string;
  unlockedRightId: string;
  reputationDelta: number;
}

/**
 * Reads the authenticated player's live Model B Credit Bureau tier, collateral LTV terms,
 * unencumbered Bank Rights + Get Out of Jail Free card collateral, and any active Model B mortgage.
 */
export async function readUserCreditBureauStatus(
  sql: Database,
  userIdInput: string,
  now = Date.now(),
): Promise<UserCreditBureauStatus> {
  time(now);
  const userId = identifier(userIdInput, "userId");

  const [reg] = await sql.query<{
    has_wallets: boolean;
    has_accounts: boolean;
    has_mortgages: boolean;
    has_vault: boolean;
    has_entitlements: boolean;
    has_jail_cards: boolean;
    has_allowance: boolean;
  }>(
    `SELECT
       to_regclass('wallets') IS NOT NULL AS has_wallets,
       to_regclass('economy_accounts') IS NOT NULL AS has_accounts,
       to_regclass('model_b_mortgages') IS NOT NULL AS has_mortgages,
       to_regclass('central_bank_vault') IS NOT NULL AS has_vault,
       to_regclass('economy_reward_entitlements') IS NOT NULL AS has_entitlements,
       to_regclass('jail_card_circulation') IS NOT NULL AS has_jail_cards,
       to_regclass('cleared_provenance_allowance') IS NOT NULL AS has_allowance`,
  );

  let rawBankerTier = 0;
  let reputationScore = 0;
  if (reg?.has_wallets) {
    const [wallet] = await sql.query<{ banker_tier: number; reputation_score: number }>(
      "SELECT banker_tier, reputation_score FROM wallets WHERE user_id = $1",
      [userId],
    );
    if (wallet) {
      rawBankerTier = Number(wallet.banker_tier ?? 0);
      reputationScore = Number(wallet.reputation_score ?? 0);
    }
  }

  const effectiveTier = resolveEffectiveBankerTier(rawBankerTier, reputationScore);
  const terms = getModelBTerms(effectiveTier);

  let avail = 0n;
  let elig = 0n;
  if (reg?.has_accounts) {
    const [acct] = await sql.query<{ available: string; eligible_winnings: string }>(
      "SELECT available::text, eligible_winnings::text FROM economy_accounts WHERE user_id = $1",
      [userId],
    );
    avail = BigInt(acct?.available ?? "0");
    elig = BigInt(acct?.eligible_winnings ?? "0");
  }
  let availableCleared = minBigInt(avail, elig) > 0n ? minBigInt(avail, elig) : 0n;

  if (reg?.has_allowance && availableCleared === 0n) {
    const [allow] = await sql.query<{ usable: string | null }>(
      `SELECT COALESCE(SUM(
         GREATEST(0::numeric(78,0), total_cleared_in_atoms - total_spent_in_economy_atoms - total_exited_external_atoms)
       ), 0)::text AS usable
         FROM cleared_provenance_allowance
        WHERE user_id = $1`,
      [userId],
    );
    if (allow?.usable) availableCleared = BigInt(allow.usable);
  }

  let activePosition: UserActiveCreditPositionView | null = null;
  if (reg?.has_mortgages) {
    const [pos] = await sql.query<{
      mortgage_id: string;
      banker_tier_at_open: number;
      collateral_type: ModelBCollateralType;
      collateral_asset_id: string;
      principal_atoms: string;
      accrued_fee_atoms: string;
      fee_bps_per_epoch: number;
      grace_epochs: number;
      foreclosure_discount_bps: number;
      due_epoch_id: string;
      status: "active" | "foreclosure_listed";
      created_at: string;
    }>(
      `SELECT mortgage_id::text, banker_tier_at_open, collateral_type, collateral_asset_id,
              principal_atoms::text, accrued_fee_atoms::text, fee_bps_per_epoch, grace_epochs,
              foreclosure_discount_bps, due_epoch_id::text, status, created_at::text
         FROM model_b_mortgages
        WHERE user_id = $1 AND status IN ('active', 'foreclosure_listed')
        LIMIT 1`,
      [userId],
    );
    if (pos) {
      const principal = BigInt(pos.principal_atoms);
      const accruedFee = computeAccruedCreditFeeAtoms(
        principal,
        Number(pos.fee_bps_per_epoch),
        Number(pos.created_at),
        now,
        BigInt(pos.accrued_fee_atoms),
      );
      activePosition = {
        positionId: pos.mortgage_id,
        modelType: "model_b_deed_mortgage",
        bankerTierAtOpen: Number(pos.banker_tier_at_open) as CreditTierNumber,
        collateralType: pos.collateral_type,
        principalAtoms: pos.principal_atoms,
        accruedFeeAtoms: accruedFee.toString(),
        totalPayoffAtoms: (principal + accruedFee).toString(),
        feeBpsPerEpoch: Number(pos.fee_bps_per_epoch),
        collateralRightId: pos.collateral_asset_id,
        graceEpochs: Number(pos.grace_epochs),
        foreclosureDiscountBps: Number(pos.foreclosure_discount_bps),
        dueEpochId: Number(pos.due_epoch_id),
        status: pos.status,
        createdAt: Number(pos.created_at),
      };
    }
  }

  let vaultAvailableReserveAtoms = "0";
  if (reg?.has_vault) {
    const [vault] = await sql.query<{ available_reserve_atoms: string }>(
      "SELECT available_reserve_atoms::text FROM central_bank_vault WHERE id = 1",
    );
    vaultAvailableReserveAtoms = vault?.available_reserve_atoms ?? "0";
  }

  const pledgedIds = new Set<string>();
  if (reg?.has_mortgages) {
    const pledgedRows = await sql.query<{ collateral_asset_id: string }>(
      `SELECT collateral_asset_id
         FROM model_b_mortgages
        WHERE status IN ('active', 'foreclosure_listed')`,
    );
    for (const r of pledgedRows) pledgedIds.add(r.collateral_asset_id);
  }

  const guideCache = new Map<ModelBCollateralType, string>();
  const readGuide = async (key: ModelBCollateralType): Promise<string> => {
    const cached = guideCache.get(key);
    if (cached) return cached;
    const g = await getAssetGuidePrice(sql, key);
    guideCache.set(key, g.guidePriceAtoms);
    return g.guidePriceAtoms;
  };

  const unencumberedRights: UnencumberedCollateralRight[] = [];
  if (reg?.has_entitlements) {
    const [openSnap] = await sql.query<{ epoch_start: string | null }>(
      `SELECT MAX(e.epoch_start)::text AS epoch_start
         FROM economy_reward_entitlements e
        WHERE NOT EXISTS (SELECT 1 FROM economy_epochs ep WHERE ep.start_at = e.epoch_start)`,
    );
    let snapEpoch = openSnap?.epoch_start;
    if (!snapEpoch) {
      const [latestSnap] = await sql.query<{ epoch_start: string | null }>(
        "SELECT MAX(epoch_start)::text AS epoch_start FROM economy_reward_entitlements",
      );
      snapEpoch = latestSnap?.epoch_start ?? null;
    }

    if (snapEpoch) {
      const ownedRows = await sql.query<{ card_id: string; category: "apex" | "executive" | "department" }>(
        `SELECT card_id, category
           FROM economy_reward_entitlements
          WHERE epoch_start = $1::bigint
            AND user_id = $2
            AND category IN ('apex', 'executive', 'department')
          ORDER BY category, card_id`,
        [snapEpoch, userId],
      );

      const sellableCounts: Record<"apex" | "executive" | "department", number> = {
        apex: await getUserSellableBankRightCount(sql, userId, "bank_right_apex"),
        executive: await getUserSellableBankRightCount(sql, userId, "bank_right_executive"),
        department: await getUserSellableBankRightCount(sql, userId, "bank_right_department"),
      };
      const addedCounts: Record<"apex" | "executive" | "department", number> = {
        apex: 0,
        executive: 0,
        department: 0,
      };

      for (const row of ownedRows) {
        if (pledgedIds.has(row.card_id)) continue;
        if (addedCounts[row.category] >= sellableCounts[row.category]) continue;
        addedCounts[row.category] += 1;
        const assetKey = COLLATERAL_PREFIX_TO_ASSET[row.category];
        const guideAtoms = await readGuide(assetKey);
        const maxBorrow = (BigInt(guideAtoms) * BigInt(terms.maxLtvBps)) / 10_000n;
        unencumberedRights.push({
          cardId: row.card_id,
          collateralType: assetKey,
          category: row.category,
          assetKey,
          guidePriceAtoms: guideAtoms,
          maxBorrowAtoms: maxBorrow.toString(),
          label: `${RIGHT_CATEGORY_LABEL[assetKey]} (${row.card_id})`,
        });
      }
    }
  }

  if (reg?.has_jail_cards) {
    const jailRows = await sql.query<{ card_id: string }>(
      `SELECT card_id
         FROM jail_card_circulation
        WHERE owner_user_id = $1 AND status = 'held'
        ORDER BY acquired_at ASC, card_id ASC`,
      [userId],
    );
    for (const j of jailRows) {
      if (pledgedIds.has(j.card_id)) continue;
      const guideAtoms = await readGuide(JAIL_CARD_ASSET_KEY);
      const maxBorrow = (BigInt(guideAtoms) * BigInt(terms.maxLtvBps)) / 10_000n;
      unencumberedRights.push({
        cardId: j.card_id,
        collateralType: JAIL_CARD_ASSET_KEY,
        category: "jail_card",
        assetKey: JAIL_CARD_ASSET_KEY,
        guidePriceAtoms: guideAtoms,
        maxBorrowAtoms: maxBorrow.toString(),
        label: `${RIGHT_CATEGORY_LABEL[JAIL_CARD_ASSET_KEY]} (${j.card_id})`,
      });
    }
  }

  let maxModelBBorrow = 0n;
  for (const right of unencumberedRights) {
    const cap = BigInt(right.maxBorrowAtoms);
    if (cap > maxModelBBorrow) maxModelBBorrow = cap;
  }

  return {
    bankerTier: effectiveTier,
    rawBankerTier,
    reputationScore,
    terms,
    availableClearedAtoms: availableCleared.toString(),
    availableEconomyAtoms: avail.toString(),
    maxModelBBorrowAtoms: maxModelBBorrow.toString(),
    activePosition,
    unencumberedRights,
    vaultAvailableReserveAtoms,
  };
}

/**
 * 1-click voluntary repayment of an active or foreclosure_listed Model B mortgage inside
 * `withSqlTransaction()`. Repays Central Bank Vault, unfreezes collateral, and boosts reputation.
 */
export async function repayCreditPosition(
  sql: Database,
  userIdInput: string,
  now = Date.now(),
): Promise<RepayCreditPositionResult> {
  time(now);
  const userId = identifier(userIdInput, "userId");

  await sql.query("SELECT pg_advisory_xact_lock(hashtext('credit-user:' || $1)::bigint)", [userId]);

  const [hasWallets] = await sql.query<{ exists: boolean }>(
    "SELECT to_regclass('wallets') IS NOT NULL AS exists",
  );
  let walletExists = false;
  if (hasWallets?.exists) {
    const wRows = await sql.query<{ user_id: string }>(
      `SELECT user_id FROM wallets WHERE user_id = $1 ORDER BY user_id COLLATE "C" FOR UPDATE`,
      [userId],
    );
    walletExists = wRows.length > 0;
  }

  await sql.query("INSERT INTO economy_accounts(user_id) VALUES ($1) ON CONFLICT DO NOTHING", [userId]);
  const [acct] = await sql.query<{ available: string; eligible_winnings: string }>(
    `SELECT available::text, eligible_winnings::text
       FROM economy_accounts
      WHERE user_id = $1
      ORDER BY user_id COLLATE "C"
      FOR UPDATE`,
    [userId],
  );
  const avail = BigInt(acct?.available ?? "0");
  const elig = BigInt(acct?.eligible_winnings ?? "0");

  const [openMortgage] = await sql.query<{
    mortgage_id: string;
    collateral_asset_id: string;
    principal_atoms: string;
    accrued_fee_atoms: string;
    fee_bps_per_epoch: number;
    status: "active" | "foreclosure_listed";
    created_at: string;
  }>(
    `SELECT mortgage_id::text, collateral_asset_id, principal_atoms::text, accrued_fee_atoms::text,
            fee_bps_per_epoch, status, created_at::text
       FROM model_b_mortgages
      WHERE user_id = $1 AND status IN ('active', 'foreclosure_listed')
      LIMIT 1
      FOR UPDATE`,
    [userId],
  );

  if (!openMortgage) {
    throw new CreditBureauError(
      "CREDIT_LISTING_NOT_FOUND",
      "No active Model B mortgage found for this account",
    );
  }

  const safeNow = Math.max(now, Number(openMortgage.created_at));
  const principal = BigInt(openMortgage.principal_atoms);
  const accruedFee = computeAccruedCreditFeeAtoms(
    principal,
    Number(openMortgage.fee_bps_per_epoch),
    Number(openMortgage.created_at),
    safeNow,
    BigInt(openMortgage.accrued_fee_atoms),
  );
  const totalDebt = principal + accruedFee;

  if (avail < totalDebt) {
    throw new CreditBureauError(
      "CREDIT_INSUFFICIENT_CLEARED_FUNDS",
      `CREDIT_INSUFFICIENT_CLEARED_FUNDS: Need ${totalDebt.toString()} available economy atoms to repay mortgage (${avail.toString()} available)`,
    );
  }

  const newAvail = avail - totalDebt;
  const newElig = elig < newAvail ? elig : newAvail;

  await sql.query("SELECT id FROM central_bank_vault WHERE id = 1 FOR UPDATE");
  await sql.query(
    `UPDATE economy_accounts
        SET available = $2::numeric,
            eligible_winnings = $3::numeric
      WHERE user_id = $1`,
    [userId, newAvail.toString(), newElig.toString()],
  );
  await sql.query(
    `UPDATE central_bank_vault
        SET available_reserve_atoms = available_reserve_atoms + $1::numeric,
            total_surplus_absorbed_atoms = total_surplus_absorbed_atoms + $2::numeric,
            updated_at = $3
      WHERE id = 1`,
    [totalDebt.toString(), accruedFee.toString(), safeNow],
  );
  await sql.query(
    `UPDATE model_b_mortgages
        SET accrued_fee_atoms = $2::numeric,
            status = 'repaid'
      WHERE mortgage_id = $1::uuid`,
    [openMortgage.mortgage_id, accruedFee.toString()],
  );

  if (openMortgage.status === "foreclosure_listed") {
    await sql.query(
      `UPDATE foreclosure_listings
          SET status = 'reclaimed', settled_at = $2
        WHERE position_id = $1::uuid AND status = 'open'`,
      [openMortgage.mortgage_id, safeNow],
    );
  }

  let repDelta = 0;
  if (openMortgage.status === "active" && walletExists) {
    repDelta = CREDIT_REPAYMENT_REPUTATION_BOOST;
    await sql.query(
      "UPDATE wallets SET reputation_score = reputation_score + $2 WHERE user_id = $1",
      [userId, repDelta],
    );
  }

  return {
    userId,
    outcome: "loan_repaid",
    positionId: openMortgage.mortgage_id,
    paidAtoms: totalDebt.toString(),
    remainingDebtAtoms: "0",
    unlockedRightId: openMortgage.collateral_asset_id,
    reputationDelta: repDelta,
  };
}

export interface OpenForeclosureListingView {
  listingId: string;
  positionId: string;
  assetKey: ModelBCollateralType;
  category: "apex" | "executive" | "department" | "jail_card";
  assetTitle: string;
  collateralRightId: string;
  debtPayoffAtoms: string;
  guidePriceAtoms: string;
  discountedGuidePriceAtoms: string;
  arbitrageSpreadAtoms: string;
  arbitrageSpreadPct: number;
  discountBps: number;
  isOwnListing: boolean;
  listedAt: number;
}

/**
 * Lists all open defaulted Model B mortgages on the Foreclosure Board along with live
 * Boardwalk Exchange Guide Prices, discounted payoff amounts (12%–20%), and arbitrage spreads.
 */
export async function listOpenForeclosureListings(
  sql: Database,
  viewerUserId?: string,
): Promise<OpenForeclosureListingView[]> {
  const [reg] = await sql.query<{ has_listings: boolean; has_mortgages: boolean }>(
    `SELECT
       to_regclass('foreclosure_listings') IS NOT NULL AS has_listings,
       to_regclass('model_b_mortgages') IS NOT NULL AS has_mortgages`,
  );
  if (!reg?.has_listings || !reg?.has_mortgages) {
    return [];
  }

  const rows = await sql.query<{
    listing_id: string;
    position_id: string;
    borrower_user_id: string;
    asset_key: ModelBCollateralType;
    debt_payoff_atoms: string;
    discount_bps: number;
    listed_at: string;
    collateral_asset_id: string;
  }>(
    `SELECT fl.listing_id::text, fl.position_id::text, fl.borrower_user_id,
            fl.asset_key, fl.debt_payoff_atoms::text, fl.discount_bps, fl.listed_at::text,
            mb.collateral_asset_id
       FROM foreclosure_listings fl
       JOIN model_b_mortgages mb ON mb.mortgage_id = fl.position_id
      WHERE fl.status = 'open'
      ORDER BY fl.listed_at ASC, fl.listing_id ASC`,
  );
  if (rows.length === 0) return [];

  const guidePriceCache = new Map<ModelBCollateralType, string>();
  const results: OpenForeclosureListingView[] = [];

  for (const row of rows) {
    let guideAtomsStr = guidePriceCache.get(row.asset_key);
    if (!guideAtomsStr) {
      const guideInfo = await getAssetGuidePrice(sql, row.asset_key);
      guideAtomsStr = guideInfo.guidePriceAtoms;
      guidePriceCache.set(row.asset_key, guideAtomsStr);
    }

    const category =
      row.asset_key === JAIL_CARD_ASSET_KEY ? "jail_card" : ASSET_KEY_TO_CATEGORY[row.asset_key];
    const discountBps = Number(row.discount_bps);
    const guide = BigInt(guideAtomsStr);
    const payoff = BigInt(row.debt_payoff_atoms);
    const discountedGuide = (guide * BigInt(10_000 - discountBps)) / 10_000n;
    const spread = guide > payoff ? guide - payoff : 0n;
    const spreadPct = guide > 0n ? Number((spread * 1000n) / guide) / 10 : 0;

    results.push({
      listingId: row.listing_id,
      positionId: row.position_id,
      assetKey: row.asset_key,
      category,
      assetTitle: RIGHT_CATEGORY_LABEL[row.asset_key],
      collateralRightId: row.collateral_asset_id,
      debtPayoffAtoms: row.debt_payoff_atoms,
      guidePriceAtoms: guideAtomsStr,
      discountedGuidePriceAtoms: discountedGuide.toString(),
      arbitrageSpreadAtoms: spread.toString(),
      arbitrageSpreadPct: spreadPct,
      discountBps,
      isOwnListing: Boolean(viewerUserId && row.borrower_user_id === viewerUserId),
      listedAt: Number(row.listed_at),
    });
  }

  return results;
}

export interface BuyDirectBankRightResult {
  cardId: string;
  assetKey: BankRightAssetKey;
  buyerUserId: string;
  buyerEmbeddedPubkey: string;
  centralBankTreasuryPubkey: string;
  priceAtoms: string;
  epochId: number;
  txSignature: string;
  slot: number;
  transferredOpenEntitlements: number;
  custodialDeltaAtoms: "0";
}

/**
 * Non-custodial Bank Right purchase settled directly on Solana:
 * Buyer's embedded wallet sends SPL directly to the Central Bank / Epoch Treasury on-chain;
 * on finality confirmation, unclosed Bank Right ownership transfers in Postgres and `tx_signature`
 * is logged to `onchain_economy_receipts` with `action_type = 'bank_right_buy'`.
 */
export async function buyDirectBankRight(
  sql: Database,
  buyerUserIdInput: string,
  input: {
    assetKey: BankRightAssetKey;
    cardId?: string;
    priceAtoms?: bigint | string;
    sellerUserId?: string;
    idempotencyKey?: string;
    sessionToken?: string;
  },
  adapter: DirectTreasurySettlementAdapter,
  options?: { now?: number },
): Promise<BuyDirectBankRightResult> {
  const now = options?.now ?? Date.now();
  time(now);
  const { tokenProgram } = assertValidDirectTreasuryAdapter(adapter);
  const buyerUserId = identifier(buyerUserIdInput, "buyerUserId");
  const sellerUserId = identifier(input.sellerUserId ?? CENTRAL_BANK_EXCHANGE_USER_ID, "sellerUserId");
  if (buyerUserId === sellerUserId) {
    throw new CreditBureauError(
      "CREDIT_INVALID_COLLATERAL",
      "CREDIT_INVALID_COLLATERAL: Buyer cannot purchase a Bank Right from themselves",
    );
  }
  if (!Object.prototype.hasOwnProperty.call(ASSET_KEY_TO_CATEGORY, input.assetKey)) {
    throw new CreditBureauError("CREDIT_INVALID_COLLATERAL", `Unsupported Bank Right asset '${input.assetKey}'`);
  }
  const category = ASSET_KEY_TO_CATEGORY[input.assetKey];
  if (input.cardId !== undefined) {
    const parsed = parseBankRightId(input.cardId);
    if (parsed.assetKey !== input.assetKey) {
      throw new CreditBureauError(
        "CREDIT_INVALID_COLLATERAL",
        `Card '${input.cardId}' does not match assetKey '${input.assetKey}'`,
      );
    }
  }

  // Step 1 (Short DB TX 1): Preflight embedded wallet, unencumbered card, buy limit, price (0 RPC).
  const preflight = await adapter.transaction(async (tx) => {
    const buyerWallet = await resolvePlayerEmbeddedWallet(tx, buyerUserId);

    const epochId = await resolveOpenCreditEpoch(tx, now);
    const [hasLimits] = await tx.query<{ exists: boolean }>(
      "SELECT to_regclass('exchange_epoch_buy_limits') IS NOT NULL AS exists",
    );
    if (hasLimits?.exists) {
      const [lim] = await tx.query<{ bought_count: number }>(
        `SELECT COALESCE(SUM(bought_count), 0)::integer AS bought_count
           FROM exchange_epoch_buy_limits
          WHERE epoch_id = $1 AND user_id = $2 AND asset_key = ANY($3::text[])`,
        [epochId, buyerUserId, [...BANK_RIGHT_ASSET_KEYS]],
      );
      if (Number(lim?.bought_count ?? 0) + 1 > EXCHANGE_EPOCH_BUY_LIMITS.bank_right_family) {
        throw new BoardwalkExchangeError(
          "EXCHANGE_EPOCH_BUY_LIMIT",
          `EXCHANGE_EPOCH_BUY_LIMIT: Max ${EXCHANGE_EPOCH_BUY_LIMITS.bank_right_family} Bank Rights buys per 5-hour epoch reached`,
        );
      }
    }

    const [credReg] = await tx.query<{ has_model_b: boolean }>(
      "SELECT to_regclass('model_b_mortgages') IS NOT NULL AS has_model_b",
    );
    const filters: string[] = [
      "e.user_id = $1",
      "e.category = $2",
      "NOT EXISTS (SELECT 1 FROM economy_epochs ep WHERE ep.start_at = e.epoch_start)",
    ];
    const queryParams: unknown[] = [sellerUserId, category];
    if (input.cardId) {
      queryParams.push(input.cardId.trim());
      filters.push(`e.card_id = $${queryParams.length}`);
    }
    if (credReg?.has_model_b) {
      filters.push(
        `NOT EXISTS (
           SELECT 1 FROM model_b_mortgages mb
            WHERE mb.collateral_asset_id = e.card_id
              AND mb.status IN ('active', 'foreclosure_listed')
         )`,
      );
    }

    const [candidate] = await tx.query<{ card_id: string }>(
      `SELECT e.card_id
         FROM economy_reward_entitlements e
        WHERE ${filters.join(" AND ")}
        ORDER BY e.epoch_start ASC, e.card_id ASC
        LIMIT 1`,
      queryParams,
    );
    if (!candidate) {
      throw new CreditBureauError(
        "CREDIT_COLLATERAL_UNAVAILABLE",
        `CREDIT_COLLATERAL_UNAVAILABLE: No unlocked '${input.assetKey}' Bank Right available for purchase`,
      );
    }

    let priceAtoms: bigint;
    if (input.priceAtoms !== undefined) {
      priceAtoms = positive(typeof input.priceAtoms === "bigint" ? input.priceAtoms.toString() : input.priceAtoms);
    } else {
      const guide = await getAssetGuidePrice(tx, input.assetKey);
      priceAtoms = BigInt(guide.guidePriceAtoms);
    }

    return {
      buyerWallet,
      cardId: candidate.card_id,
      priceAtoms,
      epochId,
      hasLimits: Boolean(hasLimits?.exists),
    };
  });

  // Step 2 (Off-transaction): Provenance gate + direct Solana transfer to Central Bank / Epoch Treasury.
  await assertClearedEconomyEligibility(sql, buyerUserId, adapter.mint, preflight.priceAtoms, {
    readLiveSplBalance: adapter.readLiveSplBalance,
  });

  const idempotencyKey =
    input.idempotencyKey?.trim() || `bank-right-buy:${buyerUserId}:${preflight.cardId}:${now}`;
  const confirmed = await adapter.broadcastAndConfirmTransfer({
    actionType: "bank_right_buy",
    idempotencyKey,
    payerUserId: buyerUserId,
    payerWallet: preflight.buyerWallet,
    centralBankTreasuryPubkey: adapter.centralBankTreasuryPubkey,
    mint: adapter.mint,
    decimals: adapter.decimals,
    tokenProgram,
    amountAtoms: preflight.priceAtoms,
    assetKey: input.assetKey,
    cardId: preflight.cardId,
    sessionToken: input.sessionToken,
  });

  if (
    !isWagerSignature(confirmed.txSignature) ||
    !Number.isSafeInteger(confirmed.slot) ||
    confirmed.slot < 1
  ) {
    throw new Error("Direct Bank Right purchase confirmation returned invalid signature or slot");
  }

  // Step 3 (Short DB TX 2): Atomic Bank Right transfer, receipt log, and provenance consumption (0 RPC).
  return adapter.transaction(async (tx) => {
    const orderedUsers = [...new Set([buyerUserId, sellerUserId])].sort((a, b) => a.localeCompare(b));
    const [hasWallets] = await tx.query<{ exists: boolean }>(
      "SELECT to_regclass('wallets') IS NOT NULL AS exists",
    );
    if (hasWallets?.exists) {
      await tx.query(
        `SELECT user_id FROM wallets WHERE user_id = ANY($1::text[]) ORDER BY user_id COLLATE "C" FOR UPDATE`,
        [orderedUsers],
      );
    }

    const lockedRows = await tx.query<{ epoch_start: string }>(
      `SELECT e.epoch_start::text
         FROM economy_reward_entitlements e
        WHERE e.card_id = $1
          AND e.user_id = $2
          AND e.category = $3
          AND NOT EXISTS (SELECT 1 FROM economy_epochs ep WHERE ep.start_at = e.epoch_start)
        ORDER BY e.epoch_start ASC
        FOR UPDATE`,
      [preflight.cardId, sellerUserId, category],
    );
    if (lockedRows.length === 0) {
      throw new CreditBureauError(
        "CREDIT_COLLATERAL_UNAVAILABLE",
        `CREDIT_COLLATERAL_UNAVAILABLE: Bank Right '${preflight.cardId}' is no longer available from treasury`,
      );
    }

    const updated = await tx.query<{ card_id: string }>(
      `UPDATE economy_reward_entitlements e
          SET user_id = $1
        WHERE e.card_id = $2
          AND e.user_id = $3
          AND e.category = $4
          AND NOT EXISTS (SELECT 1 FROM economy_epochs ep WHERE ep.start_at = e.epoch_start)
        RETURNING e.card_id`,
      [buyerUserId, preflight.cardId, sellerUserId, category],
    );

    const epochId = await resolveOpenCreditEpoch(tx, now);
    if (preflight.hasLimits) {
      await tx.query(
        `INSERT INTO exchange_epoch_buy_limits(epoch_id, user_id, asset_key, bought_count)
         VALUES ($1, $2, $3, 1)
         ON CONFLICT (epoch_id, user_id, asset_key)
         DO UPDATE SET bought_count = exchange_epoch_buy_limits.bought_count + 1`,
        [epochId, buyerUserId, input.assetKey],
      );
    }

    const [hasVault] = await tx.query<{ exists: boolean }>(
      "SELECT to_regclass('central_bank_vault') IS NOT NULL AS exists",
    );
    if (hasVault?.exists) {
      const [vaultExists] = await tx.query<{ id: number }>(
        "SELECT id FROM central_bank_vault WHERE id = 1 FOR UPDATE",
      );
      if (vaultExists) {
        await tx.query(
          `UPDATE central_bank_vault
              SET available_reserve_atoms = available_reserve_atoms + $1::numeric,
                  total_surplus_absorbed_atoms = total_surplus_absorbed_atoms + $1::numeric,
                  updated_at = $2
            WHERE id = 1`,
          [preflight.priceAtoms.toString(), now],
        );
      }
    }

    await consumeProvenanceAllowance(
      tx,
      buyerUserId,
      adapter.mint,
      preflight.priceAtoms,
      confirmed.txSignature,
      {
        slot: confirmed.slot,
        actionType: "bank_right_buy",
        now,
      },
    );

    return {
      cardId: preflight.cardId,
      assetKey: input.assetKey,
      buyerUserId,
      buyerEmbeddedPubkey: preflight.buyerWallet.address,
      centralBankTreasuryPubkey: adapter.centralBankTreasuryPubkey,
      priceAtoms: preflight.priceAtoms.toString(),
      epochId,
      txSignature: confirmed.txSignature,
      slot: confirmed.slot,
      transferredOpenEntitlements: updated.length,
      custodialDeltaAtoms: "0",
    };
  });
}
