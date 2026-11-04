import assert from "node:assert/strict";
import { chromium } from "playwright";

const base = process.env.SMOKE_URL || "http://localhost:8080";
const browser = await chromium.launch({ channel: "chrome", headless: true, args: ["--disable-features=WebRtcHideLocalIpsWithMdns"] });
try {
  const hostContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const guestContext = await browser.newContext({ viewport: { width: 375, height: 844 } });
  for (const context of [hostContext, guestContext]) await context.addInitScript(() => {
    window.__testConnections = [];
    window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, { construct(target, args) {
      const pc = new target(...args);
      window.__testConnections.push(pc);
      return pc;
    } });
  });
  const host = await hostContext.newPage();
  const guest = await guestContext.newPage();
  const errors = [];
  for (const page of [host, guest]) page.on("pageerror", (e) => errors.push(e.message));
  await host.goto(base, { waitUntil: "domcontentloaded" });
  await host.getByRole("button", { name: "Create room", exact: true }).click();
  await host.locator(".classic-invite-count").getByRole("button", { name: "2", exact: true }).click();
  await host.locator(".classic-invite-chars").getByRole("button", { name: "Top Hat", exact: true }).click();
  await host.getByRole("button", { name: "Create public room", exact: true }).click();
  await host.locator(".classic-waits-code").waitFor();
  const code = new URL(host.url()).pathname.split("/").at(-1);
  assert.match(code, /^[A-F0-9]{8}$/);
  await guest.goto(base, { waitUntil: "domcontentloaded" });
  const row = guest.locator(".public-room").filter({ hasText: code });
  await row.waitFor();
  assert.match(await row.innerText(), /1 \/ 2/);
  assert.equal(await guest.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await guest.screenshot({ path: "screenshots/public-lobby-mobile.png", fullPage: true });
  await row.getByRole("button", { name: "Join room", exact: true }).click();
  await guest.locator(".classic-waits-chars").waitFor();
  await guest.locator(".classic-waits-chars").getByRole("button", { name: "Race Car", exact: true }).click();
  await host.locator(".classic-desk").waitFor({ timeout: 30000 }).catch(async (err) => {
    for (const page of [host, guest]) console.error(await page.evaluate(() => window.__testConnections.map((pc) => ({ state: pc.connectionState, ice: pc.iceConnectionState, signaling: pc.signalingState, local: !!pc.localDescription, remote: !!pc.remoteDescription }))));
    throw err;
  });
  await guest.locator(".classic-desk").waitFor({ timeout: 30000 }).catch(async (err) => {
    console.error("Guest:", await guest.locator("body").innerText());
    console.error("Page errors:", errors);
    throw err;
  });
  assert.deepEqual(errors, []);
  console.log("PASS create → public listing → join without invite → character pick → auto-start on both browsers");

  const observer = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await observer.goto(base, { waitUntil: "domcontentloaded" });
  await observer.locator(".public-lobby-tools select").selectOption("all");
  const playing = observer.locator(".public-room").filter({ hasText: code });
  await playing.getByRole("button", { name: "In game", exact: true }).waitFor();
  assert.equal(await playing.getByRole("button", { name: "In game", exact: true }).isDisabled(), true);
  await observer.screenshot({ path: "screenshots/public-lobby-desktop.png", fullPage: true });
  const forbidden = await observer.request.post(`${base}/api/rooms`, { data: { op: "update", key: "0".repeat(64), code, occupied: 0, status: "closed" } });
  assert.equal(forbidden.status(), 403);
  console.log("PASS started rooms locked; forged host updates rejected");

  await host.locator(".classic-actionbar-left").getByRole("button", { name: "Menu", exact: true }).click();
  await host.getByRole("button", { name: "Quit to lobby", exact: true }).click();
  await host.getByRole("heading", { name: "Game lobby", exact: true }).waitFor();
  await observer.waitForFunction(async (roomCode) => {
    const data = await (await fetch("/api/rooms")).json();
    return !data.rooms.some((r) => r.code === roomCode);
  }, code);
  console.log("PASS leaving closes the public listing");
} finally { await browser.close(); }
