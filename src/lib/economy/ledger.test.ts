import test from "node:test";
import assert from "node:assert/strict";
import { ECONOMY_POLICY } from "./policy.ts";
import { allocateRevenue, reserveForSupply, nextCheckpoint, settleWinnerTakeAll,
  createLedger, receiveRevenue, receiveBankCapital, accrueEpoch, assignClaim,
  claimReward, seasonedFunds, allocateBankRewards, approveBankExpense,
  recordBankExpensePayment } from "./ledger.ts";
import type { EconomyLedger, FundedRevenueReceipt } from "./ledger.ts";

const E = 5 * 60 * 60 * 1000;
const entries = [{ playerId: "a", amount: 100n }, { playerId: "b", amount: 100n }];
const receipt = (id: string, amount = 100n, receivedAt = 0): FundedRevenueReceipt =>
  ({ id, kind: "game_fee", amount, receivedAt });
function funded(): EconomyLedger {
  return accrueEpoch(receiveRevenue(createLedger(), receipt("fee"), 0), E, E);
}
function assertBacked(state: EconomyLedger): void {
  const pending = state.pending.reduce((n, r) => n + r.amount, 0n);
  const unassigned = Object.values(state.unassigned).reduce((a, b) => a + b, 0n);
  const claims = state.claims.filter((c) => !c.claimed).reduce((n, c) => n + c.amount, 0n);
  assert.equal(state.rewardVault, pending + unassigned + claims + state.remainder);
}

test("10% supply capital is separate from 40% fee revenue; no burn or daily bonus", () => {
  assert.equal(reserveForSupply(1000n), 100n);
  assert.equal(reserveForSupply(19n), 1n);
  assert.deepEqual(allocateRevenue(1000n), { bank: 400n, mayor: 50n, community: 250n, house: 300n, remainder: 0n });
  assert.equal(ECONOMY_POLICY.dailyBonusEnabled, false);
  assert.equal(Object.keys(allocateRevenue(100n)).some((k) => /burn|bonus/i.test(k)), false);
  for (const n of [0n, 1n, 2n, 19n, 99n, 10n ** 100n]) {
    assert.equal(Object.values(allocateRevenue(n)).reduce((a, b) => a + b, 0n), n);
  }
  assert.deepEqual(allocateRevenue(3n), { bank: 1n, mayor: 0n, community: 0n, house: 0n, remainder: 2n });
  assert.throws(() => allocateRevenue(-1n));
  assert.throws(() => reserveForSupply(-1n));
  assert.throws(() => allocateRevenue(1 as unknown as bigint));
});

test("strict five-hour boundaries and invalid/overflow timestamps", () => {
  assert.equal(ECONOMY_POLICY.rewardEpochMs, E);
  assert.equal(nextCheckpoint(0), E);
  assert.equal(nextCheckpoint(E - 1), E);
  assert.equal(nextCheckpoint(E), E * 2);
  for (const n of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER]) assert.throws(() => nextCheckpoint(n));
  assert.throws(() => createLedger(1));
});

test("winner takes all after explicit fee; returned stake is not profit", () => {
  assert.deepEqual(settleWinnerTakeAll(entries, "a", 500), { gross: 200n, fee: 10n, payout: 190n, netProfit: 90n });
  assert.equal(settleWinnerTakeAll(entries, "a", 0).payout, 200n);
  assert.equal(settleWinnerTakeAll(entries, "a", 10000).netProfit, 0n);
  assert.equal(settleWinnerTakeAll([{ playerId: "a", amount: 1n }, { playerId: "b", amount: 0n }], "a", 1).fee, 0n);
  for (let count = 2; count <= 5; count++) {
    const players = Array.from({ length: count }, (_, i) => ({ playerId: String(i), amount: 10n ** 40n }));
    const result = settleWinnerTakeAll(players, "0", 499);
    assert.equal(result.gross, result.fee + result.payout);
    assert.equal(result.netProfit, result.payout - players[0]!.amount);
  }
});

test("invalid match inputs, duplicate entrants, missing/unexpected fees rejected", () => {
  for (const fee of [-1, 10001, 1.5, NaN, Infinity, undefined]) {
    assert.throws(() => settleWinnerTakeAll(entries, "a", fee as number));
  }
  for (const count of [0, 1, 6]) {
    assert.throws(() => settleWinnerTakeAll(Array.from({ length: count }, (_, i) => ({ playerId: String(i), amount: 1n })), "0", 0));
  }
  assert.throws(() => settleWinnerTakeAll(entries, "missing", 0));
  assert.throws(() => settleWinnerTakeAll(entries, "", 0));
  assert.throws(() => settleWinnerTakeAll([entries[0]!, entries[0]!], "a", 0));
  assert.throws(() => settleWinnerTakeAll([{ playerId: "a", amount: -1n }, entries[1]!], "a", 0));
});

test("capital cannot fund rewards; all receipt IDs globally deduplicated", () => {
  const state = receiveBankCapital(createLedger(), "capital", 1000n);
  assert.equal(state.bankCapital, 1000n);
  assert.equal(state.rewardVault, 0n);
  assert.throws(() => receiveRevenue(state, receipt("capital"), 0));
  assert.throws(() => receiveBankCapital(state, "capital", 1n));
  assert.throws(() => receiveBankCapital(state, "negative", -1n));
  assert.throws(() => assignClaim(state, "claim", "alice", "bank", 1n));
  const feeState = receiveRevenue(state, receipt("fee"), 0);
  assert.throws(() => receiveBankCapital(feeState, "fee", 10n));
  assert.throws(() => receiveRevenue(feeState, receipt("fee"), 0));
  assertBacked(feeState);
});

test("deposits, principal, interest assertions and virtual cash are not fee income", () => {
  const state = createLedger();
  for (const kind of ["deposit", "principal", "interest", "match_cash", "asset_sale"]) {
    assert.throws(() => receiveRevenue(state, { ...receipt(kind), kind } as unknown as FundedRevenueReceipt, 0));
  }
  assert.throws(() => receiveRevenue(state, receipt("negative", -1n), 0));
  assert.throws(() => receiveRevenue(state, receipt("future", 1n, 1), 0));
  assert.throws(() => receiveRevenue(state, receipt("", 1n), 0));
  assert.equal(state.rewardVault, 0n);
});

test("immutable exactly-once accrual, sequential catch-up and no future funding leakage", () => {
  const initial = createLedger();
  let state = receiveRevenue(initial, receipt("first", 100n, E - 1), E - 1);
  state = receiveRevenue(state, receipt("boundary", 200n, E), E);
  state = receiveRevenue(state, receipt("later", 300n, E * 2 + 1), E * 3);
  assert.throws(() => accrueEpoch(state, E, E - 1));
  assert.throws(() => accrueEpoch(state, E * 2, E * 3));
  assert.throws(() => assignClaim(state, "early", "alice", "bank", 1n));
  const first = accrueEpoch(state, E, E * 3);
  assert.equal(first.epochs[0]!.revenue, 100n);
  assert.equal(first.pending.length, 2);
  assert.equal(first.unassigned.bank, 40n);
  assert.throws(() => accrueEpoch(first, E, E * 3));
  assert.throws(() => receiveRevenue(first, receipt("late", 1n, E - 1), E * 3));
  const second = accrueEpoch(first, E * 2, E * 3);
  const third = accrueEpoch(second, E * 3, E * 3);
  assert.deepEqual(third.epochs.map((e) => e.revenue), [100n, 200n, 300n]);
  assert.equal(third.rewardVault, 600n);
  assert.equal(initial.rewardVault, 0n);
  assert.equal(state.epochs.length, 0);
  assert.equal(first.epochs.length, 1);
  assert.ok(Object.isFrozen(third.epochs[0]!.allocation));
  assert.throws(() => { (third.unassigned as { bank: bigint }).bank = 0n; });
  for (const s of [initial, state, first, second, third]) assertBacked(s);
});

test("empty epochs accrue zero and historical snapshots cannot be rewritten", () => {
  const state = accrueEpoch(createLedger(), E, E);
  assert.equal(state.epochs[0]!.revenue, 0n);
  const r = receipt("r", 3n, E);
  const received = receiveRevenue(state, r, E);
  (r as { amount: bigint }).amount = 999n;
  const next = accrueEpoch(received, E * 2, E * 2);
  assert.equal(next.epochs[1]!.revenue, 3n);
  assert.equal(next.remainder, 2n);
  assert.equal(next.unassigned.house, 0n);
  assertBacked(next);
});

test("claims use funded accrued pool liabilities exactly once, with atomic failures", () => {
  const base = receiveBankCapital(funded(), "capital", 1000n);
  const assigned = assignClaim(base, "c", "alice", "bank", 40n);
  assert.equal(assigned.rewardVault, 100n);
  assert.equal(assigned.unassigned.bank, 0n);
  assert.throws(() => assignClaim(assigned, "c", "alice", "mayor", 1n));
  assert.throws(() => assignClaim(assigned, "other", "alice", "bank", 1n));
  assert.throws(() => assignClaim(base, "zero", "alice", "bank", 0n));
  assert.throws(() => assignClaim(base, "negative", "alice", "bank", -1n));
  assert.throws(() => assignClaim(base, "bad", "alice", "invalid" as "bank", 1n));
  assert.throws(() => claimReward(assigned, "c", "mallory"));
  assert.throws(() => claimReward(assigned, "missing", "alice"));
  const claimed = claimReward(assigned, "c", "alice");
  assert.equal(claimed.rewardVault, 60n);
  assert.equal(claimed.bankCapital, 1000n);
  assert.throws(() => claimReward(claimed, "c", "alice"));
  assert.throws(() => claimReward({ ...assigned, rewardVault: 0n }, "c", "alice"));
  assert.equal(assigned.claims[0]!.claimed, false);
  for (const s of [base, assigned, claimed]) assertBacked(s);
});

test("only money that passed through a settled match becomes seasoned, capped by available backing", () => {
  const settled = settleWinnerTakeAll(entries, "a", 500);
  // The winner receives 190: 100 returned stake plus 90 profit. All of it was
  // played, so all of it is seasoned. Profit alone is not the gate.
  assert.equal(seasonedFunds(settled.payout, 0n, settled.payout), 190n);
  assert.equal(seasonedFunds(50n, 10n, 190n), 50n);
  assert.equal(seasonedFunds(0n, 10n, 190n), 0n);
  // A fresh deposit that never entered a settled match stays unseasoned.
  assert.equal(seasonedFunds(500n, 0n, 0n), 0n);
  assert.throws(() => seasonedFunds(-1n, 0n, 0n));
  assert.throws(() => seasonedFunds(1n, -1n, 0n));
  assert.throws(() => seasonedFunds(1n, 0n, -1n));
});

test("gross Bank 40 less approved expenses 10 yields net 30 before class subdivision", () => {
  let state = receiveRevenue(createLedger(), receipt("fees"), 0);
  state = approveBankExpense(state, { id: "invoice", amount: 10n, approvedAt: 0 }, 0);
  assert.equal(state.bankExpenseVault, 0n); // Approval is not funding/payment.
  state = accrueEpoch(state, E, E);
  const epoch = state.epochs[0]!;
  assert.equal(epoch.grossBankRevenue, 40n);
  assert.equal(epoch.bankExpensesDeducted, 10n);
  assert.equal(epoch.netBankRewards, 30n);
  assert.deepEqual(allocateBankRewards(epoch.netBankRewards), { apex: 12n, executive: 9n, department: 9n, remainder: 0n });
  assert.deepEqual(state.unassigned, { bank: 30n, mayor: 5n, community: 25n, house: 30n });
  assert.equal(state.rewardVault, 90n);
  assert.equal(state.bankExpenseVault, 10n);
  assert.equal(state.bankExpenseCarry, 0n);
  assert.throws(() => assignClaim(state, "too-much", "alice", "bank", 31n));
  assertBacked(state);
  const paid = recordBankExpensePayment(state, "payment", 10n);
  assert.equal(paid.bankExpenseVault, 0n);
  assert.equal(paid.rewardVault, 90n);
  assert.equal(state.bankExpenseVault, 10n);
  assert.throws(() => recordBankExpensePayment(paid, "payment", 10n));
  assert.throws(() => recordBankExpensePayment(paid, "unfunded", 1n));
});

test("excess expenses carry forward, funded reserve is not deducted twice or subsidized", () => {
  let state = receiveBankCapital(createLedger(), "capital", 1000n);
  state = receiveRevenue(state, receipt("first"), 0);
  state = approveBankExpense(state, { id: "invoice", amount: 65n, approvedAt: 0 }, 0);
  assert.throws(() => approveBankExpense(state, { id: "invoice", amount: 65n, approvedAt: 0 }, 0));
  state = accrueEpoch(state, E, E);
  assert.equal(state.unassigned.bank, 0n);
  assert.equal(state.bankExpenseVault, 40n);
  assert.equal(state.bankExpenseCarry, 25n);
  assert.equal(state.epochs[0]!.bankExpenseCarry, 25n);
  state = receiveRevenue(state, receipt("second", 100n, E), E);
  state = accrueEpoch(state, E * 2, E * 2);
  assert.equal(state.epochs[1]!.bankExpensesDeducted, 25n);
  assert.equal(state.epochs[1]!.netBankRewards, 15n);
  assert.equal(state.bankExpenseVault, 65n);
  assert.equal(state.bankExpenseCarry, 0n);
  assert.equal(state.bankCapital, 1000n);
  assert.deepEqual(state.unassigned, { bank: 15n, mayor: 10n, community: 50n, house: 60n });
  assert.throws(() => approveBankExpense(state, { id: "invoice", amount: 65n, approvedAt: E * 2 }, E * 2));
  const unchanged = accrueEpoch(state, E * 3, E * 3);
  assert.equal(unchanged.bankExpenseVault, 65n);
  assert.equal(unchanged.epochs[2]!.bankExpensesDeducted, 0n);
  assertBacked(unchanged);
});

test("expense cutoffs protect vested claims and reject invalid approvals/payments", () => {
  let state = funded();
  state = assignClaim(state, "vested", "alice", "bank", 40n);
  assert.throws(() => approveBankExpense(state, { id: "backdate", amount: 10n, approvedAt: E - 1 }, E));
  assert.throws(() => approveBankExpense(state, { id: "future", amount: 10n, approvedAt: E + 1 }, E));
  for (const value of [0n, -1n]) {
    assert.throws(() => approveBankExpense(state, { id: "invalid", amount: value, approvedAt: E }, E));
    assert.throws(() => recordBankExpensePayment(state, "invalid", value));
  }
  state = approveBankExpense(state, { id: "new", amount: 50n, approvedAt: E * 2 }, E * 2);
  state = receiveRevenue(state, receipt("next-fee", 100n, E), E);
  state = accrueEpoch(state, E * 2, E * 2);
  assert.equal(state.epochs[1]!.bankExpensesDeducted, 0n); // Boundary expense belongs to next epoch.
  state = accrueEpoch(state, E * 3, E * 3);
  assert.equal(state.bankExpenseCarry, 50n); // No new revenue: cannot raid vested rewards.
  assert.equal(state.bankExpenseVault, 0n);
  assert.equal(claimReward(state, "vested", "alice").rewardVault, 160n);
  assertBacked(state);
  assert.throws(() => allocateBankRewards(-1n));
  assert.equal(Object.values(allocateBankRewards(1n)).reduce((a, b) => a + b, 0n), 1n);
});
