import type { Sql } from "../db.ts";
import { quoteOverdraft } from "./overdraft.ts";

function identifier(value: string): void {
  if (typeof value !== "string" || !value.trim()) throw new Error("Invalid overdraft identity");
}
function time(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid overdraft timestamp");
}

/** Trusted internal provisioning only, inside the caller's DB transaction.
 * The caller authenticates owner/match and binds the configured asset. Returned
 * principal is for a reviewed gameplay funding adapter, NEVER an account credit.
 * No browser endpoint or live lending adapter is enabled by this helper.
 */
export async function reserveGameOverdraft(sql: Sql, input: {
  id: string; userId: string; matchId: string; principal: bigint;
}, now: number) {
  identifier(input.id); identifier(input.userId); identifier(input.matchId); time(now);
  await sql`select pg_advisory_xact_lock(8008)`;
  const [previous] = await sql<{ user_id: string; match_id: string; principal: string; interest: string; status: string }>`select user_id,match_id,principal::text,interest::text,status from economy_overdrafts where id=${input.id}`;
  if (previous) {
    if (previous.user_id !== input.userId || previous.match_id !== input.matchId || BigInt(previous.principal) !== input.principal)
      throw new Error("Overdraft request conflict");
    return { principal: BigInt(previous.principal), interest: BigInt(previous.interest), status: previous.status, created: false };
  }
  if ((await sql`select 1 from economy_settlements where match_id=${input.matchId}`).length)
    throw new Error("Match already settled");
  if ((await sql`select 1 from economy_overdrafts where user_id=${input.userId} and status='reserved'`).length)
    throw new Error("Overdraft already open");
  const [balance] = await sql<{ eligible: string }>`select eligible_winnings::text as eligible from economy_accounts where user_id=${input.userId} for update`;
  if (!balance) throw new Error("Game wallet required");
  const quote = quoteOverdraft({ eligible: BigInt(balance.eligible), reserved: 0n, overdraft: null }, input.principal);
  const reserve = quote.reserve.toString();
  await sql`update economy_accounts set available=available-${reserve}::numeric,eligible_winnings=eligible_winnings-${reserve}::numeric,reserved=reserved+${reserve}::numeric where user_id=${input.userId}`;
  await sql`insert into economy_overdrafts(id,user_id,match_id,principal,interest,status,created_at) values (${input.id},${input.userId},${input.matchId},${quote.principal.toString()}::numeric,${quote.interest.toString()}::numeric,'reserved',${now})`;
  await sql`insert into economy_overdraft_funding(overdraft_id,status,updated_at) values (${input.id},'queued',${now})`;
  return { principal: quote.principal, interest: quote.interest, status: "reserved", created: true };
}

/** Called only alongside a verified final match settlement in its transaction.
 * Repays ALL borrowers, including losers, from collateral rather than payout.
 * The durable repaid rows retain principal/interest owed back to the lender;
 * this accounting transition is not an external token transfer.
 */
export async function repayGameOverdrafts(sql: Sql, matchId: string, entrants: readonly string[], now: number): Promise<void> {
  identifier(matchId); time(now);
  await sql`select pg_advisory_xact_lock(8008)`;
  const loans = await sql<{ id: string; user_id: string; total: string }>`select id,user_id,(principal+interest)::text as total from economy_overdrafts where match_id=${matchId} and status='reserved' order by user_id for update`;
  for (const loan of loans) {
    if (!entrants.includes(loan.user_id)) throw new Error("Overdraft owner missing from verified match");
    const [funding] = await sql<{ status: string }>`select status from economy_overdraft_funding where overdraft_id=${loan.id} for update`;
    if (funding?.status !== "confirmed") throw new Error("Finalized overdraft funding required before settlement");
    const rows = await sql`update economy_accounts set reserved=reserved-${loan.total}::numeric where user_id=${loan.user_id} and reserved>=${loan.total}::numeric returning user_id`;
    if (!rows.length) throw new Error("Missing overdraft collateral");
    await sql`update economy_overdrafts set status='repaid',settled_at=${now} where id=${loan.id}`;
  }
}

/** Cancel only before dispatch or after definitive funding failure. A funded or
 * ambiguously dispatched loan needs a separate reviewed return-of-funds flow. */
export async function cancelGameOverdraft(sql: Sql, id: string, now: number): Promise<void> {
  identifier(id); time(now);
  await sql`select pg_advisory_xact_lock(8008)`;
  const [loan] = await sql<{ user_id: string; total: string; status: string }>`select user_id,(principal+interest)::text as total,status from economy_overdrafts where id=${id} for update`;
  if (!loan) throw new Error("Overdraft not found");
  if (loan.status === "cancelled") return;
  if (loan.status !== "reserved") throw new Error("Overdraft already repaid");
  const [funding] = await sql<{ status: string }>`select status from economy_overdraft_funding where overdraft_id=${id} for update`;
  if (!funding || !["queued", "failed"].includes(funding.status)) throw new Error("Funding unresolved or already confirmed; collateral remains reserved");
  const rows = await sql`update economy_accounts set available=available+${loan.total}::numeric,eligible_winnings=eligible_winnings+${loan.total}::numeric,reserved=reserved-${loan.total}::numeric where user_id=${loan.user_id} and reserved>=${loan.total}::numeric returning user_id`;
  if (!rows.length) throw new Error("Missing overdraft collateral");
  await sql`update economy_overdrafts set status='cancelled',settled_at=${now} where id=${id}`;
  await sql`update economy_overdraft_funding set status='cancelled',updated_at=${now} where overdraft_id=${id}`;
}
