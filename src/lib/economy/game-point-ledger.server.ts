/**
 * Internal game points (GC) — append-only ledger.
 *
 * This is practice credit only: it is not a token, a deposit, a withdrawal or
 * any external financial asset, and nothing in this module talks to a chain.
 *
 * `game_point_entries` is the source of truth. `game_point_balances` holds the
 * locked running balance and `wallets.gc_balance` is a projection kept in sync
 * by the same database statement, so existing reads stay correct without being
 * allowed to move points on their own.
 *
 * Server-only: callers must already know which account the authenticated player
 * owns. Never accept an account id, delta or "proof" from the browser.
 */
import type { Sql } from "../db.ts";

type Database = Pick<Sql, "query">;

export type GamePointKind = "credit" | "debit" | "adjustment";
export type GamePointClassification = "promotional" | "game_earned" | "match_settlement"
  | "administrative_adjustment" | "internal_transfer" | "game_spend" | "legacy_unknown";

export type GamePointLedgerErrorCode =
  | "invalid"
  | "duplicate"
  | "insufficient"
  | "unknown-account"
  | "unavailable";

export class GamePointLedgerError extends Error {
  constructor(readonly code: GamePointLedgerErrorCode, message: string) {
    super(message);
    this.name = "GamePointLedgerError";
  }
}

export type GamePointMetadata = Record<string, string | number | boolean | null>;

export interface GamePointEntry {
  id: number;
  accountId: string;
  seq: number;
  kind: GamePointKind;
  /** Absolute size of the change. */
  amount: number;
  /** Signed change applied to the balance. */
  delta: number;
  balanceBefore: number;
  balanceAfter: number;
  description: string;
  source: string;
  transactionReference: string;
  roomId: string | null;
  matchId: string | null;
  eventId: string | null;
  metadata: GamePointMetadata;
  createdAt: string;
}

export interface AppendGamePointInput {
  accountId: string;
  kind: GamePointKind;
  /** Signed change; positive credits, negative debits. */
  delta: number;
  description: string;
  source: string;
  /** Retrying the same logical operation must reuse this key. */
  idempotencyKey: string;
  roomId?: string | null;
  matchId?: string | null;
  eventId?: string | null;
  metadata?: Record<string, unknown>;
  provenance?: {
    classification: Exclude<GamePointClassification, "internal_transfer">;
    originalReference?: string;
    originatingPlayerId?: string;
    gameId?: string;
  };
}

export interface GamePointBalance {
  accountId: string;
  /** Authoritative balance from the ledger projection. */
  balance: number;
  version: number;
  updatedAt: string | null;
  /** Fast-read projection in `wallets`; must always equal `balance`. */
  projectedBalance: number | null;
  reconciled: boolean;
  exists: boolean;
}

interface EntryRow {
  id: number | string;
  account_id: string;
  seq: number | string;
  kind: string;
  amount: number | string;
  delta: number | string;
  balance_before: number | string;
  balance_after: number | string;
  description: string;
  source: string;
  idempotency_key: string;
  room_id: string | null;
  match_id: string | null;
  event_id: string | null;
  metadata: unknown;
  created_at: string | Date;
}

const MAX_DESCRIPTION = 240;
const MAX_SOURCE = 64;
const MAX_KEY = 200;
const MAX_METADATA_BYTES = 4_000;

export function gamePointKindForDelta(delta: number): Exclude<GamePointKind, "adjustment"> {
  return delta > 0 ? "credit" : "debit";
}

function integer(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new GamePointLedgerError("invalid", `${label} must be a whole number`);
  }
  return value;
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== "string") throw new GamePointLedgerError("invalid", `${label} is required`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) {
    throw new GamePointLedgerError("invalid", `${label} must be 1–${max} characters`);
  }
  return trimmed;
}

function normalizeMetadata(value: Record<string, unknown>): GamePointMetadata {
  const out: GamePointMetadata = {};
  for (const [key, raw] of Object.entries(value)) {
    if (raw === undefined) continue;
    if (raw === null || typeof raw === "string" || typeof raw === "boolean") {
      out[key] = raw;
    } else if (typeof raw === "number" && Number.isFinite(raw)) {
      out[key] = raw;
    } else {
      try {
        out[key] = JSON.stringify(raw);
      } catch {
        throw new GamePointLedgerError("invalid", "metadata must be serializable");
      }
    }
  }
  return out;
}

function boundedMetadata(value: unknown): GamePointMetadata {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new GamePointLedgerError("invalid", "metadata must be an object");
  }
  const metadata = normalizeMetadata(value as Record<string, unknown>);
  if (JSON.stringify(metadata).length > MAX_METADATA_BYTES) {
    throw new GamePointLedgerError("invalid", "metadata is too large");
  }
  return metadata;
}

function safeMetadata(value: unknown): GamePointMetadata {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? normalizeMetadata(parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? normalizeMetadata(value as Record<string, unknown>)
    : {};
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  return String(value ?? "");
}

function mapEntry(row: EntryRow): GamePointEntry {
  return {
    id: Number(row.id),
    accountId: row.account_id,
    seq: Number(row.seq),
    kind: row.kind as GamePointKind,
    amount: Number(row.amount),
    delta: Number(row.delta),
    balanceBefore: Number(row.balance_before),
    balanceAfter: Number(row.balance_after),
    description: row.description,
    source: row.source,
    transactionReference: row.idempotency_key,
    roomId: row.room_id,
    matchId: row.match_id,
    eventId: row.event_id,
    metadata: safeMetadata(row.metadata),
    createdAt: iso(row.created_at),
  };
}

function translate(error: unknown): never {
  const message = error instanceof Error ? error.message : "";
  if (/idempotency conflict/i.test(message)) {
    throw new GamePointLedgerError("duplicate", "Duplicate game point transaction");
  }
  if (/insufficient game points/i.test(message)) {
    throw new GamePointLedgerError("insufficient", "Insufficient game points");
  }
  if (/unknown game point account/i.test(message)) {
    throw new GamePointLedgerError("unknown-account", "Unknown game point account");
  }
  // Raw database/provider text never reaches callers or logs.
  throw new GamePointLedgerError("unavailable", "Game point transaction could not be recorded");
}

/**
 * Append one balance change atomically. The database function locks the account
 * row, re-checks the idempotency key, writes the entry and updates both the
 * authoritative balance and the `wallets` projection in the same statement.
 */
export async function appendGamePointEntry(
  sql: Database,
  input: AppendGamePointInput,
): Promise<GamePointEntry> {
  const accountId = text(input.accountId, "accountId", 200);
  const kind = input.kind;
  if (kind !== "credit" && kind !== "debit" && kind !== "adjustment") {
    throw new GamePointLedgerError("invalid", "kind must be credit, debit or adjustment");
  }
  const delta = integer(input.delta, "delta");
  if (Math.abs(delta) > 2_147_483_647) throw new GamePointLedgerError("invalid", "Amount exceeds the game point limit");
  if (delta === 0) throw new GamePointLedgerError("invalid", "Amount must not be zero");
  if ((kind === "credit" && delta < 0) || (kind === "debit" && delta > 0)) {
    throw new GamePointLedgerError("invalid", "Kind does not match the amount");
  }
  const description = text(input.description, "description", MAX_DESCRIPTION);
  const source = text(input.source, "source", MAX_SOURCE);
  const idempotencyKey = text(input.idempotencyKey, "idempotencyKey", MAX_KEY);
  const roomId = input.roomId == null ? null : text(input.roomId, "roomId", 200);
  const matchId = input.matchId == null ? null : text(input.matchId, "matchId", 200);
  const eventId = input.eventId == null ? null : text(input.eventId, "eventId", 200);
  const metadata = boundedMetadata(input.metadata);
  if (Object.keys(metadata).some((key) => key.startsWith("_gp_"))) {
    throw new GamePointLedgerError("invalid", "Reserved provenance metadata");
  }
  if (input.source === "internal_transfer") {
    throw new GamePointLedgerError("invalid", "Use the paired game point transfer operation");
  }
  if (input.provenance) {
    if (!["promotional", "game_earned", "match_settlement", "administrative_adjustment", "game_spend", "legacy_unknown"].includes(input.provenance.classification)) {
      throw new GamePointLedgerError("invalid", "Invalid point classification");
    }
    metadata._gp_classification = input.provenance.classification;
    if (input.provenance.originalReference !== undefined) metadata._gp_original_reference = text(input.provenance.originalReference, "originalReference", MAX_KEY);
    if (input.provenance.originatingPlayerId !== undefined) metadata._gp_originating_player_id = text(input.provenance.originatingPlayerId, "originatingPlayerId", 200);
    if (input.provenance.gameId !== undefined) metadata._gp_game_id = text(input.provenance.gameId, "gameId", 200);
  }

  try {
    const rows = await sql.query<EntryRow>(
      `select * from append_game_point_entry($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)`,
      [accountId, kind, delta, description, source, idempotencyKey, roomId, matchId, eventId, JSON.stringify(metadata)],
    );
    const row = rows[0];
    if (!row) throw new GamePointLedgerError("unavailable", "Game point transaction could not be recorded");
    return mapEntry(row);
  } catch (error) {
    if (error instanceof GamePointLedgerError) throw error;
    translate(error);
  }
}

/** Authoritative balance plus a reconciliation check against the projection. */
export async function readGamePointBalance(
  sql: Database,
  accountId: string,
): Promise<GamePointBalance> {
  const id = text(accountId, "accountId", 200);
  const rows = await sql.query<{
    balance: number | string;
    version: number | string;
    updated_at: string | Date;
    wallet_balance: number | string | null;
  }>(
    `select b.balance, b.version, b.updated_at, w.gc_balance as wallet_balance
       from game_point_balances b
       left join wallets w on w.user_id = b.account_id
      where b.account_id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) {
    return {
      accountId: id,
      balance: 0,
      version: 0,
      updatedAt: null,
      projectedBalance: null,
      reconciled: true,
      exists: false,
    };
  }
  const balance = Number(row.balance);
  const projected = row.wallet_balance == null ? null : Number(row.wallet_balance);
  return {
    accountId: id,
    balance,
    version: Number(row.version),
    updatedAt: iso(row.updated_at),
    projectedBalance: projected,
    reconciled: projected === balance,
    exists: true,
  };
}

/** Newest-first history for one account, with a stable id cursor. */
export async function listGamePointEntries(
  sql: Database,
  accountId: string,
  options: { limit?: number; beforeId?: number } = {},
): Promise<GamePointEntry[]> {
  const id = text(accountId, "accountId", 200);
  const limit = options.limit === undefined ? 50 : integer(options.limit, "limit");
  if (limit < 1 || limit > 200) {
    throw new GamePointLedgerError("invalid", "limit must be 1–200");
  }
  const beforeId = options.beforeId === undefined ? null : integer(options.beforeId, "beforeId");
  const rows = await sql.query<EntryRow>(
    `select * from game_point_entries
      where account_id = $1${beforeId === null ? "" : " and id < $3"}
      order by id desc
      limit $2`,
    beforeId === null ? [id, limit] : [id, limit, beforeId],
  );
  return rows.map(mapEntry);
}

export interface GamePointAudit {
  accountId: string;
  balance: number;
  ledgerSum: number;
  entryCount: number;
  /** True when the stored balance equals the sum of every recorded delta. */
  consistent: boolean;
  /** True when the `wallets` projection equals the ledger balance. */
  projected: boolean;
}

/**
 * Read-only integrity check: the stored balance, the full ledger sum and the
 * wallet projection must agree. Useful for admin dashboards and cron alerts;
 * it never repairs anything by itself.
 */
export async function auditGamePointAccount(
  sql: Database,
  accountId: string,
): Promise<GamePointAudit> {
  const id = text(accountId, "accountId", 200);
  const rows = await sql.query<{
    balance: number | string;
    ledger_sum: number | string | null;
    entry_count: number | string;
    projected: number | string | null;
  }>(
    `select b.balance,
            (select sum(e.delta) from game_point_entries e where e.account_id = b.account_id) as ledger_sum,
            (select count(*) from game_point_entries e where e.account_id = b.account_id) as entry_count,
            w.gc_balance as projected
       from game_point_balances b
       left join wallets w on w.user_id = b.account_id
      where b.account_id = $1`,
    [id],
  );
  const row = rows[0];
  if (!row) {
    throw new GamePointLedgerError("unknown-account", "Unknown game point account");
  }
  const balance = Number(row.balance);
  const ledgerSum = Number(row.ledger_sum ?? 0);
  const projected = row.projected == null ? null : Number(row.projected);
  return {
    accountId: id,
    balance,
    ledgerSum,
    entryCount: Number(row.entry_count),
    consistent: balance === ledgerSum,
    projected: projected === balance,
  };
}
