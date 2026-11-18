import test from "node:test";
import assert from "node:assert/strict";
import { cancelOverdraft, quoteOverdraft, reserveOverdraft, settleOverdraft, type GameWallet } from "./overdraft.ts";

const wallet = (eligible = 100_000_000n): GameWallet => ({ eligible, reserved: 0n, overdraft: null });

test("100 eligible USDC supports 20 borrowed and reserves 20.40; zero payout still repays in full", () => {
  const opened = reserveOverdraft(wallet(), "match");
  assert.equal(opened.gameplayPrincipal, 20_000_000n);
  assert.equal(opened.wallet.eligible, 79_600_000n);
  assert.equal(opened.wallet.reserved, 20_400_000n);
  assert.throws(() => reserveOverdraft(opened.wallet, "second"), /already open/);
  const closed = settleOverdraft(opened.wallet, "match", 0n);
  assert.equal(closed.principalRepaid, 20_000_000n);
  assert.equal(closed.interestPaid, 400_000n);
  assert.deepEqual(closed.wallet, wallet(79_600_000n));
  assert.throws(() => settleOverdraft(closed.wallet, "match", 0n), /open overdraft/);
});

test("small payout is credited independently of repayment; normal-wallet funds do not qualify", () => {
  assert.throws(() => quoteOverdraft(wallet(0n)), /20%/);
  const opened = reserveOverdraft(wallet(), "match");
  assert.equal(settleOverdraft(opened.wallet, "match", 12_000_000n).wallet.eligible, 91_600_000n);
  assert.throws(() => settleOverdraft(opened.wallet, "other", 0n), /Matching/);
  assert.deepEqual(cancelOverdraft(opened.wallet, "match"), wallet());
});

test("no unlock threshold, integer-atom interest, exact cap and large balances", () => {
  assert.deepEqual(quoteOverdraft(wallet(5n)), { principal: 1n, interest: 1n, reserve: 2n });
  assert.throws(() => quoteOverdraft(wallet(), 20_000_001n), /20%/);
  assert.throws(() => quoteOverdraft(wallet(-1n)), /Invalid/);
  const large = 10n ** 40n;
  assert.equal(quoteOverdraft(wallet(large)).principal, large / 5n);
  const opened = reserveOverdraft(wallet(), "match");
  assert.throws(() => settleOverdraft({ ...opened.wallet, reserved: 1n }, "match", 0n), /Unbacked/);
});
