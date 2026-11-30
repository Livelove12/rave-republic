import type { Keypair } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { assetValue } from "../game/rules.ts";
import type { GameState } from "../game/types.ts";
import type { SeatBackingMarketView } from "../rave/types.ts";
import {
  buildAndSponsorSplTransfer,
  resolvePlayerEmbeddedWallet,
  type EmbeddedWalletRecord,
  type SponsoredSplTransferResult,
  type SplFeeOffsetInput,
} from "../solana/embedded-signer.server.ts";
import { isWagerSignature } from "../solana/helius-wagers.server.ts";
import { isSolanaAddress } from "../solana/network.ts";
import { SPL_TOKEN_PROGRAM_ID } from "../solana/spl-transfer.ts";
import { exchangeEpochFor } from "./boardwalk-exchange.server.ts";
import { getCreditTermsForTier, resolveEffectiveBankerTier } from "./credit-bureau.server.ts";
import {
  BACKING_EPOCH_TREASURY_USER_ID,
  processDirectPayoutOutbox,
  type DirectPayoutAdapter,
} from "./direct-payout-worker.server.ts";
import { EconomyFundsError, assertClearedEconomyFundsSource } from "./feature-purchases.server.ts";
import { ECONOMY_POLICY } from "./policy.ts";
import { assertClearedEconomyEligibility, consumeProvenanceAllowance } from "./provenance-gate.server.ts";
import { positive } from "./wager-values.ts";

export { BACKING_EPOCH_TREASURY_USER_ID };

type Database = Pick<Sql, "query">;

export const BACKING_HOUSE_RAKE_BPS = 500;
export const BACKING_CAPTAINS_CUT_BPS = 750;
export const BACKING_STARTING_NET_WORTH_MM = 1500;
export const BACKING_HOUSE_BACKSTOP_ENTRY_MULTIPLIER = 2n;

export type BackingTargetTier = "grow_25" | "dominate_60" | "shark_100";
export type BackingSide = "long" | "short";
export type BackingMarketStatus = "open" | "locked" | "settled" | "voided";
export type BackingWinningSide = "long" | "short" | "void";

export interface BackingTierConfig {
  tier: BackingTargetTier;
  targetProgressBps: number;
  houseReturnBps: number;
  houseProfitBps: number;
}

export const BACKING_TIER_CONFIG: Readonly<Record<BackingTargetTier, BackingTierConfig>> = {
  grow_25: {
    tier: "grow_25",
    targetProgressBps: 2500,
    houseReturnBps: 13500,
    houseProfitBps: 3500,
  },
  dominate_60: {
    tier: "dominate_60",
    targetProgressBps: 6000,
    houseReturnBps: 19000,
    houseProfitBps: 9000,
  },
  shark_100: {
    tier: "shark_100",
    targetProgressBps: 10000,
    houseReturnBps: 26000,
    houseProfitBps: 16000,
  },
};

export type PlayerBackingErrorCode =
  | "BACKING_SELF_SHORT_FORBIDDEN"
  | "BACKING_ROOM_NOT_FOUND"
  | "BACKING_ROOM_NOT_OPEN"
  | "BACKING_ROOM_NOT_FUNDED"
  | "BACKING_TARGET_NOT_SEATED"
  | "BACKING_TIER_MISMATCH"
  | "BACKING_MARKET_LOCKED"
  | "BACKING_INVALID_INPUT";

export class PlayerBackingError extends Error {
  readonly code: PlayerBackingErrorCode;
  constructor(code: PlayerBackingErrorCode, message: string) {
    super(message);
    this.name = "PlayerBackingError";
    this.code = code;
  }
}

export interface PlaceBackingBetResult {
  betId: string;
  marketId: string;
  roomId: string;
  targetUserId: string;
  targetTier: BackingTargetTier;
  targetProgressBps: number;
  isLeveragedEntry: boolean;
  side: BackingSide;
  stakeAtoms: string;
  longPoolAtoms: string;
  shortPoolAtoms: string;
  createdAt: number;
}

export interface LockedBackingMarketSummary {
  marketId: string;
  targetUserId: string;
  targetTier: BackingTargetTier;
  targetProgressBps: number;
  longPoolAtoms: string;
  shortPoolAtoms: string;
  houseBackstopAtoms: string;
}

export interface LockBackingMarketsResult {
  lockedCount: number;
  markets: LockedBackingMarketSummary[];
}

export interface SettledBackingMarketReceipt {
  marketId: string;
  targetUserId: string;
  targetTier: BackingTargetTier;
  targetProgressBps: number;
  finalNetWorthMm: number;
  achievedProgressBps: number;
  winningSide: BackingWinningSide;
  houseRakeAtoms: string;
  captainsCutAtoms: string;
  houseBackstopAtoms: string;
  epochId: number;
  settledAt: number;
}

export interface SettleBackingMarketsResult {
  settledCount: number;
  voidedCount: number;
  markets: SettledBackingMarketReceipt[];
  directPayoutsQueued?: number;
}

export interface DirectBackingStakeRequest {
  actionType: "backing_escrow_entry";
  idempotencyKey: string;
  roomId: string;
  targetUserId: string;
  targetTier: BackingTargetTier;
  side: BackingSide;
  backerUserId: string;
  backerWallet: EmbeddedWalletRecord;
  roomBackingEscrowPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram: string;
  stakeAtoms: bigint;
  sessionToken?: string;
}

export interface DirectBackingStakeAdapter {
  enabled?: boolean;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  roomBackingEscrowPubkey: string;
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  readLiveSplBalance?: (embeddedPubkey: string, mint: string) => Promise<bigint>;
  broadcastAndConfirmStake(
    request: DirectBackingStakeRequest,
  ): Promise<{ txSignature: string; slot: number }>;
}

export interface PlaceDirectBackingBetResult extends PlaceBackingBetResult {
  backerEmbeddedPubkey: string;
  roomBackingEscrowPubkey: string;
  mint: string;
  txSignature: string;
  slot: number;
  custodialDeltaAtoms: "0";
}

export interface DirectBackingSettlementOptions {
  mint: string;
  epochTreasuryPubkey: string;
  requireEmbeddedPayoutWallets?: boolean;
}

function identifier(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256) {
    throw new PlayerBackingError("BACKING_INVALID_INPUT", `Invalid ${label}`);
  }
  return value.trim();
}

function parsePositiveAtoms(value: bigint | number | string, label: string): bigint {
  try {
    if (typeof value === "bigint") {
      return positive(value.toString());
    }
    if (typeof value === "number") {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`Invalid ${label}`);
      }
      return positive(String(value));
    }
    return positive(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : `Invalid ${label}`;
    throw new PlayerBackingError("BACKING_INVALID_INPUT", `${label}: ${message}`);
  }
}

function assertValidTier(value: string): BackingTierConfig {
  if (value === "grow_25" || value === "dominate_60" || value === "shark_100") {
    return BACKING_TIER_CONFIG[value];
  }
  throw new PlayerBackingError("BACKING_INVALID_INPUT", `Unsupported backing targetTier '${value}'`);
}

function assertValidSide(value: string): BackingSide {
  if (value === "long" || value === "short") return value;
  throw new PlayerBackingError("BACKING_INVALID_INPUT", `Unsupported backing side '${value}'`);
}

function assertValidTimestamp(now: number): number {
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new PlayerBackingError("BACKING_INVALID_INPUT", "Invalid timestamp");
  }
  return now;
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

async function resolveOpenBackingEpoch(sql: Database, now: number): Promise<number> {
  let candidate = exchangeEpochFor(now);
  const [reg] = await sql.query<{ exists: boolean }>(
    "SELECT to_regclass('economy_epochs') IS NOT NULL AS exists",
  );
  if (!reg?.exists) return candidate;
  const [latest] = await sql.query<{ start_at: string | null }>(
    `SELECT start_at::text
     FROM economy_epochs
     WHERE start_at >= $1
     ORDER BY start_at DESC
     LIMIT 1
     FOR UPDATE`,
    [candidate],
  );
  if (latest?.start_at != null) {
    const nextAfterClosed = Number(latest.start_at) + ECONOMY_POLICY.rewardEpochMs;
    if (nextAfterClosed > candidate) {
      candidate = nextAfterClosed;
    }
  }
  return candidate;
}

/**
 * Computes a backed player's final net worth in Monopoly dollars ($MM) and achieved
 * percentage progress in basis points relative to the canonical $1500 starting bankroll.
 */
export function computeAchievedProgressBps(
  state: GameState,
  targetUserId: string,
): { finalNetWorthMm: number; achievedProgressBps: number } {
  const player = state.players.find((p) => p.id === targetUserId);
  const rawNetWorth = !player || player.bankrupt ? 0 : assetValue(state, player);
  const finalNetWorthMm = Math.max(0, Math.floor(rawNetWorth));
  const achievedProgressBps = Math.floor(
    ((finalNetWorthMm - BACKING_STARTING_NET_WORTH_MM) / BACKING_STARTING_NET_WORTH_MM) * 10_000,
  );
  return { finalNetWorthMm, achievedProgressBps };
}

/**
 * Places a cleared-funds Long or Short wager into a seated human player's backing pool
 * inside an open funded clearing room. Caller owns the SQL transaction.
 */
export async function placeBackingBet(
  sql: Database,
  backerUserIdInput: string,
  roomIdInput: string,
  targetUserIdInput: string,
  targetTierInput: BackingTargetTier,
  sideInput: BackingSide,
  stakeAtomsInput: bigint | number | string,
  options?: { now?: number; fundingSource?: string },
): Promise<PlaceBackingBetResult> {
  // Enforce cleared_funds only before doing any balance or room work.
  assertClearedEconomyFundsSource(options?.fundingSource, ["eligible_winnings"]);

  const backerUserId = identifier(backerUserIdInput, "backerUserId");
  const roomId = identifier(roomIdInput, "roomId");
  const targetUserId = identifier(targetUserIdInput, "targetUserId");
  const tierCfg = assertValidTier(targetTierInput);
  const side = assertValidSide(sideInput);
  const stake = parsePositiveAtoms(stakeAtomsInput, "stakeAtoms");
  const now = assertValidTimestamp(options?.now ?? Date.now());

  if (backerUserId === targetUserId && side === "short") {
    throw new PlayerBackingError(
      "BACKING_SELF_SHORT_FORBIDDEN",
      "BACKING_SELF_SHORT_FORBIDDEN: Players cannot bet short on themselves",
    );
  }

  // 1. Verify room exists, is still open, is a funded clearing room, and target is a seated human.
  const [room] = await sql.query<{ id: string; status: string }>(
    "SELECT id, status FROM rooms WHERE id = $1 FOR SHARE",
    [roomId],
  );
  if (!room) {
    throw new PlayerBackingError("BACKING_ROOM_NOT_FOUND", `Backing room '${roomId}' not found`);
  }
  if (room.status !== "open") {
    throw new PlayerBackingError(
      "BACKING_ROOM_NOT_OPEN",
      `BACKING_ROOM_NOT_OPEN: Backing bets can only be placed while room '${roomId}' is open (status '${room.status}')`,
    );
  }

  const [terms] = await sql.query<{ room_id: string; entry_usd_micros: string }>(
    "SELECT room_id, entry_usd_micros::text FROM room_wager_terms WHERE room_id = $1 FOR SHARE",
    [roomId],
  );
  if (!terms) {
    throw new PlayerBackingError(
      "BACKING_ROOM_NOT_FUNDED",
      `BACKING_ROOM_NOT_FUNDED: Room '${roomId}' is not a funded clearing room`,
    );
  }

  const [seat] = await sql.query<{ user_id: string; is_bot: boolean }>(
    "SELECT user_id, is_bot FROM room_seats WHERE room_id = $1 AND user_id = $2 FOR SHARE",
    [roomId, targetUserId],
  );
  if (!seat || Boolean(seat.is_bot)) {
    throw new PlayerBackingError(
      "BACKING_TARGET_NOT_SEATED",
      `BACKING_TARGET_NOT_SEATED: Target user '${targetUserId}' is not a seated human player in room '${roomId}'`,
    );
  }

  // 2. Lock backer's economy_accounts row & verify sufficient cleared_funds.
  const [acct] = await sql.query<{ available: string; eligible_winnings: string; reserved: string }>(
    `SELECT available::text, eligible_winnings::text, reserved::text
     FROM economy_accounts
     WHERE user_id = $1
     FOR UPDATE`,
    [backerUserId],
  );
  if (!acct || BigInt(acct.available) < stake || BigInt(acct.eligible_winnings) < stake) {
    throw new EconomyFundsError(
      "UNCLEARED_FUNDS_RESTRICTED: Insufficient cleared_funds (eligible_winnings) to place backing bet; practice gc_balance cannot be used",
    );
  }

  // 3. Detect whether the backed player has an open Model B overcollateralized mortgage.
  const [creditReg] = await sql.query<{ exists: boolean }>(
    "SELECT to_regclass('model_b_mortgages') IS NOT NULL AS exists",
  );
  let isLeveragedEntry = false;
  if (creditReg?.exists) {
    const creditRows = await sql.query<{ mortgage_id: string }>(
      `SELECT mortgage_id::text
       FROM model_b_mortgages
       WHERE user_id = $1
         AND status IN ('active', 'foreclosure_listed')
       LIMIT 1`,
      [targetUserId],
    );
    isLeveragedEntry = creditRows.length > 0;
  }

  // 4. Create or lock the per-(room_id, target_user_id) backing market.
  type MarketRow = {
    market_id: string;
    target_tier: BackingTargetTier;
    target_progress_bps: number;
    is_leveraged_entry: boolean;
    long_pool_atoms: string;
    short_pool_atoms: string;
    status: BackingMarketStatus;
  };
  let [market] = await sql.query<MarketRow>(
    `SELECT market_id::text, target_tier, target_progress_bps, is_leveraged_entry,
            long_pool_atoms::text, short_pool_atoms::text, status
     FROM backing_markets
     WHERE room_id = $1 AND target_user_id = $2
     FOR UPDATE`,
    [roomId, targetUserId],
  );

  if (!market) {
    await sql.query(
      `INSERT INTO backing_markets (
         room_id, target_user_id, target_tier, target_progress_bps, is_leveraged_entry, status, created_at
       ) VALUES ($1, $2, $3, $4, $5, 'open', $6)
       ON CONFLICT (room_id, target_user_id) DO NOTHING`,
      [roomId, targetUserId, tierCfg.tier, tierCfg.targetProgressBps, isLeveragedEntry, now],
    );
    [market] = await sql.query<MarketRow>(
      `SELECT market_id::text, target_tier, target_progress_bps, is_leveraged_entry,
              long_pool_atoms::text, short_pool_atoms::text, status
       FROM backing_markets
       WHERE room_id = $1 AND target_user_id = $2
       FOR UPDATE`,
      [roomId, targetUserId],
    );
  }

  if (!market) {
    throw new Error("Failed to initialize backing market");
  }
  if (market.status !== "open") {
    throw new PlayerBackingError(
      "BACKING_MARKET_LOCKED",
      `BACKING_MARKET_LOCKED: Backing market for '${targetUserId}' is '${market.status}'`,
    );
  }
  if (market.target_tier !== tierCfg.tier) {
    throw new PlayerBackingError(
      "BACKING_TIER_MISMATCH",
      `BACKING_TIER_MISMATCH: Backing market for '${targetUserId}' is locked on tier '${market.target_tier}', not '${tierCfg.tier}'`,
    );
  }

  // 5. Move stake from cleared funds into reserved escrow.
  await sql.query(
    `UPDATE economy_accounts
     SET available = available - $2::numeric,
         eligible_winnings = eligible_winnings - $2::numeric,
         reserved = reserved + $2::numeric
     WHERE user_id = $1`,
    [backerUserId, stake.toString()],
  );

  // 6. Increment pool totals and record immutable backing position.
  const [updatedMarket] = await sql.query<{ long_pool_atoms: string; short_pool_atoms: string }>(
    side === "long"
      ? `UPDATE backing_markets
         SET long_pool_atoms = long_pool_atoms + $2::numeric
         WHERE market_id = $1::uuid
         RETURNING long_pool_atoms::text, short_pool_atoms::text`
      : `UPDATE backing_markets
         SET short_pool_atoms = short_pool_atoms + $2::numeric
         WHERE market_id = $1::uuid
         RETURNING long_pool_atoms::text, short_pool_atoms::text`,
    [market.market_id, stake.toString()],
  );

  const [insertedPos] = await sql.query<{ bet_id: string }>(
    `INSERT INTO backing_positions (market_id, backer_user_id, side, stake_atoms, created_at)
     VALUES ($1::uuid, $2, $3, $4::numeric, $5)
     RETURNING bet_id::text`,
    [market.market_id, backerUserId, side, stake.toString(), now],
  );

  return {
    betId: insertedPos!.bet_id,
    marketId: market.market_id,
    roomId,
    targetUserId,
    targetTier: market.target_tier,
    targetProgressBps: Number(market.target_progress_bps),
    isLeveragedEntry: Boolean(market.is_leveraged_entry),
    side,
    stakeAtoms: stake.toString(),
    longPoolAtoms: updatedMarket!.long_pool_atoms,
    shortPoolAtoms: updatedMarket!.short_pool_atoms,
    createdAt: now,
  };
}

/**
 * Convenience transaction wrapper for placing a backing bet cleanly inside a single DB transaction.
 */
export async function placeBackingBetTx(
  backerUserId: string,
  roomId: string,
  targetUserId: string,
  targetTier: BackingTargetTier,
  side: BackingSide,
  stakeAtoms: bigint | number | string,
  options?: { now?: number; fundingSource?: string },
): Promise<PlaceBackingBetResult> {
  const { withSqlTransaction } = await import("../db.ts");
  return withSqlTransaction((sql) =>
    placeBackingBet(sql, backerUserId, roomId, targetUserId, targetTier, side, stakeAtoms, options),
  );
}

/**
 * Builds the SPL `TransferChecked` + Memo v2 transaction for sending a backing bet stake from
 * the backer's embedded Solana wallet to the Room Backing Escrow (user SOL or SPL fee offset).
 */
export function buildDirectBackingStakeTransaction(params: {
  backerEmbeddedPubkey: string;
  roomBackingEscrowPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  stakeAtoms: bigint | string;
  idempotencyKey: string;
  recentBlockhash: string;
  roomId: string;
  targetUserId: string;
  side: BackingSide;
  userSolBalanceLamports?: bigint;
  protocolRelayerPubkey?: string;
  relayerKeypair?: Keypair | null;
  splFeeOffset?: SplFeeOffsetInput | null;
}): SponsoredSplTransferResult {
  return buildAndSponsorSplTransfer({
    actionType: "backing_escrow_entry",
    idempotencyKey: params.idempotencyKey,
    sourceOwner: params.backerEmbeddedPubkey,
    destinationOwner: params.roomBackingEscrowPubkey,
    amountAtoms: params.stakeAtoms,
    label: "room_backing_escrow",
    mint: params.mint,
    decimals: params.decimals,
    tokenProgram: params.tokenProgram,
    recentBlockhash: params.recentBlockhash,
    userSolBalanceLamports: params.userSolBalanceLamports,
    protocolRelayerPubkey: params.protocolRelayerPubkey,
    relayerKeypair: params.relayerKeypair,
    splFeeOffset: params.splFeeOffset,
    memoExtra: {
      room: params.roomId,
      target: params.targetUserId,
      side: params.side,
    },
  });
}

/**
 * Builds the gas-sponsored SPL `TransferChecked` + Memo v2 transaction used by `jobs.server.ts`
 * to broadcast direct Player Backing payouts (winning Long/Short backers, 7.5% Captain's Cut,
 * and 5% Epoch Treasury rake) directly from Room Backing Escrow to each recipient wallet.
 */
export function buildDirectBackingPayoutTransaction(params: {
  roomBackingEscrowPubkey: string;
  recipientPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  amountAtoms: bigint | string;
  idempotencyKey: string;
  recentBlockhash: string;
  matchId?: string;
  label?: string;
  protocolRelayerPubkey?: string;
  relayerKeypair?: Keypair | null;
}): SponsoredSplTransferResult {
  return buildAndSponsorSplTransfer({
    actionType: "backing_payout",
    idempotencyKey: params.idempotencyKey,
    sourceOwner: params.roomBackingEscrowPubkey,
    destinationOwner: params.recipientPubkey,
    amountAtoms: params.amountAtoms,
    label: params.label ?? "backing_payout",
    mint: params.mint,
    decimals: params.decimals,
    tokenProgram: params.tokenProgram,
    recentBlockhash: params.recentBlockhash,
    sponsorGas: true,
    protocolRelayerPubkey: params.protocolRelayerPubkey ?? params.roomBackingEscrowPubkey,
    relayerKeypair: params.relayerKeypair,
    memoExtra: params.matchId ? { match: params.matchId } : undefined,
  });
}

/**
 * Non-custodial Long/Short Player Backing wager:
 * 1. Short DB TX 1: validates open funded room, seated human target, tier lock, and backer embedded wallet (0 RPC).
 * 2. Off-TX: enforces `assertClearedEconomyEligibility`, broadcasts SPL stake from backer's embedded wallet
 *    directly to `roomBackingEscrowPubkey`, and waits for finalized confirmation.
 * 3. Short DB TX 2: records market + `backing_positions`, logs `tx_signature` to `onchain_economy_receipts`
 *    (`action_type = 'backing_bet'`), and consumes `cleared_provenance_allowance` (0 custodial hold).
 */
export async function placeDirectBackingBet(
  sql: Database,
  backerUserIdInput: string,
  roomIdInput: string,
  targetUserIdInput: string,
  targetTierInput: BackingTargetTier,
  sideInput: BackingSide,
  stakeAtomsInput: bigint | number | string,
  adapter: DirectBackingStakeAdapter,
  options?: { now?: number; sessionToken?: string },
): Promise<PlaceDirectBackingBetResult> {
  if (!isSolanaAddress(adapter.mint) || !isSolanaAddress(adapter.roomBackingEscrowPubkey)) {
    throw new PlayerBackingError(
      "BACKING_INVALID_INPUT",
      "Valid Solana mint and Room Backing Escrow address are required",
    );
  }
  if (!Number.isInteger(adapter.decimals) || adapter.decimals < 0 || adapter.decimals > 18) {
    throw new PlayerBackingError("BACKING_INVALID_INPUT", "Invalid SPL token decimals");
  }
  const tokenProgram = adapter.tokenProgram ?? SPL_TOKEN_PROGRAM_ID;

  const backerUserId = identifier(backerUserIdInput, "backerUserId");
  const roomId = identifier(roomIdInput, "roomId");
  const targetUserId = identifier(targetUserIdInput, "targetUserId");
  const tierCfg = assertValidTier(targetTierInput);
  const side = assertValidSide(sideInput);
  const stake = parsePositiveAtoms(stakeAtomsInput, "stakeAtoms");
  const now = assertValidTimestamp(options?.now ?? Date.now());

  if (backerUserId === targetUserId && side === "short") {
    throw new PlayerBackingError(
      "BACKING_SELF_SHORT_FORBIDDEN",
      "BACKING_SELF_SHORT_FORBIDDEN: Players cannot bet short on themselves",
    );
  }

  // Step 1 (Short DB TX 1): Preflight room, terms, seated human target, market state, and embedded wallet (0 RPC).
  const preflight = await adapter.transaction(async (tx) => {
    const [room] = await tx.query<{ id: string; status: string }>(
      "SELECT id, status FROM rooms WHERE id = $1 FOR SHARE",
      [roomId],
    );
    if (!room) {
      throw new PlayerBackingError("BACKING_ROOM_NOT_FOUND", `Backing room '${roomId}' not found`);
    }
    if (room.status !== "open") {
      throw new PlayerBackingError(
        "BACKING_ROOM_NOT_OPEN",
        `BACKING_ROOM_NOT_OPEN: Backing bets can only be placed while room '${roomId}' is open (status '${room.status}')`,
      );
    }

    const [terms] = await tx.query<{ room_id: string }>(
      "SELECT room_id FROM room_wager_terms WHERE room_id = $1 FOR SHARE",
      [roomId],
    );
    if (!terms) {
      throw new PlayerBackingError(
        "BACKING_ROOM_NOT_FUNDED",
        `BACKING_ROOM_NOT_FUNDED: Room '${roomId}' is not a funded clearing room`,
      );
    }

    const [seat] = await tx.query<{ user_id: string; is_bot: boolean }>(
      "SELECT user_id, is_bot FROM room_seats WHERE room_id = $1 AND user_id = $2 FOR SHARE",
      [roomId, targetUserId],
    );
    if (!seat || Boolean(seat.is_bot)) {
      throw new PlayerBackingError(
        "BACKING_TARGET_NOT_SEATED",
        `BACKING_TARGET_NOT_SEATED: Target user '${targetUserId}' is not a seated human player in room '${roomId}'`,
      );
    }

    const [existingMarket] = await tx.query<{
      target_tier: BackingTargetTier;
      status: BackingMarketStatus;
    }>(
      "SELECT target_tier, status FROM backing_markets WHERE room_id = $1 AND target_user_id = $2",
      [roomId, targetUserId],
    );
    if (existingMarket) {
      if (existingMarket.status !== "open") {
        throw new PlayerBackingError(
          "BACKING_MARKET_LOCKED",
          `BACKING_MARKET_LOCKED: Backing market for '${targetUserId}' is '${existingMarket.status}'`,
        );
      }
      if (existingMarket.target_tier !== tierCfg.tier) {
        throw new PlayerBackingError(
          "BACKING_TIER_MISMATCH",
          `BACKING_TIER_MISMATCH: Backing market for '${targetUserId}' is locked on tier '${existingMarket.target_tier}', not '${tierCfg.tier}'`,
        );
      }
    }

    const backerWallet = await resolvePlayerEmbeddedWallet(tx, backerUserId);
    return { backerWallet };
  });

  // Step 2 (Off-transaction): Provenance gate + direct SPL transfer to Room Backing Escrow.
  await assertClearedEconomyEligibility(sql, backerUserId, adapter.mint, stake, {
    readLiveSplBalance: adapter.readLiveSplBalance,
  });

  const confirmed = await adapter.broadcastAndConfirmStake({
    actionType: "backing_escrow_entry",
    idempotencyKey: `backing-bet:${roomId}:${targetUserId}:${backerUserId}:${now}`,
    roomId,
    targetUserId,
    targetTier: tierCfg.tier,
    side,
    backerUserId,
    backerWallet: preflight.backerWallet,
    roomBackingEscrowPubkey: adapter.roomBackingEscrowPubkey,
    mint: adapter.mint,
    decimals: adapter.decimals,
    tokenProgram,
    stakeAtoms: stake,
    sessionToken: options?.sessionToken,
  });

  if (
    !isWagerSignature(confirmed.txSignature) ||
    !Number.isSafeInteger(confirmed.slot) ||
    confirmed.slot < 1
  ) {
    throw new Error("Direct backing stake confirmation returned invalid signature or slot");
  }

  // Step 3 (Short DB TX 2): Persist backing pool + position, log receipt, and consume provenance (0 RPC).
  return adapter.transaction(async (tx) => {
    const [room] = await tx.query<{ id: string; status: string }>(
      "SELECT id, status FROM rooms WHERE id = $1 FOR SHARE",
      [roomId],
    );
    if (!room || room.status !== "open") {
      throw new PlayerBackingError(
        "BACKING_ROOM_NOT_OPEN",
        `BACKING_ROOM_NOT_OPEN: Room '${roomId}' is no longer open`,
      );
    }

    const [creditReg] = await tx.query<{ exists: boolean }>(
      "SELECT to_regclass('model_b_mortgages') IS NOT NULL AS exists",
    );
    let isLeveragedEntry = false;
    if (creditReg?.exists) {
      const creditRows = await tx.query<{ mortgage_id: string }>(
        `SELECT mortgage_id::text
           FROM model_b_mortgages
          WHERE user_id = $1
            AND status IN ('active', 'foreclosure_listed')
          LIMIT 1`,
        [targetUserId],
      );
      isLeveragedEntry = creditRows.length > 0;
    }

    type MarketRow = {
      market_id: string;
      target_tier: BackingTargetTier;
      target_progress_bps: number;
      is_leveraged_entry: boolean;
      long_pool_atoms: string;
      short_pool_atoms: string;
      status: BackingMarketStatus;
    };
    let [market] = await tx.query<MarketRow>(
      `SELECT market_id::text, target_tier, target_progress_bps, is_leveraged_entry,
              long_pool_atoms::text, short_pool_atoms::text, status
         FROM backing_markets
        WHERE room_id = $1 AND target_user_id = $2
        FOR UPDATE`,
      [roomId, targetUserId],
    );

    if (!market) {
      await tx.query(
        `INSERT INTO backing_markets (
           room_id, target_user_id, target_tier, target_progress_bps, is_leveraged_entry, status, created_at
         ) VALUES ($1, $2, $3, $4, $5, 'open', $6)
         ON CONFLICT (room_id, target_user_id) DO NOTHING`,
        [roomId, targetUserId, tierCfg.tier, tierCfg.targetProgressBps, isLeveragedEntry, now],
      );
      [market] = await tx.query<MarketRow>(
        `SELECT market_id::text, target_tier, target_progress_bps, is_leveraged_entry,
                long_pool_atoms::text, short_pool_atoms::text, status
           FROM backing_markets
          WHERE room_id = $1 AND target_user_id = $2
          FOR UPDATE`,
        [roomId, targetUserId],
      );
    }

    if (!market || market.status !== "open") {
      throw new PlayerBackingError(
        "BACKING_MARKET_LOCKED",
        `BACKING_MARKET_LOCKED: Backing market for '${targetUserId}' is '${market?.status ?? "missing"}'`,
      );
    }
    if (market.target_tier !== tierCfg.tier) {
      throw new PlayerBackingError(
        "BACKING_TIER_MISMATCH",
        `BACKING_TIER_MISMATCH: Backing market for '${targetUserId}' is locked on tier '${market.target_tier}', not '${tierCfg.tier}'`,
      );
    }

    const [updatedMarket] = await tx.query<{ long_pool_atoms: string; short_pool_atoms: string }>(
      side === "long"
        ? `UPDATE backing_markets
              SET long_pool_atoms = long_pool_atoms + $2::numeric
            WHERE market_id = $1::uuid
            RETURNING long_pool_atoms::text, short_pool_atoms::text`
        : `UPDATE backing_markets
              SET short_pool_atoms = short_pool_atoms + $2::numeric
            WHERE market_id = $1::uuid
            RETURNING long_pool_atoms::text, short_pool_atoms::text`,
      [market.market_id, stake.toString()],
    );

    const [insertedPos] = await tx.query<{ bet_id: string }>(
      `INSERT INTO backing_positions (market_id, backer_user_id, side, stake_atoms, created_at)
       VALUES ($1::uuid, $2, $3, $4::numeric, $5)
       RETURNING bet_id::text`,
      [market.market_id, backerUserId, side, stake.toString(), now],
    );

    await tx.query(
      "SELECT pg_advisory_xact_lock(hashtext('provenance-user:' || $1)::bigint)",
      [backerUserId],
    );
    await consumeProvenanceAllowance(tx, backerUserId, adapter.mint, stake, confirmed.txSignature, {
      slot: confirmed.slot,
      actionType: "backing_bet",
      now,
    });

    return {
      betId: insertedPos!.bet_id,
      marketId: market.market_id,
      roomId,
      targetUserId,
      targetTier: market.target_tier,
      targetProgressBps: Number(market.target_progress_bps),
      isLeveragedEntry: Boolean(market.is_leveraged_entry),
      side,
      stakeAtoms: stake.toString(),
      longPoolAtoms: updatedMarket!.long_pool_atoms,
      shortPoolAtoms: updatedMarket!.short_pool_atoms,
      createdAt: now,
      backerEmbeddedPubkey: preflight.backerWallet.address,
      roomBackingEscrowPubkey: adapter.roomBackingEscrowPubkey,
      mint: adapter.mint,
      txSignature: confirmed.txSignature,
      slot: confirmed.slot,
      custodialDeltaAtoms: "0",
    };
  });
}

/**
 * Locks all open backing markets when a funded clearing match starts (called inside doStartMatch).
 * Applies the Capped House Backstop (1.35x / 1.9x / 2.6x capped at 2x room entry_usd_micros)
 * when a market has Long liquidity but zero human Short liquidity at match start.
 */
export async function lockBackingMarketsForMatch(
  sql: Database,
  roomIdInput: string,
  matchIdInput: string,
  nowInput = Date.now(),
): Promise<LockBackingMarketsResult> {
  const roomId = identifier(roomIdInput, "roomId");
  const matchId = identifier(matchIdInput, "matchId");
  assertValidTimestamp(nowInput);

  const [reg] = await sql.query<{ has_markets: boolean; has_pools: boolean }>(
    `SELECT
       to_regclass('backing_markets') IS NOT NULL AS has_markets,
       to_regclass('economy_pools') IS NOT NULL AS has_pools`,
  );
  if (!reg?.has_markets) {
    return { lockedCount: 0, markets: [] };
  }

  const [terms] = await sql.query<{ entry_usd_micros: string }>(
    "SELECT entry_usd_micros::text FROM room_wager_terms WHERE room_id = $1 FOR SHARE",
    [roomId],
  );
  if (!terms) {
    return { lockedCount: 0, markets: [] };
  }

  const openMarkets = await sql.query<{
    market_id: string;
    target_user_id: string;
    target_tier: BackingTargetTier;
    target_progress_bps: number;
    long_pool_atoms: string;
    short_pool_atoms: string;
  }>(
    `SELECT market_id::text, target_user_id, target_tier, target_progress_bps,
            long_pool_atoms::text, short_pool_atoms::text
     FROM backing_markets
     WHERE room_id = $1 AND status = 'open'
     ORDER BY market_id
     FOR UPDATE`,
    [roomId],
  );
  if (openMarkets.length === 0) {
    return { lockedCount: 0, markets: [] };
  }

  const hardCap = BACKING_HOUSE_BACKSTOP_ENTRY_MULTIPLIER * BigInt(terms.entry_usd_micros);
  const needsHouseBackstop = openMarkets.some(
    (m) => BigInt(m.long_pool_atoms) > 0n && BigInt(m.short_pool_atoms) === 0n,
  );

  let availableHousePool = 0n;
  if (needsHouseBackstop && reg.has_pools) {
    const [houseRow] = await sql.query<{ amount: string }>(
      "SELECT amount::text FROM economy_pools WHERE pool = 'house' FOR UPDATE",
    );
    availableHousePool = BigInt(houseRow?.amount ?? "0");
  }

  const lockedSummaries: LockedBackingMarketSummary[] = [];
  let totalDeductedFromHouse = 0n;

  for (const m of openMarkets) {
    const longPool = BigInt(m.long_pool_atoms);
    const shortPool = BigInt(m.short_pool_atoms);
    const tierCfg = BACKING_TIER_CONFIG[m.target_tier];

    let houseBackstop = 0n;
    if (longPool > 0n && shortPool === 0n && availableHousePool > 0n) {
      const targetProfit = (longPool * BigInt(tierCfg.houseProfitBps)) / 10_000n;
      const cappedByEntry = minBigInt(targetProfit, hardCap);
      houseBackstop = minBigInt(cappedByEntry, availableHousePool);
      availableHousePool -= houseBackstop;
      totalDeductedFromHouse += houseBackstop;
    }

    // Set match_id, house_backstop_atoms, and status = 'locked' in a single UPDATE
    // while OLD.status = 'open' so protect_backing_markets permits setting the backstop.
    await sql.query(
      `UPDATE backing_markets
       SET match_id = $2,
           house_backstop_atoms = $3::numeric,
           status = 'locked'
       WHERE market_id = $1::uuid AND status = 'open'`,
      [m.market_id, matchId, houseBackstop.toString()],
    );

    lockedSummaries.push({
      marketId: m.market_id,
      targetUserId: m.target_user_id,
      targetTier: m.target_tier,
      targetProgressBps: Number(m.target_progress_bps),
      longPoolAtoms: m.long_pool_atoms,
      shortPoolAtoms: m.short_pool_atoms,
      houseBackstopAtoms: houseBackstop.toString(),
    });
  }

  if (totalDeductedFromHouse > 0n && reg.has_pools) {
    await sql.query(
      "UPDATE economy_pools SET amount = amount - $1::numeric WHERE pool = 'house'",
      [totalDeductedFromHouse.toString()],
    );
  }

  return {
    lockedCount: lockedSummaries.length,
    markets: lockedSummaries,
  };
}

/**
 * Settles (or cleanly voids/refunds on voided-early-forfeit) all locked backing markets
 * belonging to a match inside the clearing settlement transaction.
 */
export async function settleBackingMarketsForMatch(
  sql: Database,
  matchIdInput: string,
  state: GameState,
  nowInput = Date.now(),
  options?: {
    outcomeStatus?: "awaiting-verifier" | "voided-early-forfeit";
    accountsPreLocked?: boolean;
    directSettlement?: DirectBackingSettlementOptions;
  },
): Promise<SettleBackingMarketsResult> {
  const matchId = identifier(matchIdInput, "matchId");
  const now = assertValidTimestamp(nowInput);
  const directSettlement = options?.directSettlement;
  if (directSettlement) {
    if (!isSolanaAddress(directSettlement.mint) || !isSolanaAddress(directSettlement.epochTreasuryPubkey)) {
      throw new PlayerBackingError(
        "BACKING_INVALID_INPUT",
        "Direct backing settlement requires valid Solana mint and epochTreasuryPubkey",
      );
    }
  }

  const [reg] = await sql.query<{ has_markets: boolean; has_pools: boolean; has_intents: boolean }>(
    `SELECT
       to_regclass('backing_markets') IS NOT NULL AS has_markets,
       to_regclass('economy_pools') IS NOT NULL AS has_pools,
       to_regclass('wager_settlement_intents') IS NOT NULL AS has_intents`,
  );
  if (!reg?.has_markets) {
    return { settledCount: 0, voidedCount: 0, markets: [] };
  }

  // Read-only participant discovery so economy_accounts (ORDER BY user_id COLLATE "C")
  // can be locked strictly BEFORE backing_markets FOR UPDATE.
  const discoveredMarkets = await sql.query<{ market_id: string; target_user_id: string }>(
    `SELECT market_id::text, target_user_id
     FROM backing_markets
     WHERE match_id = $1 AND status = 'locked'
     ORDER BY market_id`,
    [matchId],
  );
  if (discoveredMarkets.length === 0) {
    return { settledCount: 0, voidedCount: 0, markets: [] };
  }

  const discoveredBackers = await sql.query<{ backer_user_id: string }>(
    `SELECT DISTINCT backer_user_id
     FROM backing_positions
     WHERE market_id = ANY($1::uuid[])`,
    [discoveredMarkets.map((m) => m.market_id)],
  );

  const userIdSet = new Set<string>();
  for (const m of discoveredMarkets) userIdSet.add(m.target_user_id);
  for (const p of discoveredBackers) userIdSet.add(p.backer_user_id);
  const sortedUserIds = [...userIdSet].sort();

  for (const uid of sortedUserIds) {
    await sql.query("INSERT INTO economy_accounts(user_id) VALUES ($1) ON CONFLICT DO NOTHING", [uid]);
  }
  if (!options?.accountsPreLocked && sortedUserIds.length > 0) {
    await sql.query(
      'SELECT user_id FROM economy_accounts WHERE user_id = ANY($1::text[]) ORDER BY user_id COLLATE "C" FOR UPDATE',
      [sortedUserIds],
    );
  }

  const markets = await sql.query<{
    market_id: string;
    room_id: string;
    target_user_id: string;
    target_tier: BackingTargetTier;
    target_progress_bps: number;
    is_leveraged_entry: boolean;
    long_pool_atoms: string;
    short_pool_atoms: string;
    house_backstop_atoms: string;
  }>(
    `SELECT market_id::text, room_id, target_user_id, target_tier, target_progress_bps,
            is_leveraged_entry, long_pool_atoms::text, short_pool_atoms::text,
            house_backstop_atoms::text
     FROM backing_markets
     WHERE match_id = $1 AND status = 'locked'
     ORDER BY market_id
     FOR UPDATE`,
    [matchId],
  );
  if (markets.length === 0) {
    return { settledCount: 0, voidedCount: 0, markets: [] };
  }

  let isVoidedEarlyForfeit = false;
  if (options?.outcomeStatus !== undefined) {
    isVoidedEarlyForfeit = options.outcomeStatus === "voided-early-forfeit";
  } else if (reg.has_intents) {
    const [intent] = await sql.query<{ status: string }>(
      "SELECT status FROM wager_settlement_intents WHERE match_id = $1 LIMIT 1",
      [matchId],
    );
    isVoidedEarlyForfeit = intent?.status === "voided-early-forfeit";
  }

  const marketIds = markets.map((m) => m.market_id);
  const positions = await sql.query<{
    bet_id: string;
    market_id: string;
    backer_user_id: string;
    side: BackingSide;
    stake_atoms: string;
  }>(
    `SELECT bet_id::text, market_id::text, backer_user_id, side, stake_atoms::text
     FROM backing_positions
     WHERE market_id = ANY($1::uuid[])
     ORDER BY market_id, created_at ASC, bet_id ASC
     FOR UPDATE`,
    [marketIds],
  );

  const needsHousePoolLock = markets.some((m) => BigInt(m.house_backstop_atoms) > 0n);
  if (needsHousePoolLock && reg.has_pools) {
    await sql.query("SELECT pool FROM economy_pools WHERE pool = 'house' FOR UPDATE");
  }

  const epochId = await resolveOpenBackingEpoch(sql, now);

  const accountDeltas = new Map<string, { credit: bigint; release: bigint }>();
  const addDelta = (userId: string, credit: bigint, release: bigint) => {
    const cur = accountDeltas.get(userId) ?? { credit: 0n, release: 0n };
    cur.credit += credit;
    cur.release += release;
    accountDeltas.set(userId, cur);
  };

  let totalHousePoolCredit = 0n;
  let settledCount = 0;
  let voidedCount = 0;
  const receipts: SettledBackingMarketReceipt[] = [];
  const queuedDirectTransfers: Array<{
    userId: string;
    overridePubkey?: string;
    amountAtoms: bigint;
    idempotencyKey: string;
    label: string;
  }> = [];

  for (const m of markets) {
    const marketPositions = positions.filter((p) => p.market_id === m.market_id);
    const longPositions = marketPositions.filter((p) => p.side === "long");
    const shortPositions = marketPositions.filter((p) => p.side === "short");

    const longPool = BigInt(m.long_pool_atoms);
    const shortPool = BigInt(m.short_pool_atoms);
    const houseBackstop = BigInt(m.house_backstop_atoms);
    const { finalNetWorthMm, achievedProgressBps } = computeAchievedProgressBps(state, m.target_user_id);

    const isUnbackedOneSided = longPool === 0n || (shortPool === 0n && houseBackstop === 0n);

    if (isVoidedEarlyForfeit || isUnbackedOneSided) {
      // Void flow: refund every stake cleanly, return any house backstop, zero rake & zero captain's cut.
      for (const p of marketPositions) {
        const stake = BigInt(p.stake_atoms);
        await sql.query(
          "UPDATE backing_positions SET payout_atoms = $2::numeric WHERE bet_id = $1::uuid",
          [p.bet_id, stake.toString()],
        );
        addDelta(p.backer_user_id, stake, stake);
        if (directSettlement && stake > 0n) {
          queuedDirectTransfers.push({
            userId: p.backer_user_id,
            amountAtoms: stake,
            idempotencyKey: `backing-payout:${matchId}:${m.market_id}:bet:${p.bet_id}`,
            label: "backing refund",
          });
        }
      }
      if (houseBackstop > 0n) {
        totalHousePoolCredit += houseBackstop;
      }

      await sql.query("UPDATE backing_markets SET status = 'voided' WHERE market_id = $1::uuid", [
        m.market_id,
      ]);
      await sql.query(
        `INSERT INTO backing_settlement_receipts (
           market_id, final_net_worth_mm, achieved_progress_bps, winning_side,
           house_rake_atoms, captains_cut_atoms, epoch_id, settled_at
         ) VALUES ($1::uuid, $2, $3, 'void', 0, 0, $4, $5)`,
        [m.market_id, finalNetWorthMm, achievedProgressBps, epochId, now],
      );

      voidedCount += 1;
      receipts.push({
        marketId: m.market_id,
        targetUserId: m.target_user_id,
        targetTier: m.target_tier,
        targetProgressBps: Number(m.target_progress_bps),
        finalNetWorthMm,
        achievedProgressBps,
        winningSide: "void",
        houseRakeAtoms: "0",
        captainsCutAtoms: "0",
        houseBackstopAtoms: houseBackstop.toString(),
        epochId,
        settledAt: now,
      });
      continue;
    }

    const winningSide: "long" | "short" =
      achievedProgressBps >= Number(m.target_progress_bps) ? "long" : "short";

    let houseRake = 0n;
    let captainsCut = 0n;

    if (winningSide === "long") {
      const losingPool = shortPool + houseBackstop;
      houseRake = (losingPool * BigInt(BACKING_HOUSE_RAKE_BPS)) / 10_000n;
      const longNetProfitPool = losingPool - houseRake;
      captainsCut = (longNetProfitPool * BigInt(BACKING_CAPTAINS_CUT_BPS)) / 10_000n;
      const distributableProfit = longNetProfitPool - captainsCut;

      if (captainsCut > 0n) {
        addDelta(m.target_user_id, captainsCut, 0n);
        if (directSettlement) {
          queuedDirectTransfers.push({
            userId: m.target_user_id,
            amountAtoms: captainsCut,
            idempotencyKey: `backing-captain:${matchId}:${m.market_id}:${m.target_user_id}`,
            label: "captain cut",
          });
        }
      }

      let allocatedProfit = 0n;
      for (let i = 0; i < longPositions.length; i++) {
        const pos = longPositions[i]!;
        const stake = BigInt(pos.stake_atoms);
        const share =
          i === longPositions.length - 1
            ? distributableProfit - allocatedProfit
            : (distributableProfit * stake) / longPool;
        allocatedProfit += share;
        const payout = stake + share;
        if (payout > 0n) {
          await sql.query(
            "UPDATE backing_positions SET payout_atoms = $2::numeric WHERE bet_id = $1::uuid",
            [pos.bet_id, payout.toString()],
          );
          if (directSettlement) {
            queuedDirectTransfers.push({
              userId: pos.backer_user_id,
              amountAtoms: payout,
              idempotencyKey: `backing-payout:${matchId}:${m.market_id}:bet:${pos.bet_id}`,
              label: "winning long payout",
            });
          }
        }
        addDelta(pos.backer_user_id, payout, stake);
      }

      for (const pos of shortPositions) {
        addDelta(pos.backer_user_id, 0n, BigInt(pos.stake_atoms));
      }
    } else {
      // Short wins: Captain receives 0%, 5% rake taken from Long pool, remainder goes to Short pool (or House backstop).
      const losingPool = longPool;
      houseRake = (losingPool * BigInt(BACKING_HOUSE_RAKE_BPS)) / 10_000n;
      captainsCut = 0n;
      const distributableProfit = losingPool - houseRake;

      for (const pos of longPositions) {
        addDelta(pos.backer_user_id, 0n, BigInt(pos.stake_atoms));
      }

      if (shortPool > 0n) {
        let allocatedProfit = 0n;
        for (let i = 0; i < shortPositions.length; i++) {
          const pos = shortPositions[i]!;
          const stake = BigInt(pos.stake_atoms);
          const share =
            i === shortPositions.length - 1
              ? distributableProfit - allocatedProfit
              : (distributableProfit * stake) / shortPool;
          allocatedProfit += share;
          const payout = stake + share;
          if (payout > 0n) {
            await sql.query(
              "UPDATE backing_positions SET payout_atoms = $2::numeric WHERE bet_id = $1::uuid",
              [pos.bet_id, payout.toString()],
            );
            if (directSettlement) {
              queuedDirectTransfers.push({
                userId: pos.backer_user_id,
                amountAtoms: payout,
                idempotencyKey: `backing-payout:${matchId}:${m.market_id}:bet:${pos.bet_id}`,
                label: "winning short payout",
              });
            }
          }
          addDelta(pos.backer_user_id, payout, stake);
        }
        if (houseBackstop > 0n) {
          totalHousePoolCredit += houseBackstop;
        }
      } else {
        // House Backstop was the sole Short side: reclaim reserved backstop + distributable Long pool profit.
        totalHousePoolCredit += houseBackstop + distributableProfit;
      }
    }

    if (directSettlement && houseRake > 0n) {
      queuedDirectTransfers.push({
        userId: BACKING_EPOCH_TREASURY_USER_ID,
        overridePubkey: directSettlement.epochTreasuryPubkey,
        amountAtoms: houseRake,
        idempotencyKey: `backing-rake:${matchId}:${m.market_id}`,
        label: "epoch treasury rake",
      });
    }

    await sql.query("UPDATE backing_markets SET status = 'settled' WHERE market_id = $1::uuid", [
      m.market_id,
    ]);
    await sql.query(
      `INSERT INTO backing_settlement_receipts (
         market_id, final_net_worth_mm, achieved_progress_bps, winning_side,
         house_rake_atoms, captains_cut_atoms, epoch_id, settled_at
       ) VALUES ($1::uuid, $2, $3, $4, $5::numeric, $6::numeric, $7, $8)`,
      [
        m.market_id,
        finalNetWorthMm,
        achievedProgressBps,
        winningSide,
        houseRake.toString(),
        captainsCut.toString(),
        epochId,
        now,
      ],
    );

    settledCount += 1;
    receipts.push({
      marketId: m.market_id,
      targetUserId: m.target_user_id,
      targetTier: m.target_tier,
      targetProgressBps: Number(m.target_progress_bps),
      finalNetWorthMm,
      achievedProgressBps,
      winningSide,
      houseRakeAtoms: houseRake.toString(),
      captainsCutAtoms: captainsCut.toString(),
      houseBackstopAtoms: houseBackstop.toString(),
      epochId,
      settledAt: now,
    });
  }

  let directPayoutsQueued = 0;
  if (directSettlement) {
    const [outboxReg] = await sql.query<{ has_outbox: boolean; has_embedded: boolean }>(
      `SELECT
         to_regclass('direct_payout_outbox') IS NOT NULL AS has_outbox,
         to_regclass('player_embedded_wallets') IS NOT NULL AS has_embedded`,
    );

    const recipientUserIds = [
      ...new Set(queuedDirectTransfers.filter((t) => !t.overridePubkey).map((t) => t.userId)),
    ].sort();
    const embeddedByUser = new Map<string, string>();
    if (outboxReg?.has_embedded && recipientUserIds.length > 0) {
      const embeddedRows = await sql.query<{ player_id: string; address: string }>(
        `SELECT player_id, address
           FROM player_embedded_wallets
          WHERE player_id = ANY($1::text[])
            AND status = 'ready'
            AND address IS NOT NULL`,
        [recipientUserIds],
      );
      for (const r of embeddedRows) {
        embeddedByUser.set(r.player_id, r.address);
      }
    }

    if (outboxReg?.has_outbox) {
      for (const item of queuedDirectTransfers) {
        if (item.amountAtoms <= 0n) continue;
        const destPubkey = item.overridePubkey ?? embeddedByUser.get(item.userId);
        if (!destPubkey) {
          if (directSettlement.requireEmbeddedPayoutWallets) {
            throw new Error(
              `Embedded Solana wallet is not ready for backing ${item.label} recipient ${item.userId}`,
            );
          }
          continue;
        }
        const inserted = await sql.query<{ payout_id: string }>(
          `INSERT INTO direct_payout_outbox (
             match_id, user_id, destination_embedded_pubkey, mint,
             gross_atoms, clearing_fee_atoms, net_payout_atoms,
             status, idempotency_key, created_at
           )
           VALUES ($1, $2, $3, $4, $5::numeric, 0, $5::numeric, 'queued', $6, $7)
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING payout_id::text AS payout_id`,
          [
            matchId,
            item.userId,
            destPubkey,
            directSettlement.mint,
            item.amountAtoms.toString(),
            item.idempotencyKey,
            now,
          ],
        );
        if (inserted.length > 0) {
          directPayoutsQueued += 1;
        }
      }
    }

    // Release any legacy reserved balances without crediting custodial economy_accounts.
    for (const uid of sortedUserIds) {
      const delta = accountDeltas.get(uid);
      if (!delta || delta.release === 0n) continue;
      await sql.query(
        `UPDATE economy_accounts
            SET reserved = reserved - LEAST(reserved, $2::numeric)
          WHERE user_id = $1`,
        [uid, delta.release.toString()],
      );
    }
  } else {
    // Apply net cleared-funds credits & reserved stake releases in canonical COLLATE "C" order.
    for (const uid of sortedUserIds) {
      const delta = accountDeltas.get(uid);
      if (!delta || (delta.credit === 0n && delta.release === 0n)) continue;
      await sql.query(
        `UPDATE economy_accounts
         SET available = available + $2::numeric,
             eligible_winnings = eligible_winnings + $2::numeric,
             reserved = reserved - $3::numeric
         WHERE user_id = $1`,
        [uid, delta.credit.toString(), delta.release.toString()],
      );
    }
  }

  if (totalHousePoolCredit > 0n && reg.has_pools) {
    await sql.query(
      "UPDATE economy_pools SET amount = amount + $1::numeric WHERE pool = 'house'",
      [totalHousePoolCredit.toString()],
    );
  }

  return {
    settledCount,
    voidedCount,
    markets: receipts,
    ...(directSettlement ? { directPayoutsQueued } : {}),
  };
}

/**
 * Worker entrypoint used by `jobs.server.ts` to broadcast direct SPL payouts for settled
 * Player Backing markets (winning backers + 7.5% Captain's Cut + 5% Epoch Treasury rake).
 */
export async function processBackingPayoutOutbox(
  sql: Sql,
  adapter: DirectPayoutAdapter | undefined,
  now: number,
): Promise<{ confirmed: number; pending: number; failed: number }> {
  return processDirectPayoutOutbox(sql, adapter, now, { idempotencyPrefix: "backing-" });
}

export interface SeatBackingSnapshot {
  userId: string;
  bankerTier: number;
  bankerTierName: string;
  reputationScore: number;
  wins: number;
  totalGames: number;
  winRatePct: number;
  isLeveragedEntry: boolean;
  backingMarket: SeatBackingMarketView | null;
}

export interface BackingSlipContextView {
  roomId: string;
  targetUserId: string;
  entryUsdMicros: string;
  availableClearedAtoms: string;
  market: SeatBackingMarketView | null;
  userLongStakeAtoms: string;
  userShortStakeAtoms: string;
  isLeveragedEntry: boolean;
}

/**
 * Reads batched Banker Tier, reputation, win rate, leveraged credit entry flag,
 * and open backing market state for seated human players in a room.
 */
export async function readRoomBackingSnapshots(
  sql: Database,
  roomId: string,
  humanUserIds: string[],
): Promise<Map<string, SeatBackingSnapshot>> {
  const result = new Map<string, SeatBackingSnapshot>();
  const uniqueIds = [...new Set(humanUserIds.filter((id) => Boolean(id)))];
  if (uniqueIds.length === 0) return result;

  const [reg] = await sql.query<{
    has_wallets: boolean;
    has_model_b: boolean;
    has_markets: boolean;
  }>(
    `SELECT
       to_regclass('wallets') IS NOT NULL AS has_wallets,
       to_regclass('model_b_mortgages') IS NOT NULL AS has_model_b,
       to_regclass('backing_markets') IS NOT NULL AS has_markets`,
  );

  const walletMap = new Map<
    string,
    { bankerTier: number; reputationScore: number; wins: number; totalGames: number }
  >();
  if (reg?.has_wallets) {
    const wRows = await sql.query<{
      user_id: string;
      banker_tier: number;
      reputation_score: number;
      wins: number;
      total_games: number;
    }>(
      `SELECT user_id, banker_tier, reputation_score, wins, total_games
       FROM wallets
       WHERE user_id = ANY($1::text[])`,
      [uniqueIds],
    );
    for (const w of wRows) {
      walletMap.set(w.user_id, {
        bankerTier: Number(w.banker_tier ?? 0),
        reputationScore: Number(w.reputation_score ?? 0),
        wins: Number(w.wins ?? 0),
        totalGames: Number(w.total_games ?? 0),
      });
    }
  }

  const leveragedSet = new Set<string>();
  if (reg?.has_model_b) {
    const creditRows = await sql.query<{ user_id: string }>(
      `SELECT DISTINCT user_id
       FROM model_b_mortgages
       WHERE user_id = ANY($1::text[])
         AND status IN ('active', 'foreclosure_listed')`,
      [uniqueIds],
    );
    for (const r of creditRows) leveragedSet.add(r.user_id);
  }

  const marketMap = new Map<string, SeatBackingMarketView>();
  if (reg?.has_markets) {
    const mRows = await sql.query<{
      market_id: string;
      target_user_id: string;
      target_tier: BackingTargetTier;
      target_progress_bps: number;
      is_leveraged_entry: boolean;
      long_pool_atoms: string;
      short_pool_atoms: string;
      house_backstop_atoms: string;
      status: BackingMarketStatus;
    }>(
      `SELECT market_id::text, target_user_id, target_tier, target_progress_bps,
              is_leveraged_entry, long_pool_atoms::text, short_pool_atoms::text,
              house_backstop_atoms::text, status
       FROM backing_markets
       WHERE room_id = $1 AND target_user_id = ANY($2::text[])`,
      [roomId, uniqueIds],
    );
    for (const m of mRows) {
      marketMap.set(m.target_user_id, {
        marketId: m.market_id,
        targetTier: m.target_tier,
        targetProgressBps: Number(m.target_progress_bps),
        isLeveragedEntry: Boolean(m.is_leveraged_entry),
        longPoolAtoms: m.long_pool_atoms,
        shortPoolAtoms: m.short_pool_atoms,
        houseBackstopAtoms: m.house_backstop_atoms,
        status: m.status,
      });
    }
  }

  for (const uid of uniqueIds) {
    const w = walletMap.get(uid) ?? { bankerTier: 0, reputationScore: 0, wins: 0, totalGames: 0 };
    const effectiveTier = resolveEffectiveBankerTier(w.bankerTier, w.reputationScore);
    const tierTerms = getCreditTermsForTier(effectiveTier);
    const market = marketMap.get(uid) ?? null;
    const winRatePct = w.totalGames > 0 ? Math.round((w.wins / w.totalGames) * 100) : 0;
    result.set(uid, {
      userId: uid,
      bankerTier: effectiveTier,
      bankerTierName: tierTerms.name,
      reputationScore: w.reputationScore,
      wins: w.wins,
      totalGames: w.totalGames,
      winRatePct,
      isLeveragedEntry: leveragedSet.has(uid) || Boolean(market?.isLeveragedEntry),
      backingMarket: market,
    });
  }

  return result;
}

/**
 * Reads viewer cleared funds and live market context for opening the Player Backing Slip dialog.
 */
export async function readBackingSlipContext(
  sql: Database,
  viewerUserIdInput: string,
  roomIdInput: string,
  targetUserIdInput: string,
): Promise<BackingSlipContextView> {
  const viewerUserId = identifier(viewerUserIdInput, "viewerUserId");
  const roomId = identifier(roomIdInput, "roomId");
  const targetUserId = identifier(targetUserIdInput, "targetUserId");

  const [terms] = await sql.query<{ entry_usd_micros: string }>(
    "SELECT entry_usd_micros::text FROM room_wager_terms WHERE room_id = $1",
    [roomId],
  );
  const entryUsdMicros = terms?.entry_usd_micros ?? "0";

  const [reg] = await sql.query<{
    has_accounts: boolean;
    has_markets: boolean;
    has_positions: boolean;
    has_model_b: boolean;
  }>(
    `SELECT
       to_regclass('economy_accounts') IS NOT NULL AS has_accounts,
       to_regclass('backing_markets') IS NOT NULL AS has_markets,
       to_regclass('backing_positions') IS NOT NULL AS has_positions,
       to_regclass('model_b_mortgages') IS NOT NULL AS has_model_b`,
  );

  let availableClearedAtoms = "0";
  if (reg?.has_accounts) {
    const [acct] = await sql.query<{ available: string; eligible_winnings: string }>(
      "SELECT available::text, eligible_winnings::text FROM economy_accounts WHERE user_id = $1",
      [viewerUserId],
    );
    if (acct) {
      const a = BigInt(acct.available);
      const e = BigInt(acct.eligible_winnings);
      const cleared = a < e ? a : e;
      availableClearedAtoms = (cleared > 0n ? cleared : 0n).toString();
    }
  }

  let isLeveragedEntry = false;
  if (reg?.has_model_b) {
    const creditRows = await sql.query<{ mortgage_id: string }>(
      `SELECT mortgage_id::text
       FROM model_b_mortgages
       WHERE user_id = $1
         AND status IN ('active', 'foreclosure_listed')
       LIMIT 1`,
      [targetUserId],
    );
    isLeveragedEntry = creditRows.length > 0;
  }

  let market: SeatBackingMarketView | null = null;
  let userLongStakeAtoms = "0";
  let userShortStakeAtoms = "0";

  if (reg?.has_markets) {
    const [m] = await sql.query<{
      market_id: string;
      target_tier: BackingTargetTier;
      target_progress_bps: number;
      is_leveraged_entry: boolean;
      long_pool_atoms: string;
      short_pool_atoms: string;
      house_backstop_atoms: string;
      status: BackingMarketStatus;
    }>(
      `SELECT market_id::text, target_tier, target_progress_bps, is_leveraged_entry,
              long_pool_atoms::text, short_pool_atoms::text, house_backstop_atoms::text, status
       FROM backing_markets
       WHERE room_id = $1 AND target_user_id = $2
       LIMIT 1`,
      [roomId, targetUserId],
    );
    if (m) {
      market = {
        marketId: m.market_id,
        targetTier: m.target_tier,
        targetProgressBps: Number(m.target_progress_bps),
        isLeveragedEntry: Boolean(m.is_leveraged_entry),
        longPoolAtoms: m.long_pool_atoms,
        shortPoolAtoms: m.short_pool_atoms,
        houseBackstopAtoms: m.house_backstop_atoms,
        status: m.status,
      };
      if (m.is_leveraged_entry) isLeveragedEntry = true;

      if (reg?.has_positions) {
        const posSums = await sql.query<{ side: BackingSide; total: string }>(
          `SELECT side, COALESCE(SUM(stake_atoms), 0)::text AS total
           FROM backing_positions
           WHERE market_id = $1::uuid AND backer_user_id = $2
           GROUP BY side`,
          [m.market_id, viewerUserId],
        );
        for (const r of posSums) {
          if (r.side === "long") userLongStakeAtoms = r.total;
          else if (r.side === "short") userShortStakeAtoms = r.total;
        }
      }
    }
  }

  return {
    roomId,
    targetUserId,
    entryUsdMicros,
    availableClearedAtoms,
    market,
    userLongStakeAtoms,
    userShortStakeAtoms,
    isLeveragedEntry,
  };
}
