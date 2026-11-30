import { verifyJobAuthorization } from "./job-auth.ts";
import { paymentAdapters } from "./payment-adapters.server.ts";
import { PAYMENT_BLOCKER } from "./readiness.ts";
import type { AcceptTopEscrowedBidResult, ExchangeAssetKey } from "./boardwalk-exchange.server.ts";

/**
 * Seller-triggered "Accept Top Bid" settlement via the jobs relayer: releases 98% to seller's
 * embedded wallet and 2% to the 5-Hour Epoch Treasury directly from On-Chain Bid Escrow (gas sponsored).
 */
export async function acceptTopEscrowedBidViaJobs(input: {
  sellerUserId: string;
  assetKey: ExchangeAssetKey;
  minBidPriceAtoms?: string | bigint;
  now?: number;
}): Promise<AcceptTopEscrowedBidResult> {
  const adapters = paymentAdapters();
  if (!adapters.enabled || !adapters.exchangeBidEscrow?.enabled) {
    throw new Error(PAYMENT_BLOCKER);
  }
  const { getSql } = await import("../db.ts");
  const { acceptTopEscrowedBid } = await import("./boardwalk-exchange.server.ts");
  const sql = await getSql();
  return acceptTopEscrowedBid(sql, adapters.exchangeBidEscrow, input, input.now ?? Date.now());
}

export async function handleEconomyJob(request: Request): Promise<Response> {
  const respond = (data: unknown, status: number) => Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
  const secret = process.env.CRON_SECRET;
  if (!secret || secret.length < 32) return respond({ error: "Economy job authorization is not configured" }, 503);
  if (!verifyJobAuthorization(request.headers.get("authorization"), secret)) return respond({ error: "Unauthorized" }, 401);
  const adapters = paymentAdapters();
  if (!adapters.enabled) return respond({ enabled: false, error: PAYMENT_BLOCKER }, 503);
  try {
    const { getSql, withSqlTransaction } = await import("../db.ts");
    const { runEconomyAutomation } = await import("./automation.server.ts");
    const { reconcileCentralBankDripOutbox } = await import("./central-bank-drip.server.ts");
    const { processDirectPayoutOutbox } = await import("./direct-payout-worker.server.ts");
    const { processBackingPayoutOutbox } = await import("./player-backing.server.ts");
    const sql = await getSql();
    const now = Date.now();
    const result = await runEconomyAutomation(sql, { ...adapters, transaction: withSqlTransaction }, now);
    const centralBankDrip = await reconcileCentralBankDripOutbox(sql, { transaction: withSqlTransaction }, now);
    const directPayouts = await processDirectPayoutOutbox(sql, adapters.directPayouts, now, {
      excludeIdempotencyPrefix: "backing-",
    });
    const backingPayouts = await processBackingPayoutOutbox(sql, adapters.directPayouts, now);
    const [bidReg] = await sql.query<{ has_bids: boolean }>(
      "SELECT to_regclass('exchange_escrowed_bids') IS NOT NULL AS has_bids",
    );
    const openBidRow = bidReg?.has_bids
      ? (await sql.query<{ cnt: number }>("SELECT COUNT(*)::integer AS cnt FROM exchange_escrowed_bids WHERE status = 'open'"))[0]
      : null;
    return respond(
      {
        ...result,
        centralBankDrip,
        directPayouts,
        backingPayouts,
        exchangeBidEscrow: { openBids: Number(openBidRow?.cnt ?? 0) },
      },
      200,
    );
  } catch (error) {
    console.error("[economy] Automated settlement failed", error);
    return respond({ error: "Economy processing failed. Pending operations remain reserved for reconciliation." }, 500);
  }
}
