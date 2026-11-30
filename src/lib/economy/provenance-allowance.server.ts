import type { Sql } from "../db.ts";
import { isSolanaAddress } from "../solana/network.ts";

type Database = Pick<Sql, "query">;
type AllowanceErrorCode =
  | "INVALID_ALLOWANCE_INPUT"
  | "ALLOWANCE_RECORD_NOT_FOUND"
  | "INSUFFICIENT_CLEARED_ALLOWANCE";

export class ProvenanceAllowanceError extends Error {
  readonly code: AllowanceErrorCode;

  constructor(code: AllowanceErrorCode, message: string) {
    super(message);
    this.name = "ProvenanceAllowanceError";
    this.code = code;
  }
}

export interface ClearedAllowanceSnapshot {
  userId: string;
  embeddedPubkey: string;
  mint: string;
  totalClearedInAtoms: bigint;
  totalSpentInEconomyAtoms: bigint;
  totalExitedExternalAtoms: bigint;
  usableAllowanceAtoms: bigint;
  updatedAt: number;
}

interface AllowanceRow {
  user_id: string;
  embedded_pubkey: string;
  mint: string;
  total_cleared_in_atoms: string;
  total_spent_in_economy_atoms: string;
  total_exited_external_atoms: string;
  updated_at: string;
}

const COLUMNS = `user_id, embedded_pubkey, mint, total_cleared_in_atoms::text,
  total_spent_in_economy_atoms::text, total_exited_external_atoms::text, updated_at::text`;

function invalid(message: string): never {
  throw new ProvenanceAllowanceError("INVALID_ALLOWANCE_INPUT", message);
}

function text(value: string, field: string): void {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) invalid(`Invalid ${field}`);
}

function address(value: string, field: string): void {
  if (typeof value !== "string" || !isSolanaAddress(value)) invalid(`Invalid ${field}`);
}

function amount(value: string | bigint): bigint {
  if (typeof value !== "bigint" && (typeof value !== "string" || !/^[0-9]{1,78}$/.test(value))) {
    invalid("Amount must be a positive integer in atoms");
  }
  const atoms = BigInt(value);
  if (atoms <= 0n || atoms >= 10n ** 78n) invalid("Amount must fit positive numeric(78,0) atoms");
  return atoms;
}

function timestamp(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) invalid("Invalid allowance timestamp");
}

function snapshot(row: AllowanceRow): ClearedAllowanceSnapshot {
  const totalClearedInAtoms = BigInt(row.total_cleared_in_atoms);
  const totalSpentInEconomyAtoms = BigInt(row.total_spent_in_economy_atoms);
  const totalExitedExternalAtoms = BigInt(row.total_exited_external_atoms);
  const remaining = totalClearedInAtoms - totalSpentInEconomyAtoms - totalExitedExternalAtoms;
  return {
    userId: row.user_id,
    embeddedPubkey: row.embedded_pubkey,
    mint: row.mint,
    totalClearedInAtoms,
    totalSpentInEconomyAtoms,
    totalExitedExternalAtoms,
    usableAllowanceAtoms: remaining > 0n ? remaining : 0n,
    updatedAt: Number(row.updated_at),
  };
}

async function readAllowance(sql: Database, userId: string, mint: string, lock: boolean) {
  text(userId, "user ID");
  address(mint, "mint");
  const [row] = await sql.query<AllowanceRow>(
    `SELECT ${COLUMNS} FROM cleared_provenance_allowance
     WHERE user_id = $1 AND mint = $2${lock ? " FOR UPDATE" : ""}`,
    [userId, mint],
  );
  if (!row) throw new ProvenanceAllowanceError("ALLOWANCE_RECORD_NOT_FOUND", "Cleared allowance record not found");
  return snapshot(row);
}

export async function getUsableClearedAllowance(sql: Database, userId: string, mint: string): Promise<ClearedAllowanceSnapshot> {
  return readAllowance(sql, userId, mint, false);
}

/** Mutations must run in the caller's withSqlTransaction(), including any related ledger writes. */
export async function creditClearedInflow(
  sql: Database,
  input: { userId: string; embeddedPubkey: string; mint: string; amountAtoms: string | bigint; now: number },
): Promise<ClearedAllowanceSnapshot> {
  text(input.userId, "user ID");
  address(input.embeddedPubkey, "embedded public key");
  address(input.mint, "mint");
  timestamp(input.now);
  const atoms = amount(input.amountAtoms);
  const [row] = await sql.query<AllowanceRow>(
    `INSERT INTO cleared_provenance_allowance (user_id, embedded_pubkey, mint, total_cleared_in_atoms, updated_at)
     VALUES ($1, $2, $3, $4::numeric, $5)
     ON CONFLICT (user_id, mint) DO UPDATE SET
       total_cleared_in_atoms = cleared_provenance_allowance.total_cleared_in_atoms + EXCLUDED.total_cleared_in_atoms,
       updated_at = GREATEST(cleared_provenance_allowance.updated_at, EXCLUDED.updated_at)
     WHERE cleared_provenance_allowance.embedded_pubkey = EXCLUDED.embedded_pubkey
     RETURNING ${COLUMNS}`,
    [input.userId, input.embeddedPubkey, input.mint, atoms.toString(), input.now],
  );
  if (!row) invalid("Allowance embedded public key does not match the existing record");
  return snapshot(row);
}

/** The caller must hold one transaction across the allowance check and economy purchase. */
export async function consumeClearedEconomySpend(
  sql: Database,
  input: { userId: string; mint: string; amountAtoms: string | bigint; now: number },
): Promise<ClearedAllowanceSnapshot> {
  timestamp(input.now);
  const atoms = amount(input.amountAtoms);
  const current = await readAllowance(sql, input.userId, input.mint, true);
  if (current.usableAllowanceAtoms < atoms) {
    throw new ProvenanceAllowanceError("INSUFFICIENT_CLEARED_ALLOWANCE", "Insufficient cleared allowance for economy spend");
  }
  const [row] = await sql.query<AllowanceRow>(
    `UPDATE cleared_provenance_allowance
     SET total_spent_in_economy_atoms = total_spent_in_economy_atoms + $3::numeric,
         updated_at = GREATEST(updated_at, $4::bigint)
     WHERE user_id = $1 AND mint = $2 RETURNING ${COLUMNS}`,
    [input.userId, input.mint, atoms.toString(), input.now],
  );
  return snapshot(row!);
}

/** Caller authenticates the webhook and wraps the event insertion and deduction in one transaction. */
export async function recordHeliusOutboundExit(
  sql: Database,
  input: { txSignature: string; embeddedPubkey: string; mint: string; amountAtoms: string | bigint; processedAt: number },
): Promise<{ recorded: boolean }> {
  text(input.txSignature, "transaction signature");
  address(input.embeddedPubkey, "embedded public key");
  address(input.mint, "mint");
  timestamp(input.processedAt);
  const atoms = amount(input.amountAtoms);
  const inserted = await sql.query<{ tx_signature: string }>(
    `INSERT INTO helius_outbound_events (tx_signature, embedded_pubkey, mint, amount_atoms, processed_at)
     VALUES ($1, $2, $3, $4::numeric, $5)
     ON CONFLICT (tx_signature) DO NOTHING RETURNING tx_signature`,
    [input.txSignature, input.embeddedPubkey, input.mint, atoms.toString(), input.processedAt],
  );
  if (!inserted.length) return { recorded: false };

  // Lock all matching rows in stable order; update only that locked set.
  const rows = await sql.query<{ user_id: string }>(
    `SELECT user_id FROM cleared_provenance_allowance
     WHERE embedded_pubkey = $1 AND mint = $2 ORDER BY user_id COLLATE "C" FOR UPDATE`,
    [input.embeddedPubkey, input.mint],
  );
  for (const row of rows) {
    await sql.query(
      `UPDATE cleared_provenance_allowance
       SET total_exited_external_atoms = total_exited_external_atoms + $3::numeric,
           updated_at = GREATEST(updated_at, $4::bigint)
       WHERE user_id = $1 AND mint = $2`,
      [row.user_id, input.mint, atoms.toString(), input.processedAt],
    );
  }
  return { recorded: true };
}
