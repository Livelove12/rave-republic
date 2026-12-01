import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { authMiddleware } from "@/lib/auth/middleware";
import { PROTOCOL_ADVANCE, quoteAdvance, voidAdvance } from "@/lib/economy/advance.ts";
import { appendGamePointEntry, gamePointKindForDelta, listGamePointEntries } from "@/lib/economy/game-point-ledger.server.ts";
import { bankerTier, reputationDelta, UNLOCKS } from "@/lib/economy/unlocks.ts";
import { botAction } from "@/lib/game/bots.ts";
import { emptyLobby, reduce } from "@/lib/game/engine.ts";
import { matchRequestSchema, playActionSchema, publicMatchState, replayDecision } from "@/lib/game/action-validation.ts";
import { STARTING_CASH, TOKENS, type Action, type GameMode, type GameState, type TokenId } from "@/lib/game/types.ts";
import { DEMO_RULES, parseHouseRules, rulesStamp, toEngineRules, type HouseRuleSettings } from "@/lib/game/house-rules.ts";
import { CLUSTER, GC_MINT, PROGRAM_ID, TREASURY_PDA, isBase58Pubkey, playerPda, roomPda } from "@/lib/solana/encoding.ts";
import {
  applyExpireRefunds,
  applyInitializePlayer,
  applyJoin,
  applyLeave,
  applySettleAdvance,
  applySettleMatch,
  applyStartMatch,
  applyTakeAdvance,
  type ChainTx,
} from "@/lib/solana/runtime.ts";
import {
  ADVANCE_DEFAULT,
  BOT_NAMES,
  PROTOCOL_USER,
  ROOM_TTL_MS,
  STARTER_GC,
  TIERS,
  TOKENS_CYCLE,
  makeRoomCode,
  type Ruleset,
  type StakeTier,
} from "./constants.ts";
import { planAccountRematch } from "./account-rematch.ts";
import {
  hydrateStateUsernames,
  loadPlayerMatchHistory,
  resolveRoomAccount,
} from "./player-identity.server.ts";
import { rankPlayers } from "./settlement.ts";
import type { ChainTxView, MatchHistoryEntry, MatchView, RoomView, SeatView, TxLogView, WalletView } from "./types.ts";

type Sql = {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
};

async function db(): Promise<Sql> {
  const { getSql } = await import("@/lib/db");
  return getSql();
}

const tokenZ = z.enum(["shoe", "hat", "car", "dog", "cat", "rocket", "diamond", "skull"]);
const tierZ = z.enum(["street", "club", "warehouse", "mainstage"]);
const rulesetZ = z.enum(["classic", "jackpot"]);
const clearingModeZ = z.enum(["public_clearing", "friend_clearing"]);

interface WalletRow {
  user_id: string;
  username?: string;
  display_name: string;
  gc_balance: number;
  locked_collateral: number;
  borrowed_amount: number;
  lifetime_gc: number;
  reputation_score: number;
  banker_tier: number;
  total_games: number;
  wins: number;
  solana_pubkey: string;
  linked_wallet: string | null;
  token: string;
  advance_principal?: number;
  advance_fee?: number;
}

interface RoomRow {
  id: string;
  creator_id: string;
  stake_tier: string;
  player_limit: number;
  min_players: number;
  status: string;
  expiry_at: string | Date;
  ruleset: string;
  visibility: string;
  entry_gc: number;
  vault_gc: number;
  pubkey: string;
  mode?: string;
  house_rules?: unknown;
  rules_stamp?: string;
}

interface SeatRow {
  room_id: string;
  user_id: string;
  username?: string;
  is_bot: boolean;
  seat: number;
  token: string;
  name: string;
  advance_principal?: number;
  advance_fee?: number;
  extra_mm?: number;
  rules_stamp?: string;
}

interface PlayerSnap {
  userId: string;
  pubkey: string;
  gc: number;
  locked: number;
  borrowed: number;
}

function iso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  return String(v ?? "");
}

function asState(v: unknown): GameState {
  if (typeof v === "string") return JSON.parse(v) as GameState;
  return v as GameState;
}

function asJson<T>(v: unknown): T | null {
  if (v == null) return null;
  if (typeof v === "string") return JSON.parse(v) as T;
  return v as T;
}

function asGameMode(v: unknown): GameMode {
  return v === "timed" ? "timed" : "normal";
}

function advanceBps(): { maxBps: number; feeBps: number } {
  const raw = PROTOCOL_ADVANCE as { maxBps?: number; feeBps?: number };
  return {
    maxBps: Number(raw.maxBps ?? 2000),
    feeBps: Number(raw.feeBps ?? 200),
  };
}

function viewWallet(row: WalletRow): WalletView {
  const token = TOKENS.includes(row.token as TokenId) ? (row.token as TokenId) : "hat";
  const bps = advanceBps();
  return {
    userId: row.user_id,
    username: row.username,
    name: row.display_name,
    token,
    gc: Number(row.gc_balance),
    locked: Number(row.locked_collateral),
    borrowed: Number(row.borrowed_amount),
    lifetimeGc: Number(row.lifetime_gc),
    reputation: Number(row.reputation_score),
    bankerTier: Number(row.banker_tier),
    totalGames: Number(row.total_games),
    wins: Number(row.wins),
    pubkey: row.solana_pubkey || playerPda(row.user_id),
    linkedWallet: row.linked_wallet,
    cluster: CLUSTER,
    programId: PROGRAM_ID,
    mint: GC_MINT,
    treasury: TREASURY_PDA,
    advancePrincipal: Number(row.advance_principal ?? 0),
    advanceFee: Number(row.advance_fee ?? 0),
    advanceUnlockAt: 0,
    advanceMaxBps: bps.maxBps,
    advanceFeeBps: bps.feeBps,
  };
}

function snapFromWallet(w: WalletRow): PlayerSnap {
  return {
    userId: w.user_id,
    pubkey: w.solana_pubkey || playerPda(w.user_id),
    gc: Number(w.gc_balance),
    locked: Number(w.locked_collateral),
    borrowed: Number(w.borrowed_amount),
  };
}

/** Non-point wallet state (collateral, borrow, advance columns). Point balances
 * move only through the ledger, never by writing `gc_balance` here. */
async function writeWalletState(
  sql: Sql,
  player: PlayerSnap,
  credit?: { principal: number; fee: number },
) {
  if (credit) {
    await sql.query(
      `update wallets
          set locked_collateral = $2,
              borrowed_amount = $3,
              advance_principal = $4,
              advance_fee = $5
        where user_id = $1`,
      [player.userId, player.locked, player.borrowed, credit.principal, credit.fee],
    );
  } else {
    await sql.query(
      `update wallets
          set locked_collateral = $2,
              borrowed_amount = $3
        where user_id = $1`,
      [player.userId, player.locked, player.borrowed],
    );
  }
}

async function nextSlot(sql: Sql): Promise<number> {
  const rows = await sql.query<{ m: number | string }>("select coalesce(max(slot), 0) as m from chain_txs");
  return Number(rows[0]?.m ?? 0) + 1;
}

async function insertChain(sql: Sql, chain: ChainTx, userId: string | null, roomId: string | null) {
  await sql.query(
    `insert into chain_txs (signature, slot, ix_name, program_id, mint, signer, accounts, data, gc_delta, memo, user_id, room_id)
     values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9,$10,$11,$12)
     on conflict (signature) do nothing`,
    [
      chain.signature,
      chain.slot,
      chain.ix,
      chain.programId,
      chain.mint,
      chain.signer,
      JSON.stringify(chain.accounts),
      JSON.stringify(chain.data),
      chain.gcDelta,
      chain.memo,
      userId,
      roomId,
    ],
  );
}

interface GcEntryContext {
  source: string;
  description: string;
  idempotencyKey: string;
  roomId?: string | null;
  matchId?: string | null;
  metadata?: Record<string, unknown>;
}

/** Record the point delta between two wallet snapshots in the append-only
 * ledger. A zero delta (collateral or borrow-only changes) writes no entry. */
async function recordGc(
  sql: Sql,
  userId: string,
  before: number,
  after: number,
  context: GcEntryContext,
) {
  const delta = after - before;
  if (delta === 0) return;
  await appendGamePointEntry(sql, {
    accountId: userId,
    kind: gamePointKindForDelta(delta),
    delta,
    description: context.description,
    source: context.source,
    idempotencyKey: context.idempotencyKey,
    roomId: context.roomId ?? null,
    matchId: context.matchId ?? null,
    metadata: context.metadata,
    provenance: {
      classification: context.source === "wallet_initialization" ? "promotional"
        : ["match_payout", "room_refund", "room_expiry"].includes(context.source) ? "match_settlement" : "game_spend",
      gameId: "monopoly",
      ...(context.source === "wallet_initialization" ? {} : {
        originatingPlayerId: typeof context.metadata?.playerId === "string" ? context.metadata.playerId : userId,
      }),
    },
  });
}

async function readWallet(sql: Sql, userId: string): Promise<WalletRow | null> {
  const rows = await sql.query<WalletRow>(
    `select w.*, coalesce(b.balance, w.gc_balance) as gc_balance, p.username
       from wallets w
       left join game_point_balances b on b.account_id = w.user_id
       left join player_accounts p on p.player_id = w.user_id
      where w.user_id = $1`,
    [userId],
  );
  return rows[0] ?? null;
}

async function lockWallets(sql: Sql, ids: string[]) {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  await sql.query(
    'select user_id from wallets where user_id = any($1::text[]) order by user_id collate "C" for update',
    [unique],
  );
}

async function ensureProtocol(sql: Sql) {
  await sql.query(
    `insert into wallets (user_id, display_name, gc_balance, solana_pubkey)
     values ($1, 'Rave Treasury', 0, $2)
     on conflict (user_id) do update set solana_pubkey = excluded.solana_pubkey
     where wallets.solana_pubkey = ''`,
    [PROTOCOL_USER, TREASURY_PDA],
  );
}

async function ensurePlayer(sql: Sql, userId: string, name: string, token: TokenId): Promise<WalletRow> {
  const account = await resolveRoomAccount(sql, userId);
  const resolvedId = account.accountId;
  await ensureProtocol(sql);
  const existing = await readWallet(sql, resolvedId);
  if (existing) {
    if (!existing.solana_pubkey) {
      await sql.query("update wallets set solana_pubkey = $2 where user_id = $1", [resolvedId, playerPda(resolvedId)]);
      existing.solana_pubkey = playerPda(resolvedId);
    }
    return existing;
  }
  let effectiveName = name.slice(0, 18) || "Player";
  if (name === "Player") {
    const [reg] = await sql.query<{ present: boolean }>(
      `select to_regclass('public."user"') is not null as present`,
    );
    const authUserName = reg?.present
      ? (await sql.query<{ name: string | null }>(
          `select name from "user" where id = $1 limit 1`,
          [userId],
        ))[0]?.name?.trim() ?? ""
      : "";
    effectiveName = (authUserName || (account.usernameChosen && account.username ? account.username : name)).slice(0, 18) || "Player";
  }
  const slot = await nextSlot(sql);
  const init = applyInitializePlayer(null, resolvedId, STARTER_GC, slot);
  if (!init.ok) throw new Error(init.error);
  const inserted = await sql.query(
    `insert into wallets (user_id, display_name, gc_balance, lifetime_gc, solana_pubkey, token)
      values ($1,$2,0,0,$3,$4)
      on conflict (user_id) do nothing returning user_id`,
    [resolvedId, effectiveName, init.player.pubkey, token],
  );
  if (inserted.length) {
    await insertChain(sql, init.chain, resolvedId, null);
    await recordGc(sql, resolvedId, 0, init.player.gc, {
      source: "wallet_initialization",
      description: "Starting game point balance",
      idempotencyKey: `wallet:init:${resolvedId}`,
      metadata: { ix: "InitializePlayer" },
    });
  }
  const row = await readWallet(sql, resolvedId);
  if (!row) throw new Error("Wallet insert failed");
  return row;
}

async function loadSeats(sql: Sql, roomId: string): Promise<SeatRow[]> {
  return sql.query<SeatRow>(
    `select rs.*, p.username
       from room_seats rs
       left join player_accounts p on p.player_id = rs.user_id
      where rs.room_id = $1
      order by rs.seat asc`,
    [roomId],
  );
}

async function toRoomView(sql: Sql, room: RoomRow, userId: string): Promise<RoomView> {
  const { roomWagerView } = await import("@/lib/economy/wagers.server.ts");
  const { readRoomBackingSnapshots } = await import("@/lib/economy/player-backing.server.ts");
  const seats = await loadSeats(sql, room.id);
  const creator = await readWallet(sql, room.creator_id);
  const houseRules = parseHouseRules(asJson(room.house_rules) ?? room.house_rules);
  const stamp = room.rules_stamp || rulesStamp(houseRules);
  const humans = seats.filter((s) => !s.is_bot);
  const backingSnapshots = await readRoomBackingSnapshots(
    sql,
    room.id,
    humans.map((s) => s.user_id),
  );
  return {
    id: room.id,
    pubkey: room.pubkey || roomPda(room.id),
    creatorId: room.creator_id,
    creatorName: creator?.display_name ?? "Host",
    creatorUsername: creator?.username,
    stakeTier: room.stake_tier as StakeTier,
    playerLimit: Number(room.player_limit),
    minPlayers: Number(room.min_players),
    status: room.status,
    expiryAt: iso(room.expiry_at),
    ruleset: (room.ruleset as Ruleset) || "classic",
    entryGc: Number(room.entry_gc),
    vaultGc: Number(room.vault_gc),
    seats: seats.map((s): SeatView => {
      const snap = !s.is_bot ? backingSnapshots.get(s.user_id) : undefined;
      return {
        userId: s.user_id,
        username: s.is_bot ? undefined : s.username,
        name: s.name,
        token: TOKENS.includes(s.token as TokenId) ? (s.token as TokenId) : "hat",
        isBot: Boolean(s.is_bot),
        seat: Number(s.seat),
        advancePrincipal: Number(s.advance_principal ?? 0),
        extraMm: Number(s.extra_mm ?? 0),
        rulesAccepted: !s.is_bot && s.rules_stamp === stamp && stamp.length > 0,
        ...(snap
          ? {
              bankerTier: snap.bankerTier,
              bankerTierName: snap.bankerTierName,
              reputationScore: snap.reputationScore,
              wins: snap.wins,
              totalGames: snap.totalGames,
              winRatePct: snap.winRatePct,
              isLeveragedEntry: snap.isLeveragedEntry,
              backingMarket: snap.backingMarket,
            }
          : {}),
      };
    }),
    youSeated: seats.some((s) => s.user_id === userId),
    youHost: room.creator_id === userId,
    houseRules,
    rulesStamp: stamp,
    rulesReady: humans.length > 0 && humans.every((s) => s.rules_stamp === stamp && stamp.length > 0),
    youAccepted: humans.some((s) => s.user_id === userId && s.rules_stamp === stamp && stamp.length > 0),
    wager: await roomWagerView(sql, room.id, userId),
  };
}

async function expireStale(sql: Sql) {
  const stale = await sql.query<RoomRow>("select * from rooms where status = 'open' and expiry_at <= now() and (select count(*) from room_seats where room_id=rooms.id) < player_limit");
  for (const room of stale) await roomTransaction(async (tx) => {
    const latest = await getRoomRow(tx, room.id, true);
    if (latest && await roomInactive(tx, latest)) await expireOne(tx, latest);
  });
}

async function roomTransaction<T>(work: (sql: Sql) => Promise<T>): Promise<T> {
  const { withSqlTransaction } = await import("@/lib/db");
  return withSqlTransaction(work);
}

async function roomInactive(sql: Sql, room: RoomRow): Promise<boolean> {
  const { authenticatedRoomInactive } = await import("@/lib/multiplayer/room-lifecycle.server.ts");
  return authenticatedRoomInactive(sql, room);
}

async function creatorActivity(sql: Sql, room: RoomRow, userId: string) {
  if (room.creator_id === userId && room.status === "open") {
    await sql.query("update rooms set expiry_at=$2 where id=$1 and status='open'", [room.id, new Date(Date.now() + ROOM_TTL_MS).toISOString()]);
  }
}

async function expireOne(sql: Sql, room: RoomRow) {
  const latest = await getRoomRow(sql, room.id, true);
  if (!latest || latest.status !== "open") return;
  room = latest;
  const { wagerTerms, cancelWagerRoom } = await import("@/lib/economy/wagers.server.ts");
  if (await wagerTerms(sql, room.id)) { await cancelWagerRoom(sql, room.id); return; }
  const seats = await loadSeats(sql, room.id);
  const humans = seats.filter((s) => !s.is_bot);
  await lockWallets(sql, humans.map((s) => s.user_id));
  const entry = Number(room.entry_gc);
  const slot = await nextSlot(sql);
  const balances: PlayerSnap[] = [];
  for (const s of humans) {
    const w = await readWallet(sql, s.user_id);
    if (w) balances.push(snapFromWallet(w));
  }
  const result = applyExpireRefunds(balances, entry, slot, room.id);
  if (result.ok) {
    for (const p of result.players) {
      const before = balances.find((b) => b.userId === p.userId)?.gc ?? 0;
      await writeWalletState(sql, p);
      await recordGc(sql, p.userId, before, p.gc, {
        source: "room_expiry",
        description: `Expired room ${room.id} entry refund`,
        idempotencyKey: `room:expire:${room.id}:${p.userId}`,
        roomId: room.id,
        metadata: { ix: "ExpireRoom", amount: entry },
      });
    }
    await insertChain(sql, result.chain, room.creator_id, room.id);
  }
  for (const s of humans) await voidSeatAdvance(sql, room, s);
  await sql.query("update rooms set status = 'expired', vault_gc = 0 where id = $1", [room.id]);
}

async function getRoomRow(sql: Sql, id: string, lock = false): Promise<RoomRow | null> {
  const rows = await sql.query<RoomRow>(`select * from rooms where id = $1${lock ? " for update" : ""}`, [id]);
  return rows[0] ?? null;
}

async function settleSeatAdvance(sql: Sql, room: RoomRow, seat: SeatRow) {
  if (seat.is_bot) return;
  const principal = Number(seat.advance_principal ?? 0);
  const fee = Number(seat.advance_fee ?? 0);
  if (principal <= 0 && fee <= 0) return;
  const w = await readWallet(sql, seat.user_id);
  if (!w) return;
  const slot = await nextSlot(sql);
  const settled = applySettleAdvance(snapFromWallet(w), principal, fee, slot, room.id);
  if (!settled.ok) return;
  await writeWalletState(sql, settled.player, { principal: 0, fee: 0 });
  await sql.query(
    "update room_seats set advance_principal = 0, advance_fee = 0, extra_mm = 0 where room_id = $1 and user_id = $2",
    [room.id, seat.user_id],
  );
  await insertChain(sql, settled.chain, seat.user_id, room.id);
  await recordGc(sql, seat.user_id, Number(w.gc_balance), settled.player.gc, {
    source: "advance_settlement",
    description: `Advance settlement for room ${room.id}`,
    idempotencyKey: `room:${room.id}:advance-settle:${seat.user_id}`,
    roomId: room.id,
    metadata: { ix: "SettleAdvance", principal, fee },
  });
  if (fee > 0) {
    await ensureProtocol(sql);
    const tre = await readWallet(sql, PROTOCOL_USER);
    const before = Number(tre?.gc_balance ?? 0);
    await recordGc(sql, PROTOCOL_USER, before, before + fee, {
      source: "house_fee",
      description: `Advance fee for room ${room.id}`,
      idempotencyKey: `room:${room.id}:advance-fee:${seat.user_id}`,
      roomId: room.id,
      metadata: { ix: "SettleAdvance", fee, playerId: seat.user_id },
    });
  }
}

async function voidSeatAdvance(sql: Sql, room: RoomRow, seat: SeatRow) {
  if (seat.is_bot) return;
  const principal = Number(seat.advance_principal ?? 0);
  const fee = Number(seat.advance_fee ?? 0);
  if (principal <= 0 && fee <= 0) return;
  const w = await readWallet(sql, seat.user_id);
  if (!w) return;
  const next = voidAdvance(snapFromWallet(w), principal, fee);
  await writeWalletState(sql, { ...snapFromWallet(w), ...next }, { principal: 0, fee: 0 });
  await sql.query(
    "update room_seats set advance_principal = 0, advance_fee = 0, extra_mm = 0 where room_id = $1 and user_id = $2",
    [room.id, seat.user_id],
  );
  // Unlocking an advance moves no points, so the ledger records nothing.
}

export const getMyWallet = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => roomTransaction(async (sql) => {
    const row = await ensurePlayer(sql, context.userId, "Player", "hat");
    return viewWallet(row);
  }));

export const updateMyProfile = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((d: { name: string; token: TokenId }) => {
    const parsed = z.strictObject({
      name: z.string().min(1).max(60),
      token: tokenZ,
    }).parse(d);
    return {
      name: parsed.name.trim().slice(0, 18) || "Player",
      token: parsed.token,
    };
  })
  .handler(async ({ context, data }) => {
    if (context.userId !== "dev-user") {
      const { limitPlayerRequest } = await import("@/lib/player/accounts.server");
      await limitPlayerRequest(await db(), context.userId, "profile-update", 20, 60);
    }
    return roomTransaction(async (sql) => {
      await ensurePlayer(sql, context.userId, data.name, data.token);
      await sql.query("update wallets set display_name = $2, token = $3 where user_id = $1", [
        context.userId,
        data.name,
        data.token,
      ]);
      if (context.userId !== "dev-user") {
        const { recordAccountAuditEvent } = await import("@/lib/player/accounts.server");
        await recordAccountAuditEvent(sql, context.userId, "profile-updated", { piece: data.token });
      }
      const row = await readWallet(sql, context.userId);
      return viewWallet(row!);
    });
  });

export const linkSolanaWallet = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((d: { pubkey: string }) => {
    const pubkey = String(d.pubkey ?? "").trim();
    if (!isBase58Pubkey(pubkey)) throw new Error("Not a Solana address");
    return { pubkey };
  })
  .handler(async ({ context, data }) => {
    // An arbitrary public address is not proof of wallet ownership. Until
    // single-use signed challenges exist, do not persist it as a verified link.
    void context;
    void data;
    throw new Error("Wallet linking requires signed ownership verification. Use the read-only Solana panel instead.");
  });

export const listChainTx = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await db();
    const mine = await sql.query<{
      signature: string;
      slot: number;
      ix_name: string;
      signer: string;
      memo: string;
      gc_delta: number;
      created_at: string | Date;
      room_id: string | null;
    }>(
      "select signature, slot, ix_name, signer, memo, gc_delta, created_at, room_id from chain_txs where user_id = $1 order by slot desc limit 40",
      [context.userId],
    );
    return mine.map(
      (r): ChainTxView => ({
        signature: r.signature,
        slot: Number(r.slot),
        ix: r.ix_name,
        signer: r.signer,
        memo: r.memo,
        gcDelta: Number(r.gc_delta),
        createdAt: iso(r.created_at),
        roomId: r.room_id,
      }),
    );
  });

export const listTxLog = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await db();
    // Ledger entries are the transaction history; `amount` is the signed delta.
    const entries = await listGamePointEntries(sql, context.userId, { limit: 40 });
    return entries.map(
      (entry): TxLogView => ({
        id: entry.id,
        txType: entry.source,
        amount: entry.delta,
        before: entry.balanceBefore,
        after: entry.balanceAfter,
        roomId: entry.roomId,
        createdAt: entry.createdAt,
        metadata: {
          ...entry.metadata,
          kind: entry.kind,
          description: entry.description,
        } as TxLogView["metadata"],
      }),
    );
  });

export const listRooms = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const sql = await db();
    await expireStale(sql);
    const rows = await sql.query<RoomRow>(
      "select * from rooms where status in ('open','live') and visibility = 'public' order by created_at desc limit 40",
    );
    const out: RoomView[] = [];
    for (const r of rows) out.push(await toRoomView(sql, r, context.userId));
    return out;
  });

const roomCodeInputZ = z.string().trim().min(1).max(12).transform((v) => v.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8));

export const getRoom = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((d: { id: string }) => z.strictObject({ id: roomCodeInputZ }).parse(d))
  .handler(async ({ context, data }) => roomTransaction(async (sql) => {
    let room = await getRoomRow(sql, data.id, true);
    if (!room) return { ok: false as const, error: "Room not found" };
    if (await roomInactive(sql, room)) {
      await expireOne(sql, room);
      room = (await getRoomRow(sql, data.id))!;
    }
    return { ok: true as const, room: await toRoomView(sql, room, context.userId) };
  }));

export const touchRoom = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((d: { id: string }) => z.strictObject({ id: z.string().regex(/^[A-Z0-9]{1,8}$/) }).parse(d))
  .handler(async ({ context, data }) => roomTransaction(async (sql) => {
    const room = await getRoomRow(sql, data.id, true);
    if (!room || room.creator_id !== context.userId) return { ok: false as const, error: "Only the creator can refresh room activity" };
    if (await roomInactive(sql, room)) await expireOne(sql, room);
    else await creatorActivity(sql, room, context.userId);
    return { ok: true as const };
  }));

async function seatPlayer(
  sql: Sql,
  room: RoomRow,
  userId: string,
  name: string,
  token: TokenId,
  opts?: { advance?: boolean },
) {
  const account = await resolveRoomAccount(sql, userId);
  userId = account.accountId;
  const { assertClearingEntryGuards, ClearingGuardError, wagerTerms } = await import("@/lib/economy/wagers.server.ts");
  const terms = await wagerTerms(sql, room.id);
  if (terms) {
    try {
      await assertClearingEntryGuards(sql, terms, userId, Date.now());
    } catch (err) {
      if (err instanceof ClearingGuardError) {
        return { ok: false as const, code: err.code, error: err.message };
      }
      throw err;
    }
    return { ok: false as const, error: "Select an approved token and verify the exact USD escrow deposit to claim a seat" };
  }
  const seats = await loadSeats(sql, room.id);
  if (seats.some((s) => s.user_id === userId)) return { ok: true as const };
  if (seats.length >= Number(room.player_limit)) return { ok: false as const, error: "Room is full" };
  if (room.status !== "open") return { ok: false as const, error: "Room is locked" };
  const used = new Set(seats.map((s) => s.token));
  const tok = used.has(token) ? (TOKENS_CYCLE.find((t) => !used.has(t)) ?? token) : token;
  await lockWallets(sql, [userId]);
  const w = await readWallet(sql, userId);
  if (!w) return { ok: false as const, error: "No wallet" };
  const slot = await nextSlot(sql);
  const join = applyJoin(snapFromWallet(w), Number(room.entry_gc), slot, room.id);
  if (!join.ok) return { ok: false as const, error: join.error };

  let player = join.player;
  let principal = 0;
  let fee = 0;
  let extraMm = 0;
  let takeChain: ChainTx | null = null;
  const wantAdvance = opts?.advance === true;

  if (wantAdvance) {
    const quoted = quoteAdvance(player.gc, player.locked, player.borrowed);
    if (!quoted.ok) return { ok: false as const, error: quoted.error };
    const advSlot = await nextSlot(sql);
    const taken = applyTakeAdvance(player, advSlot, room.id);
    if (!taken.ok) return { ok: false as const, error: taken.error };
    player = taken.player;
    principal = taken.principal;
    fee = taken.fee;
    extraMm = taken.extraMm;
    takeChain = taken.chain;
  }

  // Insert the seat before mutating wallet/vault state so a seat failure never
  // commits partial collateral, borrow, advance, or room-vault changes.
  try {
    await sql.query(
      `insert into room_seats (room_id, user_id, is_bot, seat, token, name, advance_principal, advance_fee, extra_mm)
       values ($1,$2,false,$3,$4,$5,$6,$7,$8)`,
      [room.id, userId, seats.length, tok, name, principal, fee, extraMm],
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Could not seat";
    if (/advance_principal|extra_mm/i.test(msg)) {
      await sql.query("insert into room_seats (room_id, user_id, is_bot, seat, token, name) values ($1,$2,false,$3,$4,$5)", [
        room.id,
        userId,
        seats.length,
        tok,
        name,
      ]);
    } else {
      return { ok: false as const, error: "Could not claim this seat" };
    }
  }
  await writeWalletState(sql, player, wantAdvance ? { principal, fee } : undefined);
  await sql.query("update rooms set vault_gc = vault_gc + $2 where id = $1", [room.id, join.vaultDelta]);
  await insertChain(sql, join.chain, userId, room.id);
  await recordGc(sql, userId, Number(w.gc_balance), player.gc, {
    source: "room_entry",
    description: join.vaultDelta > 0 ? `Entry lock for room ${room.id}` : `Seat claim for room ${room.id}`,
    idempotencyKey: `room:join:${room.id}:${userId}:${join.chain.signature}`,
    roomId: room.id,
    metadata: { ix: "JoinRoom", entry: join.vaultDelta, advance: wantAdvance ? { principal, fee, extraMm } : null },
  });
  if (takeChain) await insertChain(sql, takeChain, userId, room.id);
  return { ok: true as const };
}

async function doCreateRoom(
  sql: Sql,
  userId: string,
  data: { tier: StakeTier; playerLimit: number; ruleset: Ruleset; name: string; token: TokenId; advance?: boolean; wagerUsdMicros?: string; clearingMode?: "public_clearing" | "friend_clearing" },
) {
  if (!data.wagerUsdMicros && data.clearingMode !== undefined) {
    return { ok: false as const, error: "Clearing mode can only be set on USD clearing rooms" };
  }
  if (data.wagerUsdMicros) {
    const { assertPaymentReadiness } = await import("@/lib/economy/readiness.ts");
    assertPaymentReadiness();
  }
  const w = await ensurePlayer(sql, userId, data.name, data.token);
  if (data.name !== w.display_name || data.token !== w.token) {
    await sql.query("update wallets set display_name = $2, token = $3 where user_id = $1", [userId, data.name, data.token]);
  }
  const def = TIERS[data.tier];
  if (Number(w.gc_balance) < def.minGcToEnter) {
    return { ok: false as const, error: `Need ${def.minGcToEnter} GC to enter ${def.label}` };
  }
  const id = makeRoomCode();
  const expiry = new Date(Date.now() + ROOM_TTL_MS).toISOString();
  await sql.query(
    `insert into rooms (id, creator_id, stake_tier, player_limit, min_players, status, expiry_at, ruleset, visibility, entry_gc, vault_gc, pubkey)
     values ($1,$2,$3,$4,2,'open',$5,$6,'public',$7,0,$8)`,
    [id, userId, data.tier, data.playerLimit, expiry, data.ruleset, def.entryGc, roomPda(id)],
  );
  const seeded = DEMO_RULES;
  await sql.query("update rooms set house_rules = $2::jsonb, rules_stamp = $3 where id = $1", [
    id,
    JSON.stringify(seeded),
    rulesStamp(seeded),
  ]);
  const room = await getRoomRow(sql, id);
  if (data.wagerUsdMicros) {
    if (userId === "dev-user" || data.advance || data.tier !== "street") throw new Error("USD wager rooms cannot use practice entry fees, advances or shared accounts");
    const { paymentAdapters } = await import("@/lib/economy/payment-adapters.server.ts");
    const { configureRoomWager } = await import("@/lib/economy/wagers.server.ts");
    const adapter = paymentAdapters().wagering;
    if (!adapter) throw new Error("Wager escrow is not configured");
    const clearingMode = data.clearingMode ?? "public_clearing";
    await configureRoomWager(sql, adapter, id, data.wagerUsdMicros, Date.now(), clearingMode);
    return { ok: true as const, room: await toRoomView(sql, room!, userId) };
  }
  const seated = await seatPlayer(sql, room!, userId, data.name, data.token, { advance: data.advance });
  if (!seated.ok) {
    await sql.query("delete from rooms where id = $1", [id]);
    return seated;
  }
  return { ok: true as const, room: await toRoomView(sql, (await getRoomRow(sql, id))!, userId) };
}

async function doFillBots(sql: Sql, userId: string, id: string) {
  const room = await getRoomRow(sql, id, true);
  if (!room) return { ok: false as const, error: "Room not found" };
  const { assertBotsAllowedInRoom } = await import("./clearing-settlement.server.ts");
  const allowed = await assertBotsAllowedInRoom(sql, id);
  if (!allowed.ok) return allowed;
  if (room.creator_id !== userId) return { ok: false as const, error: "Only the host can drop bots" };
  if (await roomInactive(sql, room)) {
    await expireOne(sql, room);
    return { ok: false as const, error: "Room expired after creator inactivity" };
  }
  if (room.status !== "open") return { ok: false as const, error: "Room is locked" };
  const seats = await loadSeats(sql, room.id);
  const used = new Set(seats.map((s) => s.token));
  let seatNo = seats.length;
  let botI = 0;
  while (seatNo < Number(room.player_limit)) {
    const token = TOKENS_CYCLE.find((t) => !used.has(t)) ?? TOKENS_CYCLE[botI % TOKENS_CYCLE.length]!;
    used.add(token);
    const botId = `bot-${id}-${seatNo}`;
    await sql.query("insert into room_seats (room_id, user_id, is_bot, seat, token, name) values ($1,$2,true,$3,$4,$5)", [
      room.id,
      botId,
      seatNo,
      token,
      BOT_NAMES[botI] ?? `Bot ${botI + 1}`,
    ]);
    seatNo += 1;
    botI += 1;
  }
  await creatorActivity(sql, room, userId);
  return { ok: true as const, room: await toRoomView(sql, (await getRoomRow(sql, id))!, userId) };
}

async function doStartMatch(sql: Sql, userId: string, id: string) {
  const room = (await sql.query<RoomRow>("select * from rooms where id = $1 for update", [id]))[0];
  if (!room) return { ok: false as const, error: "Room not found" };
  if (room.creator_id !== userId) return { ok: false as const, error: "Only the host can start" };
  if (await roomInactive(sql, room)) {
    await expireOne(sql, room);
    return { ok: false as const, error: "Room expired after creator inactivity" };
  }
  if (room.status !== "open") return { ok: false as const, error: "Already started" };
  const seats = await loadSeats(sql, room.id);
  if (seats.length < Number(room.min_players)) return { ok: false as const, error: "Need at least 2 seats" };
  const houseRules = parseHouseRules(asJson(room.house_rules) ?? room.house_rules);
  const stamp = room.rules_stamp || rulesStamp(houseRules);
  const humans = seats.filter((s) => !s.is_bot);
  if (humans.length >= 2 && humans.some((s) => s.rules_stamp !== stamp)) {
    return { ok: false as const, error: "Every player must accept the house rules" };
  }
  const { assertWagerRoomFunded, wagerTerms } = await import("@/lib/economy/wagers.server.ts");
  const terms = await wagerTerms(sql, room.id);
  let preparedEscrow: import("@/lib/economy/escrow.server.ts").PreparedMatchEscrow | null = null;
  let wager: import("@/lib/economy/wagers.server.ts").WagerTerms | null = null;
  if (terms) {
    if (!seats.some(seat => seat.user_id === room.creator_id)) {
      return { ok: false as const, error: "The creator must also fund the same USD entry before starting" };
    }
    const { assertPaymentReadiness } = await import("@/lib/economy/readiness.ts");
    assertPaymentReadiness();
    const { escrowService } = await import("@/lib/economy/escrow.server.ts");
    const escrowPrep = await escrowService.prepareMatchEscrow(sql, {
      roomId: room.id,
      room: { entry_gc: Number(room.entry_gc), vault_gc: Number(room.vault_gc) },
      seats,
    });
    if (!escrowPrep.ok) {
      return { ok: false as const, error: escrowPrep.error };
    }
    preparedEscrow = escrowPrep.prepared;
    wager = await assertWagerRoomFunded(sql, room.id, seats);
  }
  const rules = toEngineRules(houseRules);
  const now = Date.now();
  const { randomInt } = await import("node:crypto");
  const wagerPlayers = wager ? await (await import("@/lib/economy/wagers.server.ts")).wagerStartingPlayers(sql, room.id, seats.map(s => ({ ...s, token: s.token as TokenId }))) : null;
  const lobby = emptyLobby({ hostId: room.creator_id, roomCode: room.id, now, rng: randomInt(1, 0x100000000) });
  const started = reduce(
    lobby,
    {
      type: "start",
      players: wagerPlayers ?? seats.map((s) => ({
        id: s.user_id,
        name: s.name,
        ...(s.is_bot || !s.username ? {} : { username: s.username }),
        token: (TOKENS.includes(s.token as TokenId) ? s.token : "hat") as TokenId,
        isBot: Boolean(s.is_bot),
        wallet: Boolean(s.is_bot) ? s.user_id : playerPda(s.user_id),
        startingCash: wager ? STARTING_CASH : STARTING_CASH + Number(s.extra_mm ?? 0),
      })),
      mode: asGameMode(room.mode),
      houseRules: wager ? { ...rules, initialCash: STARTING_CASH } : rules,
      hostId: room.creator_id,
      roomCode: room.id,
      seed: randomInt(1, 0x100000000),
    },
    { actorId: room.creator_id, now },
  );
  if (!started.ok) return { ok: false as const, error: started.error ?? "Could not start" };
  if (!wager) {
    const slot = await nextSlot(sql);
    const ix = applyStartMatch(slot, room.id, playerPda(userId));
    if (ix.ok) await insertChain(sql, ix.chain, userId, room.id);
  }
  const matchId = `m-${room.id}`;
  await sql.query(
    `insert into matches (id, room_id, state, status, seq, pot, house_cut)
     values ($1,$2,$3::jsonb,'live',$4,0,0)
      on conflict (room_id) do nothing`,
    [matchId, room.id, JSON.stringify(started.state), started.state.seq],
  );
  if (preparedEscrow) {
    const { escrowService } = await import("@/lib/economy/escrow.server.ts");
    await escrowService.lockPreparedEscrow(sql, preparedEscrow, matchId, now);
  }
  if (wager) {
    await (await import("@/lib/economy/game-currency.server.ts")).initializeGameCurrency(sql, matchId, now);
    await (await import("@/lib/economy/player-backing.server.ts")).lockBackingMarketsForMatch(sql, room.id, matchId, now);
  }
  await sql.query("update rooms set status = 'live' where id = $1", [room.id]);
  return { ok: true as const, matchId, state: await hydrateStateUsernames(sql, publicMatchState(started.state)), actionRevision: 0, currencyMode: wager ? "spl_wager" as const : "practice_gc" as const };
}

export const createRoom = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(async (d: { tier: StakeTier; playerLimit: number; ruleset: Ruleset; name?: string; token?: TokenId; advance?: boolean; wagerEntryUsd?: string; clearingMode?: "public_clearing" | "friend_clearing" }) => {
    const parsed = z.strictObject({
      tier: tierZ,
      playerLimit: z.number().int().min(2).max(5).optional(),
      ruleset: rulesetZ.optional(),
      name: z.string().max(60).optional(),
      token: tokenZ.optional(),
      advance: z.boolean().optional(),
      wagerEntryUsd: z.string().max(32).optional(),
      clearingMode: clearingModeZ.optional(),
    }).parse(d);
    return {
      tier: parsed.tier,
      playerLimit: Math.min(5, Math.max(2, parsed.playerLimit ?? 4)),
      ruleset: parsed.ruleset ?? "classic",
      name: (parsed.name ?? "Player").trim().slice(0, 18) || "Player",
      token: parsed.token ?? "hat",
      advance: parsed.advance ?? ADVANCE_DEFAULT,
      wagerUsdMicros: parsed.wagerEntryUsd === undefined ? undefined : (await import("@/lib/economy/wager-values.ts")).parseUsd(parsed.wagerEntryUsd),
      clearingMode: parsed.clearingMode,
    };
  })
  .handler(async ({ context, data }) => {
    if (context.userId !== "dev-user") {
      const { limitPlayerRequest } = await import("@/lib/player/accounts.server");
      await limitPlayerRequest(await db(), context.userId, "room-create", 15, 60);
    }
    return roomTransaction((sql) => doCreateRoom(sql, context.userId, data));
  });

async function doCreateRematch(sql: Sql, userId: string, matchId: string) {
  const match = (
    await sql.query<{ id: string; room_id: string; status: string }>(
      "select id, room_id, status from matches where id = $1",
      [matchId],
    )
  )[0];
  if (!match) return { ok: false as const, error: "Match not found" };
  const source = await getRoomRow(sql, match.room_id, true);
  if (!source) return { ok: false as const, error: "Room not found" };
  const seats = await loadSeats(sql, source.id);
  const { wagerTerms } = await import("@/lib/economy/wagers.server.ts");
  const plan = planAccountRematch(
    {
      matchStatus: match.status,
      roomId: source.id,
      stakeTier: source.stake_tier,
      playerLimit: Number(source.player_limit),
      ruleset: source.ruleset,
      houseRules: asJson(source.house_rules) ?? source.house_rules,
      mode: source.mode,
      seats: seats.map((seat) => ({
        userId: seat.user_id,
        isBot: Boolean(seat.is_bot),
        seat: seat.seat,
        token: seat.token,
        name: seat.name,
      })),
      hasWager: Boolean(await wagerTerms(sql, source.id)),
    },
    userId,
  );
  if (!plan.ok) return plan;

  const wallet = await readWallet(sql, userId);
  if (!wallet) return { ok: false as const, error: "No wallet" };
  const token = TOKENS.includes(plan.token as TokenId) ? (plan.token as TokenId) : "hat";
  const created = await doCreateRoom(sql, userId, {
    tier: plan.tier as StakeTier,
    playerLimit: plan.playerLimit,
    ruleset: plan.ruleset as Ruleset,
    name: wallet.display_name || plan.name,
    token,
    advance: false,
  });
  if (!created.ok) return created;

  // Preserve the table contract exactly: same rules, stamp and mode. The
  // creator already accepted these rules in the source room, but every new
  // human seat must still accept them before the match can start.
  await sql.query("update rooms set house_rules = $2::jsonb, rules_stamp = $3, mode = $4 where id = $1", [
    created.room.id,
    JSON.stringify(plan.rules),
    plan.stamp,
    plan.mode,
  ]);
  await sql.query("update room_seats set rules_stamp = $3 where room_id = $1 and user_id = $2", [
    created.room.id,
    userId,
    plan.stamp,
  ]);

  // Recreate bot seats with their original names and pieces. Human opponents
  // join with the room code; nobody is charged or seated without consent.
  for (const [index, bot] of plan.bots.entries()) {
    await sql.query(
      `insert into room_seats (room_id, user_id, is_bot, seat, token, name)
       values ($1,$2,true,$3,$4,$5)`,
      [created.room.id, `bot-${created.room.id}-${index}`, index + 1, bot.token, bot.name],
    );
  }

  return {
    ok: true as const,
    room: await toRoomView(sql, (await getRoomRow(sql, created.room.id))!, userId),
    sourceRoomId: source.id,
  };
}

export const createRematchRoom = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((d: { matchId: string }) => z.strictObject({ matchId: z.string().min(1).max(80) }).parse(d))
  .handler(async ({ context, data }) => {
    if (context.userId !== "dev-user") {
      const { limitPlayerRequest } = await import("@/lib/player/accounts.server");
      await limitPlayerRequest(await db(), context.userId, "room-create", 15, 60);
    }
    return roomTransaction((sql) => doCreateRematch(sql, context.userId, data.matchId));
  });

export const joinRoom = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((d: { id: string; name?: string; token?: TokenId; advance?: boolean }) => {
    const parsed = z.strictObject({
      id: roomCodeInputZ,
      name: z.string().max(60).optional(),
      token: tokenZ.optional(),
      advance: z.boolean().optional(),
    }).parse(d);
    return {
      id: parsed.id,
      name: (parsed.name ?? "Player").trim().slice(0, 18) || "Player",
      token: parsed.token ?? "hat",
      advance: parsed.advance ?? ADVANCE_DEFAULT,
    };
  })
  .handler(async ({ context, data }) => roomTransaction(async (sql) => {
    await ensurePlayer(sql, context.userId, data.name, data.token);
    const room = await getRoomRow(sql, data.id, true);
    if (!room) return { ok: false as const, error: "Room not found" };
    if (await roomInactive(sql, room)) {
      await expireOne(sql, room);
      return { ok: false as const, error: "Room expired" };
    }
    const { assertClearingEntryGuards, ClearingGuardError, wagerTerms } = await import("@/lib/economy/wagers.server.ts");
    const terms = await wagerTerms(sql, room.id);
    if (terms) {
      if (room.status !== "open") return { ok: false as const, error: "Room is locked" };
      const seats = await loadSeats(sql, room.id);
      if (!seats.some((s) => s.user_id === context.userId)) {
        try {
          await assertClearingEntryGuards(sql, terms, context.userId, Date.now());
        } catch (err) {
          if (err instanceof ClearingGuardError) {
            return { ok: false as const, code: err.code, error: err.message };
          }
          throw err;
        }
      }
      return { ok: true as const, room: await toRoomView(sql, room, context.userId) };
    }
    const seated = await seatPlayer(sql, room, context.userId, data.name, data.token, { advance: data.advance });
    if (!seated.ok) return seated;
    return { ok: true as const, room: await toRoomView(sql, (await getRoomRow(sql, data.id))!, context.userId) };
  }));

export const leaveRoom = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((d: { id: string }) => z.strictObject({ id: roomCodeInputZ }).parse(d))
  .handler(async ({ context, data }) => roomTransaction(async (sql) => {
    const room = await getRoomRow(sql, data.id, true);
    if (!room) return { ok: false as const, error: "Room not found" };
    if (room.status !== "open") return { ok: false as const, error: "Match already locked" };
    const seats = await loadSeats(sql, room.id);
    const mine = seats.find((s) => s.user_id === context.userId && !s.is_bot);
    const { wagerTerms, cancelWagerRoom } = await import("@/lib/economy/wagers.server.ts");
    if (await wagerTerms(sql, room.id)) {
      if (!mine && room.creator_id !== context.userId) return { ok: false as const, error: "Only a funded player or the creator can cancel this wager room" };
      await cancelWagerRoom(sql, room.id);
      return { ok: true as const };
    }
    if (!mine) return { ok: false as const, error: "You are not seated" };
    // Leaving can expire the room and refund every remaining player. Acquire
    // the whole set before the first mutation, in the same order as settlement.
    await lockWallets(sql, seats.filter((s) => !s.is_bot).map((s) => s.user_id));
    const w = await readWallet(sql, context.userId);
    if (!w) return { ok: false as const, error: "No wallet" };
    const slot = await nextSlot(sql);
    const leave = applyLeave(
      {
        userId: context.userId,
        pubkey: w.solana_pubkey || playerPda(context.userId),
        gc: Number(w.gc_balance),
        locked: Number(w.locked_collateral),
        borrowed: Number(w.borrowed_amount),
      },
      Number(room.entry_gc),
      slot,
      room.id,
    );
    if (!leave.ok) return { ok: false as const, error: leave.error };
    await writeWalletState(sql, leave.player);
    if (mine) await voidSeatAdvance(sql, room, mine);
    await sql.query("delete from room_seats where room_id = $1 and user_id = $2", [room.id, context.userId]);
    await sql.query("update rooms set vault_gc = greatest(vault_gc + $2, 0) where id = $1", [room.id, leave.vaultDelta]);
    await insertChain(sql, leave.chain, context.userId, room.id);
    await recordGc(sql, context.userId, Number(w.gc_balance), leave.player.gc, {
      source: "room_refund",
      description: `Entry refund for room ${room.id}`,
      idempotencyKey: `room:leave:${room.id}:${context.userId}:${leave.chain.signature}`,
      roomId: room.id,
      metadata: { ix: "LeaveRoom", refund: Number(room.entry_gc) },
    });
    const remaining = await loadSeats(sql, room.id);
    if (room.creator_id === context.userId || remaining.filter((s) => !s.is_bot).length === 0) {
      await expireOne(sql, (await getRoomRow(sql, room.id))!);
    }
    return { ok: true as const };
  }));

export const fillBots = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((d: { id: string; advance?: boolean }) => {
    const parsed = z.strictObject({ id: roomCodeInputZ, advance: z.boolean().optional() }).parse(d);
    return { id: parsed.id, advance: parsed.advance ?? ADVANCE_DEFAULT };
  })
  .handler(async ({ context, data }) => {
    return roomTransaction((sql) => doFillBots(sql, context.userId, data.id));
  });

export const startMatch = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((d: { id: string }) => z.strictObject({ id: roomCodeInputZ }).parse(d))
  .handler(async ({ context, data }) => {
    const { withSqlTransaction } = await import("@/lib/db");
    return withSqlTransaction((sql) => doStartMatch(sql, context.userId, data.id));
  });

export const proposeHouseRules = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((d: { id: string; rules: HouseRuleSettings }) => {
    const parsed = z.strictObject({ id: roomCodeInputZ, rules: z.unknown() }).parse(d);
    return { id: parsed.id, rules: parseHouseRules(parsed.rules) };
  })
  .handler(async ({ context, data }) => roomTransaction(async (sql) => {
    const room = await getRoomRow(sql, data.id, true);
    if (!room) return { ok: false as const, error: "Room not found" };
    if (await roomInactive(sql, room)) { await expireOne(sql, room); return { ok: false as const, error: "Room expired" }; }
    if (room.status !== "open") return { ok: false as const, error: "Match already locked" };
    if (room.creator_id !== context.userId) return { ok: false as const, error: "Only the host can set or edit house rules" };
    const seats = await loadSeats(sql, room.id);
    if (!seats.some((s) => s.user_id === context.userId && !s.is_bot)) {
      return { ok: false as const, error: "Only a seated player can set house rules" };
    }
    data.rules.bankruptcyLimit = Math.min(data.rules.bankruptcyLimit, Number(room.player_limit) - 1);
    const stamp = rulesStamp(data.rules);
    await sql.query("update rooms set house_rules = $2::jsonb, rules_stamp = $3 where id = $1", [room.id, JSON.stringify(data.rules), stamp]);
    await sql.query("update room_seats set rules_stamp = '' where room_id = $1", [room.id]);
    await creatorActivity(sql, room, context.userId);
    return { ok: true as const, room: await toRoomView(sql, (await getRoomRow(sql, room.id))!, context.userId) };
  }));

export const acceptHouseRules = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((d: { id: string }) => z.strictObject({ id: roomCodeInputZ }).parse(d))
  .handler(async ({ context, data }) => roomTransaction(async (sql) => {
    const room = await getRoomRow(sql, data.id, true);
    if (!room) return { ok: false as const, error: "Room not found" };
    if (await roomInactive(sql, room)) { await expireOne(sql, room); return { ok: false as const, error: "Room expired" }; }
    if (room.status !== "open") return { ok: false as const, error: "Match already locked" };
    const seats = await loadSeats(sql, room.id);
    const mine = seats.find((s) => s.user_id === context.userId && !s.is_bot);
    if (!mine) return { ok: false as const, error: "You are not seated" };
    const houseRules = parseHouseRules(asJson(room.house_rules) ?? room.house_rules);
    const stamp = room.rules_stamp || rulesStamp(houseRules);
    await sql.query("update room_seats set rules_stamp = $3 where room_id = $1 and user_id = $2", [room.id, context.userId, stamp]);
    await creatorActivity(sql, room, context.userId);
    return { ok: true as const, room: await toRoomView(sql, (await getRoomRow(sql, room.id))!, context.userId) };
  }));

export const dropInStreet = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((d: { name?: string; token?: TokenId; advance?: boolean } | undefined) => {
    const parsed = z.strictObject({
      name: z.string().max(60).optional(),
      token: tokenZ.optional(),
      advance: z.boolean().optional(),
    }).optional().parse(d);
    return {
      name: (parsed?.name ?? "Player").trim().slice(0, 18) || "Player",
      token: parsed?.token ?? "hat",
      advance: parsed?.advance ?? ADVANCE_DEFAULT,
    };
  })
  .handler(async ({ context, data }) => {
    if (context.userId !== "dev-user") {
      const { limitPlayerRequest } = await import("@/lib/player/accounts.server");
      await limitPlayerRequest(await db(), context.userId, "room-create", 15, 60);
    }
    const { withSqlTransaction } = await import("@/lib/db");
    return withSqlTransaction(async (sql) => {
      const created = await doCreateRoom(sql, context.userId, {
        tier: "street",
        playerLimit: 4,
        ruleset: "classic",
        name: data.name,
        token: data.token,
        advance: data.advance,
      });
      if (!created.ok) return created;
      const filled = await doFillBots(sql, context.userId, created.room.id);
      if (!filled.ok) return filled;
      const started = await doStartMatch(sql, context.userId, created.room.id);
      if (!started.ok) return started;
      return { ok: true as const, roomId: created.room.id, state: started.state, actionRevision: started.actionRevision, currencyMode: "practice_gc" as const };
    });
  });

async function loadLiveMatch(sql: Sql, roomId: string, lock = false) {
  const rows = await sql.query<{ id: string; room_id: string; state: unknown; status: string; seq: number; action_revision: number; payouts: unknown; pot: number; house_cut: number; cluster_sig: string | null }>(
    `select * from matches where room_id = $1${lock ? " for update" : ""}`,
    [roomId],
  );
  return rows[0] ?? null;
}

async function settleIfNeeded(sql: Sql, room: RoomRow, matchId: string, state: GameState) {
  if (state.phase !== "game_over") return { state, payouts: null as MatchView["payouts"], pot: 0, house: 0, sig: null as string | null };
  // Strict lock ordering:
  // matches -> rooms -> wallets (ORDER BY user_id COLLATE "C") -> economy_accounts
  // -> model_b_mortgages (+ legacy credit_positions) -> backing_markets
  // -> basket_settlement_plans (+ direct_payout_outbox, 0 custodial basket_entitlements IOUs)
  // -> central_bank_vault -> economy_epochs
  const current = await loadLiveMatch(sql, room.id, true);
  if (current?.status === "settled") {
    return {
      state: asState(current.state),
      payouts: asJson<MatchView["payouts"]>(current.payouts),
      pot: Number(current.pot),
      house: Number(current.house_cut),
      sig: current.cluster_sig,
    };
  }
  await sql.query("select id from rooms where id = $1 for update", [room.id]);
  const { wagerTerms } = await import("@/lib/economy/wagers.server.ts");
  const terms = await wagerTerms(sql, room.id);
  if (terms) {
    const { paymentAdapters } = await import("@/lib/economy/payment-adapters.server.ts");
    const adapters = paymentAdapters();
    const directBackingSettlement =
      adapters.directEpochClaims?.enabled &&
      adapters.directEpochClaims.mint &&
      adapters.directEpochClaims.epochTreasuryPubkey
        ? {
            mint: adapters.directEpochClaims.mint,
            epochTreasuryPubkey: adapters.directEpochClaims.epochTreasuryPubkey,
            requireEmbeddedPayoutWallets: true,
          }
        : undefined;
    const { settleFundedClearingMatch } = await import("./clearing-settlement.server.ts");
    await settleFundedClearingMatch(sql, {
      roomId: room.id,
      matchId,
      state,
      ...(directBackingSettlement ? { directBackingSettlement } : {}),
    });
    return { state, payouts: null, pot: 0, house: 0, sig: null };
  }
  const slot = await nextSlot(sql);
  const settled = applySettleMatch(state, room.stake_tier as StakeTier, slot, room.id);
  if (!settled.ok) return { state, payouts: null, pot: 0, house: 0, sig: null };
  // Stable lock order also prevents concurrent matches from losing wallet credits.
  await lockWallets(sql, [PROTOCOL_USER, ...state.players.filter((p) => !p.isBot).map((p) => p.id)]);
  for (const p of settled.payouts.filter((x) => !x.isBot)) {
    const w = await readWallet(sql, p.userId);
    if (!w) continue;
    const before = Number(w.gc_balance);
    const after = before + p.gc;
    const wins = Number(w.wins) + (p.rank === 1 ? 1 : 0);
    const games = Number(w.total_games) + 1;
    const rep = Number(w.reputation_score) + reputationDelta(p.rank, p.rank === 1);
    const tier = bankerTier(after);
    await recordGc(sql, p.userId, before, after, {
      source: "match_payout",
      description: `Match payout · room ${room.id}`,
      idempotencyKey: `match:${matchId}:payout:${p.userId}`,
      roomId: room.id,
      matchId,
      metadata: { ix: "SettleMatch", rank: p.rank, payout: p.gc },
    });
    await sql.query(
      `update wallets set lifetime_gc = lifetime_gc + $2, total_games = $3, wins = $4, reputation_score = $5, banker_tier = $6
       where user_id = $1`,
      [p.userId, p.gc, games, wins, rep, tier],
    );
  }
  if (settled.house > 0) {
    const tre = await readWallet(sql, PROTOCOL_USER);
    const before = Number(tre?.gc_balance ?? 0);
    await recordGc(sql, PROTOCOL_USER, before, before + settled.house, {
      source: "house_fee",
      description: `House cut · room ${room.id}`,
      idempotencyKey: `match:${matchId}:house`,
      roomId: room.id,
      matchId,
      metadata: { ix: "SettleMatch", house: settled.house },
    });
  }
  await insertChain(sql, settled.chain, room.creator_id, room.id);
  await sql.query(
    `update matches set state = $2::jsonb, status = 'settled', payouts = $3::jsonb, pot = $4, house_cut = $5, winner_id = $6, ended_at = now(), cluster_sig = $7, seq = $8 where id = $1`,
    [
      matchId,
      JSON.stringify(state),
      JSON.stringify(settled.payouts),
      settled.pot,
      settled.house,
      state.winnerId,
      settled.chain.signature,
      state.seq,
    ],
  );
  await sql.query("update rooms set status = 'settled', vault_gc = 0 where id = $1", [room.id]);
  const seats = await loadSeats(sql, room.id);
  for (const s of seats.filter((x) => !x.is_bot)) await settleSeatAdvance(sql, room, s);
  return { state, payouts: settled.payouts, pot: settled.pot, house: settled.house, sig: settled.chain.signature };
}

type MatchActionResult = {
  ok: true;
  state: GameState;
  actionRevision: number;
  currencyMode: MatchView["currencyMode"];
  gameWallet: MatchView["gameWallet"];
  payouts: MatchView["payouts"];
  pot: number;
  house: number;
  sig: string | null;
  clearingReceipt?: MatchView["clearingReceipt"];
  hasExchangeJailCard?: boolean;
};

async function userHoldsExchangeJailCard(sql: Sql, userId: string): Promise<boolean> {
  const [reg] = await sql.query<{ has_table: boolean }>(
    "select to_regclass('jail_card_circulation') is not null as has_table",
  );
  if (!reg?.has_table) return false;
  const rows = await sql.query<{ card_id: string }>(
    "select card_id from jail_card_circulation where owner_user_id = $1 and status = 'held' limit 1",
    [userId],
  );
  return rows.length > 0;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

type MatchActionError =
  | { ok: false; error: string }
  | {
      ok: false;
      code: "TRADE_VALUE_IMBALANCE";
      error: string;
      offerValue: number;
      requestValue: number;
      deviationPercent: number;
    };

async function mutateMatch(
  sql: Sql,
  userId: string,
  data: { roomId: string; actionId: string; expectedRevision: number; action?: Action },
): Promise<MatchActionResult | MatchActionError> {
  // Lock before inspecting state, receipts or settlement. All writes below commit together.
  const match = await loadLiveMatch(sql, data.roomId, true);
  if (!match) return { ok: false, error: "No live match" };
  const seats = await loadSeats(sql, data.roomId);
  if (!seats.some((s) => s.user_id === userId && !s.is_bot)) return { ok: false, error: "Not seated" };
  const { createHash, randomInt } = await import("node:crypto");
  const hash = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest("hex");
  const requestHash = hash({ ...data, operation: data.action ? "play" : "tick", actorId: userId });
  const [receipt] = await sql.query<{ request_hash: string; actor_id: string; response: unknown }>(
    "select * from match_action_receipts where match_id = $1 and action_id = $2", [match.id, data.actionId],
  );
  const revision = Number(match.action_revision);
  const decision = replayDecision(revision, data.expectedRevision, requestHash, receipt, userId);
  if (decision === "retry") return asJson<MatchActionResult>(receipt.response)!;
  if (decision === "conflict") return { ok: false, error: "Action ID already used for a different request" };
  if (decision === "stale") return { ok: false, error: "Stale match revision; refresh before acting" };
  if (match.status === "settled") return { ok: false, error: "No live match" };
  const [recent] = await sql.query<{ count: number }>(
    "select count(*)::integer as count from match_events where match_id = $1 and requested_by = $2 and occurred_at > now() - interval '10 seconds'",
    [match.id, userId],
  );
  if ((recent?.count ?? 0) >= 30) return { ok: false, error: "Too many actions; wait briefly before retrying" };
  const room = await getRoomRow(sql, data.roomId);
  if (!room) return { ok: false, error: "Room not found" };
  const priorState = asState(match.state);
  // Browser state is never an input. A fresh hidden seed also protects shuffle RNG.
  const serverState = { ...priorState, rng: randomInt(1, 0x100000000) };
  const job = data.action ? { action: data.action, actorId: userId } : botAction(serverState);
  if (!job && priorState.phase !== "game_over") return { ok: false, error: "No automated action is due" };
  const now = Date.now();
  const wager = await (await import("@/lib/economy/wagers.server.ts")).wagerTerms(sql, room.id);
  let nextState = priorState;
  if (job) {
    if (job.action.type === "use_exchange_jail_card") {
      if (!wager) {
        return {
          ok: false,
          error: "Exchange Get Out of Jail Free cards can only be used in funded clearing rooms",
        };
      }
      const { releasePlayerWithExchangeJailCard } = await import("./clearing-settlement.server.ts");
      const released = releasePlayerWithExchangeJailCard(serverState, job.actorId, now);
      if (!released.ok) return { ok: false, error: released.error };
      const { burnJailCardInMatch, JailCardError } = await import("@/lib/economy/jail-card.server.ts");
      try {
        await burnJailCardInMatch(sql, job.actorId, match.id, now);
      } catch (err) {
        if (err instanceof JailCardError) return { ok: false, error: err.message };
        throw err;
      }
      nextState = released.state;
    } else {
      if (wager) {
        const { enforceClearingTradeFairness } = await import("./clearing-settlement.server.ts");
        const guard = await enforceClearingTradeFairness(sql, room.id, serverState, job.action);
        if (!guard.ok) return guard;
      }
      const r = reduce(serverState, job.action, {
        actorId: job.actorId,
        now,
        // The reducer's override hook is populated exclusively by server CSPRNG.
        diceOverride: [randomInt(1, 7), randomInt(1, 7)],
      });
      if (!r.ok) return { ok: false, error: r.error ?? "Rejected" };
      nextState = r.state;
    }
  }
  const nextRevision = revision + 1;
  if (wager) {
    await (await import("@/lib/economy/game-currency.server.ts")).recordGameCurrency(sql, {
      matchId: match.id, revision: nextRevision, operationId: data.actionId,
      actorId: job?.actorId ?? userId, action: job?.action ?? { type: "tick_idle" },
      before: priorState, after: nextState, now,
    });
  }
  await sql.query("update matches set state = $2::jsonb, seq = $3, action_revision = $4 where id = $1", [match.id, JSON.stringify(nextState), nextState.seq, nextRevision]);
  const settled = await settleIfNeeded(sql, room, match.id, nextState);
  const response: MatchActionResult = {
    ok: true, state: await hydrateStateUsernames(sql, publicMatchState(settled.state)), actionRevision: nextRevision, currencyMode: wager ? "spl_wager" : "practice_gc",
    gameWallet: wager ? await (await import("@/lib/economy/game-currency.server.ts")).readGameWallet(sql, match.id, userId, settled.state, nextRevision) : null,
    payouts: settled.payouts, pot: settled.pot, house: settled.house, sig: settled.sig,
    clearingReceipt:
      wager && settled.state.phase === "game_over"
        ? await (await import("@/lib/economy/wagers.server.ts")).matchClearingReceipt(sql, match.id, room.id, userId, settled.state)
        : null,
    hasExchangeJailCard: wager ? await userHoldsExchangeJailCard(sql, userId) : false,
  };
  const [previous] = await sql.query<{ event_hash: string }>("select event_hash from match_events where match_id = $1 order by action_revision desc limit 1", [match.id]);
  const event = {
    matchId: match.id, actionRevision: nextRevision, actionId: data.actionId,
    actorId: job?.actorId ?? userId, requestedBy: userId, occurredAt: new Date(now).toISOString(),
    action: job?.action ?? { type: "tick_idle" }, priorStateHash: hash(priorState),
    postStateHash: hash(settled.state), previousEventHash: previous?.event_hash ?? "0".repeat(64),
  };
  await sql.query(
    `insert into match_events (match_id, action_revision, action_id, actor_id, requested_by, occurred_at, action, prior_state_hash, post_state_hash, previous_event_hash, event_hash)
     values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11)`,
    [match.id, nextRevision, data.actionId, event.actorId, userId, event.occurredAt, JSON.stringify(event.action), event.priorStateHash, event.postStateHash, event.previousEventHash, hash(event)],
  );
  await sql.query(
    `insert into match_action_receipts (match_id, action_id, actor_id, request_hash, action_revision, response) values ($1,$2,$3,$4,$5,$6::jsonb)`,
    [match.id, data.actionId, userId, requestHash, nextRevision, JSON.stringify(response)],
  );
  return response;
}

export const playAction = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((d: z.input<typeof playActionSchema>) => playActionSchema.parse(d))
  .handler(async ({ context, data }) => {
    if (context.userId !== "dev-user") {
      const { limitPlayerRequest } = await import("@/lib/player/accounts.server");
      await limitPlayerRequest(await db(), context.userId, `match-action:${data.roomId}`, 60, 10);
    }
    const { withSqlTransaction } = await import("@/lib/db");
    return withSqlTransaction((sql) => mutateMatch(sql, context.userId, data));
  });

export const tickBots = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((d: z.input<typeof matchRequestSchema>) => matchRequestSchema.parse(d))
  .handler(async ({ context, data }) => {
    if (context.userId !== "dev-user") {
      const { limitPlayerRequest } = await import("@/lib/player/accounts.server");
      await limitPlayerRequest(await db(), context.userId, `match-action:${data.roomId}`, 60, 10);
    }
    const { withSqlTransaction } = await import("@/lib/db");
    return withSqlTransaction((sql) => mutateMatch(sql, context.userId, data));
  });

export const getMatch = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((d: { roomId: string }) => z.strictObject({ roomId: roomCodeInputZ }).parse(d))
  .handler(async ({ context, data }) => {
    const sql = await db();
    const room = await getRoomRow(sql, data.roomId);
    if (!room) return { ok: false as const, error: "Room not found" };
    const match = await loadLiveMatch(sql, room.id);
    if (!match) return { ok: false as const, error: "Match has not started" };
    const roomView = await toRoomView(sql, room, context.userId);
    if (!roomView.youSeated) return { ok: false as const, error: "Not seated" };
    const matchState = await hydrateStateUsernames(sql, publicMatchState(asState(match.state)));
    const view: MatchView = {
      id: match.id,
      actionRevision: Number(match.action_revision),
      currencyMode: roomView.wager ? "spl_wager" : "practice_gc",
      gameWallet: roomView.wager ? await (await import("@/lib/economy/game-currency.server.ts")).readGameWallet(sql, match.id, context.userId, asState(match.state), Number(match.action_revision)) : null,
      room: roomView,
      state: matchState,
      status: match.status,
      payouts: asJson(match.payouts),
      pot: Number(match.pot),
      house: Number(match.house_cut),
      sig: match.cluster_sig,
      clearingReceipt:
        roomView.wager && matchState.phase === "game_over"
          ? await (await import("@/lib/economy/wagers.server.ts")).matchClearingReceipt(sql, match.id, room.id, context.userId, asState(match.state))
          : null,
      hasExchangeJailCard: roomView.wager ? await userHoldsExchangeJailCard(sql, context.userId) : false,
    };
    return { ok: true as const, match: view };
  });

export const listMyMatchHistory = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<MatchHistoryEntry[]> => {
    const sql = await db();
    return loadPlayerMatchHistory(sql, context.userId, 30);
  });
