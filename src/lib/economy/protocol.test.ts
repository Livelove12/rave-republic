import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ECONOMY_POLICY, cardEarningBps } from "./policy.ts";
import { acquireCard, createCardRegistry } from "./cards.ts";
import { accrueEpoch, allocateBankRewards, approveBankExpense, assignClaim, claimReward, createLedger, seasonedFunds, receiveBankCapital, receiveRevenue, reserveForSupply, settleWinnerTakeAll } from "./ledger.ts";

describe("approved economy integration (no custody or token transfers)", () => {
  it("counts card penalties per active pool group with no cumulative extra-card penalty", () => {
    for (const count of [1, 2, 3, 4, 5, 200]) {
      const rates = Array.from({ length: count }, (_, index) => cardEarningBps(index, count));
      assert.deepEqual(rates, Array.from({ length: count }, (_, index) => count < 3 ? 10000 : index < 3 ? 9500 : 9800));
    }
    assert.throws(() => cardEarningBps(3, 3), /Invalid/);
    assert.throws(() => cardEarningBps(0, 0), /Invalid/);
  });
  it("keeps supply capital, winner profit, expenses and each reward pool separate", () => {
    const match = settleWinnerTakeAll(["a", "b", "c", "d"].map((playerId) => ({ playerId, amount: 10_000n })), "a", 500);
    assert.deepEqual(match, { gross: 40_000n, fee: 2_000n, payout: 38_000n, netProfit: 28_000n });
    const reserve = reserveForSupply(1_000_000n);
    let ledger = receiveBankCapital(createLedger(), "verified-supply-allocation", reserve);
    ledger = receiveRevenue(ledger, { id: "verified-match-fee", kind: "game_fee", amount: match.fee, receivedAt: 1_000 }, 1_000);
    ledger = approveBankExpense(ledger, { id: "approved-expense", amount: 300n, approvedAt: 2_000 }, 2_000);
    ledger = accrueEpoch(ledger, ECONOMY_POLICY.rewardEpochMs, ECONOMY_POLICY.rewardEpochMs);
    assert.equal(ledger.bankCapital, 100_000n);
    assert.equal(ledger.epochs[0]!.grossBankRevenue, 800n);
    assert.equal(ledger.bankExpenseVault, 300n);
    assert.deepEqual(ledger.unassigned, { bank: 500n, mayor: 100n, community: 500n, house: 600n });
    assert.deepEqual(allocateBankRewards(ledger.unassigned.bank), { apex: 200n, executive: 150n, department: 150n, remainder: 0n });
    assert.equal(ledger.rewardVault + ledger.bankExpenseVault, match.fee);

    const acquired = acquireCard(createCardRegistry(), "a", { owner: "a", kind: "apex", serial: 1 }, {
      owner: "a", provenance: "verified-settled-winnings", eligibleEarnings: seasonedFunds(match.payout, 0n, match.payout),
      deposits: 0n, principal: 0n, reserve,
    }, 10_000n);
    assert.equal(acquired.ok, true);
    if (!acquired.ok) return;
    assert.equal(acquired.balance.eligibleEarnings, 28_000n);
    assert.equal(acquired.balance.reserve, reserve);
    assert.equal(ledger.bankCapital, reserve);
    // Claim assignment still requires a trusted entitlement calculation.
    ledger = assignClaim(ledger, "verified-entitlement", "bank-holder", "bank", 200n);
    ledger = claimReward(ledger, "verified-entitlement", "bank-holder");
    assert.equal(ledger.rewardVault, 1_500n);
    assert.equal(ledger.bankCapital, reserve);
    assert.throws(() => claimReward(ledger, "verified-entitlement", "bank-holder"), /claimed/);
  });

  it("never subsidizes Bank expense shortfalls from other pools or reserved supply", () => {
    let ledger = receiveBankCapital(createLedger(), "reserve", 100_000n);
    ledger = receiveRevenue(ledger, { id: "fee", kind: "game_fee", amount: 1_000n, receivedAt: 1 }, 1);
    ledger = approveBankExpense(ledger, { id: "expense", amount: 500n, approvedAt: 2 }, 2);
    ledger = accrueEpoch(ledger, ECONOMY_POLICY.rewardEpochMs, ECONOMY_POLICY.rewardEpochMs);
    assert.deepEqual(ledger.unassigned, { bank: 0n, mayor: 50n, community: 250n, house: 300n });
    assert.equal(ledger.bankExpenseCarry, 100n);
    assert.equal(ledger.bankCapital, 100_000n);
    assert.equal(ledger.bankExpenseVault, 400n);
    assert.throws(() => assignClaim(ledger, "unsupported-bank-reward", "owner", "bank", 1n), /Unfunded/);
  });

  it("adds no daily bonus or live loans and does not set a token or match fee", () => {
    assert.equal(ECONOMY_POLICY.dailyBonusEnabled, false);
    assert.equal(ECONOMY_POLICY.loansEnabled, false);
    assert.equal(ECONOMY_POLICY.tokenTransactionsEnabled, false);
    assert.ok(!("burnBps" in ECONOMY_POLICY));
    assert.ok(!("matchFeeBps" in ECONOMY_POLICY));
    assert.equal(ECONOMY_POLICY.communityLifetimeSupply, 200);
  });
});
