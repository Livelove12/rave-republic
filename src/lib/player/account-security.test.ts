import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import {
  changeUsername,
  discoverPlayers,
  limitPlayerRequest,
  listAccountAuditEvents,
  readPlayerAccount,
  recordAccountAuditEvent,
  sanitizeAuditMetadata,
  usernameAvailability,
} from "./accounts.server.ts";
import { normalizeUsername, usernameFormatAllowed, usernameReserved } from "./usernames.ts";
import { readGameWalletState } from "./embedded-wallets.server.ts";
import {
  appendGamePointEntry,
  auditGamePointAccount,
  GamePointLedgerError,
} from "../economy/game-point-ledger.server.ts";
import { auditPointProvenance, transferGamePoints } from "../economy/game-point-provenance.server.ts";
import { sendAccountEmail } from "../auth/account-email.server.ts";
import { assertFreshAuthentication, authBinding, FRESH_AUTH_MS } from "../auth/player-security.ts";
import { resolveTrustedOrigins } from "../auth/origin.server.ts";
import { emptyLobby, reduce } from "../game/engine.ts";
import { handlePracticeRooms } from "../multiplayer/practice-rooms.server.ts";
import { handleSignaling } from "../multiplayer/signaling.server.ts";
import { makeRoomCode } from "../rave/constants.ts";
import { revokeRotatedWalletGrants } from "../solana/wallet-proof.server.ts";

const MIGRATIONS = [
  "0001_auth.sql",
  "0002_rave.sql",
  "0003_chain.sql",
  "0004_credit.sql",
  "0009_wallet_proof.sql",
  "0021_player_identity.sql",
  "0022_embedded_wallets.sql",
  "0023_game_point_ledger.sql",
  "0024_game_point_provenance.sql",
  "0025_account_security_hardening.sql",
];

function sqlFor(db: { query: PGlite["query"] }): Pick<Sql, "query"> {
  return {
    query: async <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
      (await db.query<T>(text, params)).rows,
  };
}

async function setup() {
  const db = new PGlite();
  for (const file of MIGRATIONS) {
    await db.exec(await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  }
  // Confirm idempotency of migration 0025
  await db.exec(await readFile(new URL("../../../migrations/0025_account_security_hardening.sql", import.meta.url), "utf8"));
  const sql = sqlFor(db);
  const tx = <T>(work: (s: Pick<Sql, "query">) => Promise<T>) => db.transaction((t) => work(sqlFor(t)));

  async function addPlayer(id: string, username: string, startingGc = 100) {
    await sql.query(
      `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $2, $3, true)`,
      [id, `Player ${id}`, `${id}@secure.test`],
    );
    await tx((s) => changeUsername(s, id, { username, expectedVersion: 0 }));
    await sql.query(
      `INSERT INTO wallets(user_id, display_name, gc_balance, solana_pubkey, token) VALUES ($1, $2, 0, $3, 'hat')`,
      [id, `Player ${id}`, `pda-${id}`],
    );
    if (startingGc > 0) {
      await appendGamePointEntry(sql, {
        accountId: id,
        kind: "credit",
        delta: startingGc,
        description: "Starting game point balance",
        source: "wallet_initialization",
        idempotencyKey: `wallet:init:${id}`,
        provenance: { classification: "promotional", gameId: "monopoly" },
      });
    }
  }

  return { db, sql, tx, addPlayer };
}

describe("account architecture security hardening", () => {
  it("blocks username impersonation prefixes, suffixes, confusables, and double/trailing underscores at app and DB layers", async () => {
    const { db, sql, tx, addPlayer } = await setup();
    try {
      await addPlayer("alice", "alice_one", 100);

      // Unicode confusables (Cyrillic 'а', fullwidth 'Ａ') and malformed handles
      for (const bad of ["\u0430dmin", "\uFF21lice", "a b c", "1alice", "ab"]) {
        assert.throws(() => normalizeUsername(bad));
      }

      // Consecutive/trailing underscores rejected for registration while prefix search still works
      for (const badFmt of ["alice__one", "alice_"]) {
        assert.equal(usernameFormatAllowed(badFmt), false);
        assert.equal((await usernameAvailability(sql, badFmt)).available, false);
        await assert.rejects(() => tx((s) => changeUsername(s, "alice", { username: badFmt, expectedVersion: 1 })), /underscore/);
      }
      assert.deepEqual((await discoverPlayers(sql, "@ALICE_")).map((p) => p.username), ["alice_one"]);

      // Impersonation prefixes, suffixes, and reserved exact handles blocked in TS and DB triggers
      const spoofed = [
        "staff", "wallet", "escrow", "house", "dealer", "bot",
        "moderator_joe", "official_rave", "security_ops", "treasury_desk", "bank_desk", "staff_alice", "bot_alpha",
        "alice_admin", "alice_support", "alice_official", "alice_moderator", "alice_staff", "alice_security", "alice_bot",
      ];
      for (const handle of spoofed) {
        assert.equal(usernameReserved(handle), true, `expected ${handle} to be reserved`);
        assert.equal((await usernameAvailability(sql, handle)).available, false);
        await assert.rejects(() => tx((s) => changeUsername(s, "alice", { username: handle, expectedVersion: 1 })), /reserved/);
        // Direct DB bypass attempt must also be rejected by guard_player_identity
        await assert.rejects(
          () => tx(async (s) => {
            await s.query("INSERT INTO player_username_claims(username,player_id) VALUES($1,'alice') ON CONFLICT DO NOTHING", [handle]);
            await s.query("UPDATE player_accounts SET username=$1, version=version+1 WHERE player_id='alice'", [handle]);
          }),
          /reserved|invalid/i,
        );
      }
    } finally {
      await db.close();
    }
  });

  it("enforces DB access guards against unauthorized balance edits, wallet/history deletion, TRUNCATE, and suspended/system transfers", async () => {
    const { db, sql, addPlayer } = await setup();
    try {
      await addPlayer("alice", "alice_acct", 100);
      await addPlayer("bob", "bob_acct", 100);

      // Direct balance & ledger tampering blocked
      await assert.rejects(() => sql.query("UPDATE wallets SET gc_balance = 999999 WHERE user_id = 'alice'"), /maintained by the ledger/);
      await assert.rejects(() => sql.query("UPDATE game_point_balances SET balance = 999999 WHERE account_id = 'alice'"), /maintained by the ledger/);
      await assert.rejects(
        () => sql.query("INSERT INTO game_point_entries(account_id,seq,kind,amount,delta,balance_before,balance_after,description,source,idempotency_key) VALUES('alice',99,'credit',500,500,100,600,'forged','forged','forged:1')"),
        /maintained by the ledger/,
      );
      await assert.rejects(() => sql.query("DELETE FROM game_point_entries WHERE account_id = 'alice'"), /append-only/);
      await assert.rejects(() => sql.query("UPDATE game_point_entries SET delta = 999 WHERE account_id = 'alice'"), /append-only/);

      // Wallet deletion and TRUNCATE across identity, wallet, audit, and ledger tables blocked
      await assert.rejects(() => sql.query("DELETE FROM wallets WHERE user_id = 'alice'"), /cannot be deleted/);
      for (const table of [
        "wallets",
        "player_accounts",
        "player_username_claims",
        "player_account_events",
        "player_embedded_wallets",
        "player_embedded_wallet_events",
        "game_point_entries",
        "game_point_balances",
        "game_point_transfers",
        "game_point_provenance",
        "game_point_lots",
        "game_point_consumptions",
      ]) {
        await assert.rejects(() => sql.query(`TRUNCATE TABLE ${table} CASCADE`), /append-only/);
      }

      // Protocol / bot / suspended-account transfers blocked directly in transfer_game_points()
      await assert.rejects(
        () => transferGamePoints(sql, { senderId: "alice", recipientId: "protocol", amount: 10, idempotencyKey: "sys-1", description: "bad" }),
        GamePointLedgerError,
      );
      await assert.rejects(
        () => transferGamePoints(sql, { senderId: "protocol", recipientId: "alice", amount: 10, idempotencyKey: "sys-2", description: "bad" }),
        GamePointLedgerError,
      );
      await sql.query("UPDATE player_accounts SET status = 'suspended' WHERE player_id = 'bob'");
      await assert.rejects(
        () => transferGamePoints(sql, { senderId: "alice", recipientId: "bob", amount: 10, idempotencyKey: "susp-1", description: "to suspended" }),
        GamePointLedgerError,
      );
      await assert.rejects(
        () => transferGamePoints(sql, { senderId: "bob", recipientId: "alice", amount: 10, idempotencyKey: "susp-2", description: "from suspended" }),
        GamePointLedgerError,
      );
      // Re-verify Alice's balance was untouched
      assert.equal((await auditGamePointAccount(sql, "alice")).balance, 100);
    } finally {
      await db.close();
    }
  });

  it("prevents duplicate transactions, payload-mismatch replays, and concurrent balance overdraft races", async () => {
    const { db, sql, addPlayer } = await setup();
    try {
      await addPlayer("alice", "alice_race", 100);
      await addPlayer("bob", "bob_race", 50);

      // Exact idempotent replay returns same transfer without double-debit
      const first = await transferGamePoints(sql, {
        senderId: "alice",
        recipientId: "bob",
        amount: 20,
        idempotencyKey: "req-idem-1",
        description: "Valid transfer",
      });
      const replay = await transferGamePoints(sql, {
        senderId: "alice",
        recipientId: "bob",
        amount: 20,
        idempotencyKey: "req-idem-1",
        description: "Valid transfer",
      });
      assert.equal(replay.id, first.id);
      assert.equal((await auditGamePointAccount(sql, "alice")).balance, 80);
      assert.equal((await auditGamePointAccount(sql, "bob")).balance, 70);

      // Same idempotency key with altered amount fails closed as duplicate conflict
      await assert.rejects(
        () => transferGamePoints(sql, {
          senderId: "alice",
          recipientId: "bob",
          amount: 25,
          idempotencyKey: "req-idem-1",
          description: "Valid transfer",
        }),
        (err: unknown) => err instanceof GamePointLedgerError && err.code === "duplicate",
      );

      // 5 concurrent transfers of 40 GC against 80 GC remaining -> exactly 2 succeed, 3 fail, 0 overdraft
      const concurrent = await Promise.allSettled(
        Array.from({ length: 5 }, (_, i) =>
          transferGamePoints(sql, {
            senderId: "alice",
            recipientId: "bob",
            amount: 40,
            idempotencyKey: `race-${i}`,
            description: `Race transfer ${i}`,
          }),
        ),
      );
      assert.equal(concurrent.filter((r) => r.status === "fulfilled").length, 2);
      assert.equal(concurrent.filter((r) => r.status === "rejected").length, 3);

      for (const id of ["alice", "bob"]) {
        const ledger = await auditGamePointAccount(sql, id);
        const prov = await auditPointProvenance(sql, id);
        assert.equal(ledger.consistent, true);
        assert.equal(ledger.projected, true);
        assert.equal(prov.consistent, true);
      }
      assert.equal((await auditGamePointAccount(sql, "alice")).balance, 0);
      assert.equal((await auditGamePointAccount(sql, "bob")).balance, 150);
    } finally {
      await db.close();
    }
  });

  it("enforces non-rollback rate limiting, protects sensitive data and wallet credentials, and validates audit logs", async () => {
    const { db, sql, tx, addPlayer } = await setup();
    try {
      await addPlayer("alice", "alice_audit", 100);
      await addPlayer("bob", "bob_audit", 100);

      // Outer rate-limit persists even when inner business transaction rolls back
      for (let i = 0; i < 3; i++) {
        await limitPlayerRequest(sql, "alice", "probe-guard", 3, 60);
        await assert.rejects(
          () => tx(async () => {
            throw new Error("Simulated failed transfer probe");
          }),
          /Simulated failed/,
        );
      }
      await assert.rejects(() => limitPlayerRequest(sql, "alice", "probe-guard", 3, 60), /Too many requests/);

      // Audit logging rejects sensitive keys at BOTH app and DB trigger layers
      for (const badKey of ["password", "secret", "sessionToken", "privateKey", "seedPhrase", "mnemonic", "email", "cookie", "authorization", "apiKey"]) {
        assert.throws(() => sanitizeAuditMetadata({ [badKey]: "leaked" }), /Sensitive material/);
        await assert.rejects(
          () => sql.query("INSERT INTO player_account_events(player_id,kind,metadata) VALUES('alice','bad',$1::jsonb)", [JSON.stringify({ [badKey]: "leaked" })]),
          /Sensitive material/,
        );
      }

      // Valid audit events are strictly scoped to the owning account
      await recordAccountAuditEvent(sql, "alice", "profile-updated", { piece: "hat" });
      await recordAccountAuditEvent(sql, "bob", "password-changed", {});
      const aliceEvents = await listAccountAuditEvents(sql, "alice");
      const bobEvents = await listAccountAuditEvents(sql, "bob");
      assert.ok(aliceEvents.some((e) => e.kind === "profile-updated"));
      assert.equal(aliceEvents.some((e) => e.kind === "password-changed"), false);
      assert.ok(bobEvents.some((e) => e.kind === "password-changed"));

      // Embedded wallet public view never exposes addresses or provider credentials/IDs
      await sql.query(
        `UPDATE player_embedded_wallets
            SET status = 'ready',
                provider_app_id = 'privy-app-secret',
                provider_user_id = 'did:privy:user123',
                provider_wallet_id = 'wal_secret_123',
                address = '11111111111111111111111111111111'
          WHERE player_id = 'alice'`,
      );
      const walletState = await readGameWalletState(sql, "alice", true);
      assert.deepEqual(Object.keys(walletState).sort(), ["providerConfigured", "status"]);
      assert.equal(walletState.status, "ready");
      assert.equal(JSON.stringify(walletState).includes("privy"), false);
      assert.equal(JSON.stringify(walletState).includes("111111"), false);

      // Fresh-auth & account recovery checks
      assert.throws(() => assertFreshAuthentication(new Date(Date.now() - FRESH_AUTH_MS - 1000)), /Sign in again/);
      assert.equal(authBinding("challenge-1").length, 64);
      await assert.rejects(
        () => sendAccountEmail({ to: "alice@secure.test", url: "https://evil.example/reset?token=123", kind: "reset" }, {
          apiKey: "key",
          from: "noreply@rave.test",
          origin: "https://rave.test",
        }),
        /Invalid account email origin/,
      );

      // Suspended account cannot read its own audit log or account profile
      await sql.query("UPDATE player_accounts SET status = 'suspended' WHERE player_id = 'bob'");
      await assert.rejects(() => readPlayerAccount(sql, "bob"), /unavailable/);
      await assert.rejects(() => listAccountAuditEvents(sql, "bob"), /unavailable/);
    } finally {
      await db.close();
    }
  });

  it("verifies every exported server function in account, wallet, ledger, and gameplay APIs enforces authMiddleware", async () => {
    const apiFiles = [
      "../player/api.ts",
      "../player/embedded-wallet-api.ts",
      "../economy/game-point-api.ts",
      "../rave/api.ts",
    ];
    for (const rel of apiFiles) {
      const source = await readFile(new URL(rel, import.meta.url), "utf8");
      const matches = [...source.matchAll(/export const (\w+)\s*=\s*createServerFn\([^)]*\)\s*([\s\S]{0,160})/g)];
      assert.ok(matches.length > 0, `Expected exported server functions in ${rel}`);
      for (const [, fnName, snippet] of matches) {
        assert.ok(
          snippet.includes(".middleware([authMiddleware])"),
          `Server function ${fnName} in ${rel} must enforce authMiddleware`,
        );
      }
      // Verify no client-supplied userId/playerId validator field is accepted on account/ledger/wallet mutations
      if (rel !== "../rave/api.ts") {
        assert.equal(/\b(userId|playerId|accountId)\s*:\s*z\./.test(source), false, `${rel} must not accept client-supplied account IDs`);
      }
    }
  });

  it("rejects cross-site signaling, abusive renames, production localhost origins, and weak room codes", async () => {
    // V4: cross-origin and cross-site signaling is rejected before any DB work.
    const crossOrigin = await handleSignaling(new Request("https://app.rave.test/api/rtc", {
      method: "POST",
      headers: { origin: "https://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ op: "leave", room: "ABCD1234", peer: "p1" }),
    }));
    assert.equal(crossOrigin.status, 403);

    const crossSite = await handleSignaling(new Request("https://app.rave.test/api/rtc", {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site", "content-type": "application/json" },
      body: JSON.stringify({ op: "leave", room: "ABCD1234", peer: "p1" }),
    }));
    assert.equal(crossSite.status, 403);

    // V4: the raw body is capped before JSON.parse, so a huge payload cannot allocate first.
    const oversized = await handleSignaling(new Request("https://app.rave.test/api/rtc", {
      method: "POST",
      headers: { origin: "https://app.rave.test", "sec-fetch-site": "same-origin" },
      body: "x".repeat(310_000),
    }));
    assert.equal(oversized.status, 413);

    // Same-origin traffic is not blocked: it reaches JSON parsing (400) instead of 403.
    const sameOrigin = await handleSignaling(new Request("https://app.rave.test/api/rtc", {
      method: "POST",
      headers: { origin: "https://app.rave.test", "sec-fetch-site": "same-origin" },
      body: "{",
    }));
    assert.equal(sameOrigin.status, 400);

    // V6: no-op and bankrupt renames cannot bump the match revision.
    const lobby = emptyLobby({ hostId: "p1", roomCode: "TEST01", now: 1000, rng: 42 });
    const started = reduce(lobby, {
      type: "start",
      players: [
        { id: "p1", name: "Alice", token: "hat", isBot: false, wallet: "w1", startingCash: 1500 },
        { id: "p2", name: "Bob", token: "car", isBot: false, wallet: "w2", startingCash: 1500 },
      ],
      mode: "normal",
      seed: 42,
      hostId: "p1",
      roomCode: "TEST01",
    }, { actorId: "p1", now: 1000 });
    assert.equal(started.ok, true);

    const noop = reduce(started.state, { type: "rename", name: "Alice" }, { actorId: "p1", now: 1001 });
    assert.equal(noop.ok, false);
    assert.match(noop.error ?? "", /unchanged/i);

    const renamed = reduce(started.state, { type: "rename", name: "Alice2" }, { actorId: "p1", now: 1001 });
    assert.equal(renamed.ok, true);
    assert.equal(renamed.state.players.find((p) => p.id === "p1")?.name, "Alice2");

    const bankruptState = structuredClone(started.state);
    bankruptState.players.find((p) => p.id === "p1")!.bankrupt = true;
    const bankruptRename = reduce(bankruptState, { type: "rename", name: "Zombie" }, { actorId: "p1", now: 1001 });
    assert.equal(bankruptRename.ok, false);
    assert.match(bankruptRename.error ?? "", /Bankrupt/);

    // V7: production never trusts localhost, while development keeps it for local QA.
    assert.deepEqual(
      resolveTrustedOrigins({ BETTER_AUTH_URL: "https://rave.test", VERCEL_ENV: "production" }, [], ["http://localhost:8080"]),
      ["https://rave.test"],
    );
    assert.deepEqual(
      resolveTrustedOrigins({ BETTER_AUTH_URL: "https://rave.test" }, [], ["http://localhost:8080"]),
      ["https://rave.test", "http://localhost:8080"],
    );

    // V8: room codes come from the CSPRNG and stay in the 32-character alphabet.
    const codes = Array.from({ length: 32 }, () => makeRoomCode());
    for (const code of codes) assert.match(code, /^[A-HJ-NP-Z2-9]{6}$/);
    assert.ok(new Set(codes).size > 1);
  });

  it("revokes wallet-derived sessions and login grants when the verified wallet rotates", async () => {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE TABLE "session"(id text PRIMARY KEY);
        CREATE TABLE player_wallet_sessions(session_id text PRIMARY KEY, player_id text NOT NULL, pubkey text NOT NULL);
        CREATE TABLE player_wallet_logins(player_id text NOT NULL, pubkey text NOT NULL);
      `);
      const sql = sqlFor(db);
      const oldKey = "OldWa11et111111111111111111111111111111111";
      const newKey = "NewWa11et111111111111111111111111111111111";
      await sql.query(`INSERT INTO "session"(id) VALUES('s1'),('s2'),('s3')`);
      await sql.query("INSERT INTO player_wallet_sessions(session_id, player_id, pubkey) VALUES('s1','alice',$1),('s2','alice',$1)", [oldKey]);
      await sql.query("INSERT INTO player_wallet_sessions(session_id, player_id, pubkey) VALUES('s3','bob',$1)", [oldKey]);
      await sql.query("INSERT INTO player_wallet_logins(player_id, pubkey) VALUES('alice',$1)", [oldKey]);

      // Re-verifying the same key is a no-op, not a logout.
      await revokeRotatedWalletGrants(sql, "alice", oldKey, oldKey);
      assert.equal((await sql.query(`SELECT id FROM "session"`)).length, 3);

      // A rotated key drops the player's wallet sessions and old login grant,
      // leaving other players and the new grant untouched.
      await sql.query("UPDATE player_wallet_sessions SET pubkey=$1 WHERE player_id='alice'", [newKey]);
      await revokeRotatedWalletGrants(sql, "alice", oldKey, newKey);
      assert.deepEqual((await sql.query<{ id: string }>(`SELECT id FROM "session" ORDER BY id`)).map((r) => r.id), ["s3"]);
      assert.equal((await sql.query("SELECT * FROM player_wallet_logins WHERE player_id='alice'")).length, 0);
      assert.equal((await sql.query("SELECT * FROM player_wallet_sessions WHERE player_id='bob'")).length, 1);
    } finally {
      await db.close();
    }
  });

  it("caps practice-room creation per host key and rejects cross-site room writes", async () => {
    const db = new PGlite();
    try {
      await db.exec(`
        CREATE TABLE public_practice_rooms(
          code text PRIMARY KEY,
          host_key_hash text NOT NULL,
          host_name text NOT NULL,
          player_limit integer NOT NULL,
          occupied integer NOT NULL,
          status text NOT NULL,
          created_at timestamptz NOT NULL DEFAULT now(),
          last_seen timestamptz NOT NULL DEFAULT now(),
          creator_last_active_at timestamptz NOT NULL DEFAULT now()
        );
      `);
      const sql = sqlFor(db) as unknown as Sql;
      const key = "a".repeat(64);
      const create = (headers: Record<string, string> = {}) =>
        handlePracticeRooms(new Request("https://app.rave.test/api/practice-rooms", {
          method: "POST",
          headers: { origin: "https://app.rave.test", "sec-fetch-site": "same-origin", "content-type": "application/json", ...headers },
          body: JSON.stringify({ op: "create", key, hostName: "Host", limit: 4 }),
        }), sql, Date.now());

      // Risk 2: a cross-site page cannot create rooms even with a valid host key.
      assert.equal((await create({ "sec-fetch-site": "cross-site" })).status, 403);
      assert.equal((await create({ origin: "https://evil.example" })).status, 403);

      // Five simultaneously open rooms is the cap.
      for (let i = 0; i < 5; i++) assert.equal((await create()).status, 201);
      assert.equal((await create()).status, 429);

      // With those closed, the rolling 10-per-minute cap still applies.
      await sql.query("UPDATE public_practice_rooms SET status='closed'");
      for (let i = 0; i < 5; i++) assert.equal((await create()).status, 201);
      assert.equal((await create()).status, 429);
    } finally {
      await db.close();
    }
  });
});
