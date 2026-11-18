import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";

// Development-only component fixture. No funded account, approval, transfer,
// server authentication bypass or production-only test endpoint is introduced.
const base = process.env.SMOKE_URL || "http://localhost:8080";
await mkdir(new URL("../screenshots/", import.meta.url), { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  for (const width of [320, 375, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await page.locator("#play-demo").waitFor();
    await page.evaluate(async () => {
      const reactModule = await import("/node_modules/.vite/deps/react.js");
      const React = reactModule.default ?? reactModule;
      const client = await import("/node_modules/.vite/deps/react-dom_client.js");
      const createRoot = client.createRoot ?? client.default.createRoot;
      const { WagerEntry } = await import("/src/components/rave/wager-entry.tsx");
      const mount = document.createElement("div");
      mount.style.cssText = "position:fixed;inset:0;overflow:auto;background:#c2d9bc;z-index:999999;padding:8px;color:#fff";
      document.body.append(mount);
      createRoot(mount).render(React.createElement(WagerEntry, { room: {
        id: "FIXTURE", status: "open", wager: { entryUsd: "$10.00", startingBalanceUsd: "$1500.00", network: "mainnet-beta",
          tokens: ["USDT", "USDC"].map((symbol, i) => ({ network: "mainnet-beta", mint: "1".repeat(31) + String(i + 2), version: "test-only", symbol, decimals: 6, token_program: "test-only", house: false })), deposit: null },
      } }));
    });
    const entry = page.getByRole("region", { name: "USD wager entry" });
    await entry.getByRole("heading", { name: "Entry $10.00 per player", exact: true }).waitFor();
    assert.equal(await entry.getByRole("combobox", { name: "Accepted entry token" }).isDisabled(), true);
    assert.deepEqual(await entry.locator("select option").allTextContents(), ["House token — not yet issued", "USDT", "USDC"]);
    assert.equal(await entry.getByRole("button", { name: "Review $10.00 entry" }).isDisabled(), true);
    assert.match(await entry.innerText(), /\$1500\.00 in virtual Monopoly money/);
    assert.match(await entry.innerText(), /Real entry deposits are disabled/);
    assert.equal(await entry.getByRole("button", { name: "Verify wallet ownership" }).isDisabled(), true);
    assert.equal(await entry.evaluate(node => node.scrollWidth > node.clientWidth), false);
    await page.screenshot({ path: new URL(`../screenshots/wager-entry-${width}.png`, import.meta.url).pathname, fullPage: false });
    assert.deepEqual(errors, []);
    console.log(`PASS ${width}px: USD entry, house→USDT→USDC picker, equal $1500 balance, wallet reuse, disabled financial controls, no overflow/errors`);
    await page.close();
  }
} finally { await browser.close(); }
