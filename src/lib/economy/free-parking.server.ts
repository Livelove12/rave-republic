import type { Sql } from "../db.ts";
import { isSolanaAddress } from "../solana/network.ts";
import { consumeClearedEconomySpend, creditClearedInflow } from "./provenance-allowance.server.ts";

type Db = Pick<Sql, "query">;

export const FREE_PARKING_INITIAL_DURATION_MS = 15 * 60 * 1000;
export const FREE_PARKING_EXTEND_PER_TICKET_MS = 30 * 1000;
export const FREE_PARKING_MAX_REMAINING_MS = 60 * 60 * 1000;
export const FREE_PARKING_DEFAULT_BASE_PRICE_ATOMS = 1_000_000n; // 1.00 USDC at 6 decimals
export const FREE_PARKING_DEFAULT_INCREMENT_BPS = 200; // 2% per ticket
export const FREE_PARKING_POT_BPS = 6000n; // 60%
export const FREE_PARKING_DIVIDEND_BPS = 3500n; // 35%

export interface FreeParkingRoundView {
  roundId: number;
  mint: string;
  status: "active" | "settling" | "settled";
  baseTicketPriceAtoms: string;
  priceIncrementBps: number;
  nextTicketPriceAtoms: string;
  potAtoms: string;
  dividendPoolAtoms: string;
  totalTickets: number;
  lastBuyerLabel: string | null;
  winnerLabel: string | null;
  isUserLastBuyer: boolean;
  startedAt: number;
  endsAt: number;
  expired: boolean;
  payoutTxSignature: string | null;
}

export interface FreeParkingSettledRoundView extends FreeParkingRoundView {
  endedAt: number;
}

export interface FreeParkingPurchaseView {
  purchaseId: string;
  roundId: number;
  quantity: number;
  totalPaidAtoms: string;
  buyerLabel: string | null;
  createdAt: number;
  txSignature: string;
}

export interface FreeParkingOverview {
  mint: string;
  now: number;
  activeRound: FreeParkingRoundView;
  recentRounds: FreeParkingSettledRoundView[];
  recentSettledRounds: FreeParkingSettledRoundView[];
  recentPurchases: FreeParkingPurchaseView[];
  userTickets: number;
  claimableDividendsAtoms: string;
  nextTicketPriceAtoms: string;
  userPosition: {
    ticketCount: number;
    claimableDividendsAtoms: string;
    claimedDividendsAtoms: string;
  };
}

interface FreeParkingRoundRow {
  round_id: string;
  mint: string;
  base_ticket_price_atoms: string;
  price_increment_bps: number | string;
  pot_atoms: string;
  dividend_pool_atoms: string;
  total_tickets: string;
  last_buyer_user_id: string | null;
  last_buyer_embedded_pubkey: string | null;
  started_at: string;
  ends_at: string;
  status: string;
  payout_tx_signature: string | null;
}

interface PlayerLabelRow {
  username: string | null;
  username_chosen: boolean | null;
  display_name: string | null;
}

type JoinedRoundRow = FreeParkingRoundRow & PlayerLabelRow;

const ROUND_FIELDS = `round_id::text AS round_id, mint,
  base_ticket_price_atoms::text AS base_ticket_price_atoms, price_increment_bps,
  pot_atoms::text AS pot_atoms, dividend_pool_atoms::text AS dividend_pool_atoms,
  total_tickets::text AS total_tickets, last_buyer_user_id,
  last_buyer_embedded_pubkey, started_at::text AS started_at,
  ends_at::text AS ends_at, status, payout_tx_signature`;

const ROUND_COLUMNS = `r.round_id::text AS round_id, r.mint,
  r.base_ticket_price_atoms::text AS base_ticket_price_atoms, r.price_increment_bps,
  r.pot_atoms::text AS pot_atoms, r.dividend_pool_atoms::text AS dividend_pool_atoms,
  r.total_tickets::text AS total_tickets, r.last_buyer_user_id,
  r.last_buyer_embedded_pubkey, r.started_at::text AS started_at,
  r.ends_at::text AS ends_at, r.status, r.payout_tx_signature`;

const LABEL_COLUMNS = `pa.username, pa.username_chosen, u.name AS display_name`;

const LABEL_JOIN = `LEFT JOIN player_accounts pa ON pa.player_id = r.last_buyer_user_id
  LEFT JOIN "user" u ON u.id = r.last_buyer_user_id`;

function validateNow(now: number): void {
  if (!Number.isSafeInteger(now) || now <= 0) throw new Error("Invalid Free Parking timestamp");
}

function validateMint(mint: string): void {
  if (typeof mint !== "string" || !isSolanaAddress(mint)) throw new Error("Invalid Free Parking mint");
}

function validateUserId(userId: string): void {
  if (typeof userId !== "string" || !userId.trim() || userId.includes("\0")) {
    throw new Error("Invalid Free Parking player");
  }
}

function playerLabel(row: PlayerLabelRow | undefined | null): string | null {
  if (!row) return null;
  if (row.username_chosen && row.username) return `@${row.username}`;
  const displayName = row.display_name?.trim();
  return displayName || "Player";
}

function roundStatus(value: string): FreeParkingRoundView["status"] {
  if (value === "active" || value === "settling" || value === "settled") return value;
  throw new Error("Invalid Free Parking round status");
}

function roundView(
  row: FreeParkingRoundRow,
  lastBuyerLabel: string | null,
  winnerLabel: string | null,
  now: number,
  viewerUserId: string,
): FreeParkingRoundView {
  const totalTickets = Number(row.total_tickets);
  const basePrice = BigInt(row.base_ticket_price_atoms);
  const incrementBps = Number(row.price_increment_bps);
  return {
    roundId: Number(row.round_id),
    mint: row.mint,
    status: roundStatus(row.status),
    baseTicketPriceAtoms: row.base_ticket_price_atoms,
    priceIncrementBps: incrementBps,
    nextTicketPriceAtoms: calculateTicketBatchCostAtoms(
      basePrice,
      incrementBps,
      totalTickets,
      1,
    ).toString(),
    potAtoms: row.pot_atoms,
    dividendPoolAtoms: row.dividend_pool_atoms,
    totalTickets,
    lastBuyerLabel,
    winnerLabel,
    isUserLastBuyer: Boolean(row.last_buyer_user_id && row.last_buyer_user_id === viewerUserId),
    startedAt: Number(row.started_at),
    endsAt: Number(row.ends_at),
    expired: Number(row.ends_at) <= now,
    payoutTxSignature: row.payout_tx_signature,
  };
}

async function readPlayerLabel(sql: Db, userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const [row] = await sql.query<PlayerLabelRow>(
    `SELECT ${LABEL_COLUMNS}
       FROM player_accounts pa
       LEFT JOIN "user" u ON u.id = pa.player_id
      WHERE pa.player_id = $1`,
    [userId],
  );
  return playerLabel(row);
}

/**
 * Escalating batch pricing: every ticket in the batch is priced at the
 * circulating ticket index it will occupy, so the total is exact integer atoms.
 */
export function calculateTicketBatchCostAtoms(
  basePriceAtoms: bigint,
  incrementBps: number,
  currentTotalTickets: number,
  quantity: number,
): bigint {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 25) {
    throw new Error("Ticket quantity must be an integer between 1 and 25");
  }
  if (typeof basePriceAtoms !== "bigint" || basePriceAtoms <= 0n) {
    throw new Error("Base ticket price must be a positive integer in atoms");
  }
  if (!Number.isInteger(incrementBps) || incrementBps < 0 || incrementBps > 10000) {
    throw new Error("Ticket price increment must be an integer between 0 and 10000 bps");
  }
  if (!Number.isSafeInteger(currentTotalTickets) || currentTotalTickets < 0) {
    throw new Error("Current ticket count must be a non-negative integer");
  }

  let total = 0n;
  for (let i = 0; i < quantity; i += 1) {
    const idx = BigInt(currentTotalTickets + i);
    total += basePriceAtoms + (basePriceAtoms * BigInt(incrementBps) * idx) / 10_000n;
  }
  return total;
}

/**
 * Dividends use a debt checkpoint so a ticket bought now only earns from the
 * pool after its purchase, never from dividends that already accrued.
 */
export function computeClaimableDividendsAtoms(input: {
  dividendPoolAtoms: bigint;
  totalTickets: number;
  userTickets: number;
  dividendDebtAtoms: bigint;
  claimedDividendsAtoms: bigint;
}): bigint {
  if (input.userTickets <= 0 || input.totalTickets <= 0 || input.dividendPoolAtoms <= 0n) return 0n;
  const entitled = (input.dividendPoolAtoms * BigInt(input.userTickets)) / BigInt(input.totalTickets);
  const net = entitled - input.dividendDebtAtoms - input.claimedDividendsAtoms;
  return net > 0n ? net : 0n;
}

/**
 * Idempotently ensures exactly one active round exists for a mint. The partial
 * unique index is the arbiter for concurrent callers; after a conflict we
 * re-select the round the winning transaction committed.
 */
export async function ensureActiveFreeParkingRound(
  sql: Db,
  mint: string,
  now: number,
): Promise<FreeParkingRoundRow> {
  validateMint(mint);
  validateNow(now);

  const inserted = await sql.query<FreeParkingRoundRow>(
    `INSERT INTO free_parking_rounds
       (mint, base_ticket_price_atoms, price_increment_bps, started_at, ends_at, status)
     VALUES ($1, $2::numeric, $3, $4::bigint, $5::bigint, 'active')
     ON CONFLICT DO NOTHING
     RETURNING ${ROUND_FIELDS}`,
    [
      mint,
      FREE_PARKING_DEFAULT_BASE_PRICE_ATOMS.toString(),
      FREE_PARKING_DEFAULT_INCREMENT_BPS,
      now,
      now + FREE_PARKING_INITIAL_DURATION_MS,
    ],
  );
  if (inserted[0]) return inserted[0];

  const [existing] = await sql.query<FreeParkingRoundRow>(
    `SELECT ${ROUND_COLUMNS}
       FROM free_parking_rounds r
      WHERE r.mint = $1 AND r.status = 'active'
      LIMIT 1`,
    [mint],
  );
  if (!existing) throw new Error("Unable to start a Free Parking round");
  return existing;
}

async function lockActiveRound(sql: Db, mint: string, now: number): Promise<FreeParkingRoundRow> {
  const lock = () =>
    sql.query<FreeParkingRoundRow>(
      `SELECT ${ROUND_COLUMNS}
         FROM free_parking_rounds r
        WHERE r.mint = $1 AND r.status = 'active'
        ORDER BY r.round_id DESC
        LIMIT 1
        FOR UPDATE`,
      [mint],
    );

  const [active] = await lock();
  if (active) return active;

  await ensureActiveFreeParkingRound(sql, mint, now);
  const [created] = await lock();
  if (!created) throw new Error("Unable to lock the active Free Parking round");
  return created;
}

export async function readFreeParkingOverview(
  sql: Db,
  userId: string,
  mint: string,
  now: number,
): Promise<FreeParkingOverview> {
  validateUserId(userId);
  validateMint(mint);
  validateNow(now);

  const round = await ensureActiveFreeParkingRound(sql, mint, now);
  const roundId = Number(round.round_id);
  const lastBuyerLabel = await readPlayerLabel(sql, round.last_buyer_user_id);

  const [ticket] = await sql.query<{
    ticket_count: string;
    dividend_debt_atoms: string;
    claimed_dividends_atoms: string;
  }>(
    `SELECT ticket_count::text AS ticket_count,
            dividend_debt_atoms::text AS dividend_debt_atoms,
            claimed_dividends_atoms::text AS claimed_dividends_atoms
       FROM free_parking_tickets
      WHERE round_id = $1 AND user_id = $2`,
    [roundId, userId],
  );

  const userTickets = ticket ? Number(ticket.ticket_count) : 0;
  const claimedDividendsAtoms = ticket?.claimed_dividends_atoms ?? "0";
  const claimableDividendsAtoms = ticket
    ? computeClaimableDividendsAtoms({
        dividendPoolAtoms: BigInt(round.dividend_pool_atoms),
        totalTickets: Number(round.total_tickets),
        userTickets,
        dividendDebtAtoms: BigInt(ticket.dividend_debt_atoms),
        claimedDividendsAtoms: BigInt(ticket.claimed_dividends_atoms),
      })
    : 0n;

  const settledRows = await sql.query<JoinedRoundRow>(
    `SELECT ${ROUND_COLUMNS}, ${LABEL_COLUMNS}
       FROM free_parking_rounds r
       ${LABEL_JOIN}
      WHERE r.mint = $1 AND r.status = 'settled'
      ORDER BY r.ends_at DESC
      LIMIT 5`,
    [mint],
  );

  const purchaseRows = await sql.query<{
    purchase_id: string;
    round_id: string;
    quantity: string;
    total_paid_atoms: string;
    created_at: string;
    tx_signature: string;
    username: string | null;
    username_chosen: boolean | null;
    display_name: string | null;
  }>(
    `SELECT p.purchase_id::text AS purchase_id, p.round_id::text AS round_id,
            p.quantity::text AS quantity, p.total_paid_atoms::text AS total_paid_atoms,
            p.created_at::text AS created_at, p.tx_signature,
            pa.username, pa.username_chosen, u.name AS display_name
       FROM free_parking_purchases p
       LEFT JOIN player_accounts pa ON pa.player_id = p.user_id
       LEFT JOIN "user" u ON u.id = p.user_id
      WHERE p.round_id = $1
      ORDER BY p.created_at DESC
      LIMIT 10`,
    [roundId],
  );

  const activeView = roundView(round, lastBuyerLabel, null, now, userId);
  const settledViews: FreeParkingSettledRoundView[] = settledRows.map((row) => {
    const label = playerLabel(row);
    const view = roundView(row, label, label, now, userId);
    return { ...view, endedAt: view.endsAt };
  });
  return {
    mint,
    now,
    activeRound: activeView,
    recentRounds: settledViews,
    recentSettledRounds: settledViews,
    recentPurchases: purchaseRows.map((row) => ({
      purchaseId: row.purchase_id,
      roundId: Number(row.round_id),
      quantity: Number(row.quantity),
      totalPaidAtoms: row.total_paid_atoms,
      buyerLabel: playerLabel(row),
      createdAt: Number(row.created_at),
      txSignature: row.tx_signature,
    })),
    userTickets,
    claimableDividendsAtoms: claimableDividendsAtoms.toString(),
    nextTicketPriceAtoms: activeView.nextTicketPriceAtoms,
    userPosition: {
      ticketCount: userTickets,
      claimableDividendsAtoms: claimableDividendsAtoms.toString(),
      claimedDividendsAtoms,
    },
  };
}

export async function buyFreeParkingTickets(
  sql: Db,
  input: {
    userId: string;
    mint: string;
    quantity: number;
    txSignature: string;
    now: number;
    expectedTotalPaidAtoms?: bigint;
  },
): Promise<{
  roundId: number;
  quantity: number;
  totalPaidAtoms: string;
  potAtoms: string;
  dividendPoolAtoms: string;
  endsAt: number;
  txSignature: string;
}> {
  validateUserId(input.userId);
  validateMint(input.mint);
  validateNow(input.now);
  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 25) {
    throw new Error("Ticket quantity must be an integer between 1 and 25");
  }
  if (typeof input.txSignature !== "string" || !input.txSignature.trim() || input.txSignature.includes("\0")) {
    throw new Error("Invalid Free Parking transaction signature");
  }

  const [wallet] = await sql.query<{ address: string }>(
    "SELECT address FROM player_embedded_wallets WHERE player_id = $1 AND status = 'ready' LIMIT 1",
    [input.userId],
  );
  if (!wallet || !isSolanaAddress(wallet.address)) {
    throw new Error("Your game wallet is not ready for Free Parking yet.");
  }

  const round = await lockActiveRound(sql, input.mint, input.now);
  const roundId = Number(round.round_id);
  const currentEndsAt = Number(round.ends_at);

  if (input.now >= currentEndsAt) {
    throw new Error("Current Free Parking round has ended — settle it to start the next round.");
  }

  const totalPaidAtoms = calculateTicketBatchCostAtoms(
    BigInt(round.base_ticket_price_atoms),
    Number(round.price_increment_bps),
    Number(round.total_tickets),
    input.quantity,
  );
  if (input.expectedTotalPaidAtoms !== undefined && totalPaidAtoms !== input.expectedTotalPaidAtoms) {
    throw new Error(
      `Free Parking ticket price changed before settlement (expected ${input.expectedTotalPaidAtoms.toString()}, actual ${totalPaidAtoms.toString()}).`,
    );
  }
  const potDelta = (totalPaidAtoms * FREE_PARKING_POT_BPS) / 10_000n;
  const divDelta = (totalPaidAtoms * FREE_PARKING_DIVIDEND_BPS) / 10_000n;

  await consumeClearedEconomySpend(sql, {
    userId: input.userId,
    mint: input.mint,
    amountAtoms: totalPaidAtoms,
    now: input.now,
  });

  const newTotalTickets = Number(round.total_tickets) + input.quantity;
  const newDividendPool = BigInt(round.dividend_pool_atoms) + divDelta;
  const newPot = BigInt(round.pot_atoms) + potDelta;

  const proposedEndsAt = Math.min(
    input.now + FREE_PARKING_MAX_REMAINING_MS,
    Math.max(currentEndsAt, input.now) + input.quantity * FREE_PARKING_EXTEND_PER_TICKET_MS,
  );
  const newEndsAt = Math.max(currentEndsAt, proposedEndsAt);

  // New tickets take a debt checkpoint equal to their share of the whole new
  // pool, so they earn nothing already accrued while existing holders keep their
  // pro-rata slice of this purchase's dividend delta.
  const debtDelta = (newDividendPool * BigInt(input.quantity)) / BigInt(newTotalTickets);

  await sql.query(
    `UPDATE free_parking_rounds
        SET pot_atoms = $2::numeric,
            dividend_pool_atoms = $3::numeric,
            total_tickets = $4,
            last_buyer_user_id = $5,
            last_buyer_embedded_pubkey = $6,
            ends_at = $7::bigint
      WHERE round_id = $1`,
    [
      roundId,
      newPot.toString(),
      newDividendPool.toString(),
      newTotalTickets,
      input.userId,
      wallet.address,
      newEndsAt,
    ],
  );

  await sql.query(
    `INSERT INTO free_parking_tickets
       (round_id, user_id, embedded_pubkey, ticket_count, dividend_debt_atoms, claimed_dividends_atoms)
     VALUES ($1, $2, $3, $4, $5::numeric, 0)
     ON CONFLICT (round_id, user_id) DO UPDATE SET
       ticket_count = free_parking_tickets.ticket_count + EXCLUDED.ticket_count,
       dividend_debt_atoms = free_parking_tickets.dividend_debt_atoms + EXCLUDED.dividend_debt_atoms`,
    [roundId, input.userId, wallet.address, input.quantity, debtDelta.toString()],
  );

  await sql.query(
    `INSERT INTO free_parking_purchases
       (round_id, user_id, quantity, total_paid_atoms, tx_signature, created_at)
     VALUES ($1, $2, $3, $4::numeric, $5, $6::bigint)`,
    [roundId, input.userId, input.quantity, totalPaidAtoms.toString(), input.txSignature, input.now],
  );

  return {
    roundId,
    quantity: input.quantity,
    totalPaidAtoms: totalPaidAtoms.toString(),
    potAtoms: newPot.toString(),
    dividendPoolAtoms: newDividendPool.toString(),
    endsAt: newEndsAt,
    txSignature: input.txSignature,
  };
}

export async function claimFreeParkingDividends(
  sql: Db,
  input: { userId: string; roundId: number; now: number; expectedClaimAtoms?: bigint },
): Promise<{ roundId: number; claimedAtoms: string }> {
  validateUserId(input.userId);
  validateNow(input.now);
  if (!Number.isSafeInteger(input.roundId) || input.roundId <= 0) {
    throw new Error("Invalid Free Parking round");
  }

  const [round] = await sql.query<FreeParkingRoundRow>(
    `SELECT ${ROUND_COLUMNS}
       FROM free_parking_rounds r
      WHERE r.round_id = $1
      FOR UPDATE`,
    [input.roundId],
  );
  if (!round) throw new Error("Free Parking round not found");

  const [ticket] = await sql.query<{
    ticket_count: string;
    dividend_debt_atoms: string;
    claimed_dividends_atoms: string;
    embedded_pubkey: string;
  }>(
    `SELECT ticket_count::text AS ticket_count,
            dividend_debt_atoms::text AS dividend_debt_atoms,
            claimed_dividends_atoms::text AS claimed_dividends_atoms,
            embedded_pubkey
       FROM free_parking_tickets
      WHERE round_id = $1 AND user_id = $2
      FOR UPDATE`,
    [input.roundId, input.userId],
  );
  if (!ticket) throw new Error("No claimable Free Parking dividends yet.");

  const claimableAtoms = computeClaimableDividendsAtoms({
    dividendPoolAtoms: BigInt(round.dividend_pool_atoms),
    totalTickets: Number(round.total_tickets),
    userTickets: Number(ticket.ticket_count),
    dividendDebtAtoms: BigInt(ticket.dividend_debt_atoms),
    claimedDividendsAtoms: BigInt(ticket.claimed_dividends_atoms),
  });
  if (claimableAtoms <= 0n) throw new Error("No claimable Free Parking dividends yet.");
  const payoutAtoms =
    input.expectedClaimAtoms !== undefined
      ? input.expectedClaimAtoms <= claimableAtoms && input.expectedClaimAtoms > 0n
        ? input.expectedClaimAtoms
        : (() => {
            throw new Error("Claimable dividend balance changed before payout verification.");
          })()
      : claimableAtoms;

  await sql.query(
    `UPDATE free_parking_tickets
        SET claimed_dividends_atoms = claimed_dividends_atoms + $3::numeric
      WHERE round_id = $1 AND user_id = $2`,
    [input.roundId, input.userId, payoutAtoms.toString()],
  );

  await creditClearedInflow(sql, {
    userId: input.userId,
    embeddedPubkey: ticket.embedded_pubkey,
    mint: round.mint,
    amountAtoms: payoutAtoms,
    now: input.now,
  });

  return { roundId: input.roundId, claimedAtoms: payoutAtoms.toString() };
}

export async function settleExpiredFreeParkingRound(
  sql: Db,
  input: { roundId: number; payoutTxSignature: string | null; now: number },
): Promise<{
  settledRoundId: number;
  potPaidAtoms: string;
  winnerUserId: string | null;
  nextRoundId: number;
}> {
  validateNow(input.now);
  if (!Number.isSafeInteger(input.roundId) || input.roundId <= 0) {
    throw new Error("Invalid Free Parking round");
  }
  if (
    input.payoutTxSignature !== null &&
    (typeof input.payoutTxSignature !== "string" ||
      !input.payoutTxSignature.trim() ||
      input.payoutTxSignature.includes("\0"))
  ) {
    throw new Error("Invalid Free Parking payout signature");
  }

  const [round] = await sql.query<FreeParkingRoundRow>(
    `SELECT ${ROUND_COLUMNS}
       FROM free_parking_rounds r
      WHERE r.round_id = $1
      FOR UPDATE`,
    [input.roundId],
  );
  if (!round) throw new Error("Free Parking round not found");
  if (round.status === "settled") throw new Error("Free Parking round is already settled");
  if (input.now < Number(round.ends_at)) throw new Error("Free Parking round has not ended yet");

  const totalTickets = Number(round.total_tickets);
  if (totalTickets > 0 && !input.payoutTxSignature) {
    throw new Error("Verified payout signature is required to settle a funded Free Parking round");
  }
  await sql.query(
    `UPDATE free_parking_rounds
        SET status = 'settled',
            payout_tx_signature = $2
      WHERE round_id = $1`,
    [input.roundId, totalTickets > 0 ? input.payoutTxSignature : null],
  );

  const potAtoms = BigInt(round.pot_atoms);
  if (round.last_buyer_user_id && round.last_buyer_embedded_pubkey && potAtoms > 0n) {
    await creditClearedInflow(sql, {
      userId: round.last_buyer_user_id,
      embeddedPubkey: round.last_buyer_embedded_pubkey,
      mint: round.mint,
      amountAtoms: potAtoms,
      now: input.now,
    });
  }

  const nextRound = await ensureActiveFreeParkingRound(sql, round.mint, input.now);

  return {
    settledRoundId: input.roundId,
    potPaidAtoms: round.pot_atoms,
    winnerUserId: round.last_buyer_user_id,
    nextRoundId: Number(nextRound.round_id),
  };
}
