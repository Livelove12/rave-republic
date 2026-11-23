import assert from "node:assert/strict";
import { afterEach, it } from "node:test";
import { handleEconomyJob } from "./jobs.server.ts";
import { paymentAdapters } from "./payment-adapters.server.ts";

const originalSecret = process.env.CRON_SECRET;
afterEach(() => {
  if (originalSecret === undefined) delete process.env.CRON_SECRET;
  else process.env.CRON_SECRET = originalSecret;
});
it("fails closed before database access when job authorization is not configured", async () => {
  delete process.env.CRON_SECRET;
  const response = await handleEconomyJob(new Request("https://example.com/api/economy/jobs"));
  assert.equal(response.status, 503);
});
it("rejects callers without the cron secret and never accepts client winner proofs", async () => {
  process.env.CRON_SECRET = "a".repeat(64);
  const response = await handleEconomyJob(new Request("https://example.com/api/economy/jobs", { method: "POST", body: JSON.stringify({ winnerId: "attacker", payout: "99999" }) }));
  assert.equal(response.status, 401);
});
it("reports the missing real escrow adapter rather than claiming to pay users", async () => {
  process.env.CRON_SECRET = "a".repeat(64);
  const response = await handleEconomyJob(new Request("https://example.com/api/economy/jobs", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).enabled, false);
  const adapters = paymentAdapters();
  assert.equal(adapters.asset, null);
  assert.equal(adapters.overdrafts?.enabled, false);
  assert.equal(adapters.overdrafts?.onchainIdempotency, false);
  await assert.rejects(adapters.overdrafts!.submit({ operationId: "x", userId: "x", matchId: "x", principal: "1", signature: null }), /token mint/);
  await assert.rejects(adapters.submitWithdrawal({ operationId: "x", userId: "x", amount: "1", feeAtoms: "0", destination: "x", signature: null }), /token mint/);
});
