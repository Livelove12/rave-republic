import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { ensureGameWallet, readGameWalletState, resolveGameWalletSendTarget } from "./embedded-wallets.server.ts";
import { createPrivyProvider, gameWalletExternalId, type GameWalletProvider } from "./privy.server.ts";
import { gameWalletDatabaseHooks } from "./wallet-lifecycle.ts";

const A = "So11111111111111111111111111111111111111112";
const B = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const EXTERNAL = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
function sqlFor(db: { query: PGlite["query"] }): Pick<Sql, "query"> {
  return { query: async <T>(text: string, params: unknown[] = []) => (await db.query<T>(text, params)).rows };
}
async function fixture(existingPlayer = false) {
  const db = new PGlite();
  for (const file of ["0001_auth.sql", "0002_rave.sql", "0009_wallet_proof.sql", "0021_player_identity.sql", "0022_embedded_wallets.sql"]) {
    if (existingPlayer && file === "0022_embedded_wallets.sql") {
      await db.exec(`INSERT INTO "user"(id,name,email,"emailVerified") VALUES('alice','Alice','alice@example.test',true)`);
    }
    await db.exec(await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  }
  const sql = sqlFor(db);
  const tx = <T>(work: (s: Pick<Sql, "query">) => Promise<T>) => db.transaction(t => work(sqlFor(t)));
  const add = (id: string) => sql.query(`INSERT INTO "user"(id,name,email,"emailVerified") VALUES($1,$1,$2,true)`, [id, `${id}@example.test`]);
  const choose = (id: string, name: string) => tx(async s => {
    await s.query("INSERT INTO player_username_claims(username,player_id) VALUES($1,$2)", [name, id]);
    await s.query("UPDATE player_accounts SET username=$2,username_chosen=true,version=version+1 WHERE player_id=$1", [id, name]);
  });
  let calls = 0;
  const provider: GameWalletProvider = { ensureWallet: async id => {
    calls++;
    return { appId: "privy-app", userId: `did:privy:${id}`, walletId: `wallet-${id}`, address: id === "alice" ? A : B };
  } };
  const ensure = (id: string, p: GameWalletProvider | null = provider) => ensureGameWallet(sql, tx, id, p);
  return { db, sql, tx, add, choose, ensure, provider, calls: () => calls };
}

test("account creation automatically queues one game wallet, migration backfill is repeatable", async () => {
  const f = await fixture(true);
  try {
    assert.deepEqual(await f.ensure("alice", null), { status: "pending", providerConfigured: false });
    const migration = await readFile(new URL("../../../migrations/0022_embedded_wallets.sql", import.meta.url), "utf8");
    await f.db.exec(migration);
    assert.equal((await f.sql.query("SELECT * FROM player_embedded_wallets")).length, 1);
    await f.sql.query("INSERT INTO wallets(user_id,gc_balance) VALUES('alice',123)");
    assert.equal((await f.ensure("alice")).status, "ready");
    assert.equal((await f.ensure("alice")).status, "ready");
    assert.equal(f.calls(), 1);
    assert.equal((await f.sql.query("SELECT gc_balance FROM wallets WHERE user_id='alice'"))[0].gc_balance, 123);
    assert.deepEqual(Object.keys(await f.ensure("alice")).sort(), ["providerConfigured", "status"]);
    assert.equal((await f.sql.query("SELECT * FROM player_embedded_wallet_events")).length, 1);
    await f.add("bob");
    assert.deepEqual(await f.ensure("bob", null), { status: "pending", providerConfigured: false });
    await assert.rejects(f.ensure("dev-user"), /Sign in/);
    await assert.rejects(f.ensure("protocol"), /Sign in/);
    await assert.rejects(f.ensure("missing"), /unavailable/);
  } finally { await f.db.close(); }
});

test("concurrent sign-in/retries lease provisioning once and recovery never replaces the wallet", async () => {
  const f = await fixture();
  try {
    await f.add("alice");
    await Promise.all([f.ensure("alice"), f.ensure("alice"), f.ensure("alice")]);
    assert.equal(f.calls(), 1);
    const before = await f.sql.query("SELECT provider_wallet_id,address FROM player_embedded_wallets");
    await f.choose("alice", "new_handle");
    await f.ensure("alice");
    assert.deepEqual(await f.sql.query("SELECT provider_wallet_id,address FROM player_embedded_wallets"), before);
    await assert.rejects(f.sql.query("UPDATE player_embedded_wallets SET address=$1", [B]), /immutable/);
    await assert.rejects(f.sql.query("UPDATE player_embedded_wallets SET provider_user_id='someone-else'"), /immutable/);
    await assert.rejects(f.sql.query("DELETE FROM player_embedded_wallets"), /cannot be deleted/);
    await assert.rejects(f.sql.query("DELETE FROM player_embedded_wallet_events"), /append-only/);
    await f.sql.query("UPDATE player_embedded_wallets SET status='revoked'");
    assert.equal((await f.ensure("alice")).status, "revoked");
    assert.equal(f.calls(), 1);
  } finally { await f.db.close(); }
});

test("provider failure persists only an allowlisted error and retry reconciles the same player", async () => {
  const f = await fixture();
  try {
    await f.add("alice");
    const bad = { ensureWallet: async () => { throw new Error("SECRET-provider-JWT-password"); } };
    assert.equal((await f.ensure("alice", bad)).status, "retry");
    const rows = await f.sql.query("SELECT * FROM player_embedded_wallets");
    assert.equal(rows[0].error_code, "provider_unavailable");
    assert.equal(JSON.stringify(rows).includes("SECRET"), false);
    await f.ensure("alice");
    assert.equal(f.calls(), 0); // cooldown, including manual retries
    await f.sql.query("UPDATE player_embedded_wallets SET retry_at=now()-interval '1 second'");
    assert.equal((await f.ensure("alice")).status, "ready");
    assert.equal(f.calls(), 1);
  } finally { await f.db.close(); }
});

test("expired worker leases recover; suspended players and duplicate addresses fail closed", async () => {
  const f = await fixture();
  try {
    await f.add("alice"); await f.add("bob");
    await f.sql.query("UPDATE player_embedded_wallets SET status='provisioning',lease_id='lost',retry_at=now()-interval '1 second' WHERE player_id='alice'");
    assert.equal((await f.ensure("alice")).status, "ready");
    const duplicate: GameWalletProvider = { ensureWallet: async () => ({ appId: "app", userId: "other", walletId: "other", address: A }) };
    assert.equal((await f.ensure("bob", duplicate)).status, "retry");
    await f.sql.query("UPDATE player_accounts SET status='suspended' WHERE player_id='bob'");
    await assert.rejects(f.ensure("bob"), /unavailable/);
    await assert.rejects(readGameWalletState(f.sql, "bob", true), /unavailable/);
  } finally { await f.db.close(); }
});

test("embedded and optional external wallet addresses stay separate in both write directions", async () => {
  const f = await fixture();
  try {
    await f.add("alice"); await f.add("bob");
    await f.ensure("alice");
    await assert.rejects(f.sql.query("INSERT INTO verified_wallets(user_id,pubkey) VALUES('bob',$1)", [A]), /stay separate/);
    await f.sql.query("INSERT INTO verified_wallets(user_id,pubkey) VALUES('bob',$1)", [B]);
    assert.equal((await f.ensure("bob")).status, "retry");
  } finally { await f.db.close(); }
});

test("a stale worker cannot overwrite the result of a newer provisioning lease", async () => {
  const f = await fixture();
  try {
    await f.add("alice");
    let release!: () => void;
    let started!: () => void;
    const seen = new Promise<void>(resolve => { started = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const old = f.ensure("alice", { ensureWallet: async () => {
      started(); await held;
      return { appId: "old", userId: "stale", walletId: "stale", address: B };
    } });
    await seen;
    await f.sql.query("UPDATE player_embedded_wallets SET retry_at=now()-interval '1 second' WHERE player_id='alice'");
    await f.ensure("alice");
    release(); await old;
    const [wallet] = await f.sql.query("SELECT provider_wallet_id,address FROM player_embedded_wallets WHERE player_id='alice'");
    assert.deepEqual(wallet, { provider_wallet_id: "wallet-alice", address: A });
    assert.equal((await f.sql.query("SELECT * FROM player_embedded_wallet_events")).length, 1);
  } finally { await f.db.close(); }
});

test("send targeting permits external addresses or current usernames only, rejects raw/self/retired targets", async () => {
  const f = await fixture();
  try {
    await f.add("alice"); await f.add("bob");
    await f.ensure("alice"); await f.ensure("bob");
    await f.choose("bob", "bob");
    assert.deepEqual(await resolveGameWalletSendTarget(f.sql, "alice", { kind: "player", username: "@BOB" }), {
      kind: "player", username: "bob", playerId: "bob", walletId: "wallet-bob",
    });
    assert.deepEqual(await resolveGameWalletSendTarget(f.sql, "alice", { kind: "external", address: EXTERNAL }), { kind: "external", address: EXTERNAL });
    await assert.rejects(resolveGameWalletSendTarget(f.sql, "alice", { kind: "external", address: A }), /username/);
    await assert.rejects(resolveGameWalletSendTarget(f.sql, "alice", { kind: "external", address: B }), /username/);
    await f.choose("alice", "alice");
    await assert.rejects(resolveGameWalletSendTarget(f.sql, "alice", { kind: "player", username: "alice" }), /another player/);
    await f.choose("bob", "bob_new");
    await assert.rejects(resolveGameWalletSendTarget(f.sql, "alice", { kind: "player", username: "bob" }), /current username/);
    await f.sql.query("UPDATE player_accounts SET status='suspended' WHERE player_id='bob'");
    await assert.rejects(resolveGameWalletSendTarget(f.sql, "alice", { kind: "player", username: "bob_new" }), /current username/);
  } finally { await f.db.close(); }
});

test("verified signup, verification and login hooks provision automatically and swallow provider failures", async () => {
  const ids: string[] = [];
  const hooks = gameWalletDatabaseHooks(async id => { ids.push(id); if (id === "outage") throw new Error("secret"); });
  await hooks.user.create.after({ id: "unverified", emailVerified: false });
  assert.equal(ids.length, 0);
  await hooks.user.update.after({ id: "verified-email", emailVerified: true });
  await hooks.user.create.after({ id: "google", emailVerified: true });
  await hooks.session.create.after({ userId: "linked-wallet" });
  await assert.doesNotReject(hooks.session.create.after({ userId: "outage" }));
  assert.deepEqual(ids, ["verified-email", "google", "linked-wallet", "outage"]);
});

const config = { appId: "test-app", appSecret: "secret-never-log", policyId: "deny-all-policy" };
const policy = { id: config.policyId, chain_type: "solana", rules: [{ method: "*", action: "DENY", conditions: [] }] };
function providerUser(playerId = "alice") {
  return { id: "did:privy:alice", is_guest: false, linked_accounts: [
    { type: "custom_auth", custom_user_id: playerId },
    { type: "wallet", id: "wallet-alice", address: A, chain_type: "solana", wallet_client_type: "privy", connector_type: "embedded", imported: false, user_can_sign: true },
  ] };
}
const providerWallet = { id: "wallet-alice", address: A, chain_type: "solana", policy_ids: [config.policyId], additional_signers: [] };
function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>): typeof fetch {
  return (async (url, init) => handler(String(url), init ?? {})) as typeof fetch;
}

test("Privy data is authenticated server-side; only the internal ID selects ownership", async () => {
  const requests: Array<{ path: string; body: unknown }> = [];
  let created = false;
  const provider = createPrivyProvider(config, mockFetch((url, init) => {
    assert.ok(url.startsWith("https://api.privy.io/v1/"));
    assert.equal(init.redirect, "error");
    assert.equal((init.headers as Record<string, string>)["privy-app-id"], config.appId);
    const path = url.replace("https://api.privy.io/v1", "");
    const body = init.body ? JSON.parse(String(init.body)) : null;
    requests.push({ path, body });
    if (path.startsWith("/policies/")) return Response.json(policy);
    if (path === "/users/custom_auth/id") return created ? Response.json(providerUser()) : new Response(null, { status: 404 });
    if (path === "/users") { created = true; return Response.json(providerUser()); }
    if (path === "/wallets/wallet-alice") return Response.json(providerWallet);
    throw new Error("unexpected request");
  }));
  assert.deepEqual(await provider.ensureWallet("alice"), { appId: config.appId, userId: "did:privy:alice", walletId: "wallet-alice", address: A });
  assert.deepEqual(requests.find(r => r.path === "/users")?.body, {
    linked_accounts: [{ type: "custom_auth", custom_user_id: "alice" }], wallets: [{ chain_type: "solana", policy_ids: [config.policyId] }],
  });
  await provider.ensureWallet("alice");
  assert.equal(requests.filter(r => r.path === "/users").length, 1);
});

test("Privy rejects wrong subjects, imported/external wallets, absent export policy and extra signers without leaking raw errors", async () => {
  for (const variant of ["subject", "external", "imported", "policy", "signer", "transport"]) {
    const user = providerUser(variant === "subject" ? "other-player" : "alice");
    if (variant === "external") user.linked_accounts[1].connector_type = "injected";
    if (variant === "imported") user.linked_accounts[1].imported = true;
    const provider = createPrivyProvider(config, mockFetch((url) => {
      if (variant === "transport") throw new Error("secret-never-log bearer-token");
      if (url.includes("/policies/")) return Response.json(variant === "policy" ? { ...policy, rules: [{ method: "*", action: "ALLOW", conditions: [] }] } : policy);
      if (url.includes("/custom_auth/")) return Response.json(user);
      return Response.json({ ...providerWallet, additional_signers: variant === "signer" ? [{ signer_id: "backdoor" }] : [] });
    }));
    await assert.rejects(provider.ensureWallet("alice"), error => {
      assert.equal((error as Error).message, "Game wallet setup is temporarily unavailable");
      assert.equal(JSON.stringify(error).includes("secret"), false);
      return true;
    });
  }
});

test("lost provider creation replies reconcile by custom ID without a second wallet", async () => {
  let created = false, createCalls = 0;
  const provider = createPrivyProvider(config, mockFetch((url) => {
    if (url.includes("/policies/")) return Response.json(policy);
    if (url.endsWith("/custom_auth/id")) return created ? Response.json(providerUser()) : new Response(null, { status: 404 });
    if (url.endsWith("/users")) { createCalls++; created = true; throw new Error("reply lost"); }
    return Response.json(providerWallet);
  }));
  assert.equal((await provider.ensureWallet("alice")).walletId, "wallet-alice");
  assert.equal(createCalls, 1);
  assert.equal(gameWalletExternalId("alice"), gameWalletExternalId("alice"));
  assert.notEqual(gameWalletExternalId("alice"), gameWalletExternalId("bob"));
  assert.match(gameWalletExternalId("alice"), /^[a-zA-Z0-9_-]{1,64}$/);
});

test("providers other than Privy provision the same durable identity behind an immutable address", async () => {
  const db = new PGlite();
  try {
    for (const file of [
      "0001_auth.sql", "0002_rave.sql", "0009_wallet_proof.sql", "0021_player_identity.sql",
      "0022_embedded_wallets.sql", "0039_embedded_wallet_multi_provider.sql",
    ]) {
      await db.exec(await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
    }
    const sql = sqlFor(db);
    const tx = <T>(work: (s: Pick<Sql, "query">) => Promise<T>) => db.transaction(t => work(sqlFor(t)));
    await sql.query(`INSERT INTO "user"(id,name,email,"emailVerified") VALUES('alice','Alice','alice@example.test',true)`);
    const openfort: GameWalletProvider = {
      ensureWallet: async id => ({
        provider: "openfort", appId: "openfort", userId: `openfort:${id}`, walletId: `wallet-${id}`, address: A,
      }),
    };
    assert.deepEqual(await ensureGameWallet(sql, tx, "alice", openfort), { status: "ready", providerConfigured: true });
    const [wallet] = await sql.query<{ provider: string; address: string }>(
      "SELECT provider,address FROM player_embedded_wallets WHERE player_id='alice'",
    );
    assert.equal(wallet.provider, "openfort");
    assert.equal(wallet.address, A);
    assert.deepEqual(Object.keys(await readGameWalletState(sql, "alice", true)).sort(), ["providerConfigured", "status"]);
    await assert.rejects(
      sql.query("UPDATE player_embedded_wallets SET provider='privy' WHERE player_id='alice'"), /immutable/,
    );
    assert.equal(
      (await sql.query<{ provider: string }>("SELECT provider FROM player_embedded_wallets WHERE player_id='alice'"))[0].provider,
      "openfort",
    );
  } finally { await db.close(); }
});

test("an existing custom-auth user reconciles a lost wallet reply by permanent external ID", async () => {
  let lookups = 0, walletCreates = 0;
  const provider = createPrivyProvider(config, mockFetch((url, init) => {
    if (url.includes("/policies/")) return Response.json(policy);
    if (url.endsWith("/custom_auth/id")) {
      const user = providerUser();
      if (++lookups === 1) user.linked_accounts = user.linked_accounts.slice(0, 1);
      return Response.json(user);
    }
    if (url.includes(`/wallets/ext_wal_${gameWalletExternalId("alice")}`)) {
      assert.equal(init.method, "GET");
      return Response.json({ ...providerWallet, external_id: gameWalletExternalId("alice") });
    }
    if (url.endsWith("/wallets")) walletCreates++;
    return Response.json(providerWallet);
  }));
  assert.equal((await provider.ensureWallet("alice")).walletId, "wallet-alice");
  assert.equal(walletCreates, 0);
  assert.equal(lookups, 2);
});
