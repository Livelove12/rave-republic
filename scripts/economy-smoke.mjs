import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { chromium } from "playwright";

const base = process.env.SMOKE_URL || "http://localhost:8080";
const label = process.env.SMOKE_LABEL || "dev";
const directory = new URL("../screenshots/", import.meta.url);
await mkdir(directory, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  for (const width of [320, 375, 414, 768, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(base, { waitUntil: "domcontentloaded" });
    await page.getByRole("link", { name: "Economy", exact: true }).click();
    await page.getByTestId("economy-dashboard").waitFor();
    await page.getByRole("heading", { name: "Verified winnings & rewards", exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "Verify wallet ownership", exact: true }).isDisabled(), true);
    const jobResponse = await page.request.post(`${base}/api/economy/jobs`, { data: { winnerId: "forged-browser-result", amount: "99999" } });
    assert.ok([401, 503].includes(jobResponse.status()), "An unauthenticated job must never credit a browser winner or dispatch funds");
    assert.match(await page.locator("h1").innerText(), /economy/i);
    assert.ok((await page.locator("body").innerText()).includes("real transactions disabled"));
    assert.equal(await page.getByTestId("economy-reserve").innerText(), "—");
    await page.getByTestId("economy-next-checkpoint").filter({ hasText: /\dh .*m .*s/ }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `Initial overflow at ${width}`);
    if (width === 375 || width === 1440) await page.screenshot({ path: new URL(`economy-${label}-${width}.png`, directory).pathname });

    await page.getByTestId("economy-supply").fill("1000000");
    await page.getByTestId("economy-revenue").fill("1000");
    await page.getByTestId("economy-expenses").fill("100");
    await page.getByTestId("economy-calculate").click();
    for (const [key, expected] of Object.entries({ reserve: "100000", "bank-gross": "400", "bank-expenses": "100", "bank-net": "300", "expense-shortfall": "0", mayor: "50", community: "250", house: "300" })) {
      assert.equal(await page.getByTestId(`economy-${key}`).innerText(), expected, `${key} at ${width}`);
    }
    if (width === 375 || width === 1440) await page.locator(".economy-calculator").screenshot({ path: new URL(`economy-calculator-${label}-${width}.png`, directory).pathname });
    await page.getByTestId("economy-expenses").fill("500");
    assert.equal(await page.getByTestId("economy-bank-net").innerText(), "—", "Edits must clear stale results");
    await page.getByTestId("economy-calculate").click();
    assert.equal(await page.getByTestId("economy-bank-net").innerText(), "0");
    assert.equal(await page.getByTestId("economy-expense-shortfall").innerText(), "100");
    assert.equal(await page.getByTestId("economy-mayor").innerText(), "50");
    assert.equal(await page.getByTestId("economy-community").innerText(), "250");
    assert.equal(await page.getByTestId("economy-house").innerText(), "300");

    await page.getByTestId("economy-supply").fill("-1");
    await page.getByTestId("economy-calculate").click();
    await page.getByRole("alert").waitFor();
    assert.equal(await page.getByTestId("economy-reserve").innerText(), "—");
    await page.getByTestId("economy-supply").fill("9007199254740993");
    await page.getByTestId("economy-calculate").click();
    assert.equal(await page.getByTestId("economy-reserve").innerText(), "900719925474099");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false, `Calculator overflow at ${width}`);
    assert.deepEqual(errors, [], `Uncaught errors at ${width}`);
    console.log(`PASS ${width}px: navigation, exact allocations, expenses/shortfall, validation, bigint, countdown, no overflow/errors`);
    await page.close();
  }
} finally { await browser.close(); }
