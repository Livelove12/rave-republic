import assert from "node:assert/strict";
import { chromium } from "playwright";

// Five separate browser identities through the real practice relay. No wallets.
const base = process.env.SMOKE_URL ?? "http://127.0.0.1:8080";
const browser = await chromium.launch({ channel: "chrome", headless: true });
const errors = [];
try {
  const contexts = await Promise.all(Array.from({ length: 5 }, () => browser.newContext({ viewport: { width: 1440, height: 900 } })));
  const pages = await Promise.all(contexts.map(c => c.newPage()));
  pages.forEach(p => p.on("pageerror", e => errors.push(e.message)));
  const host = pages[0];
  await host.goto(base);
  await host.locator("#play-demo").click();
  await host.getByRole("button", { name: "Friends", exact: true }).click();
  await host.locator(".classic-invite-count").getByRole("button", { name: "5", exact: true }).click();
  await host.getByRole("button", { name: "Create public room" }).click();
  await host.waitForURL(/\/demo\/[A-Z0-9]+/, { timeout: 30000 });
  const join = `${base}${new URL(host.url()).pathname}`;
  await Promise.all(pages.slice(1).map(p => p.goto(join)));
  await Promise.all(pages.map(p => p.locator(".classic-desk").waitFor({ timeout: 60000 })));
  for (const p of pages) assert.equal(await p.locator(".classic-rail .classic-player").count() || await p.locator(".classic-mobile-player").count(), 5);
  console.log("PASS five distinct identities seated and automatically dealt at capacity");

  async function menu(p) { await p.locator(".classic-actionbar").getByRole("button", { name: "Menu", exact: true }).click(); }
  await Promise.all(pages.map(menu));
  await Promise.all(pages.map(p => p.getByRole("button", { name: "🤝 Well played", exact: true }).click()));
  // A rejected stale reaction is not silently replayed as a new action.
  for (const p of pages) await p.getByText("Match activity · oldest first", { exact: true }).click();
  await host.getByRole("region", { name: "Match statistics" }).getByText(/Well played/, { exact: false }).last().waitFor();
  const snapshot = async p => p.getByRole("region", { name: "Match statistics" }).locator("details").first().innerText();
  await pages[4].waitForFunction(() => document.querySelector('[aria-label="Match statistics"] details')?.textContent.includes(": 🤝 Well played"), null, { timeout: 30000 });
  const expected = await snapshot(host);
  for (const p of pages.slice(1)) {
    await p.waitForFunction(text => document.querySelector('[aria-label="Match statistics"] details')?.innerText === text, expected);
  }
  console.log("PASS simultaneous reactions converge; no duplicate or overwritten activity");
  await contexts[4].setOffline(true);
  await pages[4].getByRole("button", { name: "👏 Nice move", exact: true }).click();
  await host.waitForTimeout(3100); // Exercise the reducer's social rate limit, not a gameplay timer.
  await host.getByRole("button", { name: "👏 Nice move", exact: true }).click();
  await host.waitForFunction(() => document.querySelector('[aria-label="Match statistics"] details')?.textContent.includes(": 👏 Nice move"));
  await contexts[4].setOffline(false);
  await pages[4].reload();
  // No injected state or credentials: reload uses the original session identity.
  await pages[4].locator(".classic-desk").waitFor({ timeout: 30000 });
  await menu(pages[4]);
  await pages[4].getByText("Match activity · oldest first", { exact: true }).click();
  const after = await snapshot(host);
  await pages[4].waitForFunction(text => document.querySelector('[aria-label="Match statistics"] details')?.innerText === text, after, { timeout: 30000 });
  console.log("PASS disconnected guest reloads same seat and recovers authoritative activity");
  await host.reload();
  await host.locator(".classic-desk").waitFor({ timeout: 30000 });
  assert.equal(await host.locator(".classic-rail .classic-player").count() || await host.locator(".classic-mobile-player").count(), 5);
  await menu(host);
  await host.getByText("Match activity · oldest first", { exact: true }).click();
  assert.equal(await snapshot(host), after);
  await host.screenshot({ path: "screenshots/multiplayer-stats-1440.png", fullPage: true });
  await pages[4].setViewportSize({ width: 375, height: 900 });
  await pages[4].screenshot({ path: "screenshots/multiplayer-stats-375.png", fullPage: true });
  assert.equal(await pages[4].evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(errors, []);
  console.log("PASS host reload restores snapshot and receipts; five seats retained; clean console");
} finally { await browser.close(); }
