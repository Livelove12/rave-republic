import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { betterAuth } from "better-auth";
import { genericOAuth } from "better-auth/plugins";
import type { Sql } from "../db.ts";
import { pgliteDialect } from "./pglite-dialect.ts";
import { playerSecurity } from "./player-security-plugin.ts";
import { authBinding, assertFreshAuthentication, FRESH_AUTH_MS, verifyWalletLogin, walletLoginMessage, type WalletLoginChallenge } from "./player-security.ts";
import { isAccountEmailConfigured, sendAccountEmail } from "./account-email.server.ts";
import { buildOAuthSetup } from "./oauth-config.server.ts";
import { resolveAppOrigin, resolveTrustedOrigins } from "./origin.server.ts";
import { gameWalletDatabaseHooks } from "../player/wallet-lifecycle.ts";
import { ensureGameWallet } from "../player/embedded-wallets.server.ts";

const BASE = "https://accounts.example.test";
const PASSWORD = "Long-enough-test-password-2026";
type Jar = Map<string, string>;
function sqlFor(db: { query: PGlite["query"] }): Pick<Sql, "query"> {
  return { query: async <T>(text: string, params: unknown[] = []) => (await db.query<T>(text, params)).rows };
}
function base58(bytes: Uint8Array) {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex")}`), result = "";
  while (n) { result = alphabet[Number(n % 58n)] + result; n /= 58n; }
  return "1".repeat([...bytes].findIndex(n => n !== 0)) + result;
}
async function fixture() {
  const db = new PGlite();
  for (const migration of ["0001_auth.sql", "0002_rave.sql", "0009_wallet_proof.sql", "0021_player_identity.sql", "0022_embedded_wallets.sql"]) {
    await db.exec(await readFile(new URL(`../../../migrations/${migration}`, import.meta.url), "utf8"));
  }
  await db.exec("ALTER TABLE wallets ADD COLUMN token text DEFAULT 'hat'");
  const sql = sqlFor(db);
  const mails: Array<{ to: string; url: string; kind: string }> = [];
  const profiles = new Map<string, { id: string; email: string; name: string; emailVerified: boolean }>();
  const gameAddresses = new Map<string, string>();
  const auth = betterAuth({
    databaseHooks: gameWalletDatabaseHooks(async id => {
      await ensureGameWallet(sql, work => db.transaction(tx => work(sqlFor(tx))), id, {
        ensureWallet: async playerId => {
          if (!gameAddresses.has(playerId)) gameAddresses.set(playerId, base58(generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32)));
          return { appId: "test-privy", userId: `did:privy:${playerId}`, walletId: `wallet-${playerId}`, address: gameAddresses.get(playerId)! };
        },
      });
    }),
    baseURL: BASE, secret: "test-only-player-account-secret-at-least-32-characters",
    database: { dialect: pgliteDialect(() => db), type: "postgres" },
    trustedOrigins: [BASE],
    account: { encryptOAuthTokens: true, accountLinking: { enabled: true, disableImplicitLinking: true, requireLocalEmailVerified: true, allowDifferentEmails: true, trustedProviders: [] } },
    session: { freshAge: 300, cookieCache: { enabled: true, maxAge: 300 } },
    emailAndPassword: { enabled: true, minPasswordLength: 12, requireEmailVerification: true, revokeSessionsOnPasswordReset: true,
      sendResetPassword: async ({ user, url }) => { mails.push({ to: user.email, url, kind: "reset" }); } },
    emailVerification: { sendOnSignUp: true, autoSignInAfterVerification: false,
      sendVerificationEmail: async ({ user, url }) => { mails.push({ to: user.email, url, kind: "verify" }); } },
    rateLimit: { enabled: true, storage: "database", window: 60, max: 1000 },
    plugins: [playerSecurity({ database: async () => sql, transaction: work => db.transaction(tx => work(sqlFor(tx))) }),
      genericOAuth({ config: [{ providerId: "grok-google", clientId: "isolated-test-client", clientSecret: "isolated-test-secret",
        authorizationUrl: "https://provider.example.test/authorize", tokenUrl: "https://provider.example.test/token", scopes: ["email"],
        getToken: async ({ code }) => ({ accessToken: code, tokenType: "bearer", scopes: ["email"] }),
        getUserInfo: async tokens => profiles.get(tokens.accessToken ?? "") ?? null,
      }] })],
  });
  async function request(path: string, body?: unknown, jar: Jar = new Map()) {
    const url = path.startsWith("https:") ? path : `${BASE}/api/auth${path}`;
    const response = await auth.handler(new Request(url, { method: body === undefined ? "GET" : "POST", headers: {
      origin: BASE, "content-type": "application/json", cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
    }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }));
    for (const cookie of response.headers.getSetCookie()) {
      const [pair] = cookie.split(";"); const split = pair.indexOf("=");
      const name = pair.slice(0, split), value = pair.slice(split + 1);
      if (!value) jar.delete(name); else jar.set(name, value);
    }
    return response;
  }
  async function emailUser(email: string) {
    const jar: Jar = new Map();
    const signup = await request("/sign-up/email", { email, password: PASSWORD, name: "Test Player", callbackURL: "/wallet" }, jar);
    assert.equal(signup.status, 200, await signup.clone().text());
    const signed = await signup.json();
    assert.equal((await request("/sign-in/email", { email, password: PASSWORD }, jar)).status, 403);
    const mail = mails.find(item => item.to === email && item.kind === "verify")!;
    assert.ok(mail);
    assert.equal((await request(mail.url, undefined, jar)).status, 302);
    const login = await request("/sign-in/email", { email, password: PASSWORD }, jar);
    assert.equal(login.status, 200, await login.clone().text());
    return { jar, user: signed.user as { id: string; email: string } };
  }
  async function oauth(jar: Jar, code: string, linking: boolean) {
    const start = await request(linking ? "/link-social" : "/sign-in/social", { provider: "grok-google", callbackURL: "/wallet", errorCallbackURL: "/login", disableRedirect: true }, jar);
    if (start.status !== 200) return start;
    const { url } = await start.json();
    const state = new URL(url).searchParams.get("state");
    return request(`/callback/grok-google?code=${code}&state=${state}`, undefined, jar);
  }
  return { db, sql, auth, mails, profiles, request, emailUser, oauth };
}

test("purpose-bound wallet login rejects signature reuse, wrong browsers and stale sessions", () => {
  const keys = generateKeyPairSync("ed25519");
  const pubkey = base58(keys.publicKey.export({ type: "spki", format: "der" }).subarray(-32));
  const now = Date.now();
  const c: WalletLoginChallenge = { id: randomUUID(), pubkey, bindingHash: authBinding("browser-a"), origin: BASE, nonce: "a".repeat(64), issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + FRESH_AUTH_MS).toISOString() };
  const signature = sign(null, Buffer.from(walletLoginMessage(c)), keys.privateKey).toString("base64");
  verifyWalletLogin(c, signature, { origin: BASE, bindingHash: c.bindingHash }, now);
  assert.throws(() => verifyWalletLogin(c, signature, { origin: BASE, bindingHash: authBinding("browser-b") }, now));
  assert.throws(() => verifyWalletLogin(c, signature, { origin: "https://evil.test", bindingHash: c.bindingHash }, now));
  assert.throws(() => verifyWalletLogin(c, signature, { origin: BASE, bindingHash: c.bindingHash }, now + FRESH_AUTH_MS));
  assert.throws(() => verifyWalletLogin({ ...c, id: randomUUID() }, signature, { origin: BASE, bindingHash: c.bindingHash }, now));
  assert.throws(() => assertFreshAuthentication(new Date(now - FRESH_AUTH_MS), now));
});

test("account mail is server-only, origin-bound, supports Brevo and Resend, and never pretends delivery without configuration", async () => {
  let calls = 0;
  const resendOptions = { apiKey: "isolated-test-mail-key", from: "test@example.test", origin: BASE, fetcher: (async (url, init) => {
    calls++;
    assert.equal(String(url), "https://api.resend.com/emails");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer isolated-test-mail-key");
    assert.match(String(init?.body), /Verify your Rave Republic email/);
    return new Response("{}", { status: 200 });
  }) as typeof fetch };
  await sendAccountEmail({ to: "player@example.test", url: `${BASE}/api/auth/verify-email?token=test`, kind: "verify" }, resendOptions);
  assert.equal(calls, 1);

  let brevoCalls = 0;
  const brevoOptions = { brevoApiKey: "xkeysib-test-key", from: "host@gmail.com", origin: BASE, fetcher: (async (url, init) => {
    brevoCalls++;
    assert.equal(String(url), "https://api.brevo.com/v3/smtp/email");
    assert.equal(new Headers(init?.headers).get("api-key"), "xkeysib-test-key");
    const parsed = JSON.parse(String(init?.body)) as { sender: { email: string }; to: Array<{ email: string }>; subject: string; textContent: string };
    assert.equal(parsed.sender.email, "host@gmail.com");
    assert.equal(parsed.to[0]?.email, "player@example.test");
    assert.match(parsed.subject, /Reset your Rave Republic password/);
    assert.match(parsed.textContent, /reset-password/);
    return new Response("{}", { status: 201 });
  }) as typeof fetch };
  await sendAccountEmail({ to: "player@example.test", url: `${BASE}/reset-password?token=abc`, kind: "reset" }, brevoOptions);
  assert.equal(brevoCalls, 1);

  await assert.rejects(sendAccountEmail({ to: "player@example.test", url: "https://evil.test/reset", kind: "reset" }, resendOptions), /origin/);
  await assert.rejects(sendAccountEmail({ to: "player@example.test", url: "https://evil.test/reset", kind: "reset" }, brevoOptions), /origin/);
  await assert.rejects(sendAccountEmail({ to: "player@example.test", url: BASE, kind: "reset" }, { ...resendOptions, apiKey: "" }), /not configured/);
  assert.equal(isAccountEmailConfigured({ BREVO_API_KEY: "k", AUTH_EMAIL_FROM: "a@b.com", VERCEL_PROJECT_PRODUCTION_URL: "app.vercel.app" }), true);
  assert.equal(isAccountEmailConfigured({ AUTH_EMAIL_FROM: "a@b.com", BETTER_AUTH_URL: BASE }), false);
});

test("zero-cost direct Google OAuth and Vercel origin resolution preserve grok-google identity", () => {
  const direct = buildOAuthSetup({ GOOGLE_CLIENT_ID: "g-id", GOOGLE_CLIENT_SECRET: "g-secret" });
  assert.equal(direct.authConfigured, true);
  assert.deepEqual(direct.providerIds, ["grok-google"]);
  assert.equal(direct.configs[0]?.authorizationUrl, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(direct.configs[0]?.tokenUrl, "https://oauth2.googleapis.com/token");
  assert.equal(direct.configs[0]?.userInfoUrl, "https://openidconnect.googleapis.com/v1/userinfo");
  assert.equal(direct.configs[0]?.pkce, true);

  const broker = buildOAuthSetup({});
  assert.equal(broker.authConfigured, true);
  assert.deepEqual(broker.providerIds, ["grok-google", "grok-x"]);

  const off = buildOAuthSetup({ VITE_AUTH_ENABLED: "false", GOOGLE_CLIENT_ID: "g-id", GOOGLE_CLIENT_SECRET: "g-secret" });
  assert.equal(off.authConfigured, false);
  assert.deepEqual(off.providerIds, []);

  assert.equal(resolveAppOrigin({ VERCEL_PROJECT_PRODUCTION_URL: "rave.vercel.app" }), "https://rave.vercel.app");
  assert.equal(resolveAppOrigin({ BETTER_AUTH_URL: "https://play.rave.app/", VERCEL_URL: "preview.vercel.app" }), "https://play.rave.app");
  const origins = resolveTrustedOrigins(
    { VERCEL_PROJECT_PRODUCTION_URL: "rave.vercel.app", VERCEL_URL: "rave-git-main.vercel.app" },
    ["*.grok-sandbox.com"],
    ["http://localhost:8080"],
  );
  assert.ok(origins.includes("https://rave.vercel.app"));
  assert.ok(origins.includes("https://rave-git-main.vercel.app"));
  assert.ok(origins.includes("http://localhost:8080"));
});

test("real Better Auth email verification, recovery, revocation and wallet login retain one player", async t => {
  const f = await fixture();
  try {
    const { jar, user } = await f.emailUser("alice@example.test");
    await t.test("verified email automatically provisions one game wallet, not an external login or GC balance", async () => {
      const profiles = await f.sql.query<{ player_id: string }>("SELECT player_id FROM player_accounts");
      assert.deepEqual(profiles, [{ player_id: user.id }]);
      assert.equal((await f.sql.query("SELECT * FROM player_wallet_logins")).length, 0);
      assert.equal((await f.sql.query("SELECT * FROM wallets")).length, 0);
      const [gameWallet] = await f.sql.query<{ player_id: string; status: string }>("SELECT player_id,status FROM player_embedded_wallets");
      assert.deepEqual(gameWallet, { player_id: user.id, status: "ready" });
    });
    await t.test("last login method cannot be unlinked, including direct database bypass", async () => {
      const [account] = await f.sql.query<{ id: string }>('SELECT id FROM "account" WHERE "userId"=$1', [user.id]);
      assert.equal((await f.request("/unlink-account", { accountId: account.id }, jar)).status, 400);
      await assert.rejects(f.sql.query('DELETE FROM "account" WHERE id=$1', [account.id]), /last sign-in/);
    });
    await t.test("password recovery consumes its token once and revokes cached sessions", async () => {
      const before = await f.sql.query("SELECT player_id,provider_user_id,provider_wallet_id,address FROM player_embedded_wallets");
      assert.equal((await f.request("/request-password-reset", { email: user.email, redirectTo: "/reset-password" })).status, 200);
      const mail = f.mails.find(item => item.kind === "reset")!;
      const redirect = await f.request(mail.url);
      const token = new URL(redirect.headers.get("location")!, BASE).searchParams.get("token");
      assert.ok(token);
      assert.equal((await f.request("/reset-password", { token, newPassword: `${PASSWORD}-new` })).status, 200);
      assert.notEqual((await f.request("/reset-password", { token, newPassword: `${PASSWORD}-again` })).status, 200);
      assert.equal(await (await f.request("/get-session?disableCookieCache=true", undefined, jar)).json(), null);
      assert.equal((await f.request("/sign-in/email", { email: user.email, password: `${PASSWORD}-new` }, jar)).status, 200);
      assert.equal((await f.sql.query("SELECT * FROM player_accounts")).length, 1);
      assert.deepEqual(await f.sql.query("SELECT player_id,provider_user_id,provider_wallet_id,address FROM player_embedded_wallets"), before);
      assert.equal((await f.sql.query("SELECT * FROM player_embedded_wallet_events")).length, 1);
      // Risk 4: a completed reset leaves a permanent, metadata-free audit trail.
      const resetEvents = await f.sql.query<{ kind: string; metadata: unknown }>(
        "SELECT kind, metadata FROM player_account_events WHERE player_id=$1 AND kind='password-reset'", [user.id],
      );
      assert.equal(resetEvents.length, 1);
      assert.deepEqual(resetEvents[0]!.metadata, {});
    });
    await t.test("wallet connection is not login; opt-in proof creates the same normal session and is one-use", async () => {
      const keys = generateKeyPairSync("ed25519");
      const pubkey = base58(keys.publicKey.export({ type: "spki", format: "der" }).subarray(-32));
      await f.sql.query("INSERT INTO verified_wallets(user_id,pubkey) VALUES($1,$2)", [user.id, pubkey]);
      const tryWallet = async (cookies: Jar) => {
        const start = await f.request("/wallet-login/challenge", { pubkey }, cookies);
        assert.equal(start.status, 200, await start.clone().text());
        const challenge = await start.json();
        return { challengeId: challenge.challengeId as string, signature: sign(null, Buffer.from(challenge.message), keys.privateKey).toString("base64") };
      };
      const walletJar: Jar = new Map();
      const first = await tryWallet(walletJar);
      assert.equal((await f.request("/wallet-login/verify", first, walletJar)).status, 401);
      const enable = await f.request("/wallet-login/permission", { enabled: true }, jar);
      assert.equal(enable.status, 200, await enable.clone().text());
      const proof = await tryWallet(walletJar);
      assert.equal((await f.request("/wallet-login/verify", proof, new Map())).status, 403);
      const verified = await f.request("/wallet-login/verify", proof, walletJar);
      assert.equal(verified.status, 200, await verified.clone().text());
      assert.equal((await f.request("/wallet-login/verify", proof, walletJar)).status, 403);
      const session = await (await f.request("/get-session?disableCookieCache=true", undefined, walletJar)).json();
      assert.equal(session.user.id, user.id);
      assert.equal((await f.sql.query("SELECT * FROM player_accounts")).length, 1);
      assert.equal((await f.request("/wallet-login/permission", { enabled: false }, jar)).status, 200);
      assert.equal(await (await f.request("/get-session?disableCookieCache=true", undefined, walletJar)).json(), null);
    });
  } finally { await f.db.close(); }
});

test("real OAuth callbacks explicitly link methods, reject email auto-merges and require the original live session", async t => {
  const f = await fixture();
  try {
    const alice = await f.emailUser("alice@example.test");
    f.profiles.set("google-alice", { id: "google-subject-alice", email: "different@example.test", name: "Google Alice", emailVerified: true });
    await t.test("Google joins existing email account only through settings, with a different email", async () => {
      const linked = await f.oauth(alice.jar, "google-alice", true);
      assert.equal(linked.status, 302, await linked.clone().text());
      assert.equal(new URL(linked.headers.get("location")!, BASE).pathname, "/wallet");
      const accounts = await f.sql.query<{ userId: string }>('SELECT "userId" FROM "account" WHERE "providerId"=\'grok-google\'');
      assert.deepEqual(accounts, [{ userId: alice.user.id }]);
      assert.equal((await f.sql.query("SELECT * FROM player_accounts")).length, 1);
      const googleJar: Jar = new Map();
      assert.equal((await f.oauth(googleJar, "google-alice", false)).status, 302);
      const signed = await (await f.request("/get-session?disableCookieCache=true", undefined, googleJar)).json();
      assert.equal(signed.user.id, alice.user.id);
    });
    await t.test("same email is not authority to silently attach another Google subject", async () => {
      f.profiles.set("impostor", { id: "other-google-subject", email: alice.user.email, name: "Other", emailVerified: true });
      const response = await f.oauth(new Map(), "impostor", false);
      assert.match(response.headers.get("location") ?? "", /account_not_linked/i);
      assert.equal((await f.sql.query("SELECT * FROM player_accounts")).length, 1);
    });
    await t.test("Google-only signup creates one player; linking an already-owned provider cannot absorb it", async () => {
      f.profiles.set("google-bob", { id: "google-subject-bob", email: "bob-google@example.test", name: "Google Bob", emailVerified: true });
      const bobJar: Jar = new Map();
      const signup = await f.oauth(bobJar, "google-bob", false);
      assert.equal(signup.status, 302);
      const bob = await (await f.request("/get-session?disableCookieCache=true", undefined, bobJar)).json();
      assert.notEqual(bob.user.id, alice.user.id);
      const [profile] = await f.sql.query<{ player_id: string }>("SELECT player_id FROM player_accounts WHERE player_id=$1", [bob.user.id]);
      assert.equal(profile.player_id, bob.user.id);
      const blocked = await f.oauth(alice.jar, "google-bob", true);
      assert.match(blocked.headers.get("location") ?? "", /already_linked|already.*linked|account_not_linked/i);
      const [owner] = await f.sql.query<{ userId: string }>('SELECT "userId" FROM "account" WHERE "accountId"=\'google-subject-bob\'');
      assert.equal(owner.userId, bob.user.id);
      assert.equal((await f.sql.query("SELECT * FROM player_accounts")).length, 2);
    });
    await t.test("expired authentication cannot initiate linking", async () => {
      await f.sql.query('UPDATE "session" SET "createdAt"=now()-interval \'6 minutes\' WHERE "userId"=$1', [alice.user.id]);
      const response = await f.request("/link-social", { provider: "grok-google", callbackURL: "/wallet" }, alice.jar);
      assert.equal(response.status, 403);
      assert.equal((await f.request("/sign-in/email", { email: alice.user.email, password: PASSWORD }, alice.jar)).status, 200);
    });
    await t.test("a revoked originating session cannot complete a pending provider link", async () => {
      f.profiles.set("new-google", { id: "new-google-subject", email: "new-google@example.test", name: "New", emailVerified: true });
      const start = await f.request("/link-social", { provider: "grok-google", callbackURL: "/wallet", disableRedirect: true }, alice.jar);
      assert.equal(start.status, 200);
      const state = new URL((await start.json()).url).searchParams.get("state");
      await f.sql.query('DELETE FROM "session" WHERE "userId"=$1', [alice.user.id]);
      const callback = await f.request(`/callback/grok-google?code=new-google&state=${state}`, undefined, alice.jar);
      assert.notEqual(callback.headers.get("location"), `${BASE}/wallet`);
      assert.equal((await f.sql.query('SELECT * FROM "account" WHERE "accountId"=\'new-google-subject\'')).length, 0);
    });
  } finally { await f.db.close(); }
});
