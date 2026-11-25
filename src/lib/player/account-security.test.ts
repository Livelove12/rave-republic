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
});
