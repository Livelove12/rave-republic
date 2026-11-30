import { randomUUID } from "node:crypto";
import type { Sql } from "../db.ts";
import { nextCheckpoint } from "./ledger.ts";
import { positive } from "./wager-values.ts";

type Database = Pick<Sql, "query">;

export const JAIL_CARD_ASSET_KEY = "get_out_of_jail_free" as const;
export const JAIL_CARD_MAX_SUPPLY = 10;
export const JAIL_CARD_MAX_PER_USER = 1;
export const CENTRAL_BANK_EXCHANGE_USER_ID = "central_bank" as const;
export const DEFAULT_JAIL_CARD_GUIDE_PRICE_ATOMS = "50000000";

export type JailCardErrorCode =
  | "JAIL_CARD_SUPPLY_FULL"
  | "JAIL_CARD_ANTI_HOARDING_LIMIT"
  | "JAIL_CARD_NOT_HELD";

export class JailCardError extends Error {
  readonly code: JailCardErrorCode;
  constructor(code: JailCardErrorCode, message: string) {
    super(message);
    this.name = "JailCardError";
    this.code = code;
  }
}

export interface JailCardSupplySnapshot {
  activeCount: number;
  heldCount: number;
  listedCount: number;
  burnedCount: number;
  availableToRelease: number;
}

export interface UserJailCardPosition {
  activeCard: { cardId: string; status: "held" | "listed"; acquiredAt: number } | null;
  openBuyQuantity: number;
  canAcquireMore: boolean;
}

export interface ReleaseJailCardResult {
  cardId: string;
  orderId: string;
  limitPriceAtoms: string;
  snapshot: JailCardSupplySnapshot;
}

export interface BurnJailCardResult {
  burnedCardId: string;
  burnedMatchId: string;
  burnedAt: number;
  replenishment:
    | {
        mode: "immediate";
        releaseEpochAt: null;
        releasedCardId: string;
        orderId: string;
        limitPriceAtoms: string;
      }
    | {
        mode: "next_epoch";
        releaseEpochAt: number;
        releasedCardId: null;
        orderId: null;
      };
  snapshot: JailCardSupplySnapshot;
}

function time(now: number): void {
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new Error("Invalid jail card lifecycle timestamp");
  }
}

function identifier(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 256) {
    throw new Error(`Invalid ${label}`);
  }
  return value.trim();
}

export async function getJailCardSupplySnapshot(sql: Database): Promise<JailCardSupplySnapshot> {
  const [row] = await sql.query<{
    held_count: number;
    listed_count: number;
    burned_count: number;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'held')::integer AS held_count,
       COUNT(*) FILTER (WHERE status = 'listed')::integer AS listed_count,
       COUNT(*) FILTER (WHERE status = 'burned')::integer AS burned_count
     FROM jail_card_circulation`,
  );
  const heldCount = Number(row?.held_count ?? 0);
  const listedCount = Number(row?.listed_count ?? 0);
  const burnedCount = Number(row?.burned_count ?? 0);
  const activeCount = heldCount + listedCount;
  const availableToRelease = Math.max(0, JAIL_CARD_MAX_SUPPLY - activeCount);
  return { activeCount, heldCount, listedCount, burnedCount, availableToRelease };
}

export async function getJailCardGuidePriceAtoms(
  sql: Database,
  overrideAtoms?: string | bigint,
): Promise<string> {
  if (overrideAtoms !== undefined) {
    return positive(
      typeof overrideAtoms === "bigint" ? overrideAtoms.toString() : overrideAtoms,
    ).toString();
  }

  const recentTrades = await sql.query<{ execution_price_atoms: string }>(
    `SELECT execution_price_atoms::text
     FROM exchange_trades
     WHERE asset_key = $1
     ORDER BY executed_at DESC, trade_id DESC
     LIMIT 5`,
    [JAIL_CARD_ASSET_KEY],
  );
  if (recentTrades.length > 0) {
    const sum = recentTrades.reduce((acc, row) => acc + BigInt(row.execution_price_atoms), 0n);
    const mean = sum / BigInt(recentTrades.length);
    if (mean > 0n) return mean.toString();
  }

  const [catalog] = await sql.query<{ price: string }>(
    `SELECT price::text
     FROM economy_feature_catalog
     WHERE feature_id = $1 AND enabled = true
     ORDER BY configuration_version DESC
     LIMIT 1`,
    [JAIL_CARD_ASSET_KEY],
  );
  if (catalog && BigInt(catalog.price) > 0n) {
    return catalog.price;
  }

  return DEFAULT_JAIL_CARD_GUIDE_PRICE_ATOMS;
}

export async function getUserJailCardPosition(
  sql: Database,
  userIdInput: string,
): Promise<UserJailCardPosition> {
  const userId = identifier(userIdInput, "userId");
  const [cardRow] = await sql.query<{ card_id: string; status: "held" | "listed"; acquired_at: string }>(
    `SELECT card_id, status, acquired_at::text
     FROM jail_card_circulation
     WHERE owner_user_id = $1 AND status IN ('held', 'listed')
     ORDER BY acquired_at ASC, card_id ASC
     LIMIT 1`,
    [userId],
  );
  const [buyRow] = await sql.query<{ open_qty: number }>(
    `SELECT COALESCE(SUM(quantity - filled_quantity), 0)::integer AS open_qty
     FROM exchange_orders
     WHERE user_id = $1
       AND asset_key = $2
       AND side = 'buy'
       AND status IN ('open', 'partial')`,
    [userId, JAIL_CARD_ASSET_KEY],
  );
  const openBuyQuantity = Number(buyRow?.open_qty ?? 0);
  const activeOwned = cardRow ? 1 : 0;
  return {
    activeCard: cardRow
      ? {
          cardId: cardRow.card_id,
          status: cardRow.status,
          acquiredAt: Number(cardRow.acquired_at),
        }
      : null,
    openBuyQuantity,
    canAcquireMore: activeOwned + openBuyQuantity < JAIL_CARD_MAX_PER_USER,
  };
}

/**
 * Enforces the hard anti-hoarding invariant: a player may never hold (held or listed)
 * or have open/partial buy orders exceeding 1 Get Out of Jail Free card in total.
 */
export async function assertUserCanAcquireJailCard(
  sql: Database,
  userIdInput: string,
  requestedQuantity = 1,
): Promise<void> {
  const userId = identifier(userIdInput, "userId");
  if (!Number.isSafeInteger(requestedQuantity) || requestedQuantity < 1) {
    throw new Error("Invalid Get Out of Jail Free quantity");
  }
  if (userId === CENTRAL_BANK_EXCHANGE_USER_ID) {
    throw new JailCardError(
      "JAIL_CARD_ANTI_HOARDING_LIMIT",
      "JAIL_CARD_ANTI_HOARDING_LIMIT: Central Bank issuer cannot place player buy orders",
    );
  }
  if (requestedQuantity > JAIL_CARD_MAX_PER_USER) {
    throw new JailCardError(
      "JAIL_CARD_ANTI_HOARDING_LIMIT",
      `JAIL_CARD_ANTI_HOARDING_LIMIT: Maximum ${JAIL_CARD_MAX_PER_USER} Get Out of Jail Free card allowed per user`,
    );
  }

  await sql.query("SELECT pg_advisory_xact_lock(hashtext('jail-card:' || $1)::bigint)", [userId]);

  const pos = await getUserJailCardPosition(sql, userId);
  const currentTotal = (pos.activeCard ? 1 : 0) + pos.openBuyQuantity;
  if (currentTotal + requestedQuantity > JAIL_CARD_MAX_PER_USER) {
    throw new JailCardError(
      "JAIL_CARD_ANTI_HOARDING_LIMIT",
      `JAIL_CARD_ANTI_HOARDING_LIMIT: User already holds ${pos.activeCard ? 1 : 0} active card(s) and ${pos.openBuyQuantity} open buy order(s)`,
    );
  }
}

/**
 * Mints 1 new Get Out of Jail Free card (`status = 'listed'`, `owner_user_id = 'central_bank'`)
 * and posts a 1-unit open sell order at the current Guide Price when `activeCount < 10`.
 * Must run inside `withSqlTransaction()`. Never invokes RPC.
 */
export async function releaseJailCardToExchange(
  sql: Database,
  now: number,
  opts?: { cardId?: string; guidePriceAtoms?: string | bigint },
): Promise<ReleaseJailCardResult> {
  time(now);
  await sql.query("SELECT pg_advisory_xact_lock(30010)");

  const before = await getJailCardSupplySnapshot(sql);
  if (before.activeCount >= JAIL_CARD_MAX_SUPPLY) {
    throw new JailCardError(
      "JAIL_CARD_SUPPLY_FULL",
      `JAIL_CARD_SUPPLY_FULL: Active Get Out of Jail Free supply is already at ${before.activeCount}/${JAIL_CARD_MAX_SUPPLY}`,
    );
  }

  const limitPriceAtoms = await getJailCardGuidePriceAtoms(sql, opts?.guidePriceAtoms);
  const cardId = opts?.cardId ? identifier(opts.cardId, "cardId") : `jail:${randomUUID()}`;
  const orderId = randomUUID();

  await sql.query(
    `INSERT INTO jail_card_circulation(card_id, owner_user_id, status, acquired_at)
     VALUES ($1, $2, 'listed', $3)`,
    [cardId, CENTRAL_BANK_EXCHANGE_USER_ID, now],
  );

  await sql.query(
    `INSERT INTO exchange_orders(
       order_id, user_id, asset_key, side, limit_price_atoms,
       quantity, filled_quantity, escrowed_atoms, status, created_at
     ) VALUES ($1, $2, $3, 'sell', $4::numeric, 1, 0, 0, 'open', $5)`,
    [orderId, CENTRAL_BANK_EXCHANGE_USER_ID, JAIL_CARD_ASSET_KEY, limitPriceAtoms, now],
  );

  const snapshot = await getJailCardSupplySnapshot(sql);
  return { cardId, orderId, limitPriceAtoms, snapshot };
}

/**
 * Burns the player's held Get Out of Jail Free card in a finalized match action
 * (`FOR UPDATE` lock on `'held'` card) and either immediately releases a 1-card Central Bank
 * replacement listing or schedules replenishment for the next 5-hour epoch boundary.
 * Must run inside `withSqlTransaction()`. Never invokes RPC.
 */
export async function burnJailCardInMatch(
  sql: Database,
  userIdInput: string,
  matchIdInput: string,
  now: number,
  opts?: { replenishmentMode?: "immediate" | "next_epoch"; guidePriceAtoms?: string | bigint },
): Promise<BurnJailCardResult> {
  const userId = identifier(userIdInput, "userId");
  const matchId = identifier(matchIdInput, "matchId");
  time(now);

  await sql.query("SELECT pg_advisory_xact_lock(30010)");
  await sql.query("SELECT pg_advisory_xact_lock(hashtext('jail-card:' || $1)::bigint)", [userId]);

  const [held] = await sql.query<{ card_id: string }>(
    `SELECT card_id
     FROM jail_card_circulation
     WHERE owner_user_id = $1 AND status = 'held'
     ORDER BY acquired_at ASC, card_id ASC
     LIMIT 1
     FOR UPDATE`,
    [userId],
  );
  if (!held) {
    throw new JailCardError(
      "JAIL_CARD_NOT_HELD",
      "JAIL_CARD_NOT_HELD: Player does not hold an active Get Out of Jail Free card to burn",
    );
  }

  await sql.query(
    `UPDATE jail_card_circulation
     SET status = 'burned', burned_match_id = $2, burned_at = $3
     WHERE card_id = $1`,
    [held.card_id, matchId, now],
  );

  if (opts?.replenishmentMode === "next_epoch") {
    const snapshot = await getJailCardSupplySnapshot(sql);
    return {
      burnedCardId: held.card_id,
      burnedMatchId: matchId,
      burnedAt: now,
      replenishment: {
        mode: "next_epoch",
        releaseEpochAt: nextCheckpoint(now),
        releasedCardId: null,
        orderId: null,
      },
      snapshot,
    };
  }

  const released = await releaseJailCardToExchange(sql, now, {
    guidePriceAtoms: opts?.guidePriceAtoms,
  });

  return {
    burnedCardId: held.card_id,
    burnedMatchId: matchId,
    burnedAt: now,
    replenishment: {
      mode: "immediate",
      releaseEpochAt: null,
      releasedCardId: released.cardId,
      orderId: released.orderId,
      limitPriceAtoms: released.limitPriceAtoms,
    },
    snapshot: released.snapshot,
  };
}

/** Releases up to `availableToRelease` Central Bank replenishment cards to pin active supply at 10. */
export async function replenishJailCardSupply(
  sql: Database,
  now: number,
  opts?: { maxCount?: number; guidePriceAtoms?: string | bigint },
): Promise<{ released: ReleaseJailCardResult[]; snapshot: JailCardSupplySnapshot }> {
  time(now);
  await sql.query("SELECT pg_advisory_xact_lock(30010)");

  const current = await getJailCardSupplySnapshot(sql);
  const limit =
    opts?.maxCount !== undefined
      ? Math.max(0, Math.min(opts.maxCount, current.availableToRelease))
      : current.availableToRelease;

  const released: ReleaseJailCardResult[] = [];
  for (let i = 0; i < limit; i++) {
    released.push(
      await releaseJailCardToExchange(sql, now + i, { guidePriceAtoms: opts?.guidePriceAtoms }),
    );
  }

  const snapshot = await getJailCardSupplySnapshot(sql);
  return { released, snapshot };
}
