import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";

// No wallet signatures or real transactions. All gameplay uses practice mode.
const base = process.env.SMOKE_URL || "http://localhost:8080";
const out = new URL("../screenshots/", import.meta.url);
await mkdir(out, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  for (const width of [320, 375, 414, 768, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 }, hasTouch: width <= 1024, reducedMotion: "reduce" });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(base);
    await page.getByRole("heading", { name: "What you do. How you win." }).waitFor();
    await page.getByRole("button", { name: "Connect Phantom", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "Phantom not found" }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `Landing overflow at ${width}`);
    if (width === 375 || width === 1440) await page.screenshot({ path: new URL(`solana-${width}.png`, out).pathname, fullPage: true });
    await page.locator("#play-demo").click();
    await page.getByRole("button", { name: "Play", exact: true }).click();
    await page.locator(".classic-desk").waitFor();
    const clock = page.getByRole("progressbar");
    const initial = Number(await clock.getAttribute("aria-valuenow"));
    assert.ok(initial <= 90 && initial > 85);
    if (width <= 1024) {
      const zoom = page.getByRole("button", { name: "Enlarge board", exact: true });
      await zoom.tap();
      const view = page.getByRole("region", { name: "Game board", exact: true });
      await page.waitForFunction(() => document.querySelector(".classic-board-viewport")?.classList.contains("is-enlarged"));
      const tileSize = await page.locator('[data-space-id="1"]').evaluate((el) => ({ width: el.clientWidth, height: el.clientHeight }));
      assert.ok(tileSize.width >= 44 && tileSize.height >= 44, `Enlarged tiles are touch-sized at ${width}`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `Zoom stays inside page at ${width}`);
      // Native touch drag scrolls the board, not a deed selection/game action.
      await view.scrollIntoViewIfNeeded();
      await view.evaluate((el) => el.scrollTo(0, 0));
      const box = await view.boundingBox();
      const cdp = await page.context().newCDPSession(page);
      const before = await view.evaluate((el) => ({ x: el.scrollLeft, y: el.scrollTop }));
      const selectedBefore = await page.locator('.classic-cell[aria-pressed="true"]').getAttribute("data-space-id");
      const cashBefore = await page.locator(".classic-mobile-player-cash").allTextContents();
      const x = box.x + Math.min(120, box.width / 2);
      const y = box.y + 25; // Begin on a tile, not the empty board center.
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      // At 768px the entire 640px detail board already fits; at phone sizes drag toward its hidden edge.
      const dx = before.x > 30 ? 75 : -75;
      for (const fraction of [0.25, 0.5, 0.75, 1]) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: x + dx * fraction, y }] });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await cdp.detach();
      if (width < 640) await page.waitForFunction(({ x, y }) => {
        const el = document.querySelector(".classic-board-viewport");
        return el && (Math.abs(el.scrollLeft - x) > 10 || Math.abs(el.scrollTop - y) > 10);
      }, before);
      assert.equal(await page.locator('.classic-cell[aria-pressed="true"]').getAttribute("data-space-id"), selectedBefore, `Dragging cannot select at ${width}`);
      assert.deepEqual(await page.locator(".classic-mobile-player-cash").allTextContents(), cashBefore, `Dragging cannot transact at ${width}`);
      await page.getByRole("button", { name: "Fit board", exact: true }).tap();
      await page.getByRole("combobox", { name: "Inspect a board space" }).selectOption("39");
      await page.locator('.classic-stage-layer .classic-deed-title').filter({ hasText: "Boardwalk" }).waitFor();
      assert.equal(await page.locator('.classic-cell[aria-pressed="true"]').getAttribute("data-space-id"), "39");
      for (const control of [zoom, page.getByRole("combobox", { name: "Inspect a board space" }), page.locator(".classic-mobile-menu")]) {
        const rect = await control.boundingBox();
        assert.ok(rect.height >= 44 && rect.width >= 44, `Touch control dimensions at ${width}`);
      }
      if (width === 375) await page.screenshot({ path: new URL("touch-inspection-375.png", out).pathname, fullPage: true });
      await page.locator(".classic-stage-layer").getByRole("button", { name: "Close", exact: true }).tap();
    }
    await page.waitForFunction((before) => Number(document.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")) < before, initial);
    const mine = page.locator(width >= 1024 ? ".classic-rail" : ".classic-mobile-players");
    await mine.getByRole("button", { name: /Change your name/ }).click();
    await mine.getByRole("textbox", { name: "Your name", exact: true }).fill("Nova");
    await mine.getByRole("textbox", { name: "Your name", exact: true }).press("Enter");
    await mine.getByRole("button", { name: "Change your name, currently Nova" }).waitFor();
    const actions = page.locator(width >= 1024 ? ".classic-actionbar-center" : ".classic-mobile-action-row");
    assert.equal(await actions.getByRole("button", { name: "Holdings" }).count(), 0);
    await actions.getByRole("button", { name: /Roll/ }).click();
    // Landing outcome is random; confirm the table survives rolling.
    await page.locator(".classic-desk").waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `Game overflow at ${width}`);
    if (process.env.SMOKE_FIXTURE === "1") {
      // Dev-only test fixture, never a production endpoint or a paid match.
      await page.evaluate(async () => {
        const moduleUrl = performance.getEntriesByType("resource").map((entry) => entry.name).findLast((url) => url.includes("/src/lib/game/session.ts"));
        if (!moduleUrl) throw new Error("Dev session module was not loaded");
        const { useSession } = await import(moduleUrl);
        const current = useSession.getState();
        const state = structuredClone(current.state);
        state.players.forEach((player) => { player.isBot = false; });
        state.currentPlayerIndex = 1;
        state.phase = "awaiting_roll";
        state.lastPath = null;
        state.pendingCard = null;
        state.turnDeadline = Date.now() + 90_000;
        for (const id of [1, 3, 6, 5]) state.lots[id] = { ownerId: current.selfId, houses: 0, mortgaged: id === 6 };
        useSession.setState({ state, selectedSpace: null, animating: false });
      });
      await actions.getByRole("button", { name: "Holdings", exact: true }).click();
      await page.locator(".classic-holdings").waitFor();
      assert.equal(await page.locator(".classic-holdings-card").count(), 4);
      assert.deepEqual(await page.locator(".classic-holdings-group-name").allTextContents(), ["Brown", "Light blue", "Railroads"]);
      assert.equal(await page.locator(".classic-holdings-card.is-mortgaged").count(), 1);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `Holdings overflow at ${width}`);
      if (width === 375 || width === 1440) await page.screenshot({ path: new URL(`holdings-${width}.png`, out).pathname, fullPage: true });
    }
    if (width === 375 || width === 1440) await page.screenshot({ path: new URL(`game-${width}.png`, out).pathname, fullPage: true });
    assert.deepEqual(errors, [], `Uncaught errors at ${width}`);
    console.log(`PASS ${width}px: ${width <= 1024 ? "touch zoom/drag/inspection, " : ""}rules, wallet error, live 90s clock, rename, roll, no overflow/errors`);
    await page.close();
  }
} finally {
  await browser.close();
}
