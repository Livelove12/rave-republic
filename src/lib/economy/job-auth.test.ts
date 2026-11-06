import assert from "node:assert/strict";
import { it } from "node:test";
import { verifyJobAuthorization } from "./job-auth.ts";

it("requires an explicitly configured high-entropy cron secret", () => {
  assert.equal(verifyJobAuthorization("Bearer anything", undefined), false);
  assert.equal(verifyJobAuthorization("Bearer short", "short"), false);
  assert.equal(verifyJobAuthorization(null, "a".repeat(32)), false);
});
it("rejects malformed, wrong and oversized credentials", () => {
  const secret = "9f".repeat(32);
  assert.equal(verifyJobAuthorization(`Bearer ${secret}`, secret), true);
  assert.equal(verifyJobAuthorization(`Basic ${secret}`, secret), false);
  assert.equal(verifyJobAuthorization(`Bearer ${secret} `, secret), false);
  assert.equal(verifyJobAuthorization(`Bearer ${"0".repeat(64)}`, secret), false);
  assert.equal(verifyJobAuthorization("x".repeat(2048), secret), false);
});
