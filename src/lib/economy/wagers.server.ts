import { randomUUID } from "node:crypto";
import type { Sql } from "../db.ts";
import { assetValue } from "../game/rules.ts";
import { STARTING_CASH, TOKENS, type GameState, type TokenId } from "../game/types.ts";
import { isSolanaAddress, formatUnits, type SolanaNetwork } from "../solana/network.ts";
import { isWagerSignature, isSupportedTokenProgram, verifyFinalizedSplMovement, type WagerRpc } from "../solana/helius-wagers.server.ts";
import { MAX_WAGER_PRICE_AGE_MS, validateWagerPrice, type WagerPrice } from "../solana/wager-prices.server.ts";
import { assertEqualUsd, displayUsd, exactTokenAtoms, fraction, positive } from "./wager-values.ts";
import { loadUsernamesById, resolveRoomAccount } from "../rave/player-identity.server.ts";
import type { ClearingReceiptView } from "../rave/types.ts";
import type { BasketPlan } from "./basket-settlement.ts";
import { addUsd, exactUsd, type ExactUsd } from "./basket-values.ts";
import { computeEscrowPotAccounting, escrowService } from "./escrow.server.ts";

type Database = Pick<Sql, "query">;
export interface ApprovedWagerToken {
  network: SolanaNetwork; mint: string; version: string; symbol: string; decimals: number; token_program: string;
  /** House slot rows sort first; an unissued house token has no row at all. */
  house: boolean;
}
export type ClearingMode = "public_clearing" | "friend_clearing";
export const CLEARING_FEE_BPS = { public_clearing: 500, friend_clearing: 900 } as const satisfies Record<ClearingMode, number>;
export const FRIEND_CLEARING_DAILY_CAP = 5;
export const FRIEND_CLEARING_WINDOW_MS = 24 * 60 * 60 * 1000;
export const PUBLIC_ANTI_SNIPE_FRIEND_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const PUBLIC_ANTI_SNIPE_PUBLIC_WINDOW_MS = 24 * 60 * 60 * 1000;
export const MIN_CLEARING_ROUNDS = { public_clearing: 10, friend_clearing: 12 } as const satisfies Record<ClearingMode, number>;

export function completedFullRounds(state: Pick<GameState, "turnsPlayed" | "players">): number {
  const playerCount = state.players.length;
  if (playerCount <= 0) return 0;
  const turns = Math.max(0, Number(state.turnsPlayed ?? 0));
  return Math.floor(turns / playerCount);
}

export function meetsMinimumClearingFloor(
  clearingMode: ClearingMode,
  state: Pick<GameState, "turnsPlayed" | "players">,
): { met: boolean; completedRounds: number; requiredRounds: number } {
  const requiredRounds = MIN_CLEARING_ROUNDS[clearingMode];
  const completedRounds = completedFullRounds(state);
  return { met: completedRounds >= requiredRounds, completedRounds, requiredRounds };
}
export type ClearingGuardErrorCode =
  | "FRIEND_CLEARING_CAP_REACHED"
  | "PUBLIC_ANTI_SNIPE_FRIEND_COOLDOWN"
  | "PUBLIC_ANTI_SNIPE_PUBLIC_COOLDOWN";
export class ClearingGuardError extends Error {
  readonly code: ClearingGuardErrorCode;
  readonly details?: Record<string, unknown>;
  constructor(code: ClearingGuardErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = "ClearingGuardError";
    this.code = code;
    this.details = details;
  }
}
export function clearingFeeBpsForMode(mode: ClearingMode): 500 | 900 {
  if (mode === "public_clearing") return CLEARING_FEE_BPS.public_clearing;
  if (mode === "friend_clearing") return CLEARING_FEE_BPS.friend_clearing;
  throw new Error("Unsupported clearing mode");
}
export interface WagerTerms {
  room_id: string; network: SolanaNetwork; escrow_program: string; entry_usd_micros: string; version: string;
  clearing_mode: ClearingMode; clearing_fee_bps: number;
}
export interface WagerQuote {
  id: string; roomId: string; userId: string; wallet: string; token: ApprovedWagerToken;
  terms: WagerTerms; tokenAtoms: string; price: WagerPrice; issuedAt: number; expiresAt: number;
}
export interface VerifiedWagerDeposit {
  source: "helius-finalized-escrow"; finalized: true; custody: "retained-in-escrow";
  operationId: string; roomId: string; userId: string; wallet: string; network: SolanaNetwork;
  mint: string; decimals: number; tokenAtoms: string; escrowProgram: string;
  signature: string; slot: number; blockTime: number;
  sourceTokenAccount: string; vaultTokenAccount: string; vaultOwner: string;
}
export interface WagerAdapters {
  enabled: boolean;
  network: SolanaNetwork | null;
  escrowProgram: string | null;
  /** Reviewed program must enforce locked quote/operation IDs and support custody,
   * exact-asset refunds and separately reviewed multi-asset settlement. */
  supportsMultiAssetEscrow: boolean;
  /** Tests may supply a deterministic clock; never browser input. */
  now?: () => number;
  readPrice(token: ApprovedWagerToken, now: number): Promise<WagerPrice>;
  verifyDeposit(quote: WagerQuote, signature: string): Promise<VerifiedWagerDeposit>;
  rpc: WagerRpc;
  onchainIdempotency: boolean;
  submitRefund(operation: WagerRefund): Promise<{ signature: string }>;
  confirmRefund(operation: WagerRefund): Promise<"confirmed" | "failed" | "pending">;
  transaction<T>(work: (sql: Database) => Promise<T>): Promise<T>;
}
export interface WagerRefund {
  operationId: string; network: SolanaNetwork; mint: string; decimals: number;
  amount: string; destination: string; userId: string; signature: string | null;
}
export function assertWagerAdapters(adapters: WagerAdapters): void {
  if (!adapters.enabled || !adapters.supportsMultiAssetEscrow || !adapters.onchainIdempotency || adapters.network !== "mainnet-beta"
    || typeof adapters.submitRefund !== "function" || typeof adapters.confirmRefund !== "function"
    || !adapters.escrowProgram || !isSolanaAddress(adapters.escrowProgram)) throw new Error("Multi-token wagering requires the reviewed escrow, refund and settlement integration");
}
function json<T>(value: unknown): T { return (typeof value === "string" ? JSON.parse(value) : value) as T; }
function time(now: number) { if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid acceptance time"); }
export async function wagerTerms(sql: Database, roomId: string): Promise<WagerTerms | null> {
  const [terms] = await sql.query<WagerTerms>(
    "SELECT room_id,network,escrow_program,entry_usd_micros::text,version,clearing_mode,clearing_fee_bps FROM room_wager_terms WHERE room_id=$1",
    [roomId],
  );
  return terms ? { ...terms, clearing_fee_bps: Number(terms.clearing_fee_bps) } : null;
}
export async function supportedWagerTokens(sql: Database, network?: SolanaNetwork): Promise<ApprovedWagerToken[]> {
  // House token first, then the explicit stablecoin order, then any later token by symbol.
  return sql.query<ApprovedWagerToken>(
    "SELECT network,mint,version,symbol,decimals,token_program,house FROM wager_supported_tokens WHERE approved=true AND ($1::text IS NULL OR network=$1) ORDER BY house DESC,sort_order,symbol,mint,version",
    [network ?? null],
  );
}
async function approved(sql: Database, token: ApprovedWagerToken): Promise<void> {
  const [row] = await sql.query<ApprovedWagerToken>("SELECT network,mint,version,symbol,decimals,token_program,house FROM wager_supported_tokens WHERE network=$1 AND mint=$2 AND version=$3 AND approved=true FOR SHARE", [token.network, token.mint, token.version]);
  if (!row || (Object.keys(token) as Array<keyof ApprovedWagerToken>).some(key => row[key] !== token[key]) || !isSupportedTokenProgram(row.token_program) || !isSolanaAddress(row.mint)
    || !/^[A-Za-z0-9$._-]{1,12}$/.test(row.symbol) || !Number.isInteger(row.decimals) || row.decimals < 0 || row.decimals > 18) throw new Error("Token is not approved with these terms");
}

/** Only called by the existing room-creation transaction, before seating anyone. */
export async function configureRoomWager(
  sql: Database,
  adapters: WagerAdapters,
  roomId: string,
  usdMicros: string,
  now: number,
  clearingMode: ClearingMode = "public_clearing",
): Promise<void> {
  assertWagerAdapters(adapters); time(now); positive(usdMicros);
  const clearingFeeBps = clearingFeeBpsForMode(clearingMode);
  const [room] = await sql.query<{ status: string; entry_gc: number; vault_gc: number }>("SELECT status,entry_gc,vault_gc FROM rooms WHERE id=$1 FOR UPDATE", [roomId]);
  const seats = await sql.query("SELECT 1 FROM room_seats WHERE room_id=$1", [roomId]);
  if (!room || room.status !== "open" || Number(room.entry_gc) !== 0 || Number(room.vault_gc) !== 0 || seats.length) throw new Error("Wager terms require a new, unfunded room");
  const tokens = await supportedWagerTokens(sql, adapters.network!);
  if (!tokens.length) throw new Error("No approved SPL wagering tokens are configured");
  await sql.query(
    "INSERT INTO room_wager_terms(room_id,network,escrow_program,entry_usd_micros,version,clearing_mode,clearing_fee_bps,created_at) VALUES ($1,$2,$3,$4,'usd-exact-v1',$5,$6,$7)",
    [roomId, adapters.network, adapters.escrowProgram, usdMicros, clearingMode, clearingFeeBps, now],
  );
}

export interface FriendClearingDailyStatus {
  used: number;
  remaining: number;
  cap: number;
  windowMs: number;
}

export async function readFriendClearingDailyStatus(
  sql: Database,
  userId: string,
  now = Date.now(),
): Promise<FriendClearingDailyStatus> {
  time(now);
  const [row] = await sql.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM friend_clearing_tracker WHERE user_id=$1 AND cleared_at>=$2",
    [userId, now - FRIEND_CLEARING_WINDOW_MS],
  );
  const used = Number(row?.count ?? 0);
  return {
    used,
    remaining: Math.max(0, FRIEND_CLEARING_DAILY_CAP - used),
    cap: FRIEND_CLEARING_DAILY_CAP,
    windowMs: FRIEND_CLEARING_WINDOW_MS,
  };
}

export async function assertFriendClearingDailyCap(sql: Database, userId: string, now: number): Promise<void> {
  const status = await readFriendClearingDailyStatus(sql, userId, now);
  if (status.used >= status.cap) {
    throw new ClearingGuardError(
      "FRIEND_CLEARING_CAP_REACHED",
      `FRIEND_CLEARING_CAP_REACHED: You have reached the daily limit of ${FRIEND_CLEARING_DAILY_CAP} cleared friend wins in the last 24 hours. Join a public_clearing room or practice mode instead.`,
      { count: status.used, cap: status.cap, windowMs: status.windowMs, suggestedModes: ["public_clearing", "practice"] },
    );
  }
}

export async function assertPublicAntiSniping(sql: Database, roomId: string, userId: string, now: number): Promise<void> {
  time(now);
  const seated = await sql.query<{ user_id: string }>(
    "SELECT user_id FROM room_seats WHERE room_id=$1 AND is_bot=false AND user_id<>$2",
    [roomId, userId],
  );
  const opponents = [...new Set(seated.map(s => s.user_id))];
  if (!opponents.length) return;
  const [conflict] = await sql.query<{ prior_room_id: string; clearing_mode: ClearingMode; conflicting_user_id: string }>(
    `SELECT t.room_id AS prior_room_id, t.clearing_mode, opp.user_id AS conflicting_user_id
     FROM room_wager_terms t
     JOIN rooms r ON r.id = t.room_id
     JOIN (
       SELECT room_id, user_id FROM room_seats WHERE is_bot = false
       UNION
       SELECT room_id, user_id FROM wager_deposits
     ) me ON me.room_id = t.room_id AND me.user_id = $2
     JOIN (
       SELECT room_id, user_id FROM room_seats WHERE is_bot = false
       UNION
       SELECT room_id, user_id FROM wager_deposits
     ) opp ON opp.room_id = t.room_id AND opp.user_id = ANY($3::text[])
     WHERE t.room_id <> $1
       AND r.status <> 'cancelled'
       AND (r.status IN ('live', 'settled') OR EXISTS (SELECT 1 FROM matches m WHERE m.room_id = t.room_id))
       AND (
         (
           t.clearing_mode = 'friend_clearing'
           AND GREATEST(
             t.created_at,
             COALESCE((SELECT MAX(d.accepted_at) FROM wager_deposits d WHERE d.room_id = t.room_id), t.created_at),
             COALESCE((SELECT MAX(f.cleared_at) FROM friend_clearing_tracker f WHERE f.room_id = t.room_id), t.created_at)
           ) >= $4
         )
         OR (
           t.clearing_mode = 'public_clearing'
           AND GREATEST(
             t.created_at,
             COALESCE((SELECT MAX(d.accepted_at) FROM wager_deposits d WHERE d.room_id = t.room_id), t.created_at),
             COALESCE((SELECT MAX(f.cleared_at) FROM friend_clearing_tracker f WHERE f.room_id = t.room_id), t.created_at)
           ) >= $5
         )
       )
     ORDER BY (t.clearing_mode = 'friend_clearing') DESC, t.created_at DESC
     LIMIT 1`,
    [
      roomId,
      userId,
      opponents,
      now - PUBLIC_ANTI_SNIPE_FRIEND_WINDOW_MS,
      now - PUBLIC_ANTI_SNIPE_PUBLIC_WINDOW_MS,
    ],
  );
  if (!conflict) return;
  if (conflict.clearing_mode === "friend_clearing") {
    throw new ClearingGuardError(
      "PUBLIC_ANTI_SNIPE_FRIEND_COOLDOWN",
      "PUBLIC_ANTI_SNIPE_FRIEND_COOLDOWN: Cannot join this public_clearing room because you played a friend_clearing match with a seated player within the past 7 days.",
      { conflictingUserId: conflict.conflicting_user_id, priorRoomId: conflict.prior_room_id, windowMs: PUBLIC_ANTI_SNIPE_FRIEND_WINDOW_MS },
    );
  }
  throw new ClearingGuardError(
    "PUBLIC_ANTI_SNIPE_PUBLIC_COOLDOWN",
    "PUBLIC_ANTI_SNIPE_PUBLIC_COOLDOWN: Cannot join this public_clearing room because you faced a seated player in a public_clearing match within the last 24 hours.",
    { conflictingUserId: conflict.conflicting_user_id, priorRoomId: conflict.prior_room_id, windowMs: PUBLIC_ANTI_SNIPE_PUBLIC_WINDOW_MS },
  );
}

export async function assertClearingEntryGuards(sql: Database, terms: WagerTerms, userId: string, now: number): Promise<void> {
  if (terms.clearing_mode === "friend_clearing") {
    await assertFriendClearingDailyCap(sql, userId, now);
  } else if (terms.clearing_mode === "public_clearing") {
    await assertPublicAntiSniping(sql, terms.room_id, userId, now);
  }
}

/** Quote persistence is atomic; external pricing does not hold DB locks. */
export async function issueWagerQuote(sql: Database, adapters: WagerAdapters, input: {
  roomId: string; userId: string; mint: string; tokenVersion: string;
}, now = Date.now()): Promise<WagerQuote> {
  assertWagerAdapters(adapters); time(now);
  if (input.userId === "dev-user") throw new Error("A real authenticated account is required");
  const terms = await wagerTerms(sql, input.roomId);
  if (!terms || terms.network !== adapters.network || terms.escrow_program !== adapters.escrowProgram) throw new Error("Room escrow configuration mismatch");
  await assertClearingEntryGuards(sql, terms, input.userId, now);
  const token = (await supportedWagerTokens(sql, terms.network)).find(t => t.mint === input.mint && t.version === input.tokenVersion);
  if (!token) throw new Error("Unsupported wagering token");
  const [wallet] = await sql.query<{ pubkey: string }>("SELECT pubkey FROM verified_wallets WHERE user_id=$1", [input.userId]);
  if (!wallet || !isSolanaAddress(wallet.pubkey)) throw new Error("Verify your wallet ownership before committing an entry");
  const [recent] = await sql.query<{ count: string }>("SELECT count(*)::text AS count FROM wager_entry_quotes WHERE user_id=$1 AND issued_at>$2", [input.userId, now - 60_000]);
  if (Number(recent?.count ?? 0) >= 5) throw new Error("Too many entry quotes; wait a minute");
  const price = await adapters.readPrice(token, now);
  const pricedAt = Math.max(now, (adapters.now ?? Date.now)());
  time(pricedAt);
  validateWagerPrice(price, token.mint, pricedAt);
  const quote: WagerQuote = {
    id: randomUUID(), roomId: input.roomId, userId: input.userId, wallet: wallet.pubkey, token, terms,
    tokenAtoms: exactTokenAtoms(terms.entry_usd_micros, price.price, token.decimals), price,
    // Record completion time but keep the original request's expiry cap.
    issuedAt: pricedAt, expiresAt: Math.min(now + MAX_WAGER_PRICE_AGE_MS, price.publishedAt + MAX_WAGER_PRICE_AGE_MS),
  };
  return adapters.transaction(async tx => {
    const persistedAt = Math.max(now, (adapters.now ?? Date.now)());
    if (persistedAt >= quote.expiresAt) throw new Error("Live price expired before quote issuance");
    validateWagerPrice(price, token.mint, persistedAt);
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [input.userId]);
    const room = await lockOpenRoom(tx, quote.roomId, persistedAt);
    const currentTerms = await wagerTerms(tx, quote.roomId);
    if (!currentTerms || (Object.keys(quote.terms) as Array<keyof WagerTerms>).some(key => currentTerms[key] !== quote.terms[key])) throw new Error("Room entry terms changed");
    await assertClearingEntryGuards(tx, currentTerms, quote.userId, persistedAt);
    await approved(tx, token);
    const [verified] = await tx.query<{ pubkey: string }>("SELECT pubkey FROM verified_wallets WHERE user_id=$1 FOR SHARE", [quote.userId]);
    if (verified?.pubkey !== quote.wallet) throw new Error("Verified wallet changed");
    const [count] = await tx.query<{ count: string }>("SELECT count(*)::text AS count FROM wager_entry_quotes WHERE user_id=$1 AND issued_at>$2", [quote.userId, now - 60_000]);
    if (Number(count?.count ?? 0) >= 5) throw new Error("Too many entry quotes; wait a minute");
    const completedAt = Math.max(now, (adapters.now ?? Date.now)());
    if (completedAt >= quote.expiresAt || completedAt >= room.expiresAt) throw new Error("Quote or room expired while acquiring entry locks");
    validateWagerPrice(price, token.mint, completedAt);
    await tx.query("INSERT INTO wager_entry_quotes(id,room_id,user_id,wallet,mint,token_version,payload,issued_at,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)", [quote.id, quote.roomId, quote.userId, quote.wallet, token.mint, token.version, JSON.stringify(quote), quote.issuedAt, quote.expiresAt]);
    return quote;
  });
}
async function lockOpenRoom(sql: Database, roomId: string, now: number): Promise<{ expiresAt: number }> {
  const [room] = await sql.query<{ status: string; expiry_at: string | Date; player_limit: number }>("SELECT status,expiry_at,player_limit FROM rooms WHERE id=$1 FOR UPDATE", [roomId]);
  const seats = await sql.query("SELECT user_id FROM room_seats WHERE room_id=$1", [roomId]);
  if (!room || room.status !== "open" || new Date(room.expiry_at).getTime() <= now) throw new Error("Room is closed or expired");
  if (seats.length >= Number(room.player_limit)) throw new Error("Room is full");
  return { expiresAt: new Date(room.expiry_at).getTime() };
}
function verifyReceipt(quote: WagerQuote, r: VerifiedWagerDeposit, signature: string): void {
  if (r.source !== "helius-finalized-escrow" || r.finalized !== true || r.custody !== "retained-in-escrow"
    || r.operationId !== quote.id || r.roomId !== quote.roomId || r.userId !== quote.userId || r.wallet !== quote.wallet
    || r.network !== quote.terms.network || r.escrowProgram !== quote.terms.escrow_program
    || r.mint !== quote.token.mint || r.decimals !== quote.token.decimals || r.tokenAtoms !== quote.tokenAtoms || r.signature !== signature
    || !Number.isSafeInteger(r.slot) || r.slot < 1 || !Number.isSafeInteger(r.blockTime)
    || r.blockTime < Math.floor(quote.issuedAt / 1000) * 1000 || r.blockTime > quote.expiresAt) throw new Error("Verified finalized escrow deposit does not match the locked entry quote");
}
export async function acceptWagerDeposit(sql: Database, adapters: WagerAdapters, input: {
  quoteId: string; userId: string; signature: string; name: string; token: TokenId;
}, now = Date.now()): Promise<{ accepted: boolean; entryUsd: string }> {
  assertWagerAdapters(adapters); time(now);
  if (input.userId === "dev-user" || !isWagerSignature(input.signature) || !TOKENS.includes(input.token) || !input.name.trim() || input.name.length > 18) throw new Error("Invalid authenticated wager entry");
  const [row] = await sql.query<{ payload: unknown }>("SELECT payload FROM wager_entry_quotes WHERE id=$1 AND user_id=$2", [input.quoteId, input.userId]);
  if (!row) throw new Error("Entry quote not found for this account");
  const quote = json<WagerQuote>(row.payload);
  async function replay(db: Database) {
    const [prior] = await db.query<{ id: string; user_id: string; signature: string }>("SELECT id::text,user_id,signature FROM wager_deposits WHERE id=$1", [input.quoteId]);
    if (!prior) return false;
    if (prior.user_id !== input.userId || prior.signature !== input.signature) throw new Error("Deposit replay conflict");
    return true;
  }
  if (await replay(sql)) return { accepted: false, entryUsd: displayUsd(quote.terms.entry_usd_micros) };
  await assertClearingEntryGuards(sql, quote.terms, input.userId, now);
  if (now >= quote.expiresAt || quote.issuedAt > now) throw new Error("Entry quote expired; funds are not credited. Escrow reconciliation/refund is required for any late transfer.");
  validateWagerPrice(quote.price, quote.token.mint, now);
  if (quote.terms.network !== adapters.network || quote.terms.escrow_program !== adapters.escrowProgram) throw new Error("Escrow configuration changed");
  // Only a reviewed decoder may attest the program-specific deposit operation
  // and quote authorization. Helius movement evidence is checked independently.
  const receipt = await adapters.verifyDeposit(quote, input.signature);
  verifyReceipt(quote, receipt, input.signature);
  const movement = await verifyFinalizedSplMovement(adapters.rpc, {
    network: quote.token.network, mint: quote.token.mint, decimals: quote.token.decimals, atoms: quote.tokenAtoms,
    wallet: quote.wallet, signature: input.signature, issuedAt: quote.issuedAt, expiresAt: quote.expiresAt,
    sourceTokenAccount: receipt.sourceTokenAccount, vaultTokenAccount: receipt.vaultTokenAccount, vaultOwner: receipt.vaultOwner,
    tokenProgram: quote.token.token_program,
  });
  if (movement.slot !== receipt.slot || movement.blockTime !== receipt.blockTime) throw new Error("Escrow receipt and finalized Helius evidence disagree");
  return adapters.transaction(async tx => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [input.userId]);
    await resolveRoomAccount(tx, input.userId);
    if (await replay(tx)) return { accepted: false, entryUsd: displayUsd(quote.terms.entry_usd_micros) };
    const verifiedAt = Math.max(now, (adapters.now ?? Date.now)());
    if (verifiedAt >= quote.expiresAt || receipt.blockTime > verifiedAt) throw new Error("Quote expired during finality verification; escrow reconciliation/refund is required");
    const room = await lockOpenRoom(tx, quote.roomId, verifiedAt);
    await approved(tx, quote.token);
    const [wallet] = await tx.query<{ pubkey: string }>("SELECT pubkey FROM verified_wallets WHERE user_id=$1 FOR SHARE", [input.userId]);
    if (wallet?.pubkey !== quote.wallet) throw new Error("Verified payout wallet changed");
    const terms = await wagerTerms(tx, quote.roomId);
    if (!terms || (Object.keys(quote.terms) as Array<keyof WagerTerms>).some(key => terms[key] !== quote.terms[key])) throw new Error("Room entry terms changed");
    assertEqualUsd(receipt.tokenAtoms, quote.token.decimals, quote.price.price, terms!.entry_usd_micros);
    const seats = await tx.query("SELECT user_id FROM room_seats WHERE room_id=$1 ORDER BY seat", [quote.roomId]);
    const [existing] = await tx.query<{ token: string }>("SELECT token FROM room_seats WHERE room_id=$1 AND token=$2", [quote.roomId, input.token]);
    if (existing) throw new Error("Choose an unclaimed game character");
    const acceptedAt = Math.max(now, (adapters.now ?? Date.now)());
    if (acceptedAt >= quote.expiresAt || acceptedAt >= room.expiresAt) throw new Error("Quote or room expired while acquiring deposit locks; escrow reconciliation/refund is required");
    await assertClearingEntryGuards(tx, terms, input.userId, acceptedAt);
    validateWagerPrice(quote.price, quote.token.mint, acceptedAt);
    const rate = fraction(positive(quote.price.price.denominator), positive(quote.price.price.numerator));
    await tx.query(`INSERT INTO wager_deposits(id,room_id,user_id,network,mint,symbol,token_atoms,decimals,usd_micros,price,conversion_rate,signature,slot,accepted_at,receipt)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15::jsonb)`,
    [quote.id, quote.roomId, input.userId, quote.token.network, quote.token.mint, quote.token.symbol, receipt.tokenAtoms, quote.token.decimals,
      terms!.entry_usd_micros, JSON.stringify(quote.price), JSON.stringify(rate), input.signature, receipt.slot, acceptedAt, JSON.stringify(receipt)]);
    await escrowService.creditVerifiedDeposit(tx, {
      userId: input.userId,
      roomId: quote.roomId,
      depositId: quote.id,
      rawChips: terms!.entry_usd_micros,
      now: acceptedAt,
    });
    await tx.query("INSERT INTO room_seats(room_id,user_id,is_bot,seat,token,name) VALUES ($1,$2,false,$3,$4,$5)", [quote.roomId, input.userId, seats.length, input.token, input.name.trim()]);
    return { accepted: true, entryUsd: displayUsd(terms!.entry_usd_micros) };
  });
}
export const commitWagerDeposit = acceptWagerDeposit;

/** Starting cash is independent of mint, token quantity, wager USD or advances. */
export async function assertWagerRoomFunded(sql: Database, roomId: string, seats: Array<{ user_id: string; is_bot: boolean; extra_mm?: number; advance_principal?: number; advance_fee?: number }>): Promise<WagerTerms | null> {
  const terms = await wagerTerms(sql, roomId);
  if (!terms) return null;
  const [room] = await sql.query<{ entry_gc: number; vault_gc: number }>("SELECT entry_gc,vault_gc FROM rooms WHERE id=$1", [roomId]);
  const rows = await sql.query<{ user_id: string; network: SolanaNetwork; usd_micros: string; signature: string; slot: number | string; receipt: unknown }>(
    "SELECT user_id,network,usd_micros::text,signature,slot,receipt FROM wager_deposits WHERE room_id=$1",
    [roomId],
  );
  const isFinalizedDepositForSeat = (
    r: { user_id: string; network: SolanaNetwork; usd_micros: string; signature: string; slot: number | string; receipt: unknown },
    s: { user_id: string },
  ) => {
    if (r.user_id !== s.user_id || r.network !== terms.network || r.usd_micros !== terms.entry_usd_micros) return false;
    if (Number(r.slot) <= 0 || typeof r.signature !== "string" || r.signature.trim().length === 0) return false;
    const rec = json<Partial<VerifiedWagerDeposit> | null>(r.receipt);
    return Boolean(
      rec
      && rec.finalized === true
      && rec.custody === "retained-in-escrow"
      && rec.roomId === roomId
      && rec.userId === s.user_id
      && rec.escrowProgram === terms.escrow_program
      && rec.signature === r.signature,
    );
  };
  if (
    !room
    || Number(room.entry_gc ?? 0) !== 0
    || Number(room.vault_gc ?? 0) !== 0
    || seats.length < 2
    || new Set(seats.map(s => s.user_id)).size !== seats.length
    || rows.length !== seats.length
    || seats.some(
      s => s.is_bot
        || Number(s.extra_mm ?? 0) !== 0
        || Number(s.advance_principal ?? 0) !== 0
        || Number(s.advance_fee ?? 0) !== 0
        || !rows.some(r => isFinalizedDepositForSeat(r, s)),
    )
  ) {
    throw new Error("Every player must fund exactly the same verified USD entry before the game starts");
  }
  return terms;
}
export async function wagerStartingPlayers(sql: Database, roomId: string, seats: Array<{ user_id: string; name: string; username?: string; token: TokenId; is_bot: boolean; extra_mm?: number; advance_principal?: number }>) {
  if (!await assertWagerRoomFunded(sql, roomId, seats)) throw new Error("Not a funded USD wager room");
  const rows = await sql.query<{ user_id: string; wallet: string }>("SELECT user_id,receipt->>'wallet' AS wallet FROM wager_deposits WHERE room_id=$1", [roomId]);
  const usernames = await loadUsernamesById(sql, seats.map(seat => seat.user_id));
  return seats.map(seat => ({ id: seat.user_id, name: seat.name, ...(usernames[seat.user_id] || seat.username ? { username: usernames[seat.user_id] ?? seat.username } : {}), token: seat.token, isBot: false,
    wallet: rows.find(r => r.user_id === seat.user_id)!.wallet, startingCash: STARTING_CASH }));
}
/** Reuses the room lifecycle transaction. This queues exact-asset refunds, never
 * invents a GC refund or claims a pending on-chain refund has been paid. */
export async function cancelWagerRoom(sql: Database, roomId: string, now = Date.now()): Promise<void> {
  time(now);
  const [room] = await sql.query<{ status: string }>("SELECT status FROM rooms WHERE id=$1 FOR UPDATE", [roomId]);
  if (!room || room.status !== "open") return;
  if (!await wagerTerms(sql, roomId)) throw new Error("Only a wager room can queue token refunds");
  await sql.query("INSERT INTO wager_refund_intents(deposit_id,room_id,created_at) SELECT id,room_id,$2 FROM wager_deposits WHERE room_id=$1 ON CONFLICT DO NOTHING", [roomId, now]);
  await escrowService.releaseRefundedRoomDeposits(sql, roomId, now);
  await sql.query("UPDATE rooms SET status='cancelled' WHERE id=$1 AND status='open'", [roomId]);
}

/** Called by the existing economy worker. Token units stay asset-bound; nothing
 * here touches practice GC or the single-mint account ledger. */
export async function processWagerRefunds(sql: Database, adapters: WagerAdapters, now: number): Promise<{ confirmed: number; pending: number }> {
  assertWagerAdapters(adapters); time(now);
  const result = { confirmed: 0, pending: 0 };
  const rows = await sql.query<{ deposit_id: string }>("SELECT deposit_id::text FROM wager_refund_intents WHERE status IN ('queued','dispatching','submitted') ORDER BY created_at,deposit_id LIMIT 100");
  for (const row of rows) {
    const prepared = await adapters.transaction(async tx => {
      const [intent] = await tx.query<{ status: string; signature: string | null }>("SELECT status,signature FROM wager_refund_intents WHERE deposit_id=$1 FOR UPDATE", [row.deposit_id]);
      if (!intent || !["queued", "dispatching", "submitted"].includes(intent.status)) return null;
      const [deposit] = await tx.query<{ network: SolanaNetwork; mint: string; decimals: number; amount: string; user_id: string; wallet: string; escrow_program: string }>(
        "SELECT d.network,d.mint,d.decimals,d.token_atoms::text AS amount,d.user_id,d.receipt->>'wallet' AS wallet,t.escrow_program FROM wager_deposits d JOIN room_wager_terms t ON t.room_id=d.room_id WHERE d.id=$1", [row.deposit_id]);
      if (!deposit || deposit.network !== adapters.network || deposit.escrow_program !== adapters.escrowProgram) throw new Error("Refund escrow asset mismatch");
      const dispatch = intent.status === "queued";
      if (dispatch) await tx.query("UPDATE wager_refund_intents SET status='dispatching' WHERE deposit_id=$1", [row.deposit_id]);
      return { dispatch, operation: { operationId: row.deposit_id, network: deposit.network, mint: deposit.mint, decimals: deposit.decimals,
        amount: deposit.amount, userId: deposit.user_id, destination: deposit.wallet, signature: intent.signature } satisfies WagerRefund };
    });
    if (!prepared) continue;
    const { operation } = prepared;
    if (prepared.dispatch) {
      try {
        const sent = await adapters.submitRefund(operation);
        if (!isWagerSignature(sent.signature)) throw new Error("Missing refund signature");
        operation.signature = sent.signature;
        await adapters.transaction(async tx => { await tx.query("UPDATE wager_refund_intents SET status='submitted',signature=$2 WHERE deposit_id=$1 AND status='dispatching'", [row.deposit_id, sent.signature]); });
      } catch { result.pending++; continue; }
    }
    let status: "confirmed" | "failed" | "pending";
    try { status = await adapters.confirmRefund(operation); } catch { result.pending++; continue; }
    if (status !== "confirmed" && status !== "failed") { result.pending++; continue; }
    const changed = await adapters.transaction(tx => tx.query("UPDATE wager_refund_intents SET status=$2 WHERE deposit_id=$1 AND status IN ('dispatching','submitted') RETURNING deposit_id", [row.deposit_id, status]));
    if (status === "confirmed" && changed.length) result.confirmed++;
  }
  return result;
}
export async function settleFundedMatchOutcome(
  sql: Database,
  input: { matchId: string; roomId: string; state: GameState; now?: number },
): Promise<{ status: "awaiting-verifier" | "voided-early-forfeit"; completedRounds: number; requiredRounds: number; clearingMode: ClearingMode }> {
  const now = input.now ?? Date.now();
  time(now);
  const terms = await wagerTerms(sql, input.roomId);
  if (!terms) throw new Error("Only a funded clearing match uses wager settlement");
  if (input.state.players.some((p) => p.isBot)) {
    throw new Error("Bot matches are quarantined from clearing settlement and may only settle in game_point_entries");
  }
  const floor = meetsMinimumClearingFloor(terms.clearing_mode, input.state);
  if (!floor.met) {
    // Early-forfeit / throw-match protection: void settlement and queue stake refunds
    // instead of generating basket settlement plans or minting cleared entitlements.
    await sql.query(
      "INSERT INTO wager_settlement_intents(match_id,room_id,status,created_at) VALUES ($1,$2,'voided-early-forfeit',$3) ON CONFLICT DO NOTHING",
      [input.matchId, input.roomId, now],
    );
    await sql.query(
      "INSERT INTO wager_refund_intents(deposit_id,room_id,created_at) SELECT id,room_id,$2 FROM wager_deposits WHERE room_id=$1 ON CONFLICT DO NOTHING",
      [input.roomId, now],
    );
    const [pot] = await sql.query<{ status: string }>(
      "SELECT status FROM escrow_pots WHERE match_id=$1 FOR UPDATE",
      [input.matchId],
    );
    if (pot?.status === "locked") {
      const entries = await sql.query<{ user_id: string; staked_raw_chips: string }>(
        "SELECT user_id, staked_raw_chips::text FROM escrow_pot_entries WHERE match_id=$1 ORDER BY user_id COLLATE \"C\"",
        [input.matchId],
      );
      for (const entry of entries) {
        await sql.query(
          `UPDATE clearing_chip_accounts
           SET locked_escrow_chips = GREATEST(0, locked_escrow_chips - $2), updated_at = $3
           WHERE user_id = $1`,
          [entry.user_id, entry.staked_raw_chips, now],
        );
      }
      await sql.query(
        "UPDATE escrow_pots SET status='voided', updated_at=$2 WHERE match_id=$1 AND status='locked'",
        [input.matchId, now],
      );
    }
    return {
      status: "voided-early-forfeit",
      completedRounds: floor.completedRounds,
      requiredRounds: floor.requiredRounds,
      clearingMode: terms.clearing_mode,
    };
  }

  await sql.query(
    "INSERT INTO wager_settlement_intents(match_id,room_id,status,created_at) VALUES ($1,$2,'awaiting-verifier',$3) ON CONFLICT DO NOTHING",
    [input.matchId, input.roomId, now],
  );
  if (terms.clearing_mode === "friend_clearing" && input.state.winnerId) {
    await sql.query(
      "INSERT INTO friend_clearing_tracker(user_id,match_id,room_id,cleared_at) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id,match_id) DO NOTHING",
      [input.state.winnerId, input.matchId, input.roomId, now],
    );
  }
  return {
    status: "awaiting-verifier",
    completedRounds: floor.completedRounds,
    requiredRounds: floor.requiredRounds,
    clearingMode: terms.clearing_mode,
  };
}

export async function roomWagerView(sql: Database, roomId: string, userId: string) {
  const terms = await wagerTerms(sql, roomId);
  if (!terms) return null;
  const tokens = await supportedWagerTokens(sql, terms.network);
  const [deposit] = await sql.query<{ symbol: string; token_atoms: string; decimals: number; usd_micros: string; signature: string; accepted_at: number }>("SELECT symbol,token_atoms::text,decimals,usd_micros::text,signature,accepted_at FROM wager_deposits WHERE room_id=$1 AND user_id=$2", [roomId, userId]);
  const [agg] = await sql.query<{ funded_seats: string; funded_usd_micros: string }>(
    "SELECT count(*)::text AS funded_seats, COALESCE(SUM(usd_micros), 0)::text AS funded_usd_micros FROM wager_deposits WHERE room_id=$1",
    [roomId],
  );
  const [pot] = await sql.query<{ total_staked: string; status: "locked" | "settled" | "refunded" | "voided" }>(
    "SELECT total_staked::text, status FROM escrow_pots WHERE room_id=$1",
    [roomId],
  );
  const escrowUsdMicros = pot?.total_staked ?? agg?.funded_usd_micros ?? "0";
  return {
    entryUsd: displayUsd(terms.entry_usd_micros),
    entryUsdMicros: terms.entry_usd_micros,
    network: terms.network,
    clearingMode: terms.clearing_mode,
    clearingFeeBps: terms.clearing_fee_bps,
    fundedSeats: Number(agg?.funded_seats ?? 0),
    lockedEscrowPotUsd: displayUsd(escrowUsdMicros),
    escrowStatus: (pot?.status ?? "funding") as "funding" | "locked" | "settled" | "refunded" | "voided",
    startingBalanceUsd: `$${STARTING_CASH.toFixed(2)}`,
    tokens,
    deposit: deposit ? { symbol: deposit.symbol, quantity: formatUnits(BigInt(deposit.token_atoms), deposit.decimals), entryUsd: displayUsd(deposit.usd_micros), signature: deposit.signature, acceptedAt: Number(deposit.accepted_at) } : null,
  };
}

function aggregateClearingEntitlements(
  rows: Array<{ userId: string; symbol: string; decimals: number; atoms: string; referenceUsd: ExactUsd }>,
): Array<{ userId: string; symbol: string; quantity: string; referenceUsd: string }> {
  const byKey = new Map<string, { userId: string; symbol: string; decimals: number; atoms: bigint; usd: ExactUsd }>();
  for (const row of rows) {
    const key = `${row.userId}:${row.symbol}:${row.decimals}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, {
        userId: row.userId,
        symbol: row.symbol,
        decimals: row.decimals,
        atoms: BigInt(row.atoms),
        usd: row.referenceUsd,
      });
    } else {
      existing.atoms += BigInt(row.atoms);
      existing.usd = addUsd(existing.usd, row.referenceUsd);
    }
  }
  return [...byKey.values()].map((entry) => ({
    userId: entry.userId,
    symbol: entry.symbol,
    quantity: formatUnits(entry.atoms, entry.decimals),
    referenceUsd: entry.usd.display,
  }));
}

export async function matchClearingReceipt(
  sql: Database,
  matchId: string,
  roomId: string,
  userId: string,
  state: GameState,
): Promise<ClearingReceiptView | null> {
  if (state.phase !== "game_over") return null;
  const terms = await wagerTerms(sql, roomId);
  if (!terms) return null;

  const floor = meetsMinimumClearingFloor(terms.clearing_mode, state);
  const [pot] = await sql.query<{ total_staked: string; clearing_fee: string; max_payout: string; status: string }>(
    "SELECT total_staked::text, clearing_fee::text, max_payout::text, status FROM escrow_pots WHERE match_id=$1",
    [matchId],
  );

  let totalMicros = pot?.total_staked ?? "0";
  let feeMicros = pot?.clearing_fee ?? "0";
  let netMicros = pot?.max_payout ?? "0";
  if (!pot) {
    const [depCount] = await sql.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM wager_deposits WHERE room_id=$1",
      [roomId],
    );
    const seats = Number(depCount?.count ?? 0);
    if (seats >= 2) {
      const acct = computeEscrowPotAccounting(terms.clearing_mode, terms.entry_usd_micros, seats);
      totalMicros = acct.totalStaked;
      feeMicros = acct.clearingFee;
      netMicros = acct.maxPayout;
    }
  }

  const [intent] = await sql.query<{ status: string }>(
    "SELECT status FROM wager_settlement_intents WHERE match_id=$1",
    [matchId],
  );
  const [refundCount] = await sql.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM wager_refund_intents WHERE room_id=$1",
    [roomId],
  );
  const refundQueuedCount = Number(refundCount?.count ?? 0);

  const [reg] = await sql.query<{
    has_entitlements: boolean;
    has_plans: boolean;
    has_bank_pnl: boolean;
    has_cb_vault: boolean;
  }>(
    `SELECT
       to_regclass('basket_entitlements') IS NOT NULL AS has_entitlements,
       to_regclass('basket_settlement_plans') IS NOT NULL AS has_plans,
       to_regclass('match_bank_settlement_pnl') IS NOT NULL AS has_bank_pnl,
       to_regclass('central_bank_vault') IS NOT NULL AS has_cb_vault`,
  );

  const creditedRows = reg?.has_entitlements
    ? await sql.query<{
        user_id: string;
        symbol: string;
        decimals: number;
        atoms: string;
        reference_usd: unknown;
      }>(
        `SELECT e.user_id, d.symbol, d.decimals, e.atoms::text, e.reference_usd
         FROM basket_entitlements e
         JOIN wager_deposits d ON d.id = e.deposit_id
         WHERE d.room_id=$1
         ORDER BY e.user_id, d.symbol`,
        [roomId],
      )
    : [];

  const voided = intent?.status === "voided-early-forfeit" || (!floor.met && refundQueuedCount > 0);
  let outcomeStatus: ClearingReceiptView["outcomeStatus"];
  let entitlements: ClearingReceiptView["entitlements"] = [];

  if (voided) {
    outcomeStatus = "voided-early-forfeit";
  } else if (creditedRows.length > 0 || intent?.status === "verified") {
    outcomeStatus = "credited";
    entitlements = aggregateClearingEntitlements(
      creditedRows.map((row) => ({
        userId: row.user_id,
        symbol: row.symbol,
        decimals: row.decimals,
        atoms: row.atoms,
        referenceUsd:
          typeof row.reference_usd === "string"
            ? (JSON.parse(row.reference_usd) as ExactUsd)
            : ((row.reference_usd as ExactUsd) ?? exactUsd(0n)),
      })),
    );
  } else {
    outcomeStatus = "awaiting-verifier";
    const [planRow] = reg?.has_plans
      ? await sql.query<{ payload: unknown }>(
          "SELECT payload FROM basket_settlement_plans WHERE match_id=$1",
          [matchId],
        )
      : [];
    if (planRow) {
      const plan = (typeof planRow.payload === "string" ? JSON.parse(planRow.payload) : planRow.payload) as BasketPlan;
      const plannedRows = plan.pools.flatMap((pool) =>
        pool.allocations
          .filter((alloc) => BigInt(alloc.atoms) > 0n)
          .map((alloc) => ({
            userId: alloc.userId,
            symbol: pool.lot.symbol,
            decimals: pool.lot.decimals,
            atoms: alloc.atoms,
            referenceUsd: alloc.referenceUsd,
          })),
      );
      entitlements = aggregateClearingEntitlements(plannedRows);
    }
  }

  let centralBankStatement: ClearingReceiptView["centralBankStatement"] = null;
  if (!voided && reg?.has_bank_pnl) {
    const [pnlRow] = await sql.query<{
      escrowed_pot_atoms: string;
      final_board_value_atoms: string;
      net_delta_atoms: string;
      capped_topup_atoms: string;
      active_board_qualified: boolean;
    }>(
      `SELECT
         escrowed_pot_atoms::text,
         final_board_value_atoms::text,
         net_delta_atoms::text,
         capped_topup_atoms::text,
         active_board_qualified
       FROM match_bank_settlement_pnl
       WHERE match_id=$1`,
      [matchId],
    );
    if (pnlRow) {
      const deposits = await sql.query<{
        mint: string;
        symbol: string;
        decimals: number;
        token_atoms: string;
      }>("SELECT mint, symbol, decimals, token_atoms::text FROM wager_deposits WHERE room_id=$1 ORDER BY id", [
        roomId,
      ]);
      const singleMint = deposits.length > 0 && new Set(deposits.map((d) => d.mint)).size === 1;
      const vaultBps = reg.has_cb_vault
        ? ((
            await sql.query<{ max_match_topup_bps: number }>(
              "SELECT max_match_topup_bps FROM central_bank_vault WHERE id=1",
            )
          )[0]?.max_match_topup_bps ?? 5000)
        : 5000;

      const formatStmtAmt = (atoms: bigint): string =>
        singleMint
          ? `${formatUnits(atoms, deposits[0]!.decimals)} ${deposits[0]!.symbol}`
          : `${displayUsd(atoms.toString())} USD`;

      const escrowedAtoms = BigInt(pnlRow.escrowed_pot_atoms);
      const finalBoardAtoms = BigInt(pnlRow.final_board_value_atoms);
      const netDelta = BigInt(pnlRow.net_delta_atoms);
      const cappedTopup = BigInt(pnlRow.capped_topup_atoms);
      const finalBoardUnits = state.players
        .filter((p) => !p.bankrupt && !p.forfeited)
        .reduce((sum, p) => sum + Math.max(0, assetValue(state, p)), 0);

      let outcome: NonNullable<ClearingReceiptView["centralBankStatement"]>["outcome"] = "even";
      let deltaAtoms = 0n;
      let solvencyCapApplied = false;
      if (cappedTopup > 0n) {
        outcome = "players_beat_bank";
        deltaAtoms = cappedTopup;
        solvencyCapApplied = cappedTopup < netDelta;
      } else if (netDelta > 0n && !pnlRow.active_board_qualified) {
        outcome = "stalling_fallback";
      } else if (netDelta < 0n) {
        outcome = "bank_collected";
        deltaAtoms = -netDelta;
      }

      centralBankStatement = {
        startingUnits: STARTING_CASH,
        tokenSymbol: singleMint ? deposits[0]!.symbol : "USD",
        exchangeRateTokens: singleMint
          ? `${formatUnits(BigInt(deposits[0]!.token_atoms), deposits[0]!.decimals)} ${deposits[0]!.symbol}`
          : `${displayUsd(terms.entry_usd_micros)} USD`,
        escrowedPotDisplay: formatStmtAmt(escrowedAtoms),
        finalBoardNetWorthDisplay: formatStmtAmt(finalBoardAtoms),
        finalBoardUnits,
        activeBoardQualified: Boolean(pnlRow.active_board_qualified),
        outcome,
        deltaDisplay: formatStmtAmt(deltaAtoms),
        solvencyCapApplied,
        maxMatchTopupPercent: Math.round(vaultBps / 100),
      };
    }
  }

  return {
    clearingMode: terms.clearing_mode,
    clearingFeeBps: terms.clearing_fee_bps,
    clearingFeePercent: Math.round(terms.clearing_fee_bps / 100),
    totalEscrowedPotUsd: displayUsd(totalMicros),
    clearingFeeUsd: displayUsd(feeMicros),
    netDistributableUsd: displayUsd(netMicros),
    outcomeStatus,
    completedRounds: floor.completedRounds,
    requiredRounds: floor.requiredRounds,
    refundQueuedCount,
    entitlements,
    userEntitlements: entitlements
      .filter((entry) => entry.userId === userId)
      .map(({ symbol, quantity, referenceUsd }) => ({ symbol, quantity, referenceUsd })),
    centralBankStatement,
  };
}
