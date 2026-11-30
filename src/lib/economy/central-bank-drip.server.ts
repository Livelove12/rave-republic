import type { Sql } from "../db.ts";
import { activeBoardProgress, assetValue } from "../game/rules.ts";
import { STARTING_CASH, type GameState } from "../game/types.ts";
import { ECONOMY_POLICY } from "./policy.ts";
import { integer, positive } from "./wager-values.ts";

type Database = Pick<Sql, "query">;

export const DEFAULT_MAX_MATCH_TOPUP_BPS = 5_000;

export interface BankNettingTerms {
  startingUnits?: number;
  entryAtomsPerSeat: string | bigint;
  maxMatchTopupBps?: number;
  availableReserveAtoms?: string | bigint;
}

export interface SurvivorNettingPayout {
  userId: string;
  boardUnits: string;
  payoutAtoms: string;
}

export interface BankNettingResult {
  activeBoardQualified: boolean;
  stallingFallbackApplied: boolean;
  solvencyCapHit: boolean;
  startingUnits: number;
  entryAtomsPerSeat: string;
  escrowedPotAtoms: string;
  totalBoardUnits: string;
  finalBoardValueAtoms: string;
  netDeltaAtoms: string;
  rawTopupAtoms: string;
  cappedTopupAtoms: string;
  bankSurplusAtoms: string;
  totalDistributableAtoms: string;
  roundingRemainderAtoms: string;
  maxMatchTopupBps: number;
  payouts: SurvivorNettingPayout[];
}

export interface CentralBankDripRow {
  id: string;
  matchId: string | null;
  epochId: number;
  entryType: "match_topup" | "match_surplus_inflow" | "creator_fee_replenish" | "overdraft_liquidation";
  amountAtoms: string;
  status: "queued" | "settled" | "failed";
  idempotencyKey: string;
  createdAt: number;
}

function toAtoms(value: string | bigint): bigint {
  return typeof value === "bigint" ? (value >= 0n ? value : (() => { throw new Error("Non-negative integer required"); })()) : integer(value);
}

function minBigInt(first: bigint, ...rest: bigint[]): bigint {
  let out = first;
  for (const v of rest) {
    if (v < out) out = v;
  }
  return out;
}

/**
 * Deterministic 70% Bank / 10% Mayor / 10% Community / 10% House split for
 * realized Central Bank match surpluses flowing into 5-hour economy epochs.
 */
export function allocateBankSurplusRevenue(surplusAtoms: bigint): {
  bank: bigint;
  mayor: bigint;
  community: bigint;
  house: bigint;
  remainder: bigint;
} {
  if (surplusAtoms < 0n) throw new Error("Non-negative surplus required");
  const bank = (surplusAtoms * 7_000n) / 10_000n;
  const mayor = (surplusAtoms * 1_000n) / 10_000n;
  const community = (surplusAtoms * 1_000n) / 10_000n;
  const house = (surplusAtoms * 1_000n) / 10_000n;
  const remainder = surplusAtoms - (bank + mayor + community + house);
  return { bank, mayor, community, house, remainder };
}

function time(now: number): void {
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new Error("Invalid central bank timestamp");
  }
}

/**
 * Active-Board Anti-Stalling Check:
 * Returns true only if >= 50% of purchasable board properties are owned at match end,
 * OR every surviving human player owns at least 1 property.
 * No-buy stalling disqualifies Pass GO inflation from draining the Central Bank vault.
 */
export function isActiveBoardQualified(state: GameState): boolean {
  return activeBoardProgress(state).qualified;
}

/**
 * Deterministic Two-Way Bank Netting at exact `match_currency_terms` room rate
 * (`starting_units = 1500 MM = entryAtomsPerSeat` deposited SPL atoms per seat).
 * Enforces anti-stalling fallback and the hard 50% per-match solvency cap.
 */
export function computeBankNetting(
  state: GameState,
  terms: BankNettingTerms,
  escrowedPotAtomsInput: string | bigint,
): BankNettingResult {
  const startingUnits = terms.startingUnits ?? STARTING_CASH;
  if (!Number.isSafeInteger(startingUnits) || startingUnits <= 0) {
    throw new Error("Positive starting_units required");
  }
  const maxMatchTopupBps = terms.maxMatchTopupBps ?? DEFAULT_MAX_MATCH_TOPUP_BPS;
  if (!Number.isInteger(maxMatchTopupBps) || maxMatchTopupBps < 0 || maxMatchTopupBps > 10_000) {
    throw new Error("Invalid max_match_topup_bps");
  }

  const entryAtomsPerSeat = positive(
    typeof terms.entryAtomsPerSeat === "bigint"
      ? terms.entryAtomsPerSeat.toString()
      : terms.entryAtomsPerSeat,
  );
  const escrowedPotAtoms = toAtoms(escrowedPotAtomsInput);
  const availableReserveAtoms =
    terms.availableReserveAtoms === undefined ? undefined : toAtoms(terms.availableReserveAtoms);

  const activeBoardQualified = isActiveBoardQualified(state);
  const survivors = state.players
    .filter((p) => !p.bankrupt && !p.forfeited)
    .sort((a, b) => a.id.localeCompare(b.id));

  let totalBoardUnits = 0n;
  const survivorUnits = survivors.map((player) => {
    const val = Math.max(0, assetValue(state, player));
    const units = BigInt(val);
    totalBoardUnits += units;
    return { userId: player.id, units };
  });

  const finalBoardValueAtoms = (totalBoardUnits * entryAtomsPerSeat) / BigInt(startingUnits);
  const netDeltaAtoms = finalBoardValueAtoms - escrowedPotAtoms;

  let rawTopupAtoms = 0n;
  let cappedTopupAtoms = 0n;
  let bankSurplusAtoms = 0n;
  let totalDistributableAtoms = escrowedPotAtoms;
  let solvencyCapHit = false;
  let stallingFallbackApplied = false;

  if (finalBoardValueAtoms > escrowedPotAtoms) {
    // Case A: Players beat the bank.
    rawTopupAtoms = finalBoardValueAtoms - escrowedPotAtoms;
    if (!activeBoardQualified) {
      // Stalling guard: Pass GO earned virtual MM only; zero Central Bank top-up.
      cappedTopupAtoms = 0n;
      totalDistributableAtoms = escrowedPotAtoms;
      stallingFallbackApplied = true;
    } else {
      const bpsCapAtoms = (escrowedPotAtoms * BigInt(maxMatchTopupBps)) / 10_000n;
      const cap =
        availableReserveAtoms !== undefined
          ? minBigInt(rawTopupAtoms, bpsCapAtoms, availableReserveAtoms)
          : minBigInt(rawTopupAtoms, bpsCapAtoms);
      cappedTopupAtoms = cap;
      solvencyCapHit = cappedTopupAtoms < rawTopupAtoms;
      totalDistributableAtoms = escrowedPotAtoms + cappedTopupAtoms;
    }
  } else if (finalBoardValueAtoms < escrowedPotAtoms) {
    // Case B: Bank beats the players (board wealth burned by taxes/fees/bankruptcy).
    bankSurplusAtoms = escrowedPotAtoms - finalBoardValueAtoms;
    totalDistributableAtoms = finalBoardValueAtoms;
  }

  let distributedSum = 0n;
  const payouts: SurvivorNettingPayout[] = survivorUnits.map(({ userId, units }) => {
    const payoutAtoms =
      totalBoardUnits > 0n && totalDistributableAtoms > 0n
        ? (totalDistributableAtoms * units) / totalBoardUnits
        : 0n;
    distributedSum += payoutAtoms;
    return {
      userId,
      boardUnits: units.toString(),
      payoutAtoms: payoutAtoms.toString(),
    };
  });
  const roundingRemainderAtoms = totalDistributableAtoms - distributedSum;

  return {
    activeBoardQualified,
    stallingFallbackApplied,
    solvencyCapHit,
    startingUnits,
    entryAtomsPerSeat: entryAtomsPerSeat.toString(),
    escrowedPotAtoms: escrowedPotAtoms.toString(),
    totalBoardUnits: totalBoardUnits.toString(),
    finalBoardValueAtoms: finalBoardValueAtoms.toString(),
    netDeltaAtoms: netDeltaAtoms.toString(),
    rawTopupAtoms: rawTopupAtoms.toString(),
    cappedTopupAtoms: cappedTopupAtoms.toString(),
    bankSurplusAtoms: bankSurplusAtoms.toString(),
    totalDistributableAtoms: totalDistributableAtoms.toString(),
    roundingRemainderAtoms: roundingRemainderAtoms.toString(),
    maxMatchTopupBps,
    payouts,
  };
}

export async function initializeCentralBankVault(
  sql: Database,
  input: { mint: string; initialReserveAtoms: string | bigint; maxMatchTopupBps?: number; now: number },
): Promise<void> {
  time(input.now);
  if (!input.mint.trim()) throw new Error("Mint required for central bank vault");
  const initialReserve = toAtoms(input.initialReserveAtoms).toString();
  const maxBps = input.maxMatchTopupBps ?? DEFAULT_MAX_MATCH_TOPUP_BPS;
  await sql.query(
    `INSERT INTO central_bank_vault(
       id, mint, initial_reserve_atoms, available_reserve_atoms,
       total_topups_atoms, total_surplus_absorbed_atoms, max_match_topup_bps, updated_at
     ) VALUES (1, $1, $2, $2, 0, 0, $3, $4)
     ON CONFLICT (id) DO NOTHING`,
    [input.mint, initialReserve, maxBps, input.now],
  );
}

/**
 * Records match PnL, adjusts the Central Bank singleton reserve under `FOR UPDATE`,
 * and appends a `'queued'` record to `central_bank_drip_ledger` inside the caller's transaction.
 * Never calls Solana RPC.
 */
export async function recordMatchBankNetting(
  sql: Database,
  input: {
    matchId: string;
    roomId: string;
    state: GameState;
    escrowedPotAtoms: string | bigint;
    entryAtomsPerSeat: string | bigint;
    roomMint?: string | null;
    startingUnits?: number;
    now: number;
  },
): Promise<{ recorded: boolean; netting: BankNettingResult | null }> {
  time(input.now);
  if (input.state.phase !== "game_over") {
    throw new Error("Completed match required before Central Bank netting");
  }

  const existing = await sql.query<{ match_id: string }>(
    "SELECT match_id FROM match_bank_settlement_pnl WHERE match_id=$1",
    [input.matchId],
  );
  if (existing.length > 0) {
    return { recorded: false, netting: null };
  }

  const [vault] = await sql.query<{
    mint: string;
    available_reserve_atoms: string;
    max_match_topup_bps: number;
  }>(
    "SELECT mint, available_reserve_atoms::text, max_match_topup_bps FROM central_bank_vault WHERE id=1 FOR UPDATE",
  );
  const vaultMatches = Boolean(vault && (!input.roomMint || input.roomMint === vault.mint));

  const netting = computeBankNetting(
    input.state,
    {
      startingUnits: input.startingUnits,
      entryAtomsPerSeat: input.entryAtomsPerSeat,
      maxMatchTopupBps: vault?.max_match_topup_bps ?? DEFAULT_MAX_MATCH_TOPUP_BPS,
      availableReserveAtoms: vaultMatches ? vault!.available_reserve_atoms : "0",
    },
    input.escrowedPotAtoms,
  );

  const epochId = Math.floor(input.now / ECONOMY_POLICY.rewardEpochMs) * ECONOMY_POLICY.rewardEpochMs;

  await sql.query(
    `INSERT INTO match_bank_settlement_pnl(
       match_id, room_id, epoch_id, escrowed_pot_atoms, final_board_value_atoms,
       net_delta_atoms, capped_topup_atoms, active_board_qualified, created_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      input.matchId,
      input.roomId,
      epochId,
      netting.escrowedPotAtoms,
      netting.finalBoardValueAtoms,
      netting.netDeltaAtoms,
      netting.cappedTopupAtoms,
      netting.activeBoardQualified,
      input.now,
    ],
  );

  if (BigInt(netting.cappedTopupAtoms) > 0n && vaultMatches) {
    await sql.query(
      `UPDATE central_bank_vault
       SET available_reserve_atoms = available_reserve_atoms - $1::numeric,
           total_topups_atoms = total_topups_atoms + $1::numeric,
           updated_at = $2
       WHERE id = 1`,
      [netting.cappedTopupAtoms, input.now],
    );
    await sql.query(
      `INSERT INTO central_bank_drip_ledger(
         match_id, epoch_id, entry_type, amount_atoms, status, idempotency_key, created_at
       ) VALUES ($1, $2, 'match_topup', $3, 'queued', $4, $5)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [input.matchId, epochId, netting.cappedTopupAtoms, `bank:match_topup:${input.matchId}`, input.now],
    );
    const [expReg] = await sql.query<{ has_exp: boolean; has_epochs: boolean }>(
      "SELECT to_regclass('economy_bank_expenses') IS NOT NULL AS has_exp, to_regclass('economy_epochs') IS NOT NULL AS has_epochs",
    );
    if (expReg?.has_exp && expReg?.has_epochs) {
      const closedEpoch = await sql.query<{ start_at: string }>(
        "SELECT start_at::text FROM economy_epochs WHERE end_at > $1 LIMIT 1",
        [input.now],
      );
      if (closedEpoch.length === 0) {
        await sql.query(
          "INSERT INTO economy_bank_expenses(id, amount, approved_at) VALUES ($1, $2::numeric, $3) ON CONFLICT (id) DO NOTHING",
          [`bank-topup:${input.matchId}`, netting.cappedTopupAtoms, input.now],
        );
      }
    }
  } else if (BigInt(netting.bankSurplusAtoms) > 0n) {
    if (vaultMatches) {
      await sql.query(
        `UPDATE central_bank_vault
         SET available_reserve_atoms = available_reserve_atoms + $1::numeric,
             total_surplus_absorbed_atoms = total_surplus_absorbed_atoms + $1::numeric,
             updated_at = $2
         WHERE id = 1`,
        [netting.bankSurplusAtoms, input.now],
      );
    }
    await sql.query(
      `INSERT INTO central_bank_drip_ledger(
         match_id, epoch_id, entry_type, amount_atoms, status, idempotency_key, created_at
       ) VALUES ($1, $2, 'match_surplus_inflow', $3, 'queued', $4, $5)
       ON CONFLICT (idempotency_key) DO NOTHING`,
      [input.matchId, epochId, netting.bankSurplusAtoms, `bank:match_surplus:${input.matchId}`, input.now],
    );
  }

  return { recorded: true, netting };
}

/**
 * Asynchronous outbox worker helper invoked from `src/lib/economy/jobs.server.ts`.
 * Calls `adapter.executeDrip` strictly OUTSIDE database transactions, committing terminal
 * status transitions in short row-locked transactions afterwards.
 */
export async function reconcileCentralBankDripOutbox(
  sql: Database,
  adapter: {
    transaction<T>(work: (tx: Database) => Promise<T>): Promise<T>;
    executeDrip?: (entry: CentralBankDripRow) => Promise<"settled" | "failed" | "pending">;
  },
  now: number,
): Promise<{ settled: number; failed: number; pending: number }> {
  time(now);
  const [reg] = await sql.query<{ exists: boolean }>(
    "SELECT to_regclass('central_bank_drip_ledger') IS NOT NULL AS exists",
  );
  if (!reg?.exists) return { settled: 0, failed: 0, pending: 0 };

  const queued = await sql.query<{
    id: string;
    match_id: string | null;
    epoch_id: string | number;
    entry_type: CentralBankDripRow["entryType"];
    amount_atoms: string;
    status: CentralBankDripRow["status"];
    idempotency_key: string;
    created_at: string | number;
  }>(
    `SELECT id::text, match_id, epoch_id, entry_type, amount_atoms::text, status, idempotency_key, created_at
     FROM central_bank_drip_ledger
     WHERE status='queued'
     ORDER BY created_at, id
     LIMIT 100`,
  );

  if (!queued.length) return { settled: 0, failed: 0, pending: 0 };
  if (!adapter.executeDrip) {
    return { settled: 0, failed: 0, pending: queued.length };
  }

  let settled = 0;
  let failed = 0;
  let pending = 0;

  for (const row of queued) {
    const entry: CentralBankDripRow = {
      id: row.id,
      matchId: row.match_id,
      epochId: Number(row.epoch_id),
      entryType: row.entry_type,
      amountAtoms: row.amount_atoms,
      status: row.status,
      idempotencyKey: row.idempotency_key,
      createdAt: Number(row.created_at),
    };

    let outcome: "settled" | "failed" | "pending";
    try {
      outcome = await adapter.executeDrip(entry);
    } catch {
      pending += 1;
      continue;
    }

    if (outcome === "pending") {
      pending += 1;
      continue;
    }

    const updated = await adapter.transaction(async (tx) => {
      const [locked] = await tx.query<{ status: string }>(
        "SELECT status FROM central_bank_drip_ledger WHERE id=$1 FOR UPDATE",
        [entry.id],
      );
      if (!locked || locked.status !== "queued") return false;

      await tx.query("UPDATE central_bank_drip_ledger SET status=$2 WHERE id=$1", [entry.id, outcome]);

      if (outcome === "failed") {
        const [vault] = await tx.query<{ id: number }>("SELECT id FROM central_bank_vault WHERE id=1 FOR UPDATE");
        if (vault) {
          if (entry.entryType === "match_topup") {
            await tx.query(
              `UPDATE central_bank_vault
               SET available_reserve_atoms = available_reserve_atoms + $1::numeric,
                   total_topups_atoms = GREATEST(0, total_topups_atoms - $1::numeric),
                   updated_at = $2
               WHERE id = 1`,
              [entry.amountAtoms, now],
            );
          } else if (entry.entryType === "match_surplus_inflow") {
            await tx.query(
              `UPDATE central_bank_vault
               SET available_reserve_atoms = GREATEST(0, available_reserve_atoms - $1::numeric),
                   total_surplus_absorbed_atoms = GREATEST(0, total_surplus_absorbed_atoms - $1::numeric),
                   updated_at = $2
               WHERE id = 1`,
              [entry.amountAtoms, now],
            );
          }
        }
      }
      return true;
    });

    if (updated) {
      if (outcome === "settled") settled += 1;
      else failed += 1;
    }
  }

  return { settled, failed, pending };
}
