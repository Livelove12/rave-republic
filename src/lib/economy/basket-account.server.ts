import type { Sql } from "../db.ts";
import type { SolanaNetwork } from "../solana/network.ts";
import { validateWagerPrice } from "../solana/wager-prices.server.ts";
import type { BasketAdapters } from "./basket-settlement.server.ts";
import { PAYOUT_FEE } from "./basket-settlement.ts";
import { addUsd, exactUsd, lotUsd, type ExactUsd } from "./basket-values.ts";

export interface BasketAccountView {
  assets: Array<{ network: SolanaNetwork; mint: string; symbol: string; decimals: number;
    allocatedAtoms: string; availableAtoms: string; reservedAtoms: string; withdrawnAtoms: string; availableReferenceUsd: ExactUsd }>;
  availableReferenceUsd: ExactUsd;
  withdrawals: Array<{ id: string; network: SolanaNetwork; mint: string; decimals: number; amount: string; feeAtoms: string; netAtoms: string; status: string; signature: string | null; destination: string }>;
  platformWithdrawalFeeBps: number;
}
export async function reserveBasketMarketRefresh(sql: Pick<Sql, "query">, userId: string, now: number): Promise<void> {
  if (!userId || userId === "dev-user" || !Number.isSafeInteger(now) || now < 0) throw new Error("Invalid private market refresh");
  const updated = await sql.query("INSERT INTO basket_market_refresh_limits(user_id,requested_at) VALUES ($1,$2) ON CONFLICT(user_id) DO UPDATE SET requested_at=EXCLUDED.requested_at WHERE basket_market_refresh_limits.requested_at<=$3 RETURNING user_id", [userId, now, now - 15_000]);
  if (!updated.length) throw new Error("Refresh current market values at most once every 15 seconds");
}
export async function readBasketAccount(sql: Pick<Sql, "query">, userId: string, matchId: string | null = null): Promise<BasketAccountView> {
  if (!userId || userId === "dev-user") throw new Error("Authenticated basket account required");
  const rows = await sql.query<{
    network: SolanaNetwork; mint: string; symbol: string; decimals: number; token_atoms: string; usd_micros: string;
    allocated: string; reserved: string; withdrawn: string;
  }>(`SELECT d.network,d.mint,d.symbol,d.decimals,d.token_atoms::text,d.usd_micros::text,e.atoms::text AS allocated,
    coalesce((SELECT sum(i.atoms) FROM basket_withdrawal_items i JOIN basket_withdrawals w ON w.id=i.withdrawal_id WHERE i.deposit_id=e.deposit_id AND i.user_id=e.user_id AND w.status IN ('queued','dispatching','submitted')),0)::text AS reserved,
    coalesce((SELECT sum(i.atoms) FROM basket_withdrawal_items i JOIN basket_withdrawals w ON w.id=i.withdrawal_id WHERE i.deposit_id=e.deposit_id AND i.user_id=e.user_id AND w.status='confirmed'),0)::text AS withdrawn
    FROM basket_entitlements e JOIN wager_deposits d ON d.id=e.deposit_id JOIN basket_pool_lots l ON l.deposit_id=e.deposit_id
    WHERE e.user_id=$1 AND ($2::text IS NULL OR l.match_id=$2) ORDER BY d.network,d.mint,e.deposit_id`, [userId, matchId]);
  const assets = new Map<string, BasketAccountView["assets"][number]>();
  for (const row of rows) {
    const available = BigInt(row.allocated) - BigInt(row.reserved) - BigInt(row.withdrawn);
    if (available < 0n) throw new Error("Basket claims are over-reserved");
    const key = `${row.network}:${row.mint}`;
    const asset = assets.get(key) ?? { network: row.network, mint: row.mint, symbol: row.symbol, decimals: row.decimals,
      allocatedAtoms: "0", availableAtoms: "0", reservedAtoms: "0", withdrawnAtoms: "0", availableReferenceUsd: exactUsd(0n) };
    if (asset.decimals !== row.decimals) throw new Error("Inconsistent accepted token decimals");
    asset.allocatedAtoms = (BigInt(asset.allocatedAtoms) + BigInt(row.allocated)).toString();
    asset.availableAtoms = (BigInt(asset.availableAtoms) + available).toString();
    asset.reservedAtoms = (BigInt(asset.reservedAtoms) + BigInt(row.reserved)).toString();
    asset.withdrawnAtoms = (BigInt(asset.withdrawnAtoms) + BigInt(row.withdrawn)).toString();
    asset.availableReferenceUsd = addUsd(asset.availableReferenceUsd, lotUsd(available.toString(), row.token_atoms, row.usd_micros));
    assets.set(key, asset);
  }
  const withdrawals = await sql.query<BasketAccountView["withdrawals"][number]>(`SELECT w.id::text,w.network,w.mint,w.decimals,w.amount::text,w.fee_atoms::text AS "feeAtoms",
    (w.amount-w.fee_atoms)::text AS "netAtoms",w.status,w.signature,w.destination
    FROM basket_withdrawals w WHERE w.user_id=$1 AND ($2::text IS NULL OR EXISTS(SELECT 1 FROM basket_withdrawal_items i JOIN basket_pool_lots l ON l.deposit_id=i.deposit_id WHERE i.withdrawal_id=w.id AND l.match_id=$2)) ORDER BY w.created_at DESC,w.id LIMIT 50`, [userId, matchId]);
  return { assets: [...assets.values()], availableReferenceUsd: [...assets.values()].reduce((sum, asset) => addUsd(sum, asset.availableReferenceUsd), exactUsd(0n)), withdrawals, platformWithdrawalFeeBps: PAYOUT_FEE.withdrawalBps };
}

/** Current market marks never rewrite historical conversion records, payout
 * atoms or available claims. A missing price is unknown, never an assumed $1. */
export async function readBasketMarketValues(sql: Sql, adapter: Pick<BasketAdapters, "readPrice">, userId: string, now: number) {
  const account = await readBasketAccount(sql, userId);
  return Promise.all(account.assets.map(async (asset, index) => {
    try {
      if (index >= 20) throw new Error("Market mark batch limit");
      if (!adapter.readPrice) throw new Error("Live price adapter unavailable");
      const price = await adapter.readPrice(asset, now);
      validateWagerPrice(price, asset.mint, Math.max(now, Date.now()));
      return { network: asset.network, mint: asset.mint, availableAtoms: asset.availableAtoms, status: "fresh" as const, publishedAt: price.publishedAt,
        currentUsd: exactUsd(BigInt(asset.availableAtoms) * BigInt(price.price.numerator) * 1_000_000n, 10n ** BigInt(asset.decimals) * BigInt(price.price.denominator)) };
    } catch { return { network: asset.network, mint: asset.mint, availableAtoms: asset.availableAtoms, status: "unavailable" as const, publishedAt: null, currentUsd: null }; }
  }));
}

/** Historical accepted USD + mint-specific token conservation, not a promise
 * that today's market price equals the entry price. */
export async function reconcileBasketGame(sql: Sql, matchId: string) {
  const [receipt] = await sql.query<{ slot: number; signature: string }>("SELECT slot,signature FROM basket_settlement_receipts WHERE match_id=$1", [matchId]);
  const lots = await sql.query<{ depositId: string; acceptedAtoms: string; allocatedAtoms: string; feeAtoms: string; remainingAtoms: string; reservedAtoms: string; distributedAtoms: string; network: SolanaNetwork; mint: string }>(`SELECT l.deposit_id::text AS "depositId",d.network,d.mint,l.accepted_atoms::text AS "acceptedAtoms",l.allocated_atoms::text AS "allocatedAtoms",l.fee_atoms::text AS "feeAtoms",l.remaining_atoms::text AS "remainingAtoms",
    coalesce((SELECT sum(i.atoms) FROM basket_withdrawal_items i JOIN basket_withdrawals w ON w.id=i.withdrawal_id WHERE i.deposit_id=l.deposit_id AND w.status IN ('queued','dispatching','submitted')),0)::text AS "reservedAtoms",
    coalesce((SELECT sum(i.atoms) FROM basket_withdrawal_items i JOIN basket_withdrawals w ON w.id=i.withdrawal_id WHERE i.deposit_id=l.deposit_id AND w.status='confirmed'),0)::text AS "distributedAtoms"
    FROM basket_pool_lots l JOIN wager_deposits d ON d.id=l.deposit_id WHERE l.match_id=$1 ORDER BY l.deposit_id`, [matchId]);
  return { verified: !!receipt, custodyVerifiedAtSlot: receipt ? Number(receipt.slot) : null, signature: receipt?.signature ?? null,
    lots: lots.map(lot => {
      const available = BigInt(lot.allocatedAtoms) - BigInt(lot.reservedAtoms) - BigInt(lot.distributedAtoms);
      if (available < 0n || BigInt(lot.acceptedAtoms) !== available + BigInt(lot.reservedAtoms) + BigInt(lot.distributedAtoms) + BigInt(lot.feeAtoms) + BigInt(lot.remainingAtoms)) throw new Error("Basket pool conservation failed");
      return { ...lot, availableAtoms: available.toString(), expectedRetainedAtoms: (BigInt(lot.acceptedAtoms) - BigInt(lot.distributedAtoms)).toString() };
    }) };
}
