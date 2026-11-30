import { randomUUID } from "node:crypto";
import { PublicKey, Transaction, type Keypair } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import {
  buildAndSponsorSplTransfer,
  buildSplSplitTransaction,
  computeBpsSplits,
  EmbeddedSignerError,
  ESTIMATED_SOL_BASE_FEE_LAMPORTS,
  formatEconomyActionMemo,
  resolvePlayerEmbeddedWallet,
  shouldSponsorGas,
  type BuiltSplSplitTransaction,
  type EmbeddedWalletRecord,
  type SplFeeOffsetInput,
  type SponsoredSplTransferResult,
} from "../solana/embedded-signer.server.ts";
import {
  createAssociatedTokenAccountIdempotentIx,
  createMemoIx,
  createTransferCheckedIx,
  deriveAssociatedTokenAddress,
  SPL_TOKEN_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
} from "../solana/spl-transfer.ts";
import { isWagerSignature } from "../solana/helius-wagers.server.ts";
import { isSolanaAddress, type SolanaNetwork } from "../solana/network.ts";
import { EconomyFundsError, assertClearedEconomyFundsSource } from "./feature-purchases.server.ts";
import { creditClearedInflow } from "./provenance-allowance.server.ts";
import { assertClearedEconomyEligibility, consumeProvenanceAllowance } from "./provenance-gate.server.ts";
import {
  cancelExchangeOrderSchema,
  EXCHANGE_ASSET_KEYS,
  exchangeAssetKeySchema,
  normalizeExchangeFundingSource,
  submitExchangeOrderSchema,
} from "./exchange-schemas.ts";
import {
  assertUserCanAcquireJailCard,
  CENTRAL_BANK_EXCHANGE_USER_ID,
  getJailCardSupplySnapshot,
  getUserJailCardPosition,
  JAIL_CARD_ASSET_KEY,
  JAIL_CARD_MAX_SUPPLY,
  type JailCardSupplySnapshot,
  type UserJailCardPosition,
} from "./jail-card.server.ts";
import { ECONOMY_POLICY } from "./policy.ts";
import { positive } from "./wager-values.ts";

export {
  cancelExchangeOrderSchema,
  EXCHANGE_ASSET_KEYS,
  exchangeAssetKeySchema,
  normalizeExchangeFundingSource,
  submitExchangeOrderSchema,
};

type Database = Pick<Sql, "query">;

export const BANK_RIGHT_ASSET_KEYS = [
  "bank_right_apex",
  "bank_right_executive",
  "bank_right_department",
] as const;

export type BankRightAssetKey = (typeof BANK_RIGHT_ASSET_KEYS)[number];
export type ExchangeAssetKey = BankRightAssetKey | typeof JAIL_CARD_ASSET_KEY;
export type ExchangeOrderSide = "buy" | "sell";

export const EXCHANGE_TRADE_TAX_BPS = 200; // 2%
export const EXCHANGE_EPOCH_BUY_LIMITS = {
  bank_right_family: 3,
  [JAIL_CARD_ASSET_KEY]: 1,
} as const;

export const EXCHANGE_SEED_GUIDE_PRICES: Record<ExchangeAssetKey, string> = {
  bank_right_apex: "500000000",
  bank_right_executive: "250000000",
  bank_right_department: "100000000",
  get_out_of_jail_free: "50000000",
};

const BANK_RIGHT_SHORT_CATEGORY: Record<BankRightAssetKey, "apex" | "executive" | "department"> = {
  bank_right_apex: "apex",
  bank_right_executive: "executive",
  bank_right_department: "department",
};

export type BoardwalkExchangeErrorCode =
  | "EXCHANGE_INVALID_ASSET"
  | "EXCHANGE_EPOCH_BUY_LIMIT"
  | "EXCHANGE_INSUFFICIENT_INVENTORY"
  | "EXCHANGE_COLLATERAL_LOCKED"
  | "EXCHANGE_ORDER_NOT_FOUND"
  | "EXCHANGE_ORDER_TERMINAL"
  | "PROBATION_DEBT_ACTIVE"
  | "EXCHANGE_DIRECT_SETTLEMENT_CONFLICT"
  | "EXCHANGE_DIRECT_SETTLEMENT_DISABLED"
  | "EXCHANGE_NO_OPEN_LISTING"
  | "EXCHANGE_NO_OPEN_BID"
  | "EXCHANGE_BID_NOT_FOUND"
  | "EXCHANGE_BID_TERMINAL"
  | "EXCHANGE_BID_ESCROW_DISABLED";

export class BoardwalkExchangeError extends Error {
  readonly code: BoardwalkExchangeErrorCode;
  readonly remainingDebtAtoms?: string;
  constructor(code: BoardwalkExchangeErrorCode, message: string, remainingDebtAtoms?: string) {
    super(message);
    this.name = "BoardwalkExchangeError";
    this.code = code;
    if (remainingDebtAtoms !== undefined) {
      this.remainingDebtAtoms = remainingDebtAtoms;
    }
  }
}

export interface ExchangeGuidePrice {
  assetKey: ExchangeAssetKey;
  guidePriceAtoms: string;
  sampleTradeCount: number;
  source: "rolling_vwap_20" | "catalog_seed" | "default_seed";
  tradeTaxBps: number;
  epochBuyLimit: number;
}

export interface ExchangeOrderSummary {
  orderId: string;
  assetKey: ExchangeAssetKey;
  side: ExchangeOrderSide;
  limitPriceAtoms: string;
  quantity: number;
  filledQuantity: number;
  remainingQuantity: number;
  escrowedAtoms: string;
  status: "open" | "partial" | "filled" | "cancelled";
  createdAt: number;
}

export interface ExchangeFillSummary {
  tradeId: string;
  executionPriceAtoms: string;
  taxAtoms: string;
  executedAt: number;
  txSignature?: string | null;
}

export interface PlaceExchangeOrderResult {
  order: ExchangeOrderSummary;
  fills: ExchangeFillSummary[];
  totalPriceImprovementRefundAtoms: string;
  totalTaxRoutedAtoms: string;
  epochId: number;
  guidePrice: ExchangeGuidePrice;
}

export interface CancelExchangeOrderResult {
  order: ExchangeOrderSummary;
  refundedEscrowAtoms: string;
  releasedJailCardId: string | null;
}

export interface BlindMarketSnapshot {
  guidePrice: ExchangeGuidePrice;
  lastExecutionPriceAtoms: string | null;
  lowestBuyNowAtoms: string | null;
  topInstantBidAtoms: string | null;
  userOrders: ExchangeOrderSummary[];
  userEpochBoughtCount: number;
  epochBuyLimit: number;
  jailCardSupply: JailCardSupplySnapshot | null;
}

export interface ExchangeTabletopMetrics {
  assetKey: ExchangeAssetKey;
  guidePrice: ExchangeGuidePrice;
  lowestBuyNowAtoms: string | null;
  topInstantBidAtoms: string | null;
}

export interface ExchangeJailCardCirculationView {
  activeCount: number;
  maxSupply: number;
  heldCount: number;
  listedCount: number;
  burnedCount: number;
  availableToRelease: number;
  label: string;
}

export interface BoardwalkExchangeAssetOverview {
  assetKey: ExchangeAssetKey;
  assetFamily: "bank_right" | "jail_card";
  displayName: string;
  maxSupply: number;
  maxPerUser: number | null;
  guidePriceAtoms: string;
  guidePriceSource: ExchangeGuidePrice["source"];
  sampleTradeCount: number;
  tradeTaxBps: number;
  lastExecutionPriceAtoms: string | null;
  lowestBuyNowAtoms: string | null;
  topInstantBidAtoms: string | null;
  change24hPercent: number;
  reference24hPriceAtoms: string | null;
  volume24hUnits: number;
  epochBuyLimit: number;
  epochBoughtCount: number;
  openBuyCount: number;
  remainingEpochBuyLimit: number;
  circulation: ExchangeJailCardCirculationView | null;
}

export interface BoardwalkExchangeOverview {
  epochId: number;
  epochEndsAt: number;
  serverNow: number;
  clearedFundsAtoms: string;
  jailCardCirculation: ExchangeJailCardCirculationView;
  assets: BoardwalkExchangeAssetOverview[];
}

export interface UserExchangeTradeSummary {
  tradeId: string;
  orderId: string;
  assetKey: ExchangeAssetKey;
  side: ExchangeOrderSide;
  executionPriceAtoms: string;
  taxAtoms: string;
  netProceedsAtoms: string;
  epochId: number;
  executedAt: number;
  txSignature?: string | null;
}

export interface UserHeldBankRightSummary {
  assetKey: BankRightAssetKey;
  sellableCount: number;
  listedCount: number;
  totalHeldCount: number;
  hasActiveOverdraftCollateral: boolean;
  canSell: boolean;
}

export interface UserExchangePortfolio {
  serverNow: number;
  openOrders: ExchangeOrderSummary[];
  recentTrades: UserExchangeTradeSummary[];
  heldBankRights: UserHeldBankRightSummary[];
  jailCard: {
    holdsCard: boolean;
    hasListedCard: boolean;
    hasAnyActiveCard: boolean;
    activeCard: UserJailCardPosition["activeCard"];
    openBuyQuantity: number;
    canAcquireMore: boolean;
    circulation: ExchangeJailCardCirculationView;
  };
  balances: {
    clearedFundsAtoms: string;
    availableAtoms: string;
    eligibleWinningsAtoms: string;
    reservedAtoms: string;
    practiceGcBalance: string;
    provenanceAllowanceAtoms?: string;
  };
}

export interface ExchangeOrderReceipt {
  ok: true;
  receiptType: "exchange_order_submitted";
  orderId: string;
  assetKey: ExchangeAssetKey;
  side: ExchangeOrderSide;
  status: ExchangeOrderSummary["status"];
  limitPriceAtoms: string;
  quantity: number;
  filledQuantity: number;
  remainingQuantity: number;
  escrowedAtoms: string;
  fills: ExchangeFillSummary[];
  totalPriceImprovementRefundAtoms: string;
  totalTaxRoutedAtoms: string;
  epochId: number;
  guidePriceAtoms: string;
  createdAt: number;
}

export interface ExchangeCancelReceipt {
  ok: true;
  receiptType: "exchange_order_cancelled";
  orderId: string;
  assetKey: ExchangeAssetKey;
  side: ExchangeOrderSide;
  status: "cancelled";
  filledQuantity: number;
  cancelledQuantity: number;
  refundedEscrowAtoms: string;
  releasedJailCardId: string | null;
  cancelledAt: number;
}

function isBankRightAssetKey(key: string): key is BankRightAssetKey {
  return (BANK_RIGHT_ASSET_KEYS as readonly string[]).includes(key);
}

function assertValidAssetKey(value: string): ExchangeAssetKey {
  if (isBankRightAssetKey(value) || value === JAIL_CARD_ASSET_KEY) {
    return value;
  }
  throw new BoardwalkExchangeError(
    "EXCHANGE_INVALID_ASSET",
    `EXCHANGE_INVALID_ASSET: Unsupported exchange asset '${value}'`,
  );
}

function identifier(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256) {
    throw new Error(`Invalid ${label}`);
  }
  return value.trim();
}

function time(now: number): void {
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new Error("Invalid exchange timestamp");
  }
}

export function exchangeEpochFor(now: number): number {
  time(now);
  return Math.floor(now / ECONOMY_POLICY.rewardEpochMs) * ECONOMY_POLICY.rewardEpochMs;
}

/**
 * Computes the rolling volume-weighted average of the last 20 trades on `exchange_trades`
 * (falling back to enabled catalog price / seed price when fewer than 3 trades exist).
 */
export async function getAssetGuidePrice(
  sql: Database,
  assetKeyInput: string,
): Promise<ExchangeGuidePrice> {
  const assetKey = assertValidAssetKey(assetKeyInput);
  const [assetRow] = await sql.query<{ trade_tax_bps: number; enabled: boolean }>(
    "SELECT trade_tax_bps, enabled FROM exchange_assets WHERE asset_key = $1",
    [assetKey],
  );
  if (!assetRow || !assetRow.enabled) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_INVALID_ASSET",
      `EXCHANGE_INVALID_ASSET: Exchange asset '${assetKey}' is not enabled`,
    );
  }
  const tradeTaxBps = Number(assetRow.trade_tax_bps);
  const epochBuyLimit =
    assetKey === JAIL_CARD_ASSET_KEY
      ? EXCHANGE_EPOCH_BUY_LIMITS[JAIL_CARD_ASSET_KEY]
      : EXCHANGE_EPOCH_BUY_LIMITS.bank_right_family;

  const trades = await sql.query<{ execution_price_atoms: string }>(
    `SELECT execution_price_atoms::text
     FROM exchange_trades
     WHERE asset_key = $1
     ORDER BY executed_at DESC, trade_id DESC
     LIMIT 20`,
    [assetKey],
  );
  if (trades.length >= 3) {
    const sum = trades.reduce((acc, row) => acc + BigInt(row.execution_price_atoms), 0n);
    const vwap = sum / BigInt(trades.length);
    return {
      assetKey,
      guidePriceAtoms: (vwap > 0n ? vwap : 1n).toString(),
      sampleTradeCount: trades.length,
      source: "rolling_vwap_20",
      tradeTaxBps,
      epochBuyLimit,
    };
  }

  const shortKey = isBankRightAssetKey(assetKey) ? BANK_RIGHT_SHORT_CATEGORY[assetKey] : assetKey;
  const [catalog] = await sql.query<{ price: string }>(
    `SELECT price::text
     FROM economy_feature_catalog
     WHERE feature_id = ANY($1::text[]) AND enabled = true
     ORDER BY configuration_version DESC
     LIMIT 1`,
    [[assetKey, shortKey]],
  );
  if (catalog && BigInt(catalog.price) > 0n) {
    return {
      assetKey,
      guidePriceAtoms: catalog.price,
      sampleTradeCount: trades.length,
      source: "catalog_seed",
      tradeTaxBps,
      epochBuyLimit,
    };
  }

  return {
    assetKey,
    guidePriceAtoms: EXCHANGE_SEED_GUIDE_PRICES[assetKey],
    sampleTradeCount: trades.length,
    source: "default_seed",
    tradeTaxBps,
    epochBuyLimit,
  };
}

async function countPledgedMortgageRights(
  sql: Database,
  userId: string,
  shortCategory: "apex" | "executive" | "department",
): Promise<number> {
  const [reg] = await sql.query<{ has_credit: boolean; has_model_b: boolean }>(
    `SELECT
       to_regclass('credit_positions') IS NOT NULL AS has_credit,
       to_regclass('model_b_mortgages') IS NOT NULL AS has_model_b`,
  );
  let total = 0;
  if (reg?.has_credit) {
    const [row] = await sql.query<{ count: number }>(
      `SELECT COUNT(*)::integer AS count
       FROM credit_positions
       WHERE user_id = $1
         AND model_type = 'model_b_deed_mortgage'
         AND status IN ('active', 'probation', 'foreclosure_listed')
         AND collateral_right_id LIKE ($2 || ':%')`,
      [userId, shortCategory],
    );
    total += Number(row?.count ?? 0);
  }
  if (reg?.has_model_b) {
    const [mRow] = await sql.query<{ count: number }>(
      `SELECT COUNT(*)::integer AS count
       FROM model_b_mortgages
       WHERE user_id = $1
         AND status IN ('active', 'foreclosure_listed')
         AND collateral_asset_id LIKE ($2 || ':%')`,
      [userId, shortCategory],
    );
    total += Number(mRow?.count ?? 0);
  }
  return total;
}

/**
 * Computes net sellable inventory of a Bank Right class for `userId`. When an active
 * unclosed `economy_reward_entitlements` snapshot exists for the category, it reflects
 * live post-trade ownership directly (without double-counting `exchange_trades`); otherwise
 * falls back to confirmed primary orders / closed snapshot + net secondary exchange delta.
 * Always subtracts open sell listings and Model B mortgaged collateral locks.
 */
export async function getUserSellableBankRightCount(
  sql: Database,
  userIdInput: string,
  assetKey: BankRightAssetKey,
): Promise<number> {
  const userId = identifier(userIdInput, "userId");
  const shortCategory = BANK_RIGHT_SHORT_CATEGORY[assetKey];
  const pledgedCount = await countPledgedMortgageRights(sql, userId, shortCategory);

  const [openSell] = await sql.query<{ qty: number }>(
    `SELECT COALESCE(SUM(quantity - filled_quantity), 0)::integer AS qty
     FROM exchange_orders
     WHERE user_id = $1
       AND asset_key = $2
       AND side = 'sell'
       AND status IN ('open', 'partial')`,
    [userId, assetKey],
  );

  const [openSnap] = await sql.query<{ epoch_start: string | null }>(
    `SELECT MAX(e.epoch_start)::text AS epoch_start
     FROM economy_reward_entitlements e
     WHERE e.category = $1
       AND NOT EXISTS (SELECT 1 FROM economy_epochs ep WHERE ep.start_at = e.epoch_start)`,
    [shortCategory],
  );

  if (openSnap?.epoch_start != null) {
    const [openOwnedRow] = await sql.query<{ count: number }>(
      `SELECT COUNT(*)::integer AS count
       FROM economy_reward_entitlements
       WHERE user_id = $1
         AND category = $2
         AND epoch_start = $3::bigint`,
      [userId, shortCategory, openSnap.epoch_start],
    );
    return Math.max(
      0,
      Number(openOwnedRow?.count ?? 0) - Number(openSell?.qty ?? 0) - pledgedCount,
    );
  }

  const [latestSnap] = await sql.query<{ epoch_start: string; snapshotted_at: string }>(
    `SELECT e.epoch_start::text, e.snapshotted_at::text
     FROM economy_reward_entitlements e
     WHERE e.category = $1
     ORDER BY e.epoch_start DESC
     LIMIT 1`,
    [shortCategory],
  );

  const [snapRow] = latestSnap
    ? await sql.query<{ count: number }>(
        `SELECT COUNT(*)::integer AS count
         FROM economy_reward_entitlements
         WHERE user_id = $1
           AND category = $2
           AND epoch_start = $3::bigint`,
        [userId, shortCategory, latestSnap.epoch_start],
      )
    : [{ count: 0 }];
  const [orderRow] = await sql.query<{ count: number }>(
    `SELECT COUNT(*)::integer AS count
     FROM economy_feature_orders
     WHERE user_id = $1
       AND status = 'confirmed'
       AND feature_id = ANY($2::text[])`,
    [userId, [assetKey, shortCategory]],
  );
  const primaryOwned = Math.max(Number(snapRow?.count ?? 0), Number(orderRow?.count ?? 0));

  const buySql = latestSnap
    ? `SELECT COUNT(*)::integer AS count
       FROM exchange_trades t
       JOIN exchange_orders o ON o.order_id = t.buy_order_id
       WHERE t.asset_key = $1 AND o.user_id = $2 AND t.executed_at > $3::bigint`
    : `SELECT COUNT(*)::integer AS count
       FROM exchange_trades t
       JOIN exchange_orders o ON o.order_id = t.buy_order_id
       WHERE t.asset_key = $1 AND o.user_id = $2`;
  const sellSql = latestSnap
    ? `SELECT COUNT(*)::integer AS count
       FROM exchange_trades t
       JOIN exchange_orders o ON o.order_id = t.sell_order_id
       WHERE t.asset_key = $1 AND o.user_id = $2 AND t.executed_at > $3::bigint`
    : `SELECT COUNT(*)::integer AS count
       FROM exchange_trades t
       JOIN exchange_orders o ON o.order_id = t.sell_order_id
       WHERE t.asset_key = $1 AND o.user_id = $2`;
  const tradeParams = latestSnap ? [assetKey, userId, latestSnap.snapshotted_at] : [assetKey, userId];

  const [exBuy] = await sql.query<{ count: number }>(buySql, tradeParams);
  const [exSell] = await sql.query<{ count: number }>(sellSql, tradeParams);

  return Math.max(
    0,
    primaryOwned +
      Number(exBuy?.count ?? 0) -
      Number(exSell?.count ?? 0) -
      Number(openSell?.qty ?? 0) -
      pledgedCount,
  );
}

/**
 * Rejects Bank Right sell orders when the user has an open `'reserved'` position
 * in `economy_overdrafts` or lacks enough unencumbered rights outside active Model B mortgages.
 * Acquires `FOR SHARE` after `economy_accounts` and before `exchange_orders`.
 */
async function assertNoActiveOverdraftCollateral(
  sql: Database,
  userId: string,
  assetKey: BankRightAssetKey,
  requestedSellQty: number,
): Promise<void> {
  const [reg] = await sql.query<{ has_overdrafts: boolean }>(
    "SELECT to_regclass('economy_overdrafts') IS NOT NULL AS has_overdrafts",
  );
  if (reg?.has_overdrafts) {
    const [reserved] = await sql.query<{ id: string }>(
      `SELECT id
       FROM economy_overdrafts
       WHERE user_id = $1 AND status = 'reserved'
       LIMIT 1
       FOR SHARE`,
      [userId],
    );
    if (reserved) {
      throw new BoardwalkExchangeError(
        "EXCHANGE_COLLATERAL_LOCKED",
        "EXCHANGE_COLLATERAL_LOCKED: Bank Right cannot be sold while locked as collateral in an active economy overdraft",
      );
    }
  }

  const [credReg] = await sql.query<{ has_credit: boolean; has_model_b: boolean }>(
    `SELECT
       to_regclass('credit_positions') IS NOT NULL AS has_credit,
       to_regclass('model_b_mortgages') IS NOT NULL AS has_model_b`,
  );
  const shortCategory = BANK_RIGHT_SHORT_CATEGORY[assetKey];
  let hasAnyMortgageLock = false;
  if (credReg?.has_credit) {
    const pledged = await sql.query<{ position_id: string }>(
      `SELECT position_id::text
       FROM credit_positions
       WHERE user_id = $1
         AND model_type = 'model_b_deed_mortgage'
         AND status IN ('active', 'probation', 'foreclosure_listed')
         AND collateral_right_id LIKE ($2 || ':%')
       FOR SHARE`,
      [userId, shortCategory],
    );
    if (pledged.length > 0) hasAnyMortgageLock = true;
  }
  if (credReg?.has_model_b) {
    const mPledged = await sql.query<{ mortgage_id: string }>(
      `SELECT mortgage_id::text
       FROM model_b_mortgages
       WHERE user_id = $1
         AND status IN ('active', 'foreclosure_listed')
         AND collateral_asset_id LIKE ($2 || ':%')
       FOR SHARE`,
      [userId, shortCategory],
    );
    if (mPledged.length > 0) hasAnyMortgageLock = true;
  }
  if (hasAnyMortgageLock) {
    const sellable = await getUserSellableBankRightCount(sql, userId, assetKey);
    if (sellable < requestedSellQty) {
      throw new BoardwalkExchangeError(
        "EXCHANGE_COLLATERAL_LOCKED",
        "EXCHANGE_COLLATERAL_LOCKED: Bank Right is locked as collateral in an active Model B deed mortgage",
      );
    }
  }
}

/**
 * Atomically reassigns 1 unclosed `economy_reward_entitlements` card row from `sellerUserId`
 * to `buyerUserId` when a Bank Right trade settles, excluding any right locked as Model B
 * mortgage collateral and leaving closed epoch rows untouched.
 */
async function transferBankRightEntitlementOnSettlement(
  sql: Database,
  assetKey: BankRightAssetKey,
  sellerUserId: string,
  buyerUserId: string,
): Promise<string | null> {
  const shortCategory = BANK_RIGHT_SHORT_CATEGORY[assetKey];
  const [credReg] = await sql.query<{ has_credit: boolean; has_model_b: boolean }>(
    `SELECT
       to_regclass('credit_positions') IS NOT NULL AS has_credit,
       to_regclass('model_b_mortgages') IS NOT NULL AS has_model_b`,
  );
  const filters: string[] = [
    "e.user_id = $1",
    "e.category = $2",
    "NOT EXISTS (SELECT 1 FROM economy_epochs ep WHERE ep.start_at = e.epoch_start)",
  ];
  if (credReg?.has_credit) {
    filters.push(
      `NOT EXISTS (
         SELECT 1 FROM credit_positions cp
         WHERE cp.collateral_right_id = e.card_id
           AND cp.status IN ('active', 'probation', 'foreclosure_listed')
       )`,
    );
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
  const [cardRow] = await sql.query<{ card_id: string }>(
    `SELECT e.card_id
       FROM economy_reward_entitlements e
      WHERE ${filters.join(" AND ")}
      ORDER BY e.epoch_start ASC, e.card_id ASC
      LIMIT 1`,
    [sellerUserId, shortCategory],
  );
  if (!cardRow) return null;

  await sql.query(
    `UPDATE economy_reward_entitlements e
     SET user_id = $1
     WHERE e.card_id = $2
       AND e.user_id = $3
       AND e.category = $4
       AND NOT EXISTS (SELECT 1 FROM economy_epochs ep WHERE ep.start_at = e.epoch_start)`,
    [buyerUserId, cardRow.card_id, sellerUserId, shortCategory],
  );
  return cardRow.card_id;
}

async function lockWalletsOrdered(sql: Database, userIds: string[]): Promise<void> {
  const unique = [...new Set(userIds.filter((id) => Boolean(id)))].sort((a, b) => a.localeCompare(b));
  if (unique.length === 0) return;
  const [reg] = await sql.query<{ has_wallets: boolean }>(
    "SELECT to_regclass('wallets') IS NOT NULL AS has_wallets",
  );
  if (!reg?.has_wallets) return;
  await sql.query(
    `SELECT user_id FROM wallets WHERE user_id = ANY($1::text[]) ORDER BY user_id COLLATE "C" FOR UPDATE`,
    [unique],
  );
}

async function lockEconomyAccountsOrdered(
  sql: Database,
  userIds: string[],
  createIfMissingIds: string[],
): Promise<Map<string, { available: string; eligible_winnings: string; reserved: string }>> {
  const unique = [...new Set(userIds.filter((id) => Boolean(id)))].sort((a, b) => a.localeCompare(b));
  for (const id of [...new Set(createIfMissingIds.filter((id) => Boolean(id)))].sort((a, b) =>
    a.localeCompare(b),
  )) {
    await sql.query("INSERT INTO economy_accounts(user_id) VALUES ($1) ON CONFLICT DO NOTHING", [id]);
  }
  const map = new Map<string, { available: string; eligible_winnings: string; reserved: string }>();
  if (unique.length === 0) return map;
  const rows = await sql.query<{
    user_id: string;
    available: string;
    eligible_winnings: string;
    reserved: string;
  }>(
    `SELECT user_id, available::text, eligible_winnings::text, reserved::text
     FROM economy_accounts
     WHERE user_id = ANY($1::text[])
     ORDER BY user_id COLLATE "C"
     FOR UPDATE`,
    [unique],
  );
  for (const row of rows) {
    map.set(row.user_id, {
      available: row.available,
      eligible_winnings: row.eligible_winnings,
      reserved: row.reserved,
    });
  }
  return map;
}

async function resolveOpenExchangeEpoch(sql: Database, now: number): Promise<number> {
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

async function incrementEpochBuyLimit(
  sql: Database,
  epochId: number,
  userId: string,
  assetKey: ExchangeAssetKey,
  delta: number,
): Promise<void> {
  await sql.query(
    `INSERT INTO exchange_epoch_buy_limits(epoch_id, user_id, asset_key, bought_count)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (epoch_id, user_id, asset_key)
     DO UPDATE SET bought_count = exchange_epoch_buy_limits.bought_count + EXCLUDED.bought_count`,
    [epochId, userId, assetKey, delta],
  );
}

/**
 * Places a buy or sell order on the blind Boardwalk Exchange inside `withSqlTransaction()`.
 * - Credits net 98% proceeds to sellers' cleared funds (`available` + `eligible_winnings`).
 * - Records 2% trade tax (`tax_atoms`) pinned to the active open 5-hour `economy_epochs` window.
 * - Strictly obeys PostgreSQL lock order:
 *   `wallets (ORDER BY user_id COLLATE "C")` -> `economy_accounts` -> `jail_card_circulation` -> `exchange_orders` -> `economy_epochs`.
 * - Never invokes Solana RPC inside transactions and never exposes book depth or counterparties.
 */
export async function placeExchangeOrder(
  sql: Database,
  input: {
    userId: string;
    assetKey: ExchangeAssetKey;
    side: ExchangeOrderSide;
    limitPriceAtoms: string | bigint;
    quantity: number;
    fundingSource?: string;
    provenanceCheck?: { mint: string; liveOnChainSplBalanceAtoms: bigint | string };
  },
  now: number,
): Promise<PlaceExchangeOrderResult> {
  time(now);
  const userId = identifier(input.userId, "userId");
  const assetKey = assertValidAssetKey(input.assetKey);
  if (input.side !== "buy" && input.side !== "sell") {
    throw new Error("Invalid exchange order side");
  }
  if (!Number.isSafeInteger(input.quantity) || input.quantity < 1) {
    throw new Error("Exchange order quantity must be a positive integer");
  }
  const limitPrice = positive(
    typeof input.limitPriceAtoms === "bigint"
      ? input.limitPriceAtoms.toString()
      : input.limitPriceAtoms,
  );

  // Serialization advisory locks acquired before any table FOR UPDATE locks.
  await sql.query("SELECT pg_advisory_xact_lock(hashtext('exchange-book:' || $1)::bigint)", [assetKey]);
  await sql.query("SELECT pg_advisory_xact_lock(hashtext('exchange-user:' || $1)::bigint)", [userId]);

  const guidePrice = await getAssetGuidePrice(sql, assetKey);
  const incomingOrderId = randomUUID();
  let incomingEscrowAtoms = 0n;

  if (input.side === "buy") {
    assertClearedEconomyFundsSource(input.fundingSource, ["eligible_winnings", "basket_entitlements"]);
    if (assetKey === JAIL_CARD_ASSET_KEY) {
      await assertUserCanAcquireJailCard(sql, userId, input.quantity);
    }
    incomingEscrowAtoms = limitPrice * BigInt(input.quantity);
    if (input.provenanceCheck) {
      await assertClearedEconomyEligibility(sql, userId, input.provenanceCheck.mint, incomingEscrowAtoms, {
        liveOnChainSplBalanceAtoms: input.provenanceCheck.liveOnChainSplBalanceAtoms,
      });
    }
  } else if (assetKey === JAIL_CARD_ASSET_KEY && input.quantity !== 1) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_INSUFFICIENT_INVENTORY",
      "EXCHANGE_INSUFFICIENT_INVENTORY: Players may only list 1 Get Out of Jail Free card at a time",
    );
  }

  // Non-locking candidate discovery under `exchange-book:<assetKey>` advisory lock
  // so every participant account ID is collected before acquiring ordered row locks.
  const restingCandidates =
    input.side === "buy"
      ? await sql.query<{ order_id: string; user_id: string }>(
          `SELECT order_id, user_id
           FROM exchange_orders
           WHERE asset_key = $1
             AND side = 'sell'
             AND status IN ('open', 'partial')
             AND limit_price_atoms <= $2::numeric
             AND user_id <> $3
           ORDER BY limit_price_atoms ASC, created_at ASC, order_id ASC`,
          [assetKey, limitPrice.toString(), userId],
        )
      : await sql.query<{ order_id: string; user_id: string }>(
          `SELECT order_id, user_id
           FROM exchange_orders
           WHERE asset_key = $1
             AND side = 'buy'
             AND status IN ('open', 'partial')
             AND limit_price_atoms >= $2::numeric
             AND user_id <> $3
           ORDER BY limit_price_atoms DESC, created_at ASC, order_id ASC`,
          [assetKey, limitPrice.toString(), userId],
        );

  const participatingUsers = [userId, ...restingCandidates.map((c) => c.user_id)];
  const sellerIds =
    input.side === "sell"
      ? [userId]
      : restingCandidates.map((c) => c.user_id);

  // 1. Lock wallets in canonical user_id COLLATE "C" order.
  await lockWalletsOrdered(sql, participatingUsers);

  // 2. Lock economy_accounts in canonical user_id COLLATE "C" order.
  const lockedAccounts = await lockEconomyAccountsOrdered(sql, participatingUsers, sellerIds);

  // 3. Lock jail_card_circulation or Bank Right overdraft collateral + unclosed entitlements.
  let sellerLockedCardId: string | null = null;
  if (assetKey === JAIL_CARD_ASSET_KEY) {
    if (input.side === "sell" && userId !== CENTRAL_BANK_EXCHANGE_USER_ID) {
      const [held] = await sql.query<{ card_id: string }>(
        `SELECT card_id
         FROM jail_card_circulation
         WHERE owner_user_id = $1 AND status = 'held'
         ORDER BY acquired_at ASC, card_id ASC
         LIMIT 1
         FOR UPDATE`,
        [userId],
      );
      if (!held) {
        throw new BoardwalkExchangeError(
          "EXCHANGE_INSUFFICIENT_INVENTORY",
          "EXCHANGE_INSUFFICIENT_INVENTORY: No held Get Out of Jail Free card available to list",
        );
      }
      await assertJailCardNotMortgaged(sql, held.card_id);
      sellerLockedCardId = held.card_id;
    } else if (input.side === "buy" && restingCandidates.length > 0) {
      const candidateSellers = [...new Set(restingCandidates.map((c) => c.user_id))].sort((a, b) =>
        a.localeCompare(b),
      );
      await sql.query(
        `SELECT card_id
         FROM jail_card_circulation
         WHERE owner_user_id = ANY($1::text[]) AND status = 'listed'
         ORDER BY card_id
         FOR UPDATE`,
        [candidateSellers],
      );
    }
  } else if (isBankRightAssetKey(assetKey)) {
    if (input.side === "sell") {
      await assertNoActiveOverdraftCollateral(sql, userId, assetKey, input.quantity);
    }
    const sortedSellers = [...new Set(sellerIds.filter((id) => Boolean(id)))].sort((a, b) =>
      a.localeCompare(b),
    );
    if (sortedSellers.length > 0) {
      await sql.query(
        `SELECT e.epoch_start, e.card_id
         FROM economy_reward_entitlements e
         WHERE e.user_id = ANY($1::text[])
           AND e.category = $2
           AND NOT EXISTS (SELECT 1 FROM economy_epochs ep WHERE ep.start_at = e.epoch_start)
         ORDER BY e.epoch_start ASC, e.card_id ASC
         FOR UPDATE`,
        [sortedSellers, BANK_RIGHT_SHORT_CATEGORY[assetKey]],
      );
    }
  }

  // 4. Lock matching resting orders on exchange_orders.
  const candidateIds = restingCandidates.map((c) => c.order_id);
  const restingOrders =
    candidateIds.length > 0
      ? input.side === "buy"
        ? await sql.query<{
            order_id: string;
            user_id: string;
            limit_price_atoms: string;
            quantity: number;
            filled_quantity: number;
            escrowed_atoms: string;
          }>(
            `SELECT order_id, user_id, limit_price_atoms::text, quantity, filled_quantity, escrowed_atoms::text
             FROM exchange_orders
             WHERE order_id = ANY($1::uuid[])
               AND status IN ('open', 'partial')
             ORDER BY limit_price_atoms ASC, created_at ASC, order_id ASC
             FOR UPDATE`,
            [candidateIds],
          )
        : await sql.query<{
            order_id: string;
            user_id: string;
            limit_price_atoms: string;
            quantity: number;
            filled_quantity: number;
            escrowed_atoms: string;
          }>(
            `SELECT order_id, user_id, limit_price_atoms::text, quantity, filled_quantity, escrowed_atoms::text
             FROM exchange_orders
             WHERE order_id = ANY($1::uuid[])
               AND status IN ('open', 'partial')
             ORDER BY limit_price_atoms DESC, created_at ASC, order_id ASC
             FOR UPDATE`,
            [candidateIds],
          )
      : [];

  // 5. Resolve & lock open 5-hour epoch on economy_epochs strictly last.
  const epochId = await resolveOpenExchangeEpoch(sql, now);

  // Re-check balances, epoch buy limits, and Bank Right sellable inventory under locks.
  if (input.side === "buy") {
    if (assetKey === JAIL_CARD_ASSET_KEY) {
      const [lim] = await sql.query<{ bought_count: number }>(
        `SELECT COALESCE((
           SELECT bought_count FROM exchange_epoch_buy_limits
           WHERE epoch_id = $1 AND user_id = $2 AND asset_key = $3
         ), 0) AS bought_count`,
        [epochId, userId, JAIL_CARD_ASSET_KEY],
      );
      if (Number(lim?.bought_count ?? 0) + input.quantity > EXCHANGE_EPOCH_BUY_LIMITS[JAIL_CARD_ASSET_KEY]) {
        throw new BoardwalkExchangeError(
          "EXCHANGE_EPOCH_BUY_LIMIT",
          `EXCHANGE_EPOCH_BUY_LIMIT: Max ${EXCHANGE_EPOCH_BUY_LIMITS[JAIL_CARD_ASSET_KEY]} Get Out of Jail Free buy per 5-hour epoch reached`,
        );
      }
    } else {
      const [lim] = await sql.query<{ bought_count: number }>(
        `SELECT COALESCE(SUM(bought_count), 0)::integer AS bought_count
         FROM exchange_epoch_buy_limits
         WHERE epoch_id = $1 AND user_id = $2 AND asset_key = ANY($3::text[])`,
        [epochId, userId, [...BANK_RIGHT_ASSET_KEYS]],
      );
      const [openBuy] = await sql.query<{ qty: number }>(
        `SELECT COALESCE(SUM(quantity - filled_quantity), 0)::integer AS qty
         FROM exchange_orders
         WHERE user_id = $1
           AND asset_key = ANY($2::text[])
           AND side = 'buy'
           AND status IN ('open', 'partial')`,
        [userId, [...BANK_RIGHT_ASSET_KEYS]],
      );
      const projected = Number(lim?.bought_count ?? 0) + Number(openBuy?.qty ?? 0) + input.quantity;
      if (projected > EXCHANGE_EPOCH_BUY_LIMITS.bank_right_family) {
        throw new BoardwalkExchangeError(
          "EXCHANGE_EPOCH_BUY_LIMIT",
          `EXCHANGE_EPOCH_BUY_LIMIT: Max ${EXCHANGE_EPOCH_BUY_LIMITS.bank_right_family} Bank Rights buys/open orders per 5-hour epoch reached`,
        );
      }
    }

    const acct = lockedAccounts.get(userId);
    if (
      !acct ||
      BigInt(acct.available) < incomingEscrowAtoms ||
      BigInt(acct.eligible_winnings) < incomingEscrowAtoms
    ) {
      throw new EconomyFundsError(
        "UNCLEARED_FUNDS_RESTRICTED: Insufficient cleared SPL winnings for exchange buy order; practice gc_balance and uncleared deposits cannot fund exchange orders",
      );
    }

    await sql.query(
      `UPDATE economy_accounts
       SET available = available - $2::numeric,
           eligible_winnings = eligible_winnings - $2::numeric,
           reserved = reserved + $2::numeric
       WHERE user_id = $1`,
      [userId, incomingEscrowAtoms.toString()],
    );
  } else {
    if (sellerLockedCardId) {
      await sql.query("UPDATE jail_card_circulation SET status = 'listed' WHERE card_id = $1", [
        sellerLockedCardId,
      ]);
    } else if (isBankRightAssetKey(assetKey)) {
      const sellable = await getUserSellableBankRightCount(sql, userId, assetKey);
      if (sellable < input.quantity) {
        throw new BoardwalkExchangeError(
          "EXCHANGE_INSUFFICIENT_INVENTORY",
          `EXCHANGE_INSUFFICIENT_INVENTORY: Only ${sellable} unlocked ${assetKey} right(s) available to list`,
        );
      }
    }
  }

  await sql.query(
    `INSERT INTO exchange_orders(
       order_id, user_id, asset_key, side, limit_price_atoms,
       quantity, filled_quantity, escrowed_atoms, status, created_at
     ) VALUES ($1, $2, $3, $4, $5::numeric, $6, 0, $7::numeric, 'open', $8)`,
    [
      incomingOrderId,
      userId,
      assetKey,
      input.side,
      limitPrice.toString(),
      input.quantity,
      incomingEscrowAtoms.toString(),
      now,
    ],
  );

  let incomingFilled = 0;
  let totalRefundAtoms = 0n;
  let totalTaxRoutedAtoms = 0n;
  const fills: ExchangeFillSummary[] = [];

  if (input.side === "buy") {
    for (const sell of restingOrders) {
      const buyRemaining = input.quantity - incomingFilled;
      if (buyRemaining <= 0) break;
      const sellRemaining = sell.quantity - sell.filled_quantity;
      if (sellRemaining <= 0) continue;

      const fillQty = Math.min(buyRemaining, sellRemaining);
      const execPrice = BigInt(sell.limit_price_atoms);
      const taxPerUnit = (execPrice * BigInt(guidePrice.tradeTaxBps)) / 10_000n;
      const sellerCreditPerUnit = execPrice - taxPerUnit;
      const refundPerUnit = limitPrice - execPrice;

      const executedNotional = execPrice * BigInt(fillQty);
      const refundTotal = refundPerUnit * BigInt(fillQty);
      const reservedConsumed = executedNotional + refundTotal;
      const sellerNetTotal = sellerCreditPerUnit * BigInt(fillQty);
      const taxTotal = taxPerUnit * BigInt(fillQty);

      await sql.query(
        `UPDATE economy_accounts
         SET reserved = reserved - $2::numeric,
             available = available + $3::numeric,
             eligible_winnings = eligible_winnings + $3::numeric
         WHERE user_id = $1`,
        [userId, reservedConsumed.toString(), refundTotal.toString()],
      );

      // Net 98% credited to seller's cleared funds (`available` + `eligible_winnings`).
      await sql.query(
        `UPDATE economy_accounts
         SET available = available + $2::numeric,
             eligible_winnings = eligible_winnings + $2::numeric
         WHERE user_id = $1`,
        [sell.user_id, sellerNetTotal.toString()],
      );

      for (let u = 0; u < fillQty; u++) {
        const tradeId = randomUUID();
        await sql.query(
          `INSERT INTO exchange_trades(
             trade_id, buy_order_id, sell_order_id, asset_key,
             execution_price_atoms, tax_atoms, epoch_id, executed_at
           ) VALUES ($1, $2, $3, $4, $5::numeric, $6::numeric, $7, $8)`,
          [
            tradeId,
            incomingOrderId,
            sell.order_id,
            assetKey,
            execPrice.toString(),
            taxPerUnit.toString(),
            epochId,
            now,
          ],
        );
        fills.push({
          tradeId,
          executionPriceAtoms: execPrice.toString(),
          taxAtoms: taxPerUnit.toString(),
          executedAt: now,
        });

        if (assetKey === JAIL_CARD_ASSET_KEY) {
          const [card] = await sql.query<{ card_id: string }>(
            `SELECT card_id
             FROM jail_card_circulation
             WHERE owner_user_id = $1 AND status = 'listed'
             ORDER BY acquired_at ASC, card_id ASC
             LIMIT 1`,
            [sell.user_id],
          );
          if (!card) {
            throw new BoardwalkExchangeError(
              "EXCHANGE_INSUFFICIENT_INVENTORY",
              "EXCHANGE_INSUFFICIENT_INVENTORY: Listed Get Out of Jail Free card is no longer available",
            );
          }
          await sql.query(
            `UPDATE jail_card_circulation
             SET owner_user_id = $2, status = 'held'
             WHERE card_id = $1`,
            [card.card_id, userId],
          );
        } else if (isBankRightAssetKey(assetKey)) {
          await transferBankRightEntitlementOnSettlement(sql, assetKey, sell.user_id, userId);
        }
      }

      await incrementEpochBuyLimit(sql, epochId, userId, assetKey, fillQty);

      const newSellFilled = sell.filled_quantity + fillQty;
      await sql.query(
        "UPDATE exchange_orders SET filled_quantity = $2, status = $3 WHERE order_id = $1",
        [sell.order_id, newSellFilled, newSellFilled >= sell.quantity ? "filled" : "partial"],
      );

      incomingFilled += fillQty;
      incomingEscrowAtoms -= reservedConsumed;
      totalRefundAtoms += refundTotal;
      totalTaxRoutedAtoms += taxTotal;
    }
  } else {
    for (const buy of restingOrders) {
      const sellRemaining = input.quantity - incomingFilled;
      if (sellRemaining <= 0) break;
      const buyRemaining = buy.quantity - buy.filled_quantity;
      if (buyRemaining <= 0) continue;

      const fillQty = Math.min(sellRemaining, buyRemaining);
      const execPrice = BigInt(buy.limit_price_atoms);
      const taxPerUnit = (execPrice * BigInt(guidePrice.tradeTaxBps)) / 10_000n;
      const sellerCreditPerUnit = execPrice - taxPerUnit;
      const executedNotional = execPrice * BigInt(fillQty);
      const sellerNetTotal = sellerCreditPerUnit * BigInt(fillQty);
      const taxTotal = taxPerUnit * BigInt(fillQty);

      await sql.query(
        "UPDATE economy_accounts SET reserved = reserved - $2::numeric WHERE user_id = $1",
        [buy.user_id, executedNotional.toString()],
      );

      // Net 98% credited to seller's cleared funds (`available` + `eligible_winnings`).
      await sql.query(
        `UPDATE economy_accounts
         SET available = available + $2::numeric,
             eligible_winnings = eligible_winnings + $2::numeric
         WHERE user_id = $1`,
        [userId, sellerNetTotal.toString()],
      );

      for (let u = 0; u < fillQty; u++) {
        const tradeId = randomUUID();
        await sql.query(
          `INSERT INTO exchange_trades(
             trade_id, buy_order_id, sell_order_id, asset_key,
             execution_price_atoms, tax_atoms, epoch_id, executed_at
           ) VALUES ($1, $2, $3, $4, $5::numeric, $6::numeric, $7, $8)`,
          [
            tradeId,
            buy.order_id,
            incomingOrderId,
            assetKey,
            execPrice.toString(),
            taxPerUnit.toString(),
            epochId,
            now,
          ],
        );
        fills.push({
          tradeId,
          executionPriceAtoms: execPrice.toString(),
          taxAtoms: taxPerUnit.toString(),
          executedAt: now,
        });

        if (assetKey === JAIL_CARD_ASSET_KEY) {
          const cardId = sellerLockedCardId ?? (
            await sql.query<{ card_id: string }>(
              `SELECT card_id
               FROM jail_card_circulation
               WHERE owner_user_id = $1 AND status = 'listed'
               ORDER BY acquired_at ASC, card_id ASC
               LIMIT 1`,
              [userId],
            )
          )[0]?.card_id;
          if (!cardId) {
            throw new BoardwalkExchangeError(
              "EXCHANGE_INSUFFICIENT_INVENTORY",
              "EXCHANGE_INSUFFICIENT_INVENTORY: Seller listed Get Out of Jail Free card missing",
            );
          }
          await sql.query(
            `UPDATE jail_card_circulation
             SET owner_user_id = $2, status = 'held'
             WHERE card_id = $1`,
            [cardId, buy.user_id],
          );
          sellerLockedCardId = null;
        } else if (isBankRightAssetKey(assetKey)) {
          await transferBankRightEntitlementOnSettlement(sql, assetKey, userId, buy.user_id);
        }
      }

      await incrementEpochBuyLimit(sql, epochId, buy.user_id, assetKey, fillQty);

      const newBuyFilled = buy.filled_quantity + fillQty;
      const nextBuyEscrow = BigInt(buy.escrowed_atoms) - executedNotional;
      await sql.query(
        "UPDATE exchange_orders SET filled_quantity = $2, escrowed_atoms = $3::numeric, status = $4 WHERE order_id = $1",
        [
          buy.order_id,
          newBuyFilled,
          nextBuyEscrow.toString(),
          newBuyFilled >= buy.quantity ? "filled" : "partial",
        ],
      );

      incomingFilled += fillQty;
      totalTaxRoutedAtoms += taxTotal;
    }
  }

  const finalStatus: ExchangeOrderSummary["status"] =
    incomingFilled >= input.quantity ? "filled" : incomingFilled > 0 ? "partial" : "open";

  if (incomingFilled > 0) {
    await sql.query(
      "UPDATE exchange_orders SET filled_quantity = $2, escrowed_atoms = $3::numeric, status = $4 WHERE order_id = $1",
      [incomingOrderId, incomingFilled, incomingEscrowAtoms.toString(), finalStatus],
    );
  }

  return {
    order: {
      orderId: incomingOrderId,
      assetKey,
      side: input.side,
      limitPriceAtoms: limitPrice.toString(),
      quantity: input.quantity,
      filledQuantity: incomingFilled,
      remainingQuantity: input.quantity - incomingFilled,
      escrowedAtoms: incomingEscrowAtoms.toString(),
      status: finalStatus,
      createdAt: now,
    },
    fills,
    totalPriceImprovementRefundAtoms: totalRefundAtoms.toString(),
    totalTaxRoutedAtoms: totalTaxRoutedAtoms.toString(),
    epochId,
    guidePrice,
  };
}

/**
 * Cancels an open/partial order cleanly under strict lock ordering:
 * `wallets (COLLATE "C")` -> `economy_accounts` -> `jail_card_circulation` -> `exchange_orders`.
 */
export async function cancelExchangeOrder(
  sql: Database,
  userIdInput: string,
  orderIdInput: string,
  now: number,
): Promise<CancelExchangeOrderResult> {
  time(now);
  const userId = identifier(userIdInput, "userId");
  const orderId = identifier(orderIdInput, "orderId");

  const [peek] = await sql.query<{
    asset_key: ExchangeAssetKey;
    side: ExchangeOrderSide;
  }>("SELECT asset_key, side FROM exchange_orders WHERE order_id = $1 AND user_id = $2", [
    orderId,
    userId,
  ]);
  if (!peek) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_ORDER_NOT_FOUND",
      "EXCHANGE_ORDER_NOT_FOUND: Matching order not found for user",
    );
  }

  await sql.query("SELECT pg_advisory_xact_lock(hashtext('exchange-book:' || $1)::bigint)", [
    peek.asset_key,
  ]);
  await sql.query("SELECT pg_advisory_xact_lock(hashtext('exchange-user:' || $1)::bigint)", [userId]);

  // 1. wallets COLLATE "C"
  await lockWalletsOrdered(sql, [userId]);

  // 2. economy_accounts COLLATE "C"
  if (peek.side === "buy") {
    await lockEconomyAccountsOrdered(sql, [userId], []);
  }

  // 3. jail_card_circulation (only for seller's listed Jail Card)
  let lockedCardId: string | null = null;
  if (
    peek.side === "sell" &&
    peek.asset_key === JAIL_CARD_ASSET_KEY &&
    userId !== CENTRAL_BANK_EXCHANGE_USER_ID
  ) {
    const [card] = await sql.query<{ card_id: string }>(
      `SELECT card_id
       FROM jail_card_circulation
       WHERE owner_user_id = $1 AND status = 'listed'
       ORDER BY acquired_at ASC, card_id ASC
       LIMIT 1
       FOR UPDATE`,
      [userId],
    );
    lockedCardId = card?.card_id ?? null;
  }

  // 4. exchange_orders
  const [order] = await sql.query<{
    order_id: string;
    user_id: string;
    asset_key: ExchangeAssetKey;
    side: ExchangeOrderSide;
    limit_price_atoms: string;
    quantity: number;
    filled_quantity: number;
    escrowed_atoms: string;
    status: ExchangeOrderSummary["status"];
    created_at: string;
  }>(
    `SELECT order_id, user_id, asset_key, side, limit_price_atoms::text,
            quantity, filled_quantity, escrowed_atoms::text, status, created_at::text
     FROM exchange_orders
     WHERE order_id = $1 AND user_id = $2
     FOR UPDATE`,
    [orderId, userId],
  );
  if (!order) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_ORDER_NOT_FOUND",
      "EXCHANGE_ORDER_NOT_FOUND: Matching order not found for user",
    );
  }
  if (order.status === "filled" || order.status === "cancelled") {
    throw new BoardwalkExchangeError(
      "EXCHANGE_ORDER_TERMINAL",
      `EXCHANGE_ORDER_TERMINAL: Cannot cancel order in '${order.status}' status`,
    );
  }

  let refundedEscrowAtoms = "0";
  let releasedJailCardId: string | null = null;

  if (order.side === "buy" && BigInt(order.escrowed_atoms) > 0n) {
    refundedEscrowAtoms = order.escrowed_atoms;
    await sql.query(
      `UPDATE economy_accounts
       SET reserved = reserved - $2::numeric,
           available = available + $2::numeric,
           eligible_winnings = eligible_winnings + $2::numeric
       WHERE user_id = $1`,
      [userId, refundedEscrowAtoms],
    );
  } else if (lockedCardId && order.quantity - order.filled_quantity > 0) {
    await sql.query("UPDATE jail_card_circulation SET status = 'held' WHERE card_id = $1", [
      lockedCardId,
    ]);
    releasedJailCardId = lockedCardId;
  }

  await sql.query(
    "UPDATE exchange_orders SET status = 'cancelled', escrowed_atoms = 0 WHERE order_id = $1",
    [order.order_id],
  );

  return {
    order: {
      orderId: order.order_id,
      assetKey: order.asset_key,
      side: order.side,
      limitPriceAtoms: order.limit_price_atoms,
      quantity: order.quantity,
      filledQuantity: order.filled_quantity,
      remainingQuantity: order.quantity - order.filled_quantity,
      escrowedAtoms: "0",
      status: "cancelled",
      createdAt: Number(order.created_at),
    },
    refundedEscrowAtoms,
    releasedJailCardId,
  };
}

async function readAssetLowestAndTopBid(
  sql: Database,
  assetKey: ExchangeAssetKey,
): Promise<{ lowestBuyNowAtoms: string | null; topInstantBidAtoms: string | null }> {
  const [lowRow] = await sql.query<{ lowest: string | null }>(
    `SELECT MIN(limit_price_atoms)::text AS lowest
       FROM exchange_orders
      WHERE asset_key = $1
        AND side = 'sell'
        AND status IN ('open', 'partial')
        AND quantity > filled_quantity`,
    [assetKey],
  );
  const [bidReg] = await sql.query<{ exists: boolean }>(
    "SELECT to_regclass('exchange_escrowed_bids') IS NOT NULL AS exists",
  );
  let topInstantBidAtoms: string | null = null;
  if (bidReg?.exists) {
    const [topRow] = await sql.query<{ top_bid: string | null }>(
      `SELECT MAX(bid_price_atoms)::text AS top_bid
         FROM exchange_escrowed_bids
        WHERE asset_key = $1
          AND status = 'open'`,
      [assetKey],
    );
    topInstantBidAtoms = topRow?.top_bid ?? null;
  }
  return {
    lowestBuyNowAtoms: lowRow?.lowest ?? null,
    topInstantBidAtoms,
  };
}

/**
 * Returns strictly blind market state (Guide Price, last execution price, Lowest Buy Now,
 * Top Instant Bid, caller's own orders, and caller's 5h epoch buy count).
 * Never exposes resting order-book depth or counterparty IDs.
 */
export async function getBlindMarketSnapshot(
  sql: Database,
  assetKeyInput: string,
  userId?: string,
  now = Date.now(),
): Promise<BlindMarketSnapshot> {
  const assetKey = assertValidAssetKey(assetKeyInput);
  const guidePrice = await getAssetGuidePrice(sql, assetKey);
  const [lastTrade] = await sql.query<{ execution_price_atoms: string }>(
    `SELECT execution_price_atoms::text
     FROM exchange_trades
     WHERE asset_key = $1
     ORDER BY executed_at DESC, trade_id DESC
     LIMIT 1`,
    [assetKey],
  );
  const { lowestBuyNowAtoms, topInstantBidAtoms } = await readAssetLowestAndTopBid(sql, assetKey);

  let userOrders: ExchangeOrderSummary[] = [];
  let userEpochBoughtCount = 0;
  if (userId) {
    const safeUser = identifier(userId, "userId");
    const epochId = exchangeEpochFor(now);
    const orderRows = await sql.query<{
      order_id: string;
      asset_key: ExchangeAssetKey;
      side: ExchangeOrderSide;
      limit_price_atoms: string;
      quantity: number;
      filled_quantity: number;
      escrowed_atoms: string;
      status: ExchangeOrderSummary["status"];
      created_at: string;
    }>(
      `SELECT order_id, asset_key, side, limit_price_atoms::text, quantity, filled_quantity,
              escrowed_atoms::text, status, created_at::text
       FROM exchange_orders
       WHERE user_id = $1 AND asset_key = $2
       ORDER BY created_at DESC, order_id DESC
       LIMIT 25`,
      [safeUser, assetKey],
    );
    userOrders = orderRows.map((o) => ({
      orderId: o.order_id,
      assetKey: o.asset_key,
      side: o.side,
      limitPriceAtoms: o.limit_price_atoms,
      quantity: o.quantity,
      filledQuantity: o.filled_quantity,
      remainingQuantity: o.quantity - o.filled_quantity,
      escrowedAtoms: o.escrowed_atoms,
      status: o.status,
      createdAt: Number(o.created_at),
    }));

    const limitKeys =
      assetKey === JAIL_CARD_ASSET_KEY ? [JAIL_CARD_ASSET_KEY] : [...BANK_RIGHT_ASSET_KEYS];
    const [limRow] = await sql.query<{ bought_count: number }>(
      `SELECT COALESCE(SUM(bought_count), 0)::integer AS bought_count
       FROM exchange_epoch_buy_limits
       WHERE epoch_id = $1 AND user_id = $2 AND asset_key = ANY($3::text[])`,
      [epochId, safeUser, limitKeys],
    );
    userEpochBoughtCount = Number(limRow?.bought_count ?? 0);
  }

  const jailCardSupply =
    assetKey === JAIL_CARD_ASSET_KEY ? await getJailCardSupplySnapshot(sql) : null;

  return {
    guidePrice,
    lastExecutionPriceAtoms: lastTrade?.execution_price_atoms ?? null,
    lowestBuyNowAtoms,
    topInstantBidAtoms,
    userOrders,
    userEpochBoughtCount,
    epochBuyLimit: guidePrice.epochBuyLimit,
    jailCardSupply,
  };
}

export function buildExchangeOrderReceipt(
  result: PlaceExchangeOrderResult,
): ExchangeOrderReceipt {
  return {
    ok: true,
    receiptType: "exchange_order_submitted",
    orderId: result.order.orderId,
    assetKey: result.order.assetKey,
    side: result.order.side,
    status: result.order.status,
    limitPriceAtoms: result.order.limitPriceAtoms,
    quantity: result.order.quantity,
    filledQuantity: result.order.filledQuantity,
    remainingQuantity: result.order.remainingQuantity,
    escrowedAtoms: result.order.escrowedAtoms,
    fills: result.fills,
    totalPriceImprovementRefundAtoms: result.totalPriceImprovementRefundAtoms,
    totalTaxRoutedAtoms: result.totalTaxRoutedAtoms,
    epochId: result.epochId,
    guidePriceAtoms: result.guidePrice.guidePriceAtoms,
    createdAt: result.order.createdAt,
  };
}

export function buildExchangeCancelReceipt(
  result: CancelExchangeOrderResult,
  cancelledAt: number,
): ExchangeCancelReceipt {
  time(cancelledAt);
  return {
    ok: true,
    receiptType: "exchange_order_cancelled",
    orderId: result.order.orderId,
    assetKey: result.order.assetKey,
    side: result.order.side,
    status: "cancelled",
    filledQuantity: result.order.filledQuantity,
    cancelledQuantity: result.order.remainingQuantity,
    refundedEscrowAtoms: result.refundedEscrowAtoms,
    releasedJailCardId: result.releasedJailCardId,
    cancelledAt,
  };
}

async function resolveActiveExchangeEpochReadOnly(sql: Database, now: number): Promise<number> {
  let candidate = exchangeEpochFor(now);
  for (let i = 0; i < 64; i++) {
    const closed = await sql.query<{ start_at: string }>(
      "SELECT start_at::text FROM economy_epochs WHERE start_at = $1",
      [candidate],
    );
    if (closed.length === 0) return candidate;
    candidate += ECONOMY_POLICY.rewardEpochMs;
  }
  return candidate;
}

function buildCirculationView(supply: JailCardSupplySnapshot): ExchangeJailCardCirculationView {
  return {
    activeCount: supply.activeCount,
    maxSupply: JAIL_CARD_MAX_SUPPLY,
    heldCount: supply.heldCount,
    listedCount: supply.listedCount,
    burnedCount: supply.burnedCount,
    availableToRelease: supply.availableToRelease,
    label: `${supply.activeCount} / ${JAIL_CARD_MAX_SUPPLY} in circulation`,
  };
}

function computeClearedFundsAtoms(available: string, eligibleWinnings: string): string {
  const avail = BigInt(available);
  const elig = BigInt(eligibleWinnings);
  const cleared = avail < elig ? avail : elig;
  return (cleared > 0n ? cleared : 0n).toString();
}

/**
 * Returns the blind market overview across all 4 tradable Boardwalk Exchange assets
 * (Guide Price, 24h % change, user remaining 5h epoch buy limit, and 10-cap Jail Card circulation).
 * Never exposes resting order-book depth or counterparty identities.
 */
export async function readBoardwalkExchangeOverview(
  sql: Database,
  userIdInput: string,
  now = Date.now(),
): Promise<BoardwalkExchangeOverview> {
  time(now);
  const userId = identifier(userIdInput, "userId");
  const epochId = await resolveActiveExchangeEpochReadOnly(sql, now);
  const epochEndsAt = epochId + ECONOMY_POLICY.rewardEpochMs;
  const cutoff24h = now - 86_400_000;

  const assetRows = await sql.query<{
    asset_key: ExchangeAssetKey;
    asset_family: "bank_right" | "jail_card";
    display_name: string;
    max_supply: number;
    max_per_user: number | null;
  }>(
    `SELECT asset_key, asset_family, display_name, max_supply, max_per_user
     FROM exchange_assets
     WHERE asset_key = ANY($1::text[])`,
    [[...EXCHANGE_ASSET_KEYS]],
  );
  const assetMeta = new Map(assetRows.map((row) => [row.asset_key, row]));

  const jailSupply = await getJailCardSupplySnapshot(sql);
  const jailCardCirculation = buildCirculationView(jailSupply);
  const userJailPos = await getUserJailCardPosition(sql, userId);

  const [acctRow] = await sql.query<{ available: string; eligible_winnings: string }>(
    `SELECT available::text, eligible_winnings::text
     FROM economy_accounts
     WHERE user_id = $1`,
    [userId],
  );
  const clearedFundsAtoms = acctRow
    ? computeClearedFundsAtoms(acctRow.available, acctRow.eligible_winnings)
    : "0";

  const boughtRows = await sql.query<{ asset_key: ExchangeAssetKey; bought_count: number }>(
    `SELECT asset_key, bought_count
     FROM exchange_epoch_buy_limits
     WHERE epoch_id = $1 AND user_id = $2`,
    [epochId, userId],
  );
  const boughtByAsset = new Map(boughtRows.map((r) => [r.asset_key, Number(r.bought_count)]));

  const openBuyRows = await sql.query<{ asset_key: ExchangeAssetKey; qty: number }>(
    `SELECT asset_key, COALESCE(SUM(quantity - filled_quantity), 0)::integer AS qty
     FROM exchange_orders
     WHERE user_id = $1
       AND side = 'buy'
       AND status IN ('open', 'partial')
     GROUP BY asset_key`,
    [userId],
  );
  const openBuyByAsset = new Map(openBuyRows.map((r) => [r.asset_key, Number(r.qty)]));

  let escrowOpenJailBidCount = 0;
  const [escrowBidReg] = await sql.query<{ exists: boolean }>(
    "SELECT to_regclass('exchange_escrowed_bids') IS NOT NULL AS exists",
  );
  if (escrowBidReg?.exists) {
    const escrowBidRows = await sql.query<{ asset_key: ExchangeAssetKey; qty: number }>(
      `SELECT asset_key, COUNT(*)::integer AS qty
         FROM exchange_escrowed_bids
        WHERE buyer_user_id = $1
          AND status = 'open'
        GROUP BY asset_key`,
      [userId],
    );
    for (const r of escrowBidRows) {
      if (r.asset_key === JAIL_CARD_ASSET_KEY) {
        escrowOpenJailBidCount += Number(r.qty);
      } else {
        openBuyByAsset.set(r.asset_key, (openBuyByAsset.get(r.asset_key) ?? 0) + Number(r.qty));
      }
    }
  }

  const bankRightBought = BANK_RIGHT_ASSET_KEYS.reduce(
    (sum, k) => sum + (boughtByAsset.get(k) ?? 0),
    0,
  );
  const bankRightOpenBuy = BANK_RIGHT_ASSET_KEYS.reduce(
    (sum, k) => sum + (openBuyByAsset.get(k) ?? 0),
    0,
  );

  const assets: BoardwalkExchangeAssetOverview[] = [];
  for (const assetKey of EXCHANGE_ASSET_KEYS) {
    const meta = assetMeta.get(assetKey);
    if (!meta) {
      throw new BoardwalkExchangeError(
        "EXCHANGE_INVALID_ASSET",
        `EXCHANGE_INVALID_ASSET: Missing asset catalog row for '${assetKey}'`,
      );
    }

    const guidePrice = await getAssetGuidePrice(sql, assetKey);
    const [lastTrade] = await sql.query<{ execution_price_atoms: string }>(
      `SELECT execution_price_atoms::text
       FROM exchange_trades
       WHERE asset_key = $1
       ORDER BY executed_at DESC, trade_id DESC
       LIMIT 1`,
      [assetKey],
    );
    const [volRow] = await sql.query<{ vol: number }>(
      `SELECT COUNT(*)::integer AS vol
       FROM exchange_trades
       WHERE asset_key = $1 AND executed_at > $2`,
      [assetKey, cutoff24h],
    );

    let [refRow] = await sql.query<{ execution_price_atoms: string }>(
      `SELECT execution_price_atoms::text
       FROM exchange_trades
       WHERE asset_key = $1 AND executed_at <= $2
       ORDER BY executed_at DESC, trade_id DESC
       LIMIT 1`,
      [assetKey, cutoff24h],
    );
    if (!refRow && guidePrice.source === "rolling_vwap_20") {
      [refRow] = await sql.query<{ execution_price_atoms: string }>(
        `SELECT execution_price_atoms::text
         FROM exchange_trades
         WHERE asset_key = $1 AND executed_at > $2
         ORDER BY executed_at ASC, trade_id ASC
         LIMIT 1`,
        [assetKey, cutoff24h],
      );
    }

    let change24hPercent = 0;
    const reference24hPriceAtoms = refRow?.execution_price_atoms ?? null;
    if (reference24hPriceAtoms && BigInt(reference24hPriceAtoms) > 0n) {
      const current = BigInt(guidePrice.guidePriceAtoms);
      const ref = BigInt(reference24hPriceAtoms);
      change24hPercent = Number(((current - ref) * 10_000n) / ref) / 100;
    }

    const isJailCard = assetKey === JAIL_CARD_ASSET_KEY;
    const { lowestBuyNowAtoms, topInstantBidAtoms } = await readAssetLowestAndTopBid(sql, assetKey);
    const epochBoughtCount = isJailCard
      ? (boughtByAsset.get(JAIL_CARD_ASSET_KEY) ?? 0)
      : bankRightBought;
    const openBuyCount = isJailCard ? userJailPos.openBuyQuantity + escrowOpenJailBidCount : bankRightOpenBuy;
    const remainingEpochBuyLimit = isJailCard
      ? userJailPos.canAcquireMore && escrowOpenJailBidCount === 0
        ? Math.max(0, EXCHANGE_EPOCH_BUY_LIMITS[JAIL_CARD_ASSET_KEY] - epochBoughtCount)
        : 0
      : Math.max(0, EXCHANGE_EPOCH_BUY_LIMITS.bank_right_family - bankRightBought - bankRightOpenBuy);

    assets.push({
      assetKey,
      assetFamily: meta.asset_family,
      displayName: meta.display_name,
      maxSupply: Number(meta.max_supply),
      maxPerUser: meta.max_per_user !== null ? Number(meta.max_per_user) : null,
      guidePriceAtoms: guidePrice.guidePriceAtoms,
      guidePriceSource: guidePrice.source,
      sampleTradeCount: guidePrice.sampleTradeCount,
      tradeTaxBps: guidePrice.tradeTaxBps,
      lastExecutionPriceAtoms: lastTrade?.execution_price_atoms ?? null,
      lowestBuyNowAtoms,
      topInstantBidAtoms,
      change24hPercent,
      reference24hPriceAtoms,
      volume24hUnits: Number(volRow?.vol ?? 0),
      epochBuyLimit: guidePrice.epochBuyLimit,
      epochBoughtCount,
      openBuyCount,
      remainingEpochBuyLimit,
      circulation: isJailCard ? jailCardCirculation : null,
    });
  }

  return {
    epochId,
    epochEndsAt,
    serverNow: now,
    clearedFundsAtoms,
    jailCardCirculation,
    assets,
  };
}

/**
 * Returns the authenticated user's Boardwalk Exchange portfolio: open/partial orders,
 * recent trades (strictly omitting counterparty order/user IDs), held Bank Rights,
 * Get Out of Jail Free custody status, and cleared vs. practice balances.
 */
export async function readUserExchangePortfolio(
  sql: Database,
  userIdInput: string,
  now = Date.now(),
): Promise<UserExchangePortfolio> {
  time(now);
  const userId = identifier(userIdInput, "userId");

  const openOrderRows = await sql.query<{
    order_id: string;
    asset_key: ExchangeAssetKey;
    side: ExchangeOrderSide;
    limit_price_atoms: string;
    quantity: number;
    filled_quantity: number;
    escrowed_atoms: string;
    status: ExchangeOrderSummary["status"];
    created_at: string;
  }>(
    `SELECT order_id, asset_key, side, limit_price_atoms::text, quantity, filled_quantity,
            escrowed_atoms::text, status, created_at::text
     FROM exchange_orders
     WHERE user_id = $1 AND status IN ('open', 'partial')
     ORDER BY created_at DESC, order_id DESC
     LIMIT 50`,
    [userId],
  );
  const openOrders: ExchangeOrderSummary[] = openOrderRows.map((o) => ({
    orderId: o.order_id,
    assetKey: o.asset_key,
    side: o.side,
    limitPriceAtoms: o.limit_price_atoms,
    quantity: o.quantity,
    filledQuantity: o.filled_quantity,
    remainingQuantity: o.quantity - o.filled_quantity,
    escrowedAtoms: o.escrowed_atoms,
    status: o.status,
    createdAt: Number(o.created_at),
  }));

  const tradeRows = await sql.query<{
    trade_id: string;
    buy_order_id: string;
    sell_order_id: string;
    buy_user_id: string;
    asset_key: ExchangeAssetKey;
    execution_price_atoms: string;
    tax_atoms: string;
    epoch_id: string;
    executed_at: string;
  }>(
    `SELECT t.trade_id, t.buy_order_id, t.sell_order_id, bo.user_id AS buy_user_id,
            t.asset_key, t.execution_price_atoms::text, t.tax_atoms::text,
            t.epoch_id::text, t.executed_at::text
     FROM exchange_trades t
     JOIN exchange_orders bo ON bo.order_id = t.buy_order_id
     JOIN exchange_orders so ON so.order_id = t.sell_order_id
     WHERE bo.user_id = $1 OR so.user_id = $1
     ORDER BY t.executed_at DESC, t.trade_id DESC
     LIMIT 50`,
    [userId],
  );
  const [receiptReg] = await sql.query<{ has_receipts: boolean; has_allowance: boolean }>(
    `SELECT
       to_regclass('onchain_economy_receipts') IS NOT NULL AS has_receipts,
       to_regclass('cleared_provenance_allowance') IS NOT NULL AS has_allowance`,
  );

  const exchangeReceipts = receiptReg?.has_receipts
    ? await sql.query<{
        amount_atoms: string;
        tx_signature: string;
        created_at: string;
      }>(
        `SELECT amount_atoms::text, tx_signature, created_at::text
           FROM onchain_economy_receipts
          WHERE user_id = $1
            AND action_type IN ('exchange_trade', 'exchange_instant_buy', 'exchange_bid_accept')
          ORDER BY created_at DESC
          LIMIT 50`,
        [userId],
      )
    : [];

  const receiptByExactKey = new Map<string, string>();
  const receiptByTimestamp = new Map<number, string>();
  for (const r of exchangeReceipts) {
    const ts = Number(r.created_at);
    receiptByExactKey.set(`${ts}:${r.amount_atoms}`, r.tx_signature);
    if (!receiptByTimestamp.has(ts)) receiptByTimestamp.set(ts, r.tx_signature);
  }

  const recentTrades: UserExchangeTradeSummary[] = tradeRows.map((t) => {
    const side: ExchangeOrderSide = t.buy_user_id === userId ? "buy" : "sell";
    const netProceedsAtoms =
      side === "sell"
        ? (BigInt(t.execution_price_atoms) - BigInt(t.tax_atoms)).toString()
        : t.execution_price_atoms;
    const executedAt = Number(t.executed_at);
    const txSignature =
      receiptByExactKey.get(`${executedAt}:${t.execution_price_atoms}`) ??
      receiptByTimestamp.get(executedAt) ??
      null;
    return {
      tradeId: t.trade_id,
      orderId: side === "buy" ? t.buy_order_id : t.sell_order_id,
      assetKey: t.asset_key,
      side,
      executionPriceAtoms: t.execution_price_atoms,
      taxAtoms: t.tax_atoms,
      netProceedsAtoms,
      epochId: Number(t.epoch_id),
      executedAt,
      txSignature,
    };
  });

  let provenanceAllowanceAtoms: string | undefined;
  if (receiptReg?.has_allowance) {
    const [allowRow] = await sql.query<{ usable: string | null }>(
      `SELECT SUM(
         GREATEST(0::numeric(78,0), total_cleared_in_atoms - total_spent_in_economy_atoms - total_exited_external_atoms)
       )::text AS usable
         FROM cleared_provenance_allowance
        WHERE user_id = $1`,
      [userId],
    );
    if (allowRow?.usable != null) {
      provenanceAllowanceAtoms = allowRow.usable;
    }
  }

  let hasActiveOverdraftCollateral = false;
  const [odReg] = await sql.query<{ has_overdrafts: boolean }>(
    "SELECT to_regclass('economy_overdrafts') IS NOT NULL AS has_overdrafts",
  );
  if (odReg?.has_overdrafts) {
    const [odRow] = await sql.query<{ id: string }>(
      "SELECT id FROM economy_overdrafts WHERE user_id = $1 AND status = 'reserved' LIMIT 1",
      [userId],
    );
    hasActiveOverdraftCollateral = Boolean(odRow);
  }

  const heldBankRights: UserHeldBankRightSummary[] = [];
  for (const assetKey of BANK_RIGHT_ASSET_KEYS) {
    const sellableCount = await getUserSellableBankRightCount(sql, userId, assetKey);
    const pledgedCount = await countPledgedMortgageRights(
      sql,
      userId,
      BANK_RIGHT_SHORT_CATEGORY[assetKey],
    );
    const listedCount = openOrders
      .filter((o) => o.assetKey === assetKey && o.side === "sell")
      .reduce((sum, o) => sum + o.remainingQuantity, 0);
    const blockedByCollateral = hasActiveOverdraftCollateral || (pledgedCount > 0 && sellableCount === 0);
    heldBankRights.push({
      assetKey,
      sellableCount,
      listedCount,
      totalHeldCount: sellableCount + listedCount + pledgedCount,
      hasActiveOverdraftCollateral: blockedByCollateral,
      canSell: sellableCount > 0 && !hasActiveOverdraftCollateral,
    });
  }

  const jailPos = await getUserJailCardPosition(sql, userId);
  const circulation = buildCirculationView(await getJailCardSupplySnapshot(sql));

  const [acctRow] = await sql.query<{
    available: string;
    eligible_winnings: string;
    reserved: string;
  }>(
    `SELECT available::text, eligible_winnings::text, reserved::text
     FROM economy_accounts
     WHERE user_id = $1`,
    [userId],
  );
  const availableAtoms = acctRow?.available ?? "0";
  const eligibleWinningsAtoms = acctRow?.eligible_winnings ?? "0";
  const reservedAtoms = acctRow?.reserved ?? "0";
  const clearedFundsAtoms = computeClearedFundsAtoms(availableAtoms, eligibleWinningsAtoms);

  let practiceGcBalance = "0";
  const [walletReg] = await sql.query<{ has_wallets: boolean }>(
    "SELECT to_regclass('wallets') IS NOT NULL AS has_wallets",
  );
  if (walletReg?.has_wallets) {
    const [wRow] = await sql.query<{ gc_balance: string }>(
      "SELECT gc_balance::text FROM wallets WHERE user_id = $1",
      [userId],
    );
    if (wRow) practiceGcBalance = wRow.gc_balance;
  }

  return {
    serverNow: now,
    openOrders,
    recentTrades,
    heldBankRights,
    jailCard: {
      holdsCard: jailPos.activeCard?.status === "held",
      hasListedCard: jailPos.activeCard?.status === "listed",
      hasAnyActiveCard: jailPos.activeCard !== null,
      activeCard: jailPos.activeCard,
      openBuyQuantity: jailPos.openBuyQuantity,
      canAcquireMore: jailPos.canAcquireMore,
      circulation,
    },
    balances: {
      clearedFundsAtoms,
      availableAtoms,
      eligibleWinningsAtoms,
      reservedAtoms,
      practiceGcBalance,
      ...(provenanceAllowanceAtoms !== undefined ? { provenanceAllowanceAtoms } : {}),
    },
  };
}

export interface DirectExchangeSplitBroadcastRequest {
  actionType: "exchange_instant_buy" | "exchange_bid_accept";
  idempotencyKey: string;
  buyerUserId: string;
  buyerWallet: EmbeddedWalletRecord;
  sellerUserId: string;
  sellerEmbeddedPubkey: string;
  epochTreasuryPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  executionPriceAtoms: bigint;
  sellerNetAtoms: bigint;
  epochTaxAtoms: bigint;
  assetKey: ExchangeAssetKey;
  quantity: number;
  sessionToken?: string;
}

export interface DirectExchangeSettlementAdapter {
  enabled: boolean;
  network: SolanaNetwork | null;
  epochTreasuryPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  readLiveSplBalance(embeddedPubkey: string, mint: string): Promise<bigint>;
  broadcastAndConfirmDirectSplit(
    request: DirectExchangeSplitBroadcastRequest,
  ): Promise<{ txSignature: string; slot: number }>;
}

export interface DirectExchangeFillSummary {
  tradeId: string;
  executionPriceAtoms: string;
  sellerNetAtoms: string;
  taxAtoms: string;
  txSignature: string;
  slot: number;
  executedAt: number;
  transferredAssetId: string | null;
}

export interface PlaceDirectExchangeOrderResult {
  order: ExchangeOrderSummary;
  fills: DirectExchangeFillSummary[];
  totalTaxRoutedAtoms: string;
  epochId: number;
  guidePrice: ExchangeGuidePrice;
  custodialDeltaAtoms: "0";
}

/**
 * Assemble the atomic 98% Seller / 2% 5-Hour Epoch Treasury SPL `TransferChecked` split transaction
 * (plus Memo v2 tagging `action_type` and `idempotency_key`, gas-sponsored by the protocol relayer).
 */
export function buildDirectExchangeSplitTransaction(params: {
  actionType: "exchange_instant_buy" | "exchange_bid_accept";
  idempotencyKey: string;
  buyerEmbeddedPubkey: string;
  sellerEmbeddedPubkey: string;
  epochTreasuryPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  executionTotalAtoms: bigint | string;
  tradeTaxBps?: number;
  assetKey: ExchangeAssetKey;
  quantity: number;
  recentBlockhash: string;
  protocolRelayerPubkey?: string;
  relayerKeypair?: Keypair | null;
}): SponsoredSplTransferResult {
  const taxBps = params.tradeTaxBps ?? EXCHANGE_TRADE_TAX_BPS;
  if (!Number.isInteger(taxBps) || taxBps < 0 || taxBps > 10_000) {
    throw new BoardwalkExchangeError("EXCHANGE_INVALID_ASSET", "Invalid exchange trade tax bps");
  }
  const sellerBps = 10_000 - taxBps;
  const total = typeof params.executionTotalAtoms === "bigint" ? params.executionTotalAtoms : BigInt(params.executionTotalAtoms);

  const splits =
    params.sellerEmbeddedPubkey === params.epochTreasuryPubkey
      ? [{ recipientOwner: params.epochTreasuryPubkey, amountAtoms: total, label: "epoch_treasury_100pct" }]
      : taxBps === 0
        ? [{ recipientOwner: params.sellerEmbeddedPubkey, amountAtoms: total, label: "seller_net_100pct" }]
        : computeBpsSplits(total, [
            { recipientOwner: params.sellerEmbeddedPubkey, bps: sellerBps, label: "seller_net_98pct" },
            { recipientOwner: params.epochTreasuryPubkey, bps: taxBps, label: "epoch_treasury_2pct" },
          ]);

  return buildAndSponsorSplTransfer({
    actionType: params.actionType,
    idempotencyKey: params.idempotencyKey,
    sourceOwner: params.buyerEmbeddedPubkey,
    mint: params.mint,
    decimals: params.decimals,
    tokenProgram: params.tokenProgram,
    splits,
    expectedTotalAtoms: total,
    recentBlockhash: params.recentBlockhash,
    sponsorGas: true,
    protocolRelayerPubkey: params.protocolRelayerPubkey,
    relayerKeypair: params.relayerKeypair,
    memoExtra: { asset: params.assetKey, qty: params.quantity },
  });
}

async function assertJailCardNotMortgaged(sql: Database, cardId: string): Promise<void> {
  const [credReg] = await sql.query<{ exists: boolean }>(
    "SELECT to_regclass('model_b_mortgages') IS NOT NULL AS exists",
  );
  if (!credReg?.exists) return;
  const [pledged] = await sql.query<{ mortgage_id: string }>(
    `SELECT mortgage_id::text
       FROM model_b_mortgages
      WHERE collateral_asset_id = $1
        AND status IN ('active', 'foreclosure_listed')
      LIMIT 1
      FOR SHARE`,
    [cardId],
  );
  if (pledged) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_COLLATERAL_LOCKED",
      `EXCHANGE_COLLATERAL_LOCKED: Get Out of Jail Free card '${cardId}' is frozen as Model B mortgage collateral`,
    );
  }
}

async function assertNoBuyProbation(_sql: Database, _userId: string): Promise<void> {
  // Model A / bankruptcy probation removed; Model B uses overcollateralized asset foreclosure only.
}

async function assertEpochBuyLimitAvailable(
  sql: Database,
  epochId: number,
  buyerUserId: string,
  assetKey: ExchangeAssetKey,
  qty: number,
): Promise<void> {
  const [bidReg] = await sql.query<{ exists: boolean }>(
    "SELECT to_regclass('exchange_escrowed_bids') IS NOT NULL AS exists",
  );
  if (assetKey === JAIL_CARD_ASSET_KEY) {
    const [lim] = await sql.query<{ bought_count: number }>(
      `SELECT COALESCE((
         SELECT bought_count FROM exchange_epoch_buy_limits
         WHERE epoch_id = $1 AND user_id = $2 AND asset_key = $3
       ), 0) AS bought_count`,
      [epochId, buyerUserId, JAIL_CARD_ASSET_KEY],
    );
    const openEscrowJailBids = bidReg?.exists
      ? Number(
          (
            await sql.query<{ cnt: number }>(
              `SELECT COUNT(*)::integer AS cnt
                 FROM exchange_escrowed_bids
                WHERE buyer_user_id = $1 AND asset_key = $2 AND status = 'open'`,
              [buyerUserId, JAIL_CARD_ASSET_KEY],
            )
          )[0]?.cnt ?? 0,
        )
      : 0;
    if (Number(lim?.bought_count ?? 0) + openEscrowJailBids + qty > EXCHANGE_EPOCH_BUY_LIMITS[JAIL_CARD_ASSET_KEY]) {
      throw new BoardwalkExchangeError(
        "EXCHANGE_EPOCH_BUY_LIMIT",
        `EXCHANGE_EPOCH_BUY_LIMIT: Max ${EXCHANGE_EPOCH_BUY_LIMITS[JAIL_CARD_ASSET_KEY]} Get Out of Jail Free buy per 5-hour epoch reached`,
      );
    }
    return;
  }

  const [lim] = await sql.query<{ bought_count: number }>(
    `SELECT COALESCE(SUM(bought_count), 0)::integer AS bought_count
     FROM exchange_epoch_buy_limits
     WHERE epoch_id = $1 AND user_id = $2 AND asset_key = ANY($3::text[])`,
    [epochId, buyerUserId, [...BANK_RIGHT_ASSET_KEYS]],
  );
  const [openBuy] = await sql.query<{ qty: number }>(
    `SELECT COALESCE(SUM(quantity - filled_quantity), 0)::integer AS qty
     FROM exchange_orders
     WHERE user_id = $1
       AND asset_key = ANY($2::text[])
       AND side = 'buy'
       AND status IN ('open', 'partial')`,
    [buyerUserId, [...BANK_RIGHT_ASSET_KEYS]],
  );
  const openEscrowBankBids = bidReg?.exists
    ? Number(
        (
          await sql.query<{ cnt: number }>(
            `SELECT COUNT(*)::integer AS cnt
               FROM exchange_escrowed_bids
              WHERE buyer_user_id = $1 AND asset_key = ANY($2::text[]) AND status = 'open'`,
            [buyerUserId, [...BANK_RIGHT_ASSET_KEYS]],
          )
        )[0]?.cnt ?? 0,
      )
    : 0;
  const projected = Number(lim?.bought_count ?? 0) + Number(openBuy?.qty ?? 0) + openEscrowBankBids + qty;
  if (projected > EXCHANGE_EPOCH_BUY_LIMITS.bank_right_family) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_EPOCH_BUY_LIMIT",
      `EXCHANGE_EPOCH_BUY_LIMIT: Max ${EXCHANGE_EPOCH_BUY_LIMITS.bank_right_family} Bank Rights buys/open orders per 5-hour epoch reached`,
    );
  }
}

/**
 * Places a blind Boardwalk Exchange order settling matched fills directly on Solana between
 * buyer and seller embedded wallets (98% to seller embedded wallet / 2% to 5-Hour Epoch Treasury)
 * with zero custodial holding and zero Solana RPC inside PostgreSQL transactions.
 */
export async function placeDirectNonCustodialExchangeOrder(
  sql: Database,
  adapter: DirectExchangeSettlementAdapter,
  input: {
    userId: string;
    assetKey: ExchangeAssetKey;
    side: ExchangeOrderSide;
    limitPriceAtoms: string | bigint;
    quantity: number;
    sessionToken?: string;
    escrowTxSignature?: string;
  },
  now: number,
): Promise<PlaceDirectExchangeOrderResult> {
  time(now);
  if (!adapter.enabled || !isSolanaAddress(adapter.mint) || !isSolanaAddress(adapter.epochTreasuryPubkey)) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_DIRECT_SETTLEMENT_DISABLED",
      "Direct on-chain Boardwalk Exchange settlement is not configured",
    );
  }
  const userId = identifier(input.userId, "userId");
  const assetKey = assertValidAssetKey(input.assetKey);
  if (input.side !== "buy" && input.side !== "sell") {
    throw new Error("Invalid exchange order side");
  }
  if (!Number.isSafeInteger(input.quantity) || input.quantity < 1) {
    throw new Error("Exchange order quantity must be a positive integer");
  }
  const limitPrice = positive(
    typeof input.limitPriceAtoms === "bigint" ? input.limitPriceAtoms.toString() : input.limitPriceAtoms,
  );

  // Step A (Off-transaction): pre-flight buyer's live embedded SPL balance + provenance gate BEFORE matching.
  let buyerWalletPreflight: EmbeddedWalletRecord | null = null;
  if (input.side === "buy") {
    buyerWalletPreflight = await resolvePlayerEmbeddedWallet(sql, userId);
    await assertClearedEconomyEligibility(sql, userId, adapter.mint, limitPrice * BigInt(input.quantity), {
      readLiveSplBalance: adapter.readLiveSplBalance,
    });
  } else {
    if (assetKey === JAIL_CARD_ASSET_KEY && input.quantity !== 1) {
      throw new BoardwalkExchangeError(
        "EXCHANGE_INSUFFICIENT_INVENTORY",
        "EXCHANGE_INSUFFICIENT_INVENTORY: Players may only list 1 Get Out of Jail Free card at a time",
      );
    }
    if (userId !== CENTRAL_BANK_EXCHANGE_USER_ID) {
      await resolvePlayerEmbeddedWallet(sql, userId);
    }
  }

  const incomingOrderId = randomUUID();

  // Step B (Short DB TX 1): match discovery, Guide Price, limits, and counterparty embedded pubkeys (0 RPC).
  type PlannedFill = {
    restingOrderId: string;
    buyerUserId: string;
    buyerWallet: EmbeddedWalletRecord;
    sellerUserId: string;
    sellerEmbeddedPubkey: string;
    fillQty: number;
    execPriceAtoms: bigint;
    totalAtoms: bigint;
    taxPerUnitAtoms: bigint;
    taxTotalAtoms: bigint;
    sellerNetPerUnitAtoms: bigint;
    sellerNetTotalAtoms: bigint;
    idempotencyKey: string;
  };

  const plan = await adapter.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-book:' || $1)::bigint)", [assetKey]);
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-user:' || $1)::bigint)", [userId]);

    const guidePrice = await getAssetGuidePrice(tx, assetKey);
    const restingCandidates =
      input.side === "buy"
        ? await tx.query<{ order_id: string; user_id: string; limit_price_atoms: string; quantity: number; filled_quantity: number }>(
            `SELECT order_id::text, user_id, limit_price_atoms::text, quantity, filled_quantity
               FROM exchange_orders
              WHERE asset_key = $1
                AND side = 'sell'
                AND status IN ('open', 'partial')
                AND limit_price_atoms <= $2::numeric
                AND user_id <> $3
              ORDER BY limit_price_atoms ASC, created_at ASC, order_id ASC`,
            [assetKey, limitPrice.toString(), userId],
          )
        : await tx.query<{ order_id: string; user_id: string; limit_price_atoms: string; quantity: number; filled_quantity: number }>(
            `SELECT order_id::text, user_id, limit_price_atoms::text, quantity, filled_quantity
               FROM exchange_orders
              WHERE asset_key = $1
                AND side = 'buy'
                AND status IN ('open', 'partial')
                AND limit_price_atoms >= $2::numeric
                AND user_id <> $3
              ORDER BY limit_price_atoms DESC, created_at ASC, order_id ASC`,
            [assetKey, limitPrice.toString(), userId],
          );

    const participants = [userId, ...restingCandidates.map((c) => c.user_id)];
    await lockWalletsOrdered(tx, participants);

    if (input.side === "buy") {
      await assertNoBuyProbation(tx, userId);
      if (assetKey === JAIL_CARD_ASSET_KEY) {
        await assertUserCanAcquireJailCard(tx, userId, input.quantity);
      }
    } else if (assetKey === JAIL_CARD_ASSET_KEY && userId !== CENTRAL_BANK_EXCHANGE_USER_ID) {
      const [held] = await tx.query<{ card_id: string }>(
        `SELECT card_id
           FROM jail_card_circulation
          WHERE owner_user_id = $1 AND status = 'held'
          ORDER BY acquired_at ASC, card_id ASC
          LIMIT 1
          FOR UPDATE`,
        [userId],
      );
      if (!held) {
        throw new BoardwalkExchangeError(
          "EXCHANGE_INSUFFICIENT_INVENTORY",
          "EXCHANGE_INSUFFICIENT_INVENTORY: No held Get Out of Jail Free card available to list",
        );
      }
      await assertJailCardNotMortgaged(tx, held.card_id);
    } else if (isBankRightAssetKey(assetKey)) {
      await assertNoActiveOverdraftCollateral(tx, userId, assetKey, input.quantity);
      const sellable = await getUserSellableBankRightCount(tx, userId, assetKey);
      if (sellable < input.quantity) {
        throw new BoardwalkExchangeError(
          "EXCHANGE_INSUFFICIENT_INVENTORY",
          `EXCHANGE_INSUFFICIENT_INVENTORY: Only ${sellable} unlocked ${assetKey} right(s) available to list`,
        );
      }
    }

    const epochId = await resolveOpenExchangeEpoch(tx, now);
    if (input.side === "buy") {
      await assertEpochBuyLimitAvailable(tx, epochId, userId, assetKey, input.quantity);
    }

    // If no resting match, place resting open order directly with zero custodial holding and return.
    if (restingCandidates.length === 0) {
      if (input.side === "sell" && assetKey === JAIL_CARD_ASSET_KEY && userId !== CENTRAL_BANK_EXCHANGE_USER_ID) {
        await tx.query(
          `UPDATE jail_card_circulation
              SET status = 'listed'
            WHERE card_id = (
              SELECT card_id FROM jail_card_circulation
               WHERE owner_user_id = $1 AND status = 'held'
               ORDER BY acquired_at ASC, card_id ASC
               LIMIT 1
            )`,
          [userId],
        );
      }
      await tx.query(
        `INSERT INTO exchange_orders(
           order_id, user_id, asset_key, side, limit_price_atoms,
           quantity, filled_quantity, escrowed_atoms, status, created_at
         ) VALUES ($1, $2, $3, $4, $5::numeric, $6, 0, 0, 'open', $7)`,
        [incomingOrderId, userId, assetKey, input.side, limitPrice.toString(), input.quantity, now],
      );

      if (input.side === "buy" && input.escrowTxSignature && buyerWalletPreflight) {
        const [hasEscrowBids] = await tx.query<{ exists: boolean }>(
          "SELECT to_regclass('exchange_escrowed_bids') IS NOT NULL AS exists",
        );
        if (hasEscrowBids?.exists) {
          await tx.query(
            `INSERT INTO exchange_escrowed_bids (
               buyer_user_id, buyer_embedded_pubkey, asset_key, bid_price_atoms, escrow_tx_signature, status, created_at
             )
             VALUES ($1, $2, $3, $4::numeric, $5, 'open', $6)
             ON CONFLICT (escrow_tx_signature) DO NOTHING`,
            [userId, buyerWalletPreflight.address, assetKey, limitPrice.toString(), input.escrowTxSignature, now],
          );
        }
      }

      return {
        resting: true as const,
        guidePrice,
        epochId,
        plannedFills: [] as PlannedFill[],
      };
    }

    const plannedFills: PlannedFill[] = [];
    let incomingFilled = 0;
    for (let idx = 0; idx < restingCandidates.length; idx++) {
      const counter = restingCandidates[idx]!;
      const remainingIncoming = input.quantity - incomingFilled;
      if (remainingIncoming <= 0) break;
      const counterRemaining = counter.quantity - counter.filled_quantity;
      if (counterRemaining <= 0) continue;

      const fillQty = Math.min(remainingIncoming, counterRemaining);
      const execPrice = BigInt(counter.limit_price_atoms);
      const taxPerUnit = (execPrice * BigInt(guidePrice.tradeTaxBps)) / 10_000n;
      const sellerNetPerUnit = execPrice - taxPerUnit;
      const totalAtoms = execPrice * BigInt(fillQty);
      const taxTotalAtoms = taxPerUnit * BigInt(fillQty);
      const sellerNetTotalAtoms = sellerNetPerUnit * BigInt(fillQty);

      const buyerId = input.side === "buy" ? userId : counter.user_id;
      const sellerId = input.side === "sell" ? userId : counter.user_id;

      const buyerWallet =
        input.side === "buy" && buyerWalletPreflight
          ? buyerWalletPreflight
          : await resolvePlayerEmbeddedWallet(tx, buyerId);
      const sellerEmbeddedPubkey =
        sellerId === CENTRAL_BANK_EXCHANGE_USER_ID
          ? adapter.epochTreasuryPubkey
          : (await resolvePlayerEmbeddedWallet(tx, sellerId)).address;

      plannedFills.push({
        restingOrderId: counter.order_id,
        buyerUserId: buyerId,
        buyerWallet,
        sellerUserId: sellerId,
        sellerEmbeddedPubkey,
        fillQty,
        execPriceAtoms: execPrice,
        totalAtoms,
        taxPerUnitAtoms: taxPerUnit,
        taxTotalAtoms,
        sellerNetPerUnitAtoms: sellerNetPerUnit,
        sellerNetTotalAtoms,
        idempotencyKey: `exchange:${incomingOrderId}:${counter.order_id}:${idx}`,
      });
      incomingFilled += fillQty;
    }

    return {
      resting: false as const,
      guidePrice,
      epochId,
      plannedFills,
    };
  });

  if (plan.resting || plan.plannedFills.length === 0) {
    return {
      order: {
        orderId: incomingOrderId,
        assetKey,
        side: input.side,
        limitPriceAtoms: limitPrice.toString(),
        quantity: input.quantity,
        filledQuantity: 0,
        remainingQuantity: input.quantity,
        escrowedAtoms: "0",
        status: "open",
        createdAt: now,
      },
      fills: [],
      totalTaxRoutedAtoms: "0",
      epochId: plan.epochId,
      guidePrice: plan.guidePrice,
      custodialDeltaAtoms: "0",
    };
  }

  // Step C (Off-transaction): Verify buyer cleared eligibility (when seller initiated) and execute direct 98/2 Solana splits.
  const confirmedFills: Array<
    PlannedFill & { txSignature: string; slot: number; actionType: "exchange_instant_buy" | "exchange_bid_accept" }
  > = [];

  if (input.side === "sell") {
    for (const fill of plan.plannedFills) {
      await assertClearedEconomyEligibility(sql, fill.buyerUserId, adapter.mint, fill.totalAtoms, {
        readLiveSplBalance: adapter.readLiveSplBalance,
      });
    }
  }

  for (const fill of plan.plannedFills) {
    const actionType = input.side === "buy" ? "exchange_instant_buy" : "exchange_bid_accept";
    const broadcastRes = await adapter.broadcastAndConfirmDirectSplit({
      actionType,
      idempotencyKey: fill.idempotencyKey,
      buyerUserId: fill.buyerUserId,
      buyerWallet: fill.buyerWallet,
      sellerUserId: fill.sellerUserId,
      sellerEmbeddedPubkey: fill.sellerEmbeddedPubkey,
      epochTreasuryPubkey: adapter.epochTreasuryPubkey,
      mint: adapter.mint,
      decimals: adapter.decimals,
      tokenProgram: adapter.tokenProgram,
      executionPriceAtoms: fill.totalAtoms,
      sellerNetAtoms: fill.sellerNetTotalAtoms,
      epochTaxAtoms: fill.taxTotalAtoms,
      assetKey,
      quantity: fill.fillQty,
      sessionToken: input.sessionToken,
    });
    if (!isWagerSignature(broadcastRes.txSignature) || !Number.isSafeInteger(broadcastRes.slot) || broadcastRes.slot < 1) {
      throw new BoardwalkExchangeError(
        "EXCHANGE_DIRECT_SETTLEMENT_CONFLICT",
        "Direct on-chain exchange trade confirmation returned invalid Solana signature or slot",
      );
    }
    confirmedFills.push({
      ...fill,
      actionType,
      txSignature: broadcastRes.txSignature,
      slot: broadcastRes.slot,
    });
  }

  // Step D (Short DB TX 2): After on-chain confirmation, transfer assets, record receipts, and update provenance for buyer & seller.
  return adapter.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-book:' || $1)::bigint)", [assetKey]);
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-user:' || $1)::bigint)", [userId]);

    const participantIds = [
      userId,
      ...confirmedFills.map((f) => f.buyerUserId),
      ...confirmedFills.map((f) => f.sellerUserId),
    ];
    await lockWalletsOrdered(tx, participantIds);

    if (assetKey === JAIL_CARD_ASSET_KEY) {
      const sellerIds = [...new Set(confirmedFills.map((f) => f.sellerUserId))].sort((a, b) => a.localeCompare(b));
      await tx.query(
        `SELECT card_id FROM jail_card_circulation WHERE owner_user_id = ANY($1::text[]) ORDER BY card_id FOR UPDATE`,
        [sellerIds],
      );
    } else if (isBankRightAssetKey(assetKey)) {
      const sellerIds = [...new Set(confirmedFills.map((f) => f.sellerUserId))].sort((a, b) => a.localeCompare(b));
      await tx.query(
        `SELECT e.epoch_start, e.card_id
           FROM economy_reward_entitlements e
          WHERE e.user_id = ANY($1::text[])
            AND e.category = $2
            AND NOT EXISTS (SELECT 1 FROM economy_epochs ep WHERE ep.start_at = e.epoch_start)
          ORDER BY e.epoch_start ASC, e.card_id ASC
          FOR UPDATE`,
        [sellerIds, BANK_RIGHT_SHORT_CATEGORY[assetKey]],
      );
    }

    const restingIds = confirmedFills.map((f) => f.restingOrderId);
    const lockedResting = await tx.query<{ order_id: string; quantity: number; filled_quantity: number; status: string }>(
      `SELECT order_id::text, quantity, filled_quantity, status
         FROM exchange_orders
        WHERE order_id = ANY($1::uuid[])
        ORDER BY order_id
        FOR UPDATE`,
      [restingIds],
    );
    const restingById = new Map(lockedResting.map((r) => [r.order_id, r]));
    const epochId = await resolveOpenExchangeEpoch(tx, now);

    const totalFilled = confirmedFills.reduce((sum, f) => sum + f.fillQty, 0);
    const finalStatus: ExchangeOrderSummary["status"] =
      totalFilled >= input.quantity ? "filled" : totalFilled > 0 ? "partial" : "open";

    await tx.query(
      `INSERT INTO exchange_orders(
         order_id, user_id, asset_key, side, limit_price_atoms,
         quantity, filled_quantity, escrowed_atoms, status, created_at
       ) VALUES ($1, $2, $3, $4, $5::numeric, $6, $7, 0, $8, $9)`,
      [incomingOrderId, userId, assetKey, input.side, limitPrice.toString(), input.quantity, totalFilled, finalStatus, now],
    );

    const fillSummaries: DirectExchangeFillSummary[] = [];
    let totalTaxRoutedAtoms = 0n;

    for (const fill of confirmedFills) {
      const counterRow = restingById.get(fill.restingOrderId);
      if (!counterRow || !["open", "partial"].includes(counterRow.status) || counterRow.quantity - counterRow.filled_quantity < fill.fillQty) {
        throw new BoardwalkExchangeError(
          "EXCHANGE_DIRECT_SETTLEMENT_CONFLICT",
          "Resting order state changed prior to direct confirmation commit",
        );
      }

      const buyOrderId = input.side === "buy" ? incomingOrderId : fill.restingOrderId;
      const sellOrderId = input.side === "sell" ? incomingOrderId : fill.restingOrderId;

      for (let u = 0; u < fill.fillQty; u++) {
        const tradeId = randomUUID();
        await tx.query(
          `INSERT INTO exchange_trades(
             trade_id, buy_order_id, sell_order_id, asset_key,
             execution_price_atoms, tax_atoms, epoch_id, executed_at
           ) VALUES ($1, $2, $3, $4, $5::numeric, $6::numeric, $7, $8)`,
          [
            tradeId,
            buyOrderId,
            sellOrderId,
            assetKey,
            fill.execPriceAtoms.toString(),
            fill.taxPerUnitAtoms.toString(),
            epochId,
            now,
          ],
        );

        let transferredAssetId: string | null = null;
        if (assetKey === JAIL_CARD_ASSET_KEY) {
          const allowedStatuses = input.side === "buy" ? ["listed"] : ["held", "listed"];
          const [card] = await tx.query<{ card_id: string }>(
            `SELECT card_id
               FROM jail_card_circulation
              WHERE owner_user_id = $1 AND status = ANY($2::text[])
              ORDER BY acquired_at ASC, card_id ASC
              LIMIT 1`,
            [fill.sellerUserId, allowedStatuses],
          );
          if (!card) {
            throw new BoardwalkExchangeError(
              "EXCHANGE_INSUFFICIENT_INVENTORY",
              "EXCHANGE_INSUFFICIENT_INVENTORY: Seller Get Out of Jail Free card missing during settlement",
            );
          }
          await tx.query(
            `UPDATE jail_card_circulation SET owner_user_id = $2, status = 'held' WHERE card_id = $1`,
            [card.card_id, fill.buyerUserId],
          );
          transferredAssetId = card.card_id;
        } else if (isBankRightAssetKey(assetKey)) {
          transferredAssetId = await transferBankRightEntitlementOnSettlement(
            tx,
            assetKey,
            fill.sellerUserId,
            fill.buyerUserId,
          );
        }

        fillSummaries.push({
          tradeId,
          executionPriceAtoms: fill.execPriceAtoms.toString(),
          sellerNetAtoms: fill.sellerNetPerUnitAtoms.toString(),
          taxAtoms: fill.taxPerUnitAtoms.toString(),
          txSignature: fill.txSignature,
          slot: fill.slot,
          executedAt: now,
          transferredAssetId,
        });
      }

      await incrementEpochBuyLimit(tx, epochId, fill.buyerUserId, assetKey, fill.fillQty);

      const nextCounterFilled = counterRow.filled_quantity + fill.fillQty;
      counterRow.filled_quantity = nextCounterFilled;
      counterRow.status = nextCounterFilled >= counterRow.quantity ? "filled" : "partial";
      await tx.query(
        "UPDATE exchange_orders SET filled_quantity = $2, status = $3 WHERE order_id = $1",
        [fill.restingOrderId, nextCounterFilled, counterRow.status],
      );

      await consumeProvenanceAllowance(tx, fill.buyerUserId, adapter.mint, fill.totalAtoms, fill.txSignature, {
        slot: fill.slot,
        actionType: fill.actionType,
        now,
      });

      if (fill.sellerUserId !== CENTRAL_BANK_EXCHANGE_USER_ID && fill.sellerNetTotalAtoms > 0n) {
        await creditClearedInflow(tx, {
          userId: fill.sellerUserId,
          embeddedPubkey: fill.sellerEmbeddedPubkey,
          mint: adapter.mint,
          amountAtoms: fill.sellerNetTotalAtoms,
          now,
        });
      }

      totalTaxRoutedAtoms += fill.taxTotalAtoms;
    }

    return {
      order: {
        orderId: incomingOrderId,
        assetKey,
        side: input.side,
        limitPriceAtoms: limitPrice.toString(),
        quantity: input.quantity,
        filledQuantity: totalFilled,
        remainingQuantity: input.quantity - totalFilled,
        escrowedAtoms: "0",
        status: finalStatus,
        createdAt: now,
      },
      fills: fillSummaries,
      totalTaxRoutedAtoms: totalTaxRoutedAtoms.toString(),
      epochId,
      guidePrice: plan.guidePrice,
      custodialDeltaAtoms: "0" as const,
    };
  });
}

/**
 * Returns strictly OSRS Grand Exchange tabletop metrics for one of the 4 Boardwalk assets:
 * Guide Price (20-trade rolling average), Lowest Buy Now listing, and Top Instant Bid.
 * Never exposes raw order-book depth or counterparty identities.
 */
export async function readExchangeTabletopMetrics(
  sql: Database,
  assetKeyInput: string,
): Promise<ExchangeTabletopMetrics> {
  const assetKey = assertValidAssetKey(assetKeyInput);
  const guidePrice = await getAssetGuidePrice(sql, assetKey);
  const { lowestBuyNowAtoms, topInstantBidAtoms } = await readAssetLowestAndTopBid(sql, assetKey);
  return {
    assetKey,
    guidePrice,
    lowestBuyNowAtoms,
    topInstantBidAtoms,
  };
}

/**
 * Lists a seller's Bank Right or `'held'` 10-cap Get Out of Jail Free card (`status = 'listed'`)
 * at a fixed Buy Now price with zero custodial token holding.
 */
export async function listAssetForInstantBuy(
  sql: Database,
  adapter: DirectExchangeSettlementAdapter,
  input: {
    userId: string;
    assetKey: ExchangeAssetKey;
    priceAtoms: string | bigint;
    quantity?: number;
  },
  now: number,
): Promise<PlaceDirectExchangeOrderResult> {
  time(now);
  if (!adapter.enabled || !isSolanaAddress(adapter.mint) || !isSolanaAddress(adapter.epochTreasuryPubkey)) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_DIRECT_SETTLEMENT_DISABLED",
      "Direct on-chain Boardwalk Exchange settlement is not configured",
    );
  }
  const userId = identifier(input.userId, "userId");
  const assetKey = assertValidAssetKey(input.assetKey);
  const quantity = input.quantity ?? 1;
  if (!Number.isSafeInteger(quantity) || quantity < 1) {
    throw new Error("Exchange listing quantity must be a positive integer");
  }
  if (assetKey === JAIL_CARD_ASSET_KEY && quantity !== 1) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_INSUFFICIENT_INVENTORY",
      "EXCHANGE_INSUFFICIENT_INVENTORY: Players may only list 1 Get Out of Jail Free card at a time",
    );
  }
  const listPrice = positive(
    typeof input.priceAtoms === "bigint" ? input.priceAtoms.toString() : input.priceAtoms,
  );
  if (userId !== CENTRAL_BANK_EXCHANGE_USER_ID) {
    await resolvePlayerEmbeddedWallet(sql, userId);
  }

  const orderId = randomUUID();
  return adapter.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-book:' || $1)::bigint)", [assetKey]);
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-user:' || $1)::bigint)", [userId]);
    await lockWalletsOrdered(tx, [userId]);

    if (assetKey === JAIL_CARD_ASSET_KEY && userId !== CENTRAL_BANK_EXCHANGE_USER_ID) {
      const [held] = await tx.query<{ card_id: string }>(
        `SELECT card_id
           FROM jail_card_circulation
          WHERE owner_user_id = $1 AND status = 'held'
          ORDER BY acquired_at ASC, card_id ASC
          LIMIT 1
          FOR UPDATE`,
        [userId],
      );
      if (!held) {
        throw new BoardwalkExchangeError(
          "EXCHANGE_INSUFFICIENT_INVENTORY",
          "EXCHANGE_INSUFFICIENT_INVENTORY: No held Get Out of Jail Free card available to list",
        );
      }
      await assertJailCardNotMortgaged(tx, held.card_id);
      await tx.query("UPDATE jail_card_circulation SET status = 'listed' WHERE card_id = $1", [held.card_id]);
    } else if (isBankRightAssetKey(assetKey)) {
      await assertNoActiveOverdraftCollateral(tx, userId, assetKey, quantity);
      const sellable = await getUserSellableBankRightCount(tx, userId, assetKey);
      if (sellable < quantity) {
        throw new BoardwalkExchangeError(
          "EXCHANGE_INSUFFICIENT_INVENTORY",
          `EXCHANGE_INSUFFICIENT_INVENTORY: Only ${sellable} unlocked ${assetKey} right(s) available to list`,
        );
      }
    }

    const guidePrice = await getAssetGuidePrice(tx, assetKey);
    const epochId = await resolveOpenExchangeEpoch(tx, now);
    await tx.query(
      `INSERT INTO exchange_orders (
         order_id, user_id, asset_key, side, limit_price_atoms,
         quantity, filled_quantity, escrowed_atoms, status, created_at
       ) VALUES ($1, $2, $3, 'sell', $4::numeric, $5, 0, 0, 'open', $6)`,
      [orderId, userId, assetKey, listPrice.toString(), quantity, now],
    );

    return {
      order: {
        orderId,
        assetKey,
        side: "sell",
        limitPriceAtoms: listPrice.toString(),
        quantity,
        filledQuantity: 0,
        remainingQuantity: quantity,
        escrowedAtoms: "0",
        status: "open",
        createdAt: now,
      },
      fills: [],
      totalTaxRoutedAtoms: "0",
      epochId,
      guidePrice,
      custodialDeltaAtoms: "0" as const,
    };
  });
}

/**
 * Instant Buy Now: verifies `assertClearedEconomyEligibility()` and 5h epoch buy limits,
 * then fills the lowest fixed-price sell listing in a single gas-sponsored atomic 98% seller /
 * 2% 5-Hour Epoch Treasury SPL `TransferChecked` transaction.
 */
export async function executeInstantBuyNow(
  sql: Database,
  adapter: DirectExchangeSettlementAdapter,
  input: {
    userId: string;
    assetKey: ExchangeAssetKey;
    maxPriceAtoms?: string | bigint;
    quantity?: number;
    sessionToken?: string;
  },
  now: number,
): Promise<PlaceDirectExchangeOrderResult> {
  time(now);
  if (!adapter.enabled || !isSolanaAddress(adapter.mint) || !isSolanaAddress(adapter.epochTreasuryPubkey)) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_DIRECT_SETTLEMENT_DISABLED",
      "Direct on-chain Boardwalk Exchange settlement is not configured",
    );
  }
  const userId = identifier(input.userId, "userId");
  const assetKey = assertValidAssetKey(input.assetKey);
  const quantity = input.quantity ?? 1;
  if (!Number.isSafeInteger(quantity) || quantity < 1) {
    throw new Error("Instant Buy Now quantity must be a positive integer");
  }

  const maxLimit =
    input.maxPriceAtoms !== undefined
      ? positive(
          typeof input.maxPriceAtoms === "bigint"
            ? input.maxPriceAtoms.toString()
            : input.maxPriceAtoms,
        )
      : null;

  const [lowestListing] = await sql.query<{ limit_price_atoms: string }>(
    `SELECT limit_price_atoms::text
       FROM exchange_orders
      WHERE asset_key = $1
        AND side = 'sell'
        AND status IN ('open', 'partial')
        AND quantity > filled_quantity
        AND user_id <> $2
      ORDER BY limit_price_atoms ASC, created_at ASC, order_id ASC
      LIMIT 1`,
    [assetKey, userId],
  );
  if (!lowestListing) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_NO_OPEN_LISTING",
      `EXCHANGE_NO_OPEN_LISTING: No fixed-price Buy Now listing is available for '${assetKey}'`,
    );
  }
  const lowestPrice = BigInt(lowestListing.limit_price_atoms);
  if (maxLimit !== null && lowestPrice > maxLimit) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_NO_OPEN_LISTING",
      `EXCHANGE_NO_OPEN_LISTING: Lowest Buy Now listing (${lowestPrice.toString()}) exceeds maxPriceAtoms (${maxLimit.toString()})`,
    );
  }

  return placeDirectNonCustodialExchangeOrder(
    sql,
    adapter,
    {
      userId,
      assetKey,
      side: "buy",
      limitPriceAtoms: maxLimit ?? lowestPrice,
      quantity,
      sessionToken: input.sessionToken,
    },
    now,
  );
}

export interface EscrowedBidRecord {
  bidId: string;
  buyerUserId: string;
  buyerEmbeddedPubkey: string;
  assetKey: ExchangeAssetKey;
  bidPriceAtoms: string;
  escrowTxSignature: string;
  status: "open" | "accepted" | "cancelled";
  createdAt: number;
}

export interface PlaceEscrowedBidResult {
  bid: EscrowedBidRecord;
  guidePrice: ExchangeGuidePrice;
  epochId: number;
}

export interface AcceptTopEscrowedBidResult {
  bid: EscrowedBidRecord;
  tradeId: string;
  executionPriceAtoms: string;
  sellerNetAtoms: string;
  taxAtoms: string;
  txSignature: string;
  slot: number;
  transferredAssetId: string | null;
  epochId: number;
  guidePrice: ExchangeGuidePrice;
}

export interface CancelEscrowedBidResult {
  bid: EscrowedBidRecord;
  refundedAtoms: string;
  refundTxSignature: string;
  refundSlot: number;
  gasSponsored: false;
}

export interface ExchangeBidEscrowAdapter {
  enabled: boolean;
  network: SolanaNetwork | null;
  bidEscrowPubkey: string;
  epochTreasuryPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  readLiveSplBalance(embeddedPubkey: string, mint: string): Promise<bigint>;
  broadcastAndConfirmBidEscrowDeposit(request: {
    idempotencyKey: string;
    buyerUserId: string;
    buyerWallet: EmbeddedWalletRecord;
    bidEscrowPubkey: string;
    mint: string;
    decimals: number;
    tokenProgram?: string;
    bidPriceAtoms: bigint;
    assetKey: ExchangeAssetKey;
    sessionToken?: string;
    userSolBalanceLamports?: bigint;
    splFeeOffset?: SplFeeOffsetInput | null;
  }): Promise<{ txSignature: string; slot: number }>;
  releaseBidEscrowSplit(request: {
    idempotencyKey: string;
    bidId: string;
    bidEscrowPubkey: string;
    sellerUserId: string;
    sellerEmbeddedPubkey: string;
    epochTreasuryPubkey: string;
    mint: string;
    decimals: number;
    tokenProgram?: string;
    bidPriceAtoms: bigint;
    sellerNetAtoms: bigint;
    epochTaxAtoms: bigint;
    assetKey: ExchangeAssetKey;
  }): Promise<{ txSignature: string; slot: number }>;
  refundCancelledBidEscrow(request: {
    idempotencyKey: string;
    bidId: string;
    bidEscrowPubkey: string;
    buyerEmbeddedPubkey: string;
    mint: string;
    decimals: number;
    tokenProgram?: string;
    bidPriceAtoms: bigint;
    assetKey: ExchangeAssetKey;
    sessionToken?: string;
    userSolBalanceLamports?: bigint;
    splFeeOffset?: SplFeeOffsetInput | null;
  }): Promise<{ txSignature: string; slot: number; gasSponsored: boolean }>;
}

/**
 * Build buyer-to-Bid-Escrow SPL transfer transaction for placing a resting Floor Bid.
 * Requires buyer SOL gas or explicit SPL fee offset (not protocol gas-sponsored).
 */
export function buildExchangeBidEscrowDepositTransaction(params: {
  idempotencyKey: string;
  buyerEmbeddedPubkey: string;
  bidEscrowPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  bidPriceAtoms: bigint | string;
  assetKey: ExchangeAssetKey;
  recentBlockhash: string;
  protocolRelayerPubkey?: string;
  requestedFeePayer?: string;
  userSolBalanceLamports?: bigint;
  splFeeOffset?: SplFeeOffsetInput | null;
}): BuiltSplSplitTransaction {
  return buildSplSplitTransaction({
    actionType: "exchange_bid_escrow",
    idempotencyKey: params.idempotencyKey,
    sourceOwner: params.buyerEmbeddedPubkey,
    mint: params.mint,
    decimals: params.decimals,
    tokenProgram: params.tokenProgram,
    splits: [{ recipientOwner: params.bidEscrowPubkey, amountAtoms: params.bidPriceAtoms, label: "bid_escrow_deposit" }],
    recentBlockhash: params.recentBlockhash,
    protocolRelayerPubkey: params.protocolRelayerPubkey,
    requestedFeePayer: params.requestedFeePayer,
    userSolBalanceLamports: params.userSolBalanceLamports,
    splFeeOffset: params.splFeeOffset,
    memoExtra: { asset: params.assetKey },
  });
}

/**
 * Build gas-sponsored (`exchange_bid_accept`) 98% Seller / 2% 5-Hour Epoch Treasury SPL split
 * releasing an escrowed Floor Bid immediately upon "Accept Top Bid" with zero offline buyer signer.
 */
export function buildExchangeBidAcceptReleaseTransaction(params: {
  idempotencyKey: string;
  bidId: string;
  bidEscrowPubkey: string;
  sellerEmbeddedPubkey: string;
  epochTreasuryPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  bidPriceAtoms: bigint | string;
  tradeTaxBps?: number;
  assetKey: ExchangeAssetKey;
  recentBlockhash: string;
  protocolRelayerPubkey?: string;
  relayerKeypair?: Keypair | null;
}): SponsoredSplTransferResult {
  return buildDirectExchangeSplitTransaction({
    actionType: "exchange_bid_accept",
    idempotencyKey: params.idempotencyKey,
    buyerEmbeddedPubkey: params.bidEscrowPubkey,
    sellerEmbeddedPubkey: params.sellerEmbeddedPubkey,
    epochTreasuryPubkey: params.epochTreasuryPubkey,
    mint: params.mint,
    decimals: params.decimals,
    tokenProgram: params.tokenProgram,
    executionTotalAtoms: params.bidPriceAtoms,
    tradeTaxBps: params.tradeTaxBps,
    assetKey: params.assetKey,
    quantity: 1,
    recentBlockhash: params.recentBlockhash,
    protocolRelayerPubkey: params.protocolRelayerPubkey,
    relayerKeypair: params.relayerKeypair,
  });
}

/**
 * Build buyer-funded bid cancellation refund from On-Chain Bid Escrow back to buyer's
 * embedded wallet. Never gas-sponsored (`shouldSponsorGas("exchange_bid_cancel") === false`):
 * buyer's embedded wallet pays SOL fee (or provides an atomic SPL fee offset) to prevent relayer drain.
 */
export function buildExchangeBidCancelRefundTransaction(params: {
  idempotencyKey: string;
  bidId: string;
  bidEscrowPubkey: string;
  buyerEmbeddedPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  bidPriceAtoms: bigint | string;
  assetKey: ExchangeAssetKey;
  recentBlockhash: string;
  protocolRelayerPubkey?: string;
  requestedFeePayer?: string;
  userSolBalanceLamports?: bigint;
  minSolLamports?: bigint;
  splFeeOffset?: SplFeeOffsetInput | null;
}): BuiltSplSplitTransaction {
  if (shouldSponsorGas("exchange_bid_cancel")) {
    throw new EmbeddedSignerError("GAS_SPONSORSHIP_FORBIDDEN", "Bid cancel must never be gas-sponsored.");
  }

  const tokenProgram = params.tokenProgram ?? SPL_TOKEN_PROGRAM_ID;
  if (tokenProgram !== SPL_TOKEN_PROGRAM_ID && tokenProgram !== TOKEN_2022_PROGRAM_ID) {
    throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Unsupported SPL token program.");
  }
  if (
    !isSolanaAddress(params.bidEscrowPubkey) ||
    !isSolanaAddress(params.buyerEmbeddedPubkey) ||
    !isSolanaAddress(params.mint) ||
    !isSolanaAddress(params.recentBlockhash) ||
    params.bidEscrowPubkey === params.buyerEmbeddedPubkey
  ) {
    throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Invalid Solana addresses or blockhash for bid refund.");
  }

  const totalBid =
    typeof params.bidPriceAtoms === "bigint" ? params.bidPriceAtoms : BigInt(params.bidPriceAtoms);
  if (totalBid <= 0n) {
    throw new EmbeddedSignerError("INVALID_SPLIT_PARAMS", "Bid refund amount must be positive.");
  }

  if (params.splFeeOffset) {
    const offsetAtoms =
      typeof params.splFeeOffset.amountAtoms === "bigint"
        ? params.splFeeOffset.amountAtoms
        : BigInt(params.splFeeOffset.amountAtoms);
    if (offsetAtoms <= 0n || offsetAtoms >= totalBid) {
      throw new EmbeddedSignerError(
        "INVALID_SPLIT_PARAMS",
        "SPL fee offset for bid cancellation refund must be strictly between 0 and bidPriceAtoms.",
      );
    }
    return buildSplSplitTransaction({
      actionType: "exchange_bid_cancel",
      idempotencyKey: params.idempotencyKey,
      sourceOwner: params.bidEscrowPubkey,
      mint: params.mint,
      decimals: params.decimals,
      tokenProgram,
      splits: [
        {
          recipientOwner: params.buyerEmbeddedPubkey,
          amountAtoms: totalBid - offsetAtoms,
          label: "bid_cancel_refund",
        },
      ],
      recentBlockhash: params.recentBlockhash,
      protocolRelayerPubkey: params.protocolRelayerPubkey,
      requestedFeePayer: params.requestedFeePayer,
      splFeeOffset: params.splFeeOffset,
      memoExtra: { asset: params.assetKey, bid: params.bidId },
    });
  }

  if (params.requestedFeePayer && params.requestedFeePayer !== params.buyerEmbeddedPubkey) {
    throw new EmbeddedSignerError(
      "GAS_SPONSORSHIP_FORBIDDEN",
      "Action 'exchange_bid_cancel' is not gas-sponsored; buyer embedded wallet must pay SOL fee or supply an SPL fee offset.",
    );
  }

  const minSol = params.minSolLamports ?? ESTIMATED_SOL_BASE_FEE_LAMPORTS;
  if (params.userSolBalanceLamports !== undefined && params.userSolBalanceLamports < minSol) {
    throw new EmbeddedSignerError(
      "INSUFFICIENT_USER_SOL_FOR_GAS",
      `Embedded wallet requires at least ${minSol.toString()} lamports to cancel an escrowed bid.`,
    );
  }

  const memo = formatEconomyActionMemo({
    actionType: "exchange_bid_cancel",
    idempotencyKey: params.idempotencyKey,
    extra: { asset: params.assetKey, bid: params.bidId },
  });
  const sourceAta = deriveAssociatedTokenAddress(params.bidEscrowPubkey, params.mint, tokenProgram);
  const destinationAta = deriveAssociatedTokenAddress(params.buyerEmbeddedPubkey, params.mint, tokenProgram);

  const tx = new Transaction({
    feePayer: new PublicKey(params.buyerEmbeddedPubkey),
    recentBlockhash: params.recentBlockhash,
  });
  tx.add(
    createAssociatedTokenAccountIdempotentIx({
      payer: params.buyerEmbeddedPubkey,
      owner: params.buyerEmbeddedPubkey,
      mint: params.mint,
      tokenProgram,
    }),
    createTransferCheckedIx({
      source: sourceAta,
      mint: params.mint,
      destination: destinationAta,
      owner: params.bidEscrowPubkey,
      amount: totalBid,
      decimals: params.decimals,
      tokenProgram,
    }),
    createMemoIx(memo, params.bidEscrowPubkey),
  );

  return {
    transaction: tx,
    feePayer: params.buyerEmbeddedPubkey,
    gasPolicy: {
      sponsored: false,
      mode: "user_sol",
      feePayer: params.buyerEmbeddedPubkey,
      estimatedFeeLamports: ESTIMATED_SOL_BASE_FEE_LAMPORTS,
      splFeeOffset: null,
    },
    sourceAta,
    transfers: [
      {
        recipientOwner: params.buyerEmbeddedPubkey,
        destinationAta,
        amountAtoms: totalBid,
        label: "bid_cancel_refund",
      },
    ],
    totalTransferredAtoms: totalBid,
    memo,
    estimatedSolFeeLamports: ESTIMATED_SOL_BASE_FEE_LAMPORTS,
  };
}

/**
 * Places a resting Floor Bid by locking cleared funds in the On-Chain Exchange Bid Escrow
 * and recording `'open'` state in `exchange_escrowed_bids` (zero offline signer needed on accept).
 */
export async function placeEscrowedFloorBid(
  sql: Database,
  adapter: ExchangeBidEscrowAdapter,
  input: {
    buyerUserId: string;
    assetKey: ExchangeAssetKey;
    bidPriceAtoms: string | bigint;
    sessionToken?: string;
    userSolBalanceLamports?: bigint;
    splFeeOffset?: SplFeeOffsetInput | null;
  },
  now: number,
): Promise<PlaceEscrowedBidResult> {
  time(now);
  if (
    !adapter.enabled ||
    !isSolanaAddress(adapter.mint) ||
    !isSolanaAddress(adapter.bidEscrowPubkey) ||
    !isSolanaAddress(adapter.epochTreasuryPubkey)
  ) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_BID_ESCROW_DISABLED",
      "On-chain Exchange Bid Escrow is not configured",
    );
  }

  const buyerUserId = identifier(input.buyerUserId, "buyerUserId");
  const assetKey = assertValidAssetKey(input.assetKey);
  const bidPrice = positive(
    typeof input.bidPriceAtoms === "bigint" ? input.bidPriceAtoms.toString() : input.bidPriceAtoms,
  );

  const buyerWallet = await resolvePlayerEmbeddedWallet(sql, buyerUserId);
  await assertClearedEconomyEligibility(sql, buyerUserId, adapter.mint, bidPrice, {
    readLiveSplBalance: adapter.readLiveSplBalance,
  });

  const preCheck = await adapter.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-book:' || $1)::bigint)", [assetKey]);
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-user:' || $1)::bigint)", [buyerUserId]);
    await lockWalletsOrdered(tx, [buyerUserId]);
    await assertNoBuyProbation(tx, buyerUserId);
    if (assetKey === JAIL_CARD_ASSET_KEY) {
      await assertUserCanAcquireJailCard(tx, buyerUserId, 1);
    }
    const epochId = await resolveOpenExchangeEpoch(tx, now);
    await assertEpochBuyLimitAvailable(tx, epochId, buyerUserId, assetKey, 1);
    const guidePrice = await getAssetGuidePrice(tx, assetKey);
    return { epochId, guidePrice };
  });

  const idempotencyKey = `bid-escrow:${buyerUserId}:${assetKey}:${now}:${randomUUID()}`;
  const deposit = await adapter.broadcastAndConfirmBidEscrowDeposit({
    idempotencyKey,
    buyerUserId,
    buyerWallet,
    bidEscrowPubkey: adapter.bidEscrowPubkey,
    mint: adapter.mint,
    decimals: adapter.decimals,
    tokenProgram: adapter.tokenProgram,
    bidPriceAtoms: bidPrice,
    assetKey,
    sessionToken: input.sessionToken,
    userSolBalanceLamports: input.userSolBalanceLamports,
    splFeeOffset: input.splFeeOffset,
  });
  if (!isWagerSignature(deposit.txSignature) || !Number.isSafeInteger(deposit.slot) || deposit.slot < 1) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_DIRECT_SETTLEMENT_CONFLICT",
      "Escrowed bid deposit confirmation returned invalid Solana signature or slot",
    );
  }

  return adapter.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-book:' || $1)::bigint)", [assetKey]);
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-user:' || $1)::bigint)", [buyerUserId]);
    const [inserted] = await tx.query<{
      bid_id: string;
      buyer_user_id: string;
      buyer_embedded_pubkey: string;
      asset_key: ExchangeAssetKey;
      bid_price_atoms: string;
      escrow_tx_signature: string;
      status: "open" | "accepted" | "cancelled";
      created_at: string;
    }>(
      `INSERT INTO exchange_escrowed_bids (
         buyer_user_id, buyer_embedded_pubkey, asset_key, bid_price_atoms,
         escrow_tx_signature, status, created_at
       )
       VALUES ($1, $2, $3, $4::numeric, $5, 'open', $6)
       RETURNING bid_id::text, buyer_user_id, buyer_embedded_pubkey, asset_key,
                 bid_price_atoms::text, escrow_tx_signature, status, created_at::text`,
      [buyerUserId, buyerWallet.address, assetKey, bidPrice.toString(), deposit.txSignature, now],
    );
    if (!inserted) {
      throw new BoardwalkExchangeError(
        "EXCHANGE_DIRECT_SETTLEMENT_CONFLICT",
        "Duplicate escrowed bid deposit transaction signature",
      );
    }
    return {
      bid: {
        bidId: inserted.bid_id,
        buyerUserId: inserted.buyer_user_id,
        buyerEmbeddedPubkey: inserted.buyer_embedded_pubkey,
        assetKey: inserted.asset_key,
        bidPriceAtoms: inserted.bid_price_atoms,
        escrowTxSignature: inserted.escrow_tx_signature,
        status: inserted.status,
        createdAt: Number(inserted.created_at),
      },
      guidePrice: preCheck.guidePrice,
      epochId: preCheck.epochId,
    };
  });
}

/**
 * Seller-triggered "Accept Top Bid": releases 98% to seller's embedded wallet + 2% to
 * 5-Hour Epoch Treasury directly from On-Chain Exchange Bid Escrow (gas sponsored),
 * updates `exchange_escrowed_bids.status = 'accepted'`, transfers asset custody, and
 * updates 20-trade Guide Price, Solscan receipts, and buyer/seller provenance allowances.
 */
export async function acceptTopEscrowedBid(
  sql: Database,
  adapter: ExchangeBidEscrowAdapter,
  input: {
    sellerUserId: string;
    assetKey: ExchangeAssetKey;
    minBidPriceAtoms?: string | bigint;
  },
  now: number,
): Promise<AcceptTopEscrowedBidResult> {
  time(now);
  if (
    !adapter.enabled ||
    !isSolanaAddress(adapter.mint) ||
    !isSolanaAddress(adapter.bidEscrowPubkey) ||
    !isSolanaAddress(adapter.epochTreasuryPubkey)
  ) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_BID_ESCROW_DISABLED",
      "On-chain Exchange Bid Escrow is not configured",
    );
  }

  const sellerUserId = identifier(input.sellerUserId, "sellerUserId");
  const assetKey = assertValidAssetKey(input.assetKey);
  const minPrice =
    input.minBidPriceAtoms !== undefined
      ? positive(
          typeof input.minBidPriceAtoms === "bigint"
            ? input.minBidPriceAtoms.toString()
            : input.minBidPriceAtoms,
        )
      : null;

  const sellerEmbeddedPubkey =
    sellerUserId === CENTRAL_BANK_EXCHANGE_USER_ID
      ? adapter.epochTreasuryPubkey
      : (await resolvePlayerEmbeddedWallet(sql, sellerUserId)).address;

  const plan = await adapter.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-book:' || $1)::bigint)", [assetKey]);
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-user:' || $1)::bigint)", [sellerUserId]);

    const [topBid] = await tx.query<{
      bid_id: string;
      buyer_user_id: string;
      buyer_embedded_pubkey: string;
      asset_key: ExchangeAssetKey;
      bid_price_atoms: string;
      escrow_tx_signature: string;
      status: "open" | "accepted" | "cancelled";
      created_at: string;
    }>(
      `SELECT bid_id::text, buyer_user_id, buyer_embedded_pubkey, asset_key,
              bid_price_atoms::text, escrow_tx_signature, status, created_at::text
         FROM exchange_escrowed_bids
        WHERE asset_key = $1
          AND status = 'open'
          AND buyer_user_id <> $2
        ORDER BY bid_price_atoms DESC, created_at ASC, bid_id ASC
        LIMIT 1
        FOR UPDATE`,
      [assetKey, sellerUserId],
    );
    if (!topBid) {
      throw new BoardwalkExchangeError(
        "EXCHANGE_NO_OPEN_BID",
        `EXCHANGE_NO_OPEN_BID: No open escrowed bid exists for '${assetKey}'`,
      );
    }

    const bidPriceAtoms = BigInt(topBid.bid_price_atoms);
    if (minPrice !== null && bidPriceAtoms < minPrice) {
      throw new BoardwalkExchangeError(
        "EXCHANGE_NO_OPEN_BID",
        `EXCHANGE_NO_OPEN_BID: Top instant bid (${bidPriceAtoms.toString()}) is below minimum price (${minPrice.toString()})`,
      );
    }

    await lockWalletsOrdered(tx, [sellerUserId, topBid.buyer_user_id]);

    if (assetKey === JAIL_CARD_ASSET_KEY) {
      await assertUserCanAcquireJailCard(tx, topBid.buyer_user_id, 1);
      if (sellerUserId !== CENTRAL_BANK_EXCHANGE_USER_ID) {
        const [card] = await tx.query<{ card_id: string }>(
          `SELECT card_id
             FROM jail_card_circulation
            WHERE owner_user_id = $1 AND status IN ('held', 'listed')
            ORDER BY CASE status WHEN 'held' THEN 0 ELSE 1 END, acquired_at ASC, card_id ASC
            LIMIT 1
            FOR UPDATE`,
          [sellerUserId],
        );
        if (!card) {
          throw new BoardwalkExchangeError(
            "EXCHANGE_INSUFFICIENT_INVENTORY",
            "EXCHANGE_INSUFFICIENT_INVENTORY: Seller does not hold an active Get Out of Jail Free card",
          );
        }
        await assertJailCardNotMortgaged(tx, card.card_id);
      }
    } else if (isBankRightAssetKey(assetKey)) {
      await assertNoActiveOverdraftCollateral(tx, sellerUserId, assetKey, 1);
      const sellable = await getUserSellableBankRightCount(tx, sellerUserId, assetKey);
      if (sellable < 1) {
        throw new BoardwalkExchangeError(
          "EXCHANGE_INSUFFICIENT_INVENTORY",
          `EXCHANGE_INSUFFICIENT_INVENTORY: No unlocked ${assetKey} right available to sell`,
        );
      }
    }

    const guidePrice = await getAssetGuidePrice(tx, assetKey);
    const epochId = await resolveOpenExchangeEpoch(tx, now);
    const taxAtoms = (bidPriceAtoms * BigInt(guidePrice.tradeTaxBps)) / 10_000n;
    const sellerNetAtoms = bidPriceAtoms - taxAtoms;

    return {
      topBid,
      bidPriceAtoms,
      taxAtoms,
      sellerNetAtoms,
      guidePrice,
      epochId,
      idempotencyKey: `bid-accept:${topBid.bid_id}`,
    };
  });

  const released = await adapter.releaseBidEscrowSplit({
    idempotencyKey: plan.idempotencyKey,
    bidId: plan.topBid.bid_id,
    bidEscrowPubkey: adapter.bidEscrowPubkey,
    sellerUserId,
    sellerEmbeddedPubkey,
    epochTreasuryPubkey: adapter.epochTreasuryPubkey,
    mint: adapter.mint,
    decimals: adapter.decimals,
    tokenProgram: adapter.tokenProgram,
    bidPriceAtoms: plan.bidPriceAtoms,
    sellerNetAtoms: plan.sellerNetAtoms,
    epochTaxAtoms: plan.taxAtoms,
    assetKey,
  });
  if (!isWagerSignature(released.txSignature) || !Number.isSafeInteger(released.slot) || released.slot < 1) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_DIRECT_SETTLEMENT_CONFLICT",
      "Escrowed bid release confirmation returned invalid Solana signature or slot",
    );
  }

  return adapter.transaction(async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-book:' || $1)::bigint)", [assetKey]);
    await tx.query("SELECT pg_advisory_xact_lock(hashtext('exchange-user:' || $1)::bigint)", [sellerUserId]);
    await lockWalletsOrdered(tx, [sellerUserId, plan.topBid.buyer_user_id]);

    const [lockedBid] = await tx.query<{ status: string }>(
      "SELECT status FROM exchange_escrowed_bids WHERE bid_id = $1 FOR UPDATE",
      [plan.topBid.bid_id],
    );
    if (!lockedBid || lockedBid.status !== "open") {
      throw new BoardwalkExchangeError(
        "EXCHANGE_BID_TERMINAL",
        "Escrowed bid state changed prior to acceptance commit",
      );
    }

    await tx.query("UPDATE exchange_escrowed_bids SET status = 'accepted' WHERE bid_id = $1", [
      plan.topBid.bid_id,
    ]);

    const buyOrderId = randomUUID();
    const sellOrderId = randomUUID();
    const tradeId = randomUUID();
    await tx.query(
      `INSERT INTO exchange_orders (
         order_id, user_id, asset_key, side, limit_price_atoms,
         quantity, filled_quantity, escrowed_atoms, status, created_at
       ) VALUES ($1, $2, $3, 'buy', $4::numeric, 1, 1, 0, 'filled', $5),
                ($6, $7, $3, 'sell', $4::numeric, 1, 1, 0, 'filled', $8)`,
      [
        buyOrderId,
        plan.topBid.buyer_user_id,
        assetKey,
        plan.bidPriceAtoms.toString(),
        Number(plan.topBid.created_at),
        sellOrderId,
        sellerUserId,
        now,
      ],
    );

    const epochId = await resolveOpenExchangeEpoch(tx, now);
    await tx.query(
      `INSERT INTO exchange_trades (
         trade_id, buy_order_id, sell_order_id, asset_key,
         execution_price_atoms, tax_atoms, epoch_id, executed_at
       ) VALUES ($1, $2, $3, $4, $5::numeric, $6::numeric, $7, $8)`,
      [
        tradeId,
        buyOrderId,
        sellOrderId,
        assetKey,
        plan.bidPriceAtoms.toString(),
        plan.taxAtoms.toString(),
        epochId,
        now,
      ],
    );

    let transferredAssetId: string | null = null;
    if (assetKey === JAIL_CARD_ASSET_KEY) {
      const [card] = await tx.query<{ card_id: string }>(
        `SELECT card_id
           FROM jail_card_circulation
          WHERE owner_user_id = $1 AND status IN ('held', 'listed')
          ORDER BY CASE status WHEN 'held' THEN 0 ELSE 1 END, acquired_at ASC, card_id ASC
          LIMIT 1
          FOR UPDATE`,
        [sellerUserId],
      );
      if (!card) {
        throw new BoardwalkExchangeError(
          "EXCHANGE_INSUFFICIENT_INVENTORY",
          "EXCHANGE_INSUFFICIENT_INVENTORY: Seller Get Out of Jail Free card missing during bid acceptance",
        );
      }
      await tx.query(
        "UPDATE jail_card_circulation SET owner_user_id = $2, status = 'held' WHERE card_id = $1",
        [card.card_id, plan.topBid.buyer_user_id],
      );
      transferredAssetId = card.card_id;
    } else if (isBankRightAssetKey(assetKey)) {
      transferredAssetId = await transferBankRightEntitlementOnSettlement(
        tx,
        assetKey,
        sellerUserId,
        plan.topBid.buyer_user_id,
      );
    }

    await incrementEpochBuyLimit(tx, epochId, plan.topBid.buyer_user_id, assetKey, 1);

    await consumeProvenanceAllowance(
      tx,
      plan.topBid.buyer_user_id,
      adapter.mint,
      plan.bidPriceAtoms,
      released.txSignature,
      {
        slot: released.slot,
        actionType: "exchange_bid_accept",
        now,
      },
    );

    if (sellerUserId !== CENTRAL_BANK_EXCHANGE_USER_ID && plan.sellerNetAtoms > 0n) {
      await creditClearedInflow(tx, {
        userId: sellerUserId,
        embeddedPubkey: sellerEmbeddedPubkey,
        mint: adapter.mint,
        amountAtoms: plan.sellerNetAtoms,
        now,
      });
    }

    const updatedGuidePrice = await getAssetGuidePrice(tx, assetKey);

    return {
      bid: {
        bidId: plan.topBid.bid_id,
        buyerUserId: plan.topBid.buyer_user_id,
        buyerEmbeddedPubkey: plan.topBid.buyer_embedded_pubkey,
        assetKey: plan.topBid.asset_key,
        bidPriceAtoms: plan.topBid.bid_price_atoms,
        escrowTxSignature: plan.topBid.escrow_tx_signature,
        status: "accepted",
        createdAt: Number(plan.topBid.created_at),
      },
      tradeId,
      executionPriceAtoms: plan.bidPriceAtoms.toString(),
      sellerNetAtoms: plan.sellerNetAtoms.toString(),
      taxAtoms: plan.taxAtoms.toString(),
      txSignature: released.txSignature,
      slot: released.slot,
      transferredAssetId,
      epochId,
      guidePrice: updatedGuidePrice,
    };
  });
}

/**
 * Cancels an open escrowed bid and refunds the buyer from On-Chain Exchange Bid Escrow.
 * Enforces `gasSponsored === false` (buyer pays SOL gas or SPL fee offset; never protocol-sponsored).
 */
export async function cancelEscrowedFloorBid(
  sql: Database,
  adapter: ExchangeBidEscrowAdapter,
  input: {
    buyerUserId: string;
    bidId: string;
    sessionToken?: string;
    userSolBalanceLamports?: bigint;
    splFeeOffset?: SplFeeOffsetInput | null;
  },
  now: number,
): Promise<CancelEscrowedBidResult> {
  time(now);
  if (!adapter.enabled || !isSolanaAddress(adapter.mint) || !isSolanaAddress(adapter.bidEscrowPubkey)) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_BID_ESCROW_DISABLED",
      "On-chain Exchange Bid Escrow is not configured",
    );
  }
  const buyerUserId = identifier(input.buyerUserId, "buyerUserId");
  const bidId = identifier(input.bidId, "bidId");

  const bidRow = await adapter.transaction(async (tx) => {
    const [row] = await tx.query<{
      bid_id: string;
      buyer_user_id: string;
      buyer_embedded_pubkey: string;
      asset_key: ExchangeAssetKey;
      bid_price_atoms: string;
      escrow_tx_signature: string;
      status: "open" | "accepted" | "cancelled";
      created_at: string;
    }>(
      `SELECT bid_id::text, buyer_user_id, buyer_embedded_pubkey, asset_key,
              bid_price_atoms::text, escrow_tx_signature, status, created_at::text
         FROM exchange_escrowed_bids
        WHERE bid_id = $1 AND buyer_user_id = $2
        FOR UPDATE`,
      [bidId, buyerUserId],
    );
    if (!row) {
      throw new BoardwalkExchangeError("EXCHANGE_BID_NOT_FOUND", "Escrowed bid not found for caller");
    }
    if (row.status !== "open") {
      throw new BoardwalkExchangeError(
        "EXCHANGE_BID_TERMINAL",
        `Escrowed bid is already in terminal status '${row.status}'`,
      );
    }
    return row;
  });

  const refund = await adapter.refundCancelledBidEscrow({
    idempotencyKey: `bid-cancel:${bidRow.bid_id}`,
    bidId: bidRow.bid_id,
    bidEscrowPubkey: adapter.bidEscrowPubkey,
    buyerEmbeddedPubkey: bidRow.buyer_embedded_pubkey,
    mint: adapter.mint,
    decimals: adapter.decimals,
    tokenProgram: adapter.tokenProgram,
    bidPriceAtoms: BigInt(bidRow.bid_price_atoms),
    assetKey: bidRow.asset_key,
    sessionToken: input.sessionToken,
    userSolBalanceLamports: input.userSolBalanceLamports,
    splFeeOffset: input.splFeeOffset,
  });

  if (refund.gasSponsored) {
    throw new EmbeddedSignerError(
      "GAS_SPONSORSHIP_FORBIDDEN",
      "Cancelling an open Exchange bid must NEVER be gas-sponsored.",
    );
  }
  if (!isWagerSignature(refund.txSignature) || !Number.isSafeInteger(refund.slot) || refund.slot < 1) {
    throw new BoardwalkExchangeError(
      "EXCHANGE_DIRECT_SETTLEMENT_CONFLICT",
      "Bid cancellation refund confirmation returned invalid Solana signature or slot",
    );
  }

  return adapter.transaction(async (tx) => {
    const [locked] = await tx.query<{ status: string }>(
      "SELECT status FROM exchange_escrowed_bids WHERE bid_id = $1 FOR UPDATE",
      [bidRow.bid_id],
    );
    if (!locked || locked.status !== "open") {
      throw new BoardwalkExchangeError(
        "EXCHANGE_BID_TERMINAL",
        "Escrowed bid state changed prior to cancellation commit",
      );
    }
    await tx.query("UPDATE exchange_escrowed_bids SET status = 'cancelled' WHERE bid_id = $1", [
      bidRow.bid_id,
    ]);
    return {
      bid: {
        bidId: bidRow.bid_id,
        buyerUserId: bidRow.buyer_user_id,
        buyerEmbeddedPubkey: bidRow.buyer_embedded_pubkey,
        assetKey: bidRow.asset_key,
        bidPriceAtoms: bidRow.bid_price_atoms,
        escrowTxSignature: bidRow.escrow_tx_signature,
        status: "cancelled",
        createdAt: Number(bidRow.created_at),
      },
      refundedAtoms: bidRow.bid_price_atoms,
      refundTxSignature: refund.txSignature,
      refundSlot: refund.slot,
      gasSponsored: false as const,
    };
  });
}
