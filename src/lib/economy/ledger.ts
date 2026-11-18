import { ECONOMY_POLICY } from "./policy.ts";
import type { RevenueAllocation, RevenuePool } from "./policy.ts";

/** Pure accounting only, not custody. Callers must authenticate users, verify chain
 * receipts/finality, persist updates atomically with concurrency control, and
 * reconcile any externally executed transfers. Never accept client assertions
 * of funding. Amounts are smallest token units; no mint or decimals are assumed.
 */
const BPS = 10_000n;
const EPOCH = ECONOMY_POLICY.rewardEpochMs;
const POOLS: readonly RevenuePool[] = ["bank", "mayor", "community", "house"];

function amount(value: bigint): void {
  if (typeof value !== "bigint" || value < 0n) throw new Error("Invalid amount");
}

function timestamp(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid timestamp");
}

function identifier(value: string): void {
  if (typeof value !== "string" || !value.trim()) throw new Error("Invalid identifier");
}

function poolName(value: RevenuePool): void {
  if (!POOLS.includes(value)) throw new Error("Invalid revenue pool");
}

function emptyPools(): Record<RevenuePool, bigint> {
  return { bank: 0n, mayor: 0n, community: 0n, house: 0n };
}

export function allocateRevenue(value: bigint): RevenueAllocation {
  amount(value);
  const result = { ...emptyPools(), remainder: value };
  for (const pool of POOLS) {
    result[pool] = (value * BigInt(ECONOMY_POLICY.revenueBps[pool])) / BPS;
    result.remainder -= result[pool];
  }
  return Object.freeze(result);
}

/** Supply capital reservation, not a fee and not distributable revenue. */
export function reserveForSupply(totalSupply: bigint): bigint {
  amount(totalSupply);
  return (totalSupply * BigInt(ECONOMY_POLICY.bankSupplyReserveBps)) / BPS;
}

/** Subdivide only net Bank rewards, after authorized expenses. */
export function allocateBankRewards(net: bigint): { apex: bigint; executive: bigint; department: bigint; remainder: bigint } {
  amount(net);
  const apex = net * BigInt(ECONOMY_POLICY.bank.apex.rewardBps) / BPS;
  const executive = net * BigInt(ECONOMY_POLICY.bank.executive.rewardBps) / BPS;
  const department = net * BigInt(ECONOMY_POLICY.bank.department.rewardBps) / BPS;
  return Object.freeze({ apex, executive, department, remainder: net - apex - executive - department });
}

/** Strictly next UTC/Unix-aligned five-hour boundary, even at a boundary. */
export function nextCheckpoint(now: number): number {
  timestamp(now);
  const next = (Math.floor(now / EPOCH) + 1) * EPOCH;
  timestamp(next);
  return next;
}

export function settleWinnerTakeAll(
  entries: Array<{ playerId: string; amount: bigint }>,
  winnerId: string,
  feeBps: number,
): { gross: bigint; fee: bigint; payout: bigint; netProfit: bigint } {
  if (!Array.isArray(entries) || entries.length < 2 || entries.length > 5) {
    throw new Error("Matches require 2–5 players");
  }
  if (!Number.isSafeInteger(feeBps) || feeBps < 0 || feeBps > 10_000) {
    throw new Error("Explicit fee must be integer basis points in [0, 10000]");
  }
  identifier(winnerId);
  const ids = new Set<string>();
  let gross = 0n;
  let winnerStake: bigint | undefined;
  for (const entry of entries) {
    identifier(entry.playerId);
    amount(entry.amount);
    if (ids.has(entry.playerId)) throw new Error("Duplicate player");
    ids.add(entry.playerId);
    gross += entry.amount;
    if (entry.playerId === winnerId) winnerStake = entry.amount;
  }
  if (winnerStake === undefined) throw new Error("Winner must be an entrant");
  const fee = (gross * BigInt(feeBps)) / BPS;
  const payout = gross - fee;
  // netProfit is reporting only. Seasoned-funds eligibility credits the whole
  // payout because the returned stake passed through the game as well.
  return Object.freeze({ gross, fee, payout, netProfit: payout > winnerStake ? payout - winnerStake : 0n });
}

export interface FundedRevenueReceipt {
  readonly id: string;
  readonly kind: "game_fee";
  readonly amount: bigint;
  readonly receivedAt: number;
}

export interface RewardEpoch {
  readonly start: number;
  readonly end: number;
  readonly revenue: bigint;
  readonly allocation: Readonly<RevenueAllocation>;
  readonly grossBankRevenue: bigint;
  readonly bankExpensesDeducted: bigint;
  readonly netBankRewards: bigint;
  readonly bankExpenseCarry: bigint;
}

export interface AuthorizedBankExpense {
  readonly id: string;
  readonly amount: bigint;
  readonly approvedAt: number;
}

export interface RewardClaim {
  readonly id: string;
  readonly beneficiary: string;
  readonly pool: RevenuePool;
  readonly amount: bigint;
  readonly claimed: boolean;
}

export interface EconomyLedger {
  readonly checkpoint: number;
  readonly bankCapital: bigint;
  /** Includes pending revenue, accrued allocations, assigned claims and dust. */
  readonly rewardVault: bigint;
  /** Funded expense liabilities, NOT paid expenses or player rewards. */
  readonly bankExpenseVault: bigint;
  /** Unfunded authorized expense liability carried into subsequent epochs. */
  readonly bankExpenseCarry: bigint;
  readonly expenseIds: readonly string[];
  readonly expensePaymentIds: readonly string[];
  readonly pendingExpenses: readonly Readonly<AuthorizedBankExpense>[];
  readonly unassigned: Readonly<Record<RevenuePool, bigint>>;
  readonly remainder: bigint;
  readonly receiptIds: readonly string[];
  readonly pending: readonly Readonly<FundedRevenueReceipt>[];
  readonly epochs: readonly Readonly<RewardEpoch>[];
  readonly claims: readonly Readonly<RewardClaim>[];
}

function freezeLedger(state: EconomyLedger): EconomyLedger {
  return Object.freeze({
    ...state,
    unassigned: Object.freeze({ ...state.unassigned }),
    receiptIds: Object.freeze([...state.receiptIds]),
    expenseIds: Object.freeze([...state.expenseIds]),
    expensePaymentIds: Object.freeze([...state.expensePaymentIds]),
    pendingExpenses: Object.freeze(state.pendingExpenses.map((e) => Object.freeze({ ...e }))),
    pending: Object.freeze(state.pending.map((r) => Object.freeze({ ...r }))),
    epochs: Object.freeze(state.epochs.map((e) => Object.freeze({ ...e, allocation: Object.freeze({ ...e.allocation }) }))),
    claims: Object.freeze(state.claims.map((c) => Object.freeze({ ...c }))),
  });
}

/** Start of the first open epoch; historical imports require separate reconciliation. */
export function createLedger(start: number = 0): EconomyLedger {
  timestamp(start);
  if (start % EPOCH !== 0) throw new Error("Start must be an epoch boundary");
  return freezeLedger({ checkpoint: start, bankCapital: 0n, rewardVault: 0n,
    bankExpenseVault: 0n, bankExpenseCarry: 0n, expenseIds: [], expensePaymentIds: [], pendingExpenses: [],
    unassigned: emptyPools(), remainder: 0n, receiptIds: [], pending: [], epochs: [], claims: [] });
}

function newReceipt(state: EconomyLedger, id: string): void {
  identifier(id);
  if (state.receiptIds.includes(id)) throw new Error("Duplicate funding receipt");
}

/** Only verified, realized game fees. Deposits/principal/virtual cash/interest
 * assertions are intentionally not supported revenue sources in this core. */
export function receiveRevenue(state: EconomyLedger, receipt: FundedRevenueReceipt, now: number): EconomyLedger {
  newReceipt(state, receipt.id);
  amount(receipt.amount);
  timestamp(receipt.receivedAt);
  timestamp(now);
  if (receipt.kind !== "game_fee") throw new Error("Only realized game fees are revenue");
  if (receipt.receivedAt > now) throw new Error("Funding has not arrived");
  if (receipt.receivedAt < state.checkpoint) throw new Error("Cannot rewrite a closed epoch");
  return freezeLedger({ ...state, rewardVault: state.rewardVault + receipt.amount,
    receiptIds: [...state.receiptIds, receipt.id], pending: [...state.pending, receipt] });
}

/** Already funded supply capital only; never credits reward vault or liabilities.
 * Caller verifies the receipt's source and the approved supply reservation cap. */
export function receiveBankCapital(state: EconomyLedger, id: string, value: bigint): EconomyLedger {
  newReceipt(state, id);
  amount(value);
  return freezeLedger({ ...state, bankCapital: state.bankCapital + value,
    receiptIds: [...state.receiptIds, id] });
}

/** Accrual only, not payment or authority to extract funds. Caller must verify
 * independent expense approval, creditor, audit evidence and approval timestamp.
 * Closed epochs cannot be backdated or vested rewards clawed back. */
export function approveBankExpense(state: EconomyLedger, expense: AuthorizedBankExpense, now: number): EconomyLedger {
  identifier(expense.id);
  amount(expense.amount);
  timestamp(expense.approvedAt);
  timestamp(now);
  if (expense.amount === 0n) throw new Error("Expense must be positive");
  if (state.expenseIds.includes(expense.id)) throw new Error("Duplicate expense");
  if (expense.approvedAt > now || expense.approvedAt < state.checkpoint) throw new Error("Expense outside open accounting period");
  return freezeLedger({ ...state, expenseIds: [...state.expenseIds, expense.id],
    pendingExpenses: [...state.pendingExpenses, expense] });
}

/** Bookkeeping acknowledgement of an independently verified external payment;
 * no transfer is executed. Only already reserved expense funding can be debited.
 * Caller verifies payee/authorization and persists atomically with payment flow. */
export function recordBankExpensePayment(state: EconomyLedger, paymentId: string, value: bigint): EconomyLedger {
  identifier(paymentId);
  amount(value);
  if (state.expensePaymentIds.includes(paymentId)) throw new Error("Duplicate expense payment");
  if (value === 0n || value > state.bankExpenseVault) throw new Error("Expense payment lacks reserved backing");
  return freezeLedger({ ...state, bankExpenseVault: state.bankExpenseVault - value,
    expensePaymentIds: [...state.expensePaymentIds, paymentId] });
}

/** Accrue exactly the next epoch. Repeat explicitly to catch up missed epochs.
 * Half-open epochs [start,end) exclude funds received at/after their end.
 * No beneficiary allocation, payout or external transfer occurs here. */
export function accrueEpoch(state: EconomyLedger, end: number, now: number): EconomyLedger {
  timestamp(end);
  timestamp(now);
  if (end !== nextCheckpoint(state.checkpoint)) throw new Error("Epoch must be next and unaccrued");
  if (now < end) throw new Error("Cannot accrue early");
  const included = state.pending.filter((r) => r.receivedAt < end);
  const revenue = included.reduce((sum, r) => sum + r.amount, 0n);
  const grossAllocation = allocateRevenue(revenue);
  const expenses = state.bankExpenseCarry + state.pendingExpenses
    .filter((e) => e.approvedAt < end).reduce((sum, e) => sum + e.amount, 0n);
  const deducted = expenses < grossAllocation.bank ? expenses : grossAllocation.bank;
  const allocation = Object.freeze({ ...grossAllocation, bank: grossAllocation.bank - deducted });
  const unassigned = { ...state.unassigned };
  for (const pool of POOLS) unassigned[pool] += allocation[pool];
  return freezeLedger({ ...state, checkpoint: end, unassigned,
    rewardVault: state.rewardVault - deducted,
    bankExpenseVault: state.bankExpenseVault + deducted,
    bankExpenseCarry: expenses - deducted,
    pendingExpenses: state.pendingExpenses.filter((e) => e.approvedAt >= end),
    remainder: state.remainder + allocation.remainder,
    pending: state.pending.filter((r) => r.receivedAt >= end),
    epochs: [...state.epochs, { start: state.checkpoint, end, revenue, allocation,
      grossBankRevenue: grossAllocation.bank, bankExpensesDeducted: deducted,
      netBankRewards: allocation.bank, bankExpenseCarry: expenses - deducted }] });
}

/** Caller supplies an authorized entitlement; unresolved tier rules are not inferred. */
export function assignClaim(
  state: EconomyLedger, id: string, beneficiary: string, pool: RevenuePool, value: bigint,
): EconomyLedger {
  identifier(id);
  identifier(beneficiary);
  poolName(pool);
  amount(value);
  if (value === 0n) throw new Error("Claim must be positive");
  if (state.claims.some((c) => c.id === id)) throw new Error("Duplicate claim");
  if (value > state.unassigned[pool]) throw new Error("Unfunded entitlement");
  return freezeLedger({ ...state,
    unassigned: { ...state.unassigned, [pool]: state.unassigned[pool] - value },
    claims: [...state.claims, { id, beneficiary, pool, amount: value, claimed: false }] });
}

/** Exactly-once accounting debit, NOT a token transfer. Integrators must persist
 * this transition with an authorized, idempotent payout workflow atomically. */
export function claimReward(state: EconomyLedger, id: string, beneficiary: string): EconomyLedger {
  identifier(id);
  identifier(beneficiary);
  const claim = state.claims.find((c) => c.id === id);
  if (!claim || claim.beneficiary !== beneficiary) throw new Error("Unknown or unauthorized claim");
  if (claim.claimed) throw new Error("Already claimed");
  if (claim.amount > state.rewardVault) throw new Error("Insufficient reward backing");
  return freezeLedger({ ...state, rewardVault: state.rewardVault - claim.amount,
    claims: state.claims.map((c) => c.id === id ? { ...c, claimed: true } : c) });
}

/** Seasoned-funds eligibility is a restriction on available funds, not another
 * asset. Money becomes eligible only by passing through a settled match: the
 * settled payout (returned stake plus profit) is what was actually played.
 * A deposit that never entered a settled game stays ineligible. Callers must
 * consume the eligible portion they remove. */
export function seasonedFunds(available: bigint, existing: bigint, settledPayout: bigint): bigint {
  amount(available);
  amount(existing);
  amount(settledPayout);
  const seasoned = existing + settledPayout;
  return seasoned < available ? seasoned : available;
}
