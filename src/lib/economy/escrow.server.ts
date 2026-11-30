import type { Sql } from "../db.ts";
import type { SolanaNetwork } from "../solana/network.ts";
import { displayUsd, positive } from "./wager-values.ts";
import {
  clearingFeeBpsForMode,
  wagerTerms,
  type ClearingMode,
  type VerifiedWagerDeposit,
  type WagerTerms,
} from "./wagers.server.ts";

type Database = Pick<Sql, "query">;

export const CLEARING_MODES = {
  PUBLIC_CLEARING: "public_clearing",
  FRIEND_CLEARING: "friend_clearing",
} as const satisfies Record<string, ClearingMode>;

export interface EscrowSeatInput {
  user_id: string;
  is_bot: boolean;
  name?: string;
  extra_mm?: number;
  advance_principal?: number;
  advance_fee?: number;
}

export interface EscrowRoomInput {
  entry_gc?: number;
  vault_gc?: number;
}

export interface EscrowPotAccounting {
  clearingMode: ClearingMode;
  clearingFeeBps: 500 | 900;
  seatCount: number;
  entryStake: string;
  totalStaked: string;
  clearingFee: string;
  maxPayout: string;
  houseSubsidy: "0";
  bonusMinted: "0";
}

export interface PreparedMatchEscrow {
  roomId: string;
  terms: WagerTerms;
  accounting: EscrowPotAccounting;
  participants: Array<{
    userId: string;
    depositId: string;
    entryStake: string;
    balanceBefore: string;
  }>;
}

export interface EscrowPotRecord extends EscrowPotAccounting {
  matchId: string;
  roomId: string;
  status: "locked" | "settled" | "refunded" | "voided";
  lockedAt: number;
  updatedAt: number;
}

function parseJson<T>(value: unknown): T {
  return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

function assertValidTimestamp(now: number): void {
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new Error("Invalid escrow timestamp");
  }
}

/**
 * Pure zero-sum accounting calculation for clearing pots.
 * Max payout is strictly `Total Staked - Clearing Fee`, with 0 house subsidy and 0 bonus minting.
 */
export function computeEscrowPotAccounting(
  clearingMode: ClearingMode,
  entryStakeRaw: string,
  seatCount: number,
): EscrowPotAccounting {
  if (!Number.isSafeInteger(seatCount) || seatCount < 2) {
    throw new Error("At least 2 human seats are required to form a clearing pot");
  }
  const entryStake = positive(entryStakeRaw);
  const clearingFeeBps = clearingFeeBpsForMode(clearingMode);
  const totalStaked = entryStake * BigInt(seatCount);
  // Ceiling-safe fee computation guarantees maxPayout never exceeds Total Staked - exact fee.
  const clearingFee = (totalStaked * BigInt(clearingFeeBps) + 9_999n) / 10_000n;
  const maxPayout = totalStaked - clearingFee;
  return {
    clearingMode,
    clearingFeeBps,
    seatCount,
    entryStake: entryStake.toString(),
    totalStaked: totalStaked.toString(),
    clearingFee: clearingFee.toString(),
    maxPayout: maxPayout.toString(),
    houseSubsidy: "0",
    bonusMinted: "0",
  };
}

/**
 * Enforces strict zero-sum clearing payouts: total payout cannot exceed
 * `Total Staked - Clearing Fee`, and no house subsidies, streak multipliers, or bonus minting are allowed.
 */
export function assertZeroSumPayout(
  pot: Pick<EscrowPotAccounting, "clearingMode" | "totalStaked" | "clearingFee" | "maxPayout">,
  requestedPayoutTotal: string | bigint,
  extras?: { houseSubsidy?: string | bigint; streakMultiplier?: number; bonusMinted?: string | bigint },
): void {
  const payout = typeof requestedPayoutTotal === "bigint" ? requestedPayoutTotal : BigInt(requestedPayoutTotal);
  const maxPayout = BigInt(pot.maxPayout);
  const totalStaked = BigInt(pot.totalStaked);
  const clearingFee = BigInt(pot.clearingFee);
  if (totalStaked - clearingFee !== maxPayout) {
    throw new Error("Escrow pot invariant violation: maxPayout must equal totalStaked - clearingFee");
  }
  if (payout < 0n || payout > maxPayout) {
    throw new Error(
      `Zero-sum violation in ${pot.clearingMode}: payout (${payout}) exceeds Total Staked - Clearing Fee (${maxPayout})`,
    );
  }
  const houseSubsidy = extras?.houseSubsidy === undefined ? 0n : BigInt(extras.houseSubsidy);
  const bonusMinted = extras?.bonusMinted === undefined ? 0n : BigInt(extras.bonusMinted);
  if (houseSubsidy !== 0n) {
    throw new Error("House subsidies are forbidden in clearing rooms");
  }
  if (extras?.streakMultiplier !== undefined && extras.streakMultiplier !== 1) {
    throw new Error("Streak multipliers are forbidden in clearing rooms");
  }
  if (bonusMinted !== 0n) {
    throw new Error("Bonus chip minting is forbidden in clearing rooms");
  }
}

function compareUserIdsC(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export class EscrowService {
  /** Credits `deposited_raw_chips` idempotently when an on-chain escrow deposit finalizes. */
  async creditVerifiedDeposit(
    sql: Database,
    input: { userId: string; roomId: string; depositId: string; rawChips: string; now: number },
  ): Promise<boolean> {
    assertValidTimestamp(input.now);
    const amount = positive(input.rawChips);
    const idempotencyKey = `deposit:${input.depositId}`;
    const existing = await sql.query<{ id: string }>(
      "SELECT id::text FROM clearing_chip_ledger WHERE idempotency_key=$1",
      [idempotencyKey],
    );
    if (existing.length) return false;

    await sql.query(
      `INSERT INTO clearing_chip_accounts(user_id, deposited_raw_chips, locked_escrow_chips, updated_at)
       VALUES ($1, 0, 0, $2) ON CONFLICT (user_id) DO NOTHING`,
      [input.userId, input.now],
    );
    const [account] = await sql.query<{ deposited_raw_chips: string }>(
      "SELECT deposited_raw_chips::text FROM clearing_chip_accounts WHERE user_id=$1 FOR UPDATE",
      [input.userId],
    );
    const before = BigInt(account?.deposited_raw_chips ?? "0");
    const after = before + amount;
    await sql.query(
      "UPDATE clearing_chip_accounts SET deposited_raw_chips=$2, updated_at=$3 WHERE user_id=$1",
      [input.userId, after.toString(), input.now],
    );
    await sql.query(
      `INSERT INTO clearing_chip_ledger(user_id, kind, amount, balance_before, balance_after, room_id, deposit_id, idempotency_key, created_at)
       VALUES ($1, 'deposit_credit', $2, $3, $4, $5, $6, $7, $8)`,
      [
        input.userId,
        amount.toString(),
        before.toString(),
        after.toString(),
        input.roomId,
        input.depositId,
        idempotencyKey,
        input.now,
      ],
    );
    return true;
  }

  /** Releases un-locked `deposited_raw_chips` credits when an open wager room is cancelled/refunded. */
  async releaseRefundedRoomDeposits(sql: Database, roomId: string, now: number): Promise<number> {
    assertValidTimestamp(now);
    const refundable = await sql.query<{ deposit_id: string; user_id: string; usd_micros: string }>(
      `SELECT d.id::text AS deposit_id, d.user_id, d.usd_micros::text
       FROM wager_deposits d
       JOIN clearing_chip_ledger credit ON credit.idempotency_key = ('deposit:' || d.id::text)
       LEFT JOIN escrow_pot_entries locked ON locked.deposit_id = d.id
       LEFT JOIN clearing_chip_ledger released ON released.idempotency_key = ('refund:' || d.id::text)
       WHERE d.room_id = $1 AND locked.deposit_id IS NULL AND released.id IS NULL
       ORDER BY d.user_id COLLATE "C", d.id`,
      [roomId],
    );
    let count = 0;
    for (const row of refundable) {
      const [account] = await sql.query<{ deposited_raw_chips: string }>(
        "SELECT deposited_raw_chips::text FROM clearing_chip_accounts WHERE user_id=$1 FOR UPDATE",
        [row.user_id],
      );
      if (!account) continue;
      const before = BigInt(account.deposited_raw_chips);
      const amount = BigInt(row.usd_micros);
      if (before < amount) {
        throw new Error("Clearing chip account balance underflow during room refund release");
      }
      const after = before - amount;
      await sql.query(
        "UPDATE clearing_chip_accounts SET deposited_raw_chips=$2, updated_at=$3 WHERE user_id=$1",
        [row.user_id, after.toString(), now],
      );
      await sql.query(
        `INSERT INTO clearing_chip_ledger(user_id, kind, amount, balance_before, balance_after, room_id, deposit_id, idempotency_key, created_at)
         VALUES ($1, 'escrow_refund', $2, $3, $4, $5, $6, $7, $8)`,
        [
          row.user_id,
          amount.toString(),
          before.toString(),
          after.toString(),
          roomId,
          row.deposit_id,
          `refund:${row.deposit_id}`,
          now,
        ],
      );
      count += 1;
    }
    return count;
  }

  async readClearingBalance(
    sql: Database,
    userId: string,
  ): Promise<{ depositedRawChips: string; lockedEscrowChips: string }> {
    const [row] = await sql.query<{ deposited_raw_chips: string; locked_escrow_chips: string }>(
      "SELECT deposited_raw_chips::text, locked_escrow_chips::text FROM clearing_chip_accounts WHERE user_id=$1",
      [userId],
    );
    return {
      depositedRawChips: row?.deposited_raw_chips ?? "0",
      lockedEscrowChips: row?.locked_escrow_chips ?? "0",
    };
  }

  /**
   * Validates room clearing rules, blocks free/bonus chips and bots, checks finalized
   * deposits, locks `clearing_chip_accounts` in deterministic order, and verifies every
   * human seat has sufficient `deposited_raw_chips` before mutating balances or creating a match.
   */
  async prepareMatchEscrow(
    sql: Database,
    input: { roomId: string; room?: EscrowRoomInput; seats: EscrowSeatInput[] },
  ): Promise<{ ok: true; prepared: PreparedMatchEscrow } | { ok: false; error: string }> {
    const terms = await wagerTerms(sql, input.roomId);
    if (!terms) {
      return { ok: false, error: "Room is not configured for clearing escrow" };
    }
    const { seats } = input;
    if (seats.length < 2) {
      return { ok: false, error: "Need at least 2 human players to start a clearing match" };
    }
    if (new Set(seats.map((s) => s.user_id)).size !== seats.length) {
      return { ok: false, error: "Duplicate player seats are not permitted in clearing rooms" };
    }
    if (seats.some((s) => s.is_bot)) {
      return {
        ok: false,
        error: "Bots are quarantined to free practice rooms and cannot enter clearing escrow",
      };
    }
    if (
      Number(input.room?.entry_gc ?? 0) !== 0
      || Number(input.room?.vault_gc ?? 0) !== 0
      || seats.some(
        (s) =>
          Number(s.extra_mm ?? 0) !== 0
          || Number(s.advance_principal ?? 0) !== 0
          || Number(s.advance_fee ?? 0) !== 0,
      )
    ) {
      return {
        ok: false,
        error: "Free and bonus chips cannot enter clearing rooms; only deposited raw chips are accepted",
      };
    }

    const existingPot = await sql.query("SELECT 1 FROM escrow_pots WHERE room_id=$1", [input.roomId]);
    const refundIntents = await sql.query("SELECT 1 FROM wager_refund_intents WHERE room_id=$1 LIMIT 1", [input.roomId]);
    if (existingPot.length || refundIntents.length) {
      return { ok: false, error: "Clearing escrow is already locked or refunded for this room" };
    }

    const entryStake = positive(terms.entry_usd_micros);
    const deposits = await sql.query<{
      id: string;
      user_id: string;
      network: SolanaNetwork;
      usd_micros: string;
      signature: string;
      slot: number | string;
      receipt: unknown;
    }>(
      "SELECT id::text, user_id, network, usd_micros::text, signature, slot, receipt FROM wager_deposits WHERE room_id=$1",
      [input.roomId],
    );

    const depositByUser = new Map<string, string>();
    for (const seat of seats) {
      const match = deposits.find((r) => {
        if (r.user_id !== seat.user_id || r.network !== terms.network || r.usd_micros !== terms.entry_usd_micros) {
          return false;
        }
        if (Number(r.slot) <= 0 || typeof r.signature !== "string" || r.signature.trim().length === 0) {
          return false;
        }
        const rec = parseJson<Partial<VerifiedWagerDeposit> | null>(r.receipt);
        return Boolean(
          rec
          && rec.finalized === true
          && rec.custody === "retained-in-escrow"
          && rec.roomId === input.roomId
          && rec.userId === seat.user_id
          && rec.escrowProgram === terms.escrow_program
          && rec.signature === r.signature,
        );
      });
      if (!match) {
        const label = seat.name?.trim() || seat.user_id;
        return {
          ok: false,
          error: `Player ${label} has not funded the required ${displayUsd(terms.entry_usd_micros)} clearing deposit`,
        };
      }
      depositByUser.set(seat.user_id, match.id);
    }

    const depositIds = [...depositByUser.values()];
    const lockedDeposits = await sql.query(
      "SELECT 1 FROM escrow_pot_entries WHERE deposit_id = ANY($1::uuid[]) LIMIT 1",
      [depositIds],
    );
    if (lockedDeposits.length) {
      return { ok: false, error: "One or more escrow deposits are already locked in another match pot" };
    }

    const sortedSeats = [...seats].sort((a, b) => compareUserIdsC(a.user_id, b.user_id));
    const userIds = sortedSeats.map((s) => s.user_id);
    const lockedAccounts = await sql.query<{ user_id: string; deposited_raw_chips: string }>(
      `SELECT user_id, deposited_raw_chips::text
       FROM clearing_chip_accounts
       WHERE user_id = ANY($1::text[])
       ORDER BY user_id COLLATE "C"
       FOR UPDATE`,
      [userIds],
    );
    const balanceByUser = new Map(lockedAccounts.map((a) => [a.user_id, a.deposited_raw_chips]));

    const participants: PreparedMatchEscrow["participants"] = [];
    for (const seat of sortedSeats) {
      const rawBalanceStr = balanceByUser.get(seat.user_id) ?? "0";
      const rawBalance = BigInt(rawBalanceStr);
      if (rawBalance < entryStake) {
        const label = seat.name?.trim() || seat.user_id;
        return {
          ok: false,
          error: `Insufficient deposited raw chips for ${label} (${displayUsd(rawBalanceStr)} available, ${displayUsd(terms.entry_usd_micros)} required); free or bonus chips cannot fund clearing rooms`,
        };
      }
      participants.push({
        userId: seat.user_id,
        depositId: depositByUser.get(seat.user_id)!,
        entryStake: terms.entry_usd_micros,
        balanceBefore: rawBalanceStr,
      });
    }

    const accounting = computeEscrowPotAccounting(terms.clearing_mode, terms.entry_usd_micros, seats.length);
    return {
      ok: true,
      prepared: {
        roomId: input.roomId,
        terms,
        accounting,
        participants,
      },
    };
  }

  /**
   * Atomically deducts `entry_stake` from every participant's `deposited_raw_chips`
   * and locks the combined `total_staked` inside `escrow_pots`.
   * Must be called inside the same SQL transaction as match creation (`matches` row already inserted).
   */
  async lockPreparedEscrow(
    sql: Database,
    prepared: PreparedMatchEscrow,
    matchId: string,
    now: number,
  ): Promise<EscrowPotRecord> {
    assertValidTimestamp(now);
    const existing = await sql.query(
      "SELECT 1 FROM escrow_pots WHERE match_id=$1 OR room_id=$2 LIMIT 1",
      [matchId, prepared.roomId],
    );
    if (existing.length) {
      throw new Error("Clearing escrow pot is already locked for this room or match");
    }

    const { accounting } = prepared;
    await sql.query(
      `INSERT INTO escrow_pots(
         match_id, room_id, clearing_mode, clearing_fee_bps, seat_count,
         entry_stake, total_staked, clearing_fee, max_payout, house_subsidy, bonus_minted,
         status, locked_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,0,'locked',$10,$10)`,
      [
        matchId,
        prepared.roomId,
        accounting.clearingMode,
        accounting.clearingFeeBps,
        accounting.seatCount,
        accounting.entryStake,
        accounting.totalStaked,
        accounting.clearingFee,
        accounting.maxPayout,
        now,
      ],
    );

    for (const p of prepared.participants) {
      const updated = await sql.query<{ balance_after: string }>(
        `UPDATE clearing_chip_accounts
         SET deposited_raw_chips = deposited_raw_chips - $2,
             locked_escrow_chips = locked_escrow_chips + $2,
             updated_at = $3
         WHERE user_id = $1 AND deposited_raw_chips >= $2
         RETURNING deposited_raw_chips::text AS balance_after`,
        [p.userId, p.entryStake, now],
      );
      if (!updated.length) {
        throw new Error(`Insufficient deposited raw chips while locking escrow for ${p.userId}`);
      }
      const balanceAfter = updated[0]!.balance_after;
      await sql.query(
        `INSERT INTO clearing_chip_ledger(
           user_id, kind, amount, balance_before, balance_after,
           room_id, match_id, deposit_id, idempotency_key, created_at
         ) VALUES ($1,'escrow_lock',$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          p.userId,
          p.entryStake,
          p.balanceBefore,
          balanceAfter,
          prepared.roomId,
          matchId,
          p.depositId,
          `escrow:lock:${matchId}:${p.userId}`,
          now,
        ],
      );
      await sql.query(
        `INSERT INTO escrow_pot_entries(match_id, room_id, user_id, deposit_id, staked_raw_chips, locked_at)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [matchId, prepared.roomId, p.userId, p.depositId, p.entryStake, now],
      );
    }

    return {
      matchId,
      roomId: prepared.roomId,
      ...accounting,
      status: "locked",
      lockedAt: now,
      updatedAt: now,
    };
  }

  /** Convenience atomic entrypoint combining `prepareMatchEscrow` and `lockPreparedEscrow`. */
  async lockMatchEscrow(
    sql: Database,
    input: { matchId: string; roomId: string; room?: EscrowRoomInput; seats: EscrowSeatInput[]; now: number },
  ): Promise<{ ok: true; pot: EscrowPotRecord } | { ok: false; error: string }> {
    assertValidTimestamp(input.now);
    const prep = await this.prepareMatchEscrow(sql, {
      roomId: input.roomId,
      room: input.room,
      seats: input.seats,
    });
    if (!prep.ok) return prep;
    const pot = await this.lockPreparedEscrow(sql, prep.prepared, input.matchId, input.now);
    return { ok: true, pot };
  }

  async readEscrowPot(sql: Database, matchId: string): Promise<EscrowPotRecord | null> {
    const [row] = await sql.query<{
      match_id: string;
      room_id: string;
      clearing_mode: ClearingMode;
      clearing_fee_bps: number;
      seat_count: number;
      entry_stake: string;
      total_staked: string;
      clearing_fee: string;
      max_payout: string;
      house_subsidy: string;
      bonus_minted: string;
      status: EscrowPotRecord["status"];
      locked_at: number | string;
      updated_at: number | string;
    }>(
      `SELECT match_id, room_id, clearing_mode, clearing_fee_bps, seat_count,
              entry_stake::text, total_staked::text, clearing_fee::text, max_payout::text,
              house_subsidy::text, bonus_minted::text, status, locked_at, updated_at
       FROM escrow_pots WHERE match_id=$1`,
      [matchId],
    );
    if (!row) return null;
    return {
      matchId: row.match_id,
      roomId: row.room_id,
      clearingMode: row.clearing_mode,
      clearingFeeBps: Number(row.clearing_fee_bps) as 500 | 900,
      seatCount: Number(row.seat_count),
      entryStake: row.entry_stake,
      totalStaked: row.total_staked,
      clearingFee: row.clearing_fee,
      maxPayout: row.max_payout,
      houseSubsidy: row.house_subsidy as "0",
      bonusMinted: row.bonus_minted as "0",
      status: row.status,
      lockedAt: Number(row.locked_at),
      updatedAt: Number(row.updated_at),
    };
  }
}

export const escrowService = new EscrowService();
