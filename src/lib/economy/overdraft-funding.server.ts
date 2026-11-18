import type { Sql } from "../db.ts";
import type { EconomyAsset } from "./automation.server.ts";
import { isSolanaAddress } from "../solana/network.ts";

export interface OverdraftFundingOperation {
  operationId: string;
  userId: string;
  matchId: string;
  principal: string;
  signature: string | null;
}
export interface VerifiedOverdraftFunding {
  source: "solana-escrow";
  finalized: true;
  disposition: "gameplay-only";
  asset: EconomyAsset;
  operationId: string;
  userId: string;
  matchId: string;
  principal: string;
  receiptSignature: string;
}
export interface OverdraftFundingAdapter {
  enabled: boolean;
  asset: EconomyAsset | null;
  onchainIdempotency: boolean;
  transaction: <T>(work: (sql: Sql) => Promise<T>) => Promise<T>;
  submit(operation: OverdraftFundingOperation): Promise<{ signature: string }>;
  /** Reconcile by operation ID if the signature was lost. `failed` must prove
   * terminal non-execution, not merely that a transaction cannot be found.
   * Confirmed proofs must establish restricted gameplay custody, not a transfer
   * into the user's normal wallet. No client assertion qualifies.
   */
  confirm(operation: OverdraftFundingOperation): Promise<"pending" | "failed" | VerifiedOverdraftFunding>;
}

async function requireAsset(sql: Sql, asset: EconomyAsset | null): Promise<void> {
  if (!asset || !["devnet", "mainnet-beta"].includes(asset.network) || !isSolanaAddress(asset.mint) || !isSolanaAddress(asset.escrowProgram))
    throw new Error("Configured overdraft asset required");
  const [row] = await sql<{ network: string; mint: string; escrow_program: string }>`select network,mint,escrow_program from economy_asset_config where id=1`;
  if (!row || row.network !== asset.network || row.mint !== asset.mint || row.escrow_program !== asset.escrowProgram)
    throw new Error("Overdraft funding asset mismatch");
}

function validateProof(proof: VerifiedOverdraftFunding, operation: OverdraftFundingOperation, asset: EconomyAsset): void {
  if (!proof || proof.source !== "solana-escrow" || proof.finalized !== true || proof.disposition !== "gameplay-only"
    || !proof.asset || proof.asset.network !== asset.network || proof.asset.mint !== asset.mint || proof.asset.escrowProgram !== asset.escrowProgram
    || proof.operationId !== operation.operationId || proof.userId !== operation.userId || proof.matchId !== operation.matchId
    || proof.principal !== operation.principal || typeof proof.receiptSignature !== "string" || !proof.receiptSignature.trim() || proof.receiptSignature.length > 512)
    throw new Error("Invalid finalized overdraft funding proof");
}

/** Base SQL only. Short preparation/completion transactions surround RPC calls.
 * Unknown broadcasts reconcile without redispatch. No principal enters eligible
 * or available balances; confirmed funds remain confined to the matched game.
 */
export async function processOverdraftFunding(sql: Sql, adapter: OverdraftFundingAdapter, now: number) {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid funding timestamp");
  if (!adapter.enabled) return { confirmed: 0, pending: 0, failed: 0 };
  await requireAsset(sql, adapter.asset);
  if (!adapter.onchainIdempotency) throw new Error("On-chain overdraft idempotency required");
  const asset = { ...adapter.asset! };
  const ids = await sql<{ overdraft_id: string }>`select overdraft_id from economy_overdraft_funding where status in ('queued','dispatching','submitted') order by overdraft_id limit 100`;
  let confirmed = 0, pending = 0, failed = 0;
  for (const { overdraft_id: id } of ids) {
    const prepared = await adapter.transaction(async s => {
      await s`select pg_advisory_xact_lock(8008)`;
      await requireAsset(s, asset);
      const [row] = await s<{ user_id: string; match_id: string; principal: string; status: string; signature: string | null; loan_status: string }>`select o.user_id,o.match_id,o.principal::text,f.status,f.signature,o.status as loan_status from economy_overdrafts o join economy_overdraft_funding f on f.overdraft_id=o.id where o.id=${id} for update of o,f`;
      if (!row || !["queued", "dispatching", "submitted"].includes(row.status)) return null;
      if (row.loan_status !== "reserved") throw new Error("Funding requires reserved collateral");
      const dispatch = row.status === "queued";
      if (dispatch) await s`update economy_overdraft_funding set status='dispatching',updated_at=${now} where overdraft_id=${id}`;
      const operation: OverdraftFundingOperation = { operationId: id, userId: row.user_id, matchId: row.match_id, principal: row.principal, signature: row.signature };
      return { dispatch, operation };
    });
    if (!prepared) continue;
    const { operation } = prepared;
    if (prepared.dispatch) {
      try {
        const result = await adapter.submit(operation);
        if (typeof result.signature !== "string" || !result.signature.trim() || result.signature.length > 512) throw new Error("Invalid funding signature");
        operation.signature = result.signature;
        await adapter.transaction(async s => {
          await s`update economy_overdraft_funding set status='submitted',signature=${result.signature},updated_at=${now} where overdraft_id=${id} and status='dispatching'`;
        });
      } catch { pending++; continue; }
    }
    let result: Awaited<ReturnType<OverdraftFundingAdapter["confirm"]>>;
    try { result = await adapter.confirm(operation); } catch { pending++; continue; }
    if (result === "pending") { pending++; continue; }
    if (result !== "failed") validateProof(result, operation, asset);
    const proof = result === "failed" ? null : result;
    const changed = await adapter.transaction(async s => {
      await s`select pg_advisory_xact_lock(8008)`;
      await requireAsset(s, asset);
      const [current] = await s<{ status: string }>`select status from economy_overdraft_funding where overdraft_id=${id} for update`;
      if (!current || !["dispatching", "submitted"].includes(current.status)) return false;
      if (proof) {
        await s`update economy_overdraft_funding set status='confirmed',receipt_signature=${proof.receiptSignature},verified_payload=${JSON.stringify(proof)}::jsonb,updated_at=${now} where overdraft_id=${id}`;
      } else {
        await s`update economy_overdraft_funding set status='failed',updated_at=${now} where overdraft_id=${id}`;
      }
      return true;
    });
    if (changed) { if (proof) confirmed++; else failed++; }
  }
  return { confirmed, pending, failed };
}
