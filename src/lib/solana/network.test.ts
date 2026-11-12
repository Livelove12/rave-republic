import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { assertWageringEnabled, explorerAddress, formatUnits, isSolanaAddress, networkConfig, readChainBalances } from "./network.ts";

const owner = "11111111111111111111111111111111";
const mint = "So11111111111111111111111111111111111111112";
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe("real Solana read-only boundary", () => {
  it("defaults to devnet and never invents a mint", () => {
    const c = networkConfig({});
    assert.equal(c.network, "devnet");
    assert.equal(c.mint, null);
    assert.throws(() => networkConfig({ VITE_SOLANA_NETWORK: "rave-local" }));
    assert.throws(() => networkConfig({ VITE_SOLANA_RPC_URL: "http://example.com" }));
    assert.throws(() => networkConfig({ VITE_SOLANA_TOKEN_MINT: "fake" }));
  });
  it("checks the decoded address length", () => {
    assert.equal(isSolanaAddress(owner), true);
    assert.equal(isSolanaAddress(mint), true);
    assert.equal(isSolanaAddress("1".repeat(33)), false);
    assert.equal(isSolanaAddress("z".repeat(44)), false);
    assert.equal(isSolanaAddress("0".repeat(32)), false);
  });
  it("formats token integers without floating point rounding", () => {
    assert.equal(formatUnits(123456789123456789n, 9), "123456789.123456789");
    assert.equal(formatUnits(1n, 9), "0.000000001");
    assert.equal(formatUnits(1000000000n, 9), "1");
    assert.equal(formatUnits(0n, 6), "0");
    assert.throws(() => formatUnits(-1n, 9));
  });
  it("refuses an RPC serving the wrong network", async () => {
    globalThis.fetch = async () => Response.json({ result: "wrong-chain" });
    await assert.rejects(readChainBalances(networkConfig({}), owner), /network mismatch/);
  });
  it("requires the full genesis hash, not a truncated prefix", async () => {
    // Regression: the previous constants dropped the hash suffix, so a real
    // devnet RPC was rejected as a mismatch and balances never loaded.
    globalThis.fetch = async () => Response.json({ result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1" });
    await assert.rejects(readChainBalances(networkConfig({}), owner), /network mismatch/);
  });
  it("reads actual RPC values and aggregates all token accounts", async () => {
    globalThis.fetch = async (_url, options) => {
      const { method } = JSON.parse(String(options?.body)) as { method: string };
      if (method === "getGenesisHash") return Response.json({ result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" });
      if (method === "getBalance") return Response.json({ result: { context: { slot: 42 }, value: 1234567890 } });
      assert.equal(method, "getTokenAccountsByOwner");
      const account = (amount: string) => ({ account: { data: { parsed: { info: { owner, mint, tokenAmount: { amount, decimals: 6 } } } } } });
      return Response.json({ result: { value: [account("1000001"), account("2000000")] } });
    };
    assert.deepEqual(await readChainBalances(networkConfig({ VITE_SOLANA_TOKEN_MINT: mint }), owner), { sol: "1.23456789", token: "3.000001", slot: 42 });
  });
  it("surfaces RPC errors instead of showing a fake zero balance", async () => {
    globalThis.fetch = async () => Response.json({ error: { message: "Rate limited" } });
    await assert.rejects(readChainBalances(networkConfig({}), owner), /Rate limited/);
  });
  it("links only validated real addresses on the chosen explorer network", () => {
    assert.match(explorerAddress(owner, "devnet"), /cluster=devnet$/);
    assert.ok(!explorerAddress(owner, "mainnet-beta").includes("cluster="));
    assert.throws(() => explorerAddress("javascript:bad", "devnet"));
  });
  it("fails closed for real wagers", () => {
    assert.throws(assertWageringEnabled, /not live/);
  });
});
