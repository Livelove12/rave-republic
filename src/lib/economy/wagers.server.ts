import { randomUUID } from "node:crypto";
import type { Sql } from "../db.ts";
import { STARTING_CASH, TOKENS, type TokenId } from "../game/types.ts";
import { isSolanaAddress, formatUnits, type SolanaNetwork } from "../solana/network.ts";
import { isWagerSignature, isSupportedTokenProgram, verifyFinalizedSplMovement, type WagerRpc } from "../solana/helius-wagers.server.ts";
import { MAX_WAGER_PRICE_AGE_MS, validateWagerPrice, type WagerPrice } from "../solana/wager-prices.server.ts";
import { assertEqualUsd, displayUsd, exactTokenAtoms, fraction, positive } from "./wager-values.ts";
import { loadUsernamesById, resolveRoomAccount } from "../rave/player-identity.server.ts";

type Database = Pick<Sql, "query">;
export interface ApprovedWagerToken {
  network: SolanaNetwork; mint: string; version: string; symbol: string; decimals: number; token_program: string;
  /** House slot rows sort first; an unissued house token has no row at all. */
  house: boolean;
}
export interface WagerTerms {
  room_id: string; network: SolanaNetwork; escrow_program: string; entry_usd_micros: string; version: string;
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
  const [terms] = await sql.query<WagerTerms>("SELECT room_id,network,escrow_program,entry_usd_micros::text,version FROM room_wager_terms WHERE room_id=$1", [roomId]);
  return terms ?? null;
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
export async function configureRoomWager(sql: Database, adapters: WagerAdapters, roomId: string, usdMicros: string, now: number): Promise<void> {
  assertWagerAdapters(adapters); time(now); positive(usdMicros);
  const [room] = await sql.query<{ status: string; entry_gc: number; vault_gc: number }>("SELECT status,entry_gc,vault_gc FROM rooms WHERE id=$1 FOR UPDATE", [roomId]);
  const seats = await sql.query("SELECT 1 FROM room_seats WHERE room_id=$1", [roomId]);
  if (!room || room.status !== "open" || Number(room.entry_gc) !== 0 || Number(room.vault_gc) !== 0 || seats.length) throw new Error("Wager terms require a new, unfunded room");
  const tokens = await supportedWagerTokens(sql, adapters.network!);
  if (!tokens.length) throw new Error("No approved SPL wagering tokens are configured");
  await sql.query("INSERT INTO room_wager_terms(room_id,network,escrow_program,entry_usd_micros,version,created_at) VALUES ($1,$2,$3,$4,'usd-exact-v1',$5)", [roomId, adapters.network, adapters.escrowProgram, usdMicros, now]);
}

/** Quote persistence is atomic; external pricing does not hold DB locks. */
export async function issueWagerQuote(sql: Database, adapters: WagerAdapters, input: {
  roomId: string; userId: string; mint: string; tokenVersion: string;
}, now = Date.now()): Promise<WagerQuote> {
  assertWagerAdapters(adapters); time(now);
  if (input.userId === "dev-user") throw new Error("A real authenticated account is required");
  const terms = await wagerTerms(sql, input.roomId);
  if (!terms || terms.network !== adapters.network || terms.escrow_program !== adapters.escrowProgram) throw new Error("Room escrow configuration mismatch");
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
    validateWagerPrice(quote.price, quote.token.mint, acceptedAt);
    const rate = fraction(positive(quote.price.price.denominator), positive(quote.price.price.numerator));
    await tx.query(`INSERT INTO wager_deposits(id,room_id,user_id,network,mint,symbol,token_atoms,decimals,usd_micros,price,conversion_rate,signature,slot,accepted_at,receipt)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12,$13,$14,$15::jsonb)`,
    [quote.id, quote.roomId, input.userId, quote.token.network, quote.token.mint, quote.token.symbol, receipt.tokenAtoms, quote.token.decimals,
      terms!.entry_usd_micros, JSON.stringify(quote.price), JSON.stringify(rate), input.signature, receipt.slot, acceptedAt, JSON.stringify(receipt)]);
    await tx.query("INSERT INTO room_seats(room_id,user_id,is_bot,seat,token,name) VALUES ($1,$2,false,$3,$4,$5)", [quote.roomId, input.userId, seats.length, input.token, input.name.trim()]);
    return { accepted: true, entryUsd: displayUsd(terms!.entry_usd_micros) };
  });
}

/** Starting cash is independent of mint, token quantity, wager USD or advances. */
export async function assertWagerRoomFunded(sql: Database, roomId: string, seats: Array<{ user_id: string; is_bot: boolean; extra_mm?: number; advance_principal?: number; advance_fee?: number }>): Promise<WagerTerms | null> {
  const terms = await wagerTerms(sql, roomId);
  if (!terms) return null;
  const rows = await sql.query<{ user_id: string; usd_micros: string }>("SELECT user_id,usd_micros::text FROM wager_deposits WHERE room_id=$1", [roomId]);
  if (seats.length < 2 || rows.length !== seats.length || seats.some(s => s.is_bot || Number(s.extra_mm ?? 0) !== 0 || Number(s.advance_principal ?? 0) !== 0 || Number(s.advance_fee ?? 0) !== 0
    || !rows.some(r => r.user_id === s.user_id && r.usd_micros === terms.entry_usd_micros))) throw new Error("Every player must fund exactly the same verified USD entry before the game starts");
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
export async function roomWagerView(sql: Database, roomId: string, userId: string) {
  const terms = await wagerTerms(sql, roomId);
  if (!terms) return null;
  const tokens = await supportedWagerTokens(sql, terms.network);
  const [deposit] = await sql.query<{ symbol: string; token_atoms: string; decimals: number; usd_micros: string; signature: string; accepted_at: number }>("SELECT symbol,token_atoms::text,decimals,usd_micros::text,signature,accepted_at FROM wager_deposits WHERE room_id=$1 AND user_id=$2", [roomId, userId]);
  return { entryUsd: displayUsd(terms.entry_usd_micros), network: terms.network, startingBalanceUsd: `$${STARTING_CASH.toFixed(2)}`, tokens,
    deposit: deposit ? { symbol: deposit.symbol, quantity: formatUnits(BigInt(deposit.token_atoms), deposit.decimals), entryUsd: displayUsd(deposit.usd_micros), signature: deposit.signature, acceptedAt: Number(deposit.accepted_at) } : null };
}
