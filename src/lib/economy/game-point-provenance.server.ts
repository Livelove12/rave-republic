/** Internal point origins only. Never use this module for external ownership,
 * staking qualification, token collateral or financial reward calculations. */
import type { Sql } from "../db.ts";
import { GamePointLedgerError, type GamePointClassification } from "./game-point-ledger.server.ts";

type Database = Pick<Sql, "query">;

export interface PointOrigin {
  rootEntryId: string;
  classification: GamePointClassification;
  originalReference: string;
  originatingPlayerId: string | null;
  gameId: string | null;
  roomId: string | null;
  matchId: string | null;
  eventId: string | null;
  amount: number;
}

export interface PointProvenanceAudit {
  consistent: boolean;
  balance: number;
  ledgerSum: number;
  lotBalance: number;
  entryCount: number;
  version: number;
  issues: string[];
}

function identifier(value: unknown, label: string, max = 200): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new GamePointLedgerError("invalid", `Invalid ${label}`);
  }
  return value.trim();
}

/** Trusted server service only: senderId must come from the verified session.
 * There is deliberately no public mutation endpoint or client-supplied actor.
 * One SQL statement locks both accounts and posts both legs plus lineage. */
export async function transferGamePoints(sql: Database, input: {
  senderId: string; recipientId: string; amount: number; idempotencyKey: string;
  description: string; gameId?: string; roomId?: string; matchId?: string; eventId?: string;
}): Promise<{ id: string; senderId: string; recipientId: string; amount: number }> {
  const sender = identifier(input.senderId, "sender");
  const recipient = identifier(input.recipientId, "recipient");
  if (sender === recipient || !Number.isSafeInteger(input.amount) || input.amount <= 0 || input.amount > 2_147_483_647) {
    throw new GamePointLedgerError("invalid", "Invalid game point transfer");
  }
  const params = [sender, recipient, input.amount, identifier(input.idempotencyKey, "idempotency key", 160),
    identifier(input.description, "description", 240), ...[input.gameId, input.roomId, input.matchId, input.eventId]
      .map(value => value === undefined ? null : identifier(value, "event reference"))];
  try {
    const [row] = await sql.query<{ id: string; sender_id: string; recipient_id: string; amount: number }>(
      "select * from transfer_game_points($1,$2,$3,$4,$5,$6,$7,$8,$9)", params);
    if (!row) throw new Error("Missing transfer");
    return { id: row.id, senderId: row.sender_id, recipientId: row.recipient_id, amount: Number(row.amount) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (/idempotency conflict/i.test(message)) throw new GamePointLedgerError("duplicate", "Conflicting game point transfer");
    if (/insufficient game points/i.test(message)) throw new GamePointLedgerError("insufficient", "Insufficient game points");
    if (/unknown game point account/i.test(message)) throw new GamePointLedgerError("unknown-account", "Unknown game point account");
    if (/player account is unavailable/i.test(message)) throw new GamePointLedgerError("invalid", "Player account is unavailable");
    if (/invalid game point transfer/i.test(message)) throw new GamePointLedgerError("invalid", "Invalid game point transfer");
    throw new GamePointLedgerError("unavailable", "Game point transfer could not be recorded");
  }
}

/** Current balance split by original credit, not by the latest incoming transfer.
 * Credits retain separate lots even after multiple hops or circular transfers. */
export async function readPointOrigins(sql: Database, accountId: string): Promise<PointOrigin[]> {
  const rows = await sql.query<{
    root_entry_id: string; classification: GamePointClassification; original_reference: string;
    originating_player_id: string | null; game_id: string | null; room_id: string | null;
    match_id: string | null; event_id: string | null; amount: string;
  }>(`select l.root_entry_id,p.classification,p.original_reference,p.originating_player_id,p.game_id,
      e.room_id,e.match_id,e.event_id,sum(l.remaining) as amount
    from game_point_lot_balances l join game_point_provenance p on p.entry_id=l.root_entry_id
    join game_point_entries e on e.id=l.root_entry_id where l.account_id=$1 and l.remaining>0
    group by l.root_entry_id,p.entry_id,e.id order by l.root_entry_id`, [identifier(accountId, "account")]);
  return rows.map(r => ({ rootEntryId: String(r.root_entry_id), classification: r.classification,
    originalReference: r.original_reference, originatingPlayerId: r.originating_player_id,
    gameId: r.game_id, roomId: r.room_id, matchId: r.match_id, eventId: r.event_id, amount: Number(r.amount) }));
}

export async function auditPointProvenance(sql: Database, accountId: string): Promise<PointProvenanceAudit> {
  const [r] = await sql.query<{
    balance: number; gc_balance: number | null; version: string; ledger_sum: string;
    entry_count: string; lot_balance: string; issues: string[];
  }>(`select b.balance,w.gc_balance,b.version,
      (select coalesce(sum(delta),0) from game_point_entries where account_id=b.account_id) as ledger_sum,
      (select count(*) from game_point_entries where account_id=b.account_id) as entry_count,
      (select coalesce(sum(remaining),0) from game_point_lot_balances where account_id=b.account_id) as lot_balance,
      array(select distinct issue from game_point_integrity_issues where account_id=b.account_id) as issues
    from game_point_balances b left join wallets w on w.user_id=b.account_id where b.account_id=$1`,
  [identifier(accountId, "account")]);
  if (!r) throw new GamePointLedgerError("unknown-account", "Unknown game point account");
  const issues = [...r.issues];
  if (Number(r.balance) !== Number(r.ledger_sum)) issues.push("ledger_balance");
  if (Number(r.balance) !== Number(r.lot_balance)) issues.push("lot_balance");
  if (r.gc_balance === null || Number(r.balance) !== Number(r.gc_balance)) issues.push("wallet_projection");
  if (String(r.version) !== String(r.entry_count)) issues.push("entry_version");
  return { consistent: issues.length === 0, balance: Number(r.balance), ledgerSum: Number(r.ledger_sum),
    lotBalance: Number(r.lot_balance), entryCount: Number(r.entry_count), version: Number(r.version), issues };
}

/** Own-account entry details; the immutable IDs let support traverse each hop. */
export async function listPointProvenance(sql: Database, accountId: string) {
  return sql.query<{
    entry_id: string; classification: GamePointClassification; original_reference: string;
    source_type: string; source_id: string; destination_type: string; destination_id: string;
    originating_player_id: string | null; game_id: string | null; transfer_id: string | null;
  }>(`select p.* from game_point_provenance p join game_point_entries e on e.id=p.entry_id
      where e.account_id=$1 order by e.id desc limit 50`, [identifier(accountId, "account")]);
}
