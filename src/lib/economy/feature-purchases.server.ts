import { randomUUID } from "node:crypto";
import type { Sql } from "../db.ts";
import type { AutomationAdapters, WithdrawalOperation } from "./automation.server.ts";

export interface FeaturePurchaseOperation extends WithdrawalOperation {
  featureId: string;
  configurationVersion: string;
}

export class EconomyFundsError extends Error {
  readonly code = "UNCLEARED_FUNDS_RESTRICTED" as const;
  constructor(message: string) {
    super(message);
    this.name = "EconomyFundsError";
  }
}

export function assertClearedEconomyFundsSource(
  fundingSource?: string,
  allowed: ReadonlyArray<"eligible_winnings" | "basket_entitlements"> = ["eligible_winnings", "basket_entitlements"],
): void {
  if (fundingSource !== undefined && !allowed.includes(fundingSource as never)) {
    throw new EconomyFundsError(
      "UNCLEARED_FUNDS_RESTRICTED: Practice gc_balance and uncleared funds cannot be used for economy spending or claims; only cleared winnings (basket_entitlements or economy_accounts.eligible_winnings) are permitted",
    );
  }
}

/** Only trusted, versioned catalog prices are charged. Caller owns a transaction.
 * This reserves funds for real on-chain fulfillment, never issues a preview NFT.
 */
export async function reserveFeaturePurchase(sql: Sql, userId: string, input: {
  requestId: string; featureId: string; configurationVersion: string; fundingSource?: string;
}, now: number): Promise<{ id: string; status: string }> {
  assertClearedEconomyFundsSource(input.fundingSource, ["eligible_winnings"]);
  if (![userId, input.requestId, input.featureId, input.configurationVersion].every((s) => typeof s === "string" && s.trim().length > 0 && s.length <= 256) || !Number.isSafeInteger(now) || now < 0) throw new Error("Invalid feature purchase");
  const [balance] = await sql<{ available: string; eligible: string }>`select available::text,eligible_winnings::text as eligible from economy_accounts where user_id=${userId} for update`;
  if (!balance) throw new EconomyFundsError("UNCLEARED_FUNDS_RESTRICTED: Verified net winnings required; gc_balance and uncleared funds cannot fund economy purchases");
  const [previous] = await sql<{ id: string; status: string; feature_id: string; configuration_version: string }>`select id,status,feature_id,configuration_version from economy_feature_orders where user_id=${userId} and request_id=${input.requestId}`;
  if (previous) {
    if (previous.feature_id !== input.featureId || previous.configuration_version !== input.configurationVersion) throw new Error("Feature purchase request conflict");
    return { id: previous.id, status: previous.status };
  }
  const [feature] = await sql<{ price: string }>`select price::text from economy_feature_catalog where feature_id=${input.featureId} and configuration_version=${input.configurationVersion} and enabled=true for share`;
  if (!feature) throw new Error("Feature or reviewed price is unavailable");
  const cost = BigInt(feature.price);
  if (cost <= 0n || cost > BigInt(balance.available) || cost > BigInt(balance.eligible)) {
    throw new EconomyFundsError("UNCLEARED_FUNDS_RESTRICTED: Insufficient played-through funds; only cleared eligible_winnings may fund economy feature orders");
  }
  const [wallet] = await sql<{ pubkey: string }>`select pubkey from verified_wallets where user_id=${userId} for share`;
  if (!wallet) throw new Error("Verified linked wallet required");
  await sql`update economy_accounts set available=available-${feature.price}::numeric,eligible_winnings=eligible_winnings-${feature.price}::numeric,reserved=reserved+${feature.price}::numeric where user_id=${userId}`;
  const id = randomUUID();
  await sql`insert into economy_feature_orders(id,user_id,request_id,feature_id,configuration_version,amount,destination,status,created_at,updated_at) values (${id},${userId},${input.requestId},${input.featureId},${input.configurationVersion},${feature.price}::numeric,${wallet.pubkey},'queued',${now},${now})`;
  return { id, status: "queued" };
}

/** Internal worker step, called after the common asset/adaptor gate. The adapter
 * must verify canonical card supply, recipient ownership and finalized fulfillment.
 * A missing transaction is pending, NEVER proof of terminal failure.
 */
export async function processFeaturePurchases(sql: Sql, adapters: AutomationAdapters, now: number): Promise<{ confirmed: number; pending: number }> {
  const totals = { confirmed: 0, pending: 0 };
  if (!adapters.enabled) return totals;
  if (!adapters.transaction || !adapters.submitFeaturePurchase || !adapters.confirmFeaturePurchase || adapters.onchainIdempotency !== true) {
    const [row] = await sql<{ count: number }>`select count(*)::integer as count from economy_feature_orders where status in ('queued','dispatching','submitted')`;
    return { confirmed: 0, pending: row?.count ?? 0 };
  }
  const tx = adapters.transaction;
  const rows = await sql<{ id: string }>`select id from economy_feature_orders where status in ('queued','dispatching','submitted') order by created_at,id`;
  for (const row of rows) {
    const prepared = await tx(async (s) => {
      const [order] = await s<{ user_id: string; amount: string; destination: string; signature: string | null; status: string; feature_id: string; configuration_version: string }>`select user_id,amount::text,destination,signature,status,feature_id,configuration_version from economy_feature_orders where id=${row.id} for update`;
      if (!order || order.status === "confirmed" || order.status === "failed") return null;
      const dispatch = order.status === "queued";
      if (dispatch) await s`update economy_feature_orders set status='dispatching',updated_at=${now} where id=${row.id}`;
      return { dispatch, operation: { operationId: row.id, userId: order.user_id, amount: order.amount, feeAtoms: "0", destination: order.destination, signature: order.signature, featureId: order.feature_id, configurationVersion: order.configuration_version } };
    });
    if (!prepared) continue;
    const { operation } = prepared;
    if (prepared.dispatch) {
      try {
        const sent = await adapters.submitFeaturePurchase(operation);
        if (typeof sent.signature !== "string" || !sent.signature.trim()) throw new Error("Missing fulfillment transaction");
        operation.signature = sent.signature;
        await tx(async (s) => { await s`update economy_feature_orders set signature=${sent.signature},status='submitted',updated_at=${now} where id=${row.id} and status='dispatching'`; });
      } catch { totals.pending++; continue; } // Never release or blindly resubmit an uncertain transfer.
    }
    let status: "confirmed" | "failed" | "pending";
    try { status = await adapters.confirmFeaturePurchase(operation); } catch { totals.pending++; continue; }
    if (status !== "confirmed" && status !== "failed") { totals.pending++; continue; }
    const changed = await tx(async (s) => {
      const locked = await s`select id from economy_feature_orders where id=${row.id} and status in ('dispatching','submitted') for update`;
      if (!locked.length) return false;
      await s`select user_id from economy_accounts where user_id=${operation.userId} for update`;
      // Proven terminal failure restores only the original eligible purchase
      // amount; collected card rewards are never relabelled as game winnings.
      const returned = status === "failed" ? operation.amount : "0";
      await s`update economy_accounts set reserved=reserved-${operation.amount}::numeric,available=available+${returned}::numeric,eligible_winnings=eligible_winnings+${returned}::numeric where user_id=${operation.userId}`;
      await s`update economy_feature_orders set status=${status},updated_at=${now} where id=${row.id}`;
      return true;
    });
    if (changed && status === "confirmed") totals.confirmed++;
  }
  return totals;
}
