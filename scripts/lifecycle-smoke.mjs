import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";

// Development-only, unfunded game fixtures. No endpoint or auth bypass is added.
const base = process.env.SMOKE_URL || "http://localhost:8080";
await mkdir(new URL("../screenshots/", import.meta.url), { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  for (const width of [320, 375, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(base);
    await page.locator("#play-demo").click();
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await page.locator(".classic-desk").waitFor();
    await page.evaluate(async () => {
      const moduleUrl = performance.getEntriesByType("resource").map(entry => entry.name).findLast(url => url.includes("/src/lib/game/session.ts"));
      if (!moduleUrl) throw new Error("Development session required");
      const { useSession } = await import(moduleUrl);
      const { reduce } = await import("/src/lib/game/engine.ts");
      const state = structuredClone(useSession.getState().state);
      state.players.forEach(p => { p.isBot = false; });
      state.currentPlayerIndex = 0;
      state.players[0].position = 0;
      state.phase = "awaiting_roll";
      state.lastPath = null;
      state.pendingCard = null;
      state.extraRoll = false;
      state.houseRules.auctions = true;
      const actorId = state.players[0].id;
      const roll = reduce(state, { type: "roll" }, { actorId, now: Date.now(), diceOverride: [1, 2] });
      const declined = reduce(roll.state, { type: "decline_buy" }, { actorId, now: Date.now() });
      if (!declined.ok || !declined.state.auction) throw new Error("Auction fixture failed");
      useSession.getState().hydrate(declined.state, declined.state.auction.awaitingId);
      window.__lifecycleSession = useSession;
    });
    const amount = page.getByRole("spinbutton", { name: "Bid amount" }).filter({ visible: true });
    const up = page.getByRole("button", { name: "Increase bid by 5" }).filter({ visible: true });
    const down = page.getByRole("button", { name: "Decrease bid by 5" }).filter({ visible: true });
    const bid = page.getByRole("button", { name: "Bid", exact: true }).filter({ visible: true });
    await amount.waitFor();
    assert.equal(await amount.inputValue(), "0");
    assert.equal(await down.isDisabled(), true);
    assert.equal(await bid.isDisabled(), true);
    await up.click();
    assert.equal(await amount.inputValue(), "5");
    await up.click();
    assert.equal(await amount.inputValue(), "10");
    await down.click();
    assert.equal(await amount.inputValue(), "5");
    await bid.click();
    await page.evaluate(() => {
      const session = window.__lifecycleSession;
      const state = session.getState().state;
      if (state.auction.highBid !== 5) throw new Error("Bid was not applied");
      session.getState().hydrate(state, state.auction.awaitingId);
    });
    await amount.waitFor();
    assert.equal(await amount.inputValue(), "5", "next bidder starts at the current bid");
    assert.equal(await down.isDisabled(), true);
    assert.equal(await bid.isDisabled(), true);
    await up.click();
    assert.equal(await amount.inputValue(), "10");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    await page.screenshot({ path: new URL(`../screenshots/auction-${width}.png`, import.meta.url).pathname, fullPage: true });
    assert.deepEqual(errors, []);
    console.log(`PASS ${width}px: current bid baseline, +/-5, floor, legal submission, next bidder reset, no overflow/errors`);
    if (width === 1440) {
      // Advance the browser's existing shot clock, not an added short timeout.
      // No production clock override or server endpoint is introduced.
      await page.clock.install({ time: new Date() });
      await page.evaluate(async () => {
        const session = window.__lifecycleSession;
        const { reduce } = await import("/src/lib/game/engine.ts");
        const current = session.getState().state;
        const actorId = current.players[0].id;
        const result = reduce(current, {
          type: "start", players: current.players.map(p => ({ ...p, isBot: false })), mode: "normal",
          houseRules: { auctions: false, freeParkingJackpot: false }, hostId: actorId, roomCode: "CLOCK", seed: 42,
        }, { actorId, now: Date.now() });
        session.getState().hydrate(result.state, actorId);
      });
      await page.clock.runFor(89_999);
      assert.equal(await page.evaluate(() => !!window.__lifecycleSession.getState().state.players[0].inactivity), false);
      await page.clock.runFor(15_000);
      const timed = await page.evaluate(() => {
        const state = window.__lifecycleSession.getState().state;
        return { count: state.players[0].inactivity?.consecutiveAutoTurns, current: state.currentPlayerIndex, deadline: state.turnDeadline, now: Date.now() };
      });
      assert.equal(timed.count, 1);
      assert.equal(timed.current, 1);
      assert.ok(timed.deadline > timed.now, "the next human gets their own normal clock");
      assert.deepEqual(errors, []);
      console.log("PASS browser clock: no automatic action at 89,999ms; existing expiry completes one automatic turn and gives the next player their own clock");
    }
    await page.close();
  }
} finally { await browser.close(); }
