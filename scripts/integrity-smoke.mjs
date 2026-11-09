import assert from "node:assert/strict";
import { chromium } from "playwright";

// Development-only integration test of the practice API. No wallet signing,
// tokens or production authentication bypasses. Real financial APIs must reject
// the shared preview identity used by the existing practice server functions.
const base = process.env.SMOKE_URL || "http://localhost:8080";
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const page = await browser.newPage();
  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.locator("#play-demo").waitFor();
  const result = await page.evaluate(async () => {
    const api = await import("/src/lib/rave/api.ts");
    let started;
    try { started = await api.dropInStreet({ data: { name: "Integrity Test", token: "hat", advance: false } }); }
    catch (error) {
      if (!String(error).includes("Unauthorized")) throw error;
      let financialDenied = false;
      let proofDenied = false;
      let wagerQuoteDenied = false;
      let wagerCommitDenied = false;
      let basketWithdrawalDenied = false;
      let basketMarketDenied = false;
      try { const account = await import("/src/lib/economy/account-api.ts"); await account.getEconomyAccount(); } catch { financialDenied = true; }
      try { const wallet = await import("/src/lib/solana/phantom.ts"); await wallet.requestWalletChallenge({ data: { pubkey: "11111111111111111111111111111111" } }); } catch { proofDenied = true; }
      const wagers = await import("/src/lib/economy/wager-api.ts");
      try { await wagers.quoteWagerEntry({ data: { roomId: "FORGED", mint: "11111111111111111111111111111111", tokenVersion: "v1" } }); } catch { wagerQuoteDenied = true; }
      try { await wagers.commitWagerEntry({ data: { quoteId: crypto.randomUUID(), signature: "1".repeat(64), name: "forged", token: "hat" } }); } catch { wagerCommitDenied = true; }
      const basket = await import("/src/lib/economy/account-api.ts");
      try { await basket.withdrawBasketFunds({ data: { requestId: crypto.randomUUID(), network: "mainnet-beta", mint: "11111111111111111111111111111111", amount: "1", destination: "11111111111111111111111111111111" } }); } catch { basketWithdrawalDenied = true; }
      try { await basket.getBasketMarketValues(); } catch { basketMarketDenied = true; }
      return { signedOut: true, financialDenied, proofDenied, wagerQuoteDenied, wagerCommitDenied, basketWithdrawalDenied, basketMarketDenied };
    }
    if (!started.ok) throw new Error(started.error);
    const roomId = started.roomId;
    const current = await api.getMatch({ data: { roomId } });
    if (!current.ok) throw new Error(current.error);
    const request = { roomId, actionId: crypto.randomUUID(), expectedRevision: current.match.actionRevision, action: { type: "rename", name: "Integrity Verified" } };
    const first = await api.playAction({ data: request });
    const repeated = await api.playAction({ data: request });
    const stale = await api.playAction({ data: { ...request, actionId: crypto.randomUUID(), action: { type: "rename", name: "Forged stale move" } } });
    let injectedRejected = false;
    try { await api.playAction({ data: { ...request, actionId: crypto.randomUUID(), actorId: "other-player", action: { type: "roll", dice: [6, 6] } } }); }
    catch { injectedRejected = true; }
    let accountRejected = false;
    try { const account = await import("/src/lib/economy/account-api.ts"); await account.getEconomyAccount(); }
    catch { accountRejected = true; }
    let walletProofRejected = false;
    try { const wallet = await import("/src/lib/solana/phantom.ts"); await wallet.requestWalletChallenge({ data: { pubkey: "11111111111111111111111111111111" } }); }
    catch { walletProofRejected = true; }
    return { first, repeated, stale, injectedRejected, accountRejected, walletProofRejected };
  });
  if (result.signedOut) {
    assert.equal(result.financialDenied, true);
    assert.equal(result.proofDenied, true);
    assert.equal(result.wagerQuoteDenied, true);
    assert.equal(result.wagerCommitDenied, true);
    assert.equal(result.basketWithdrawalDenied, true);
    assert.equal(result.basketMarketDenied, true);
    console.log("PASS signed-out requests cannot create authenticated matches, access financial accounts, or link payout wallets");
    console.log("PASS signed-out multi-token quote and forged-signature entry requests are rejected before funding/seat credit");
    console.log("PASS signed-out basket withdrawal and private market-balance requests are rejected");
    console.log("SKIP authenticated HTTP replay flow: a real test session is required; no authentication bypass was installed");
  } else {
  assert.equal(result.first.ok, true);
  assert.deepEqual(result.repeated, result.first);
  assert.equal(result.first.currencyMode, "practice_gc");
  assert.equal(result.first.state.rng, 0);
  assert.deepEqual(result.first.state.chanceDeck, []);
  assert.deepEqual(result.first.state.chestDeck, []);
  assert.equal(result.stale.ok, false);
  assert.match(result.stale.error, /Stale/);
  assert.equal(result.injectedRejected, true);
  assert.equal(result.accountRejected, true);
  assert.equal(result.walletProofRejected, true);
  console.log("PASS server actions: immutable replay response, revision checks, strict payloads, private randomness, practice/financial identity isolation");
  }
} finally { await browser.close(); }
