import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isMigrationFile, migrationName, migrationPrefix, pendingMigrations, assertUniqueMigrationOrder } from "./migration-plan.mjs";
import { projectRoot } from "./with-app-env.mjs";

const AUTH_MIGRATION = "0001_auth.sql";

/**
 * The auth-on copy of the Better Auth schema and its source, or null when the
 * app has not turned sign-in on (the shipped state).
 */
function authSchemaCopy(root) {
  const copy = join(root, "migrations", AUTH_MIGRATION);
  const source = join(root, "migrations/auth", AUTH_MIGRATION);
  if (!existsSync(copy) || !existsSync(source)) return null;
  return { copy: readFileSync(copy, "utf8"), source: readFileSync(source, "utf8") };
}

test("_migrations keys on basename, not path", () => {
  assert.equal(migrationName("/migrations/0002_todos.sql"), "0002_todos.sql");
  assert.equal(migrationName("migrations/auth/0001_auth.sql"), "0001_auth.sql");
  assert.equal(migrationName("0001_auth.sql"), "0001_auth.sql");
});

test("a file already applied from another directory does not re-apply", () => {
  // The auth-on path copies migrations/auth/0001_auth.sql into the globbed
  // directory; a database that already has it must not run it twice.
  assert.deepEqual(pendingMigrations(["/migrations/0001_auth.sql"], ["0001_auth.sql"]), []);
});

test("pending migrations are returned in name order", () => {
  assert.deepEqual(
    pendingMigrations(
      ["/migrations/0003_c.sql", "/migrations/0001_a.sql", "/migrations/0002_b.sql"],
      ["0001_a.sql"],
    ),
    [
      { name: "0002_b.sql", path: "/migrations/0002_b.sql" },
      { name: "0003_c.sql", path: "/migrations/0003_c.sql" },
    ],
  );
});

test("non-.sql entries are dropped (readdir also yields the auth/ directory)", () => {
  assert.equal(isMigrationFile("auth"), false);
  assert.deepEqual(pendingMigrations(["auth", "README.md"], []), []);
});

test("the auth schema ships outside the globbed directory", () => {
  const migrationsDir = join(projectRoot(), "migrations");
  assert.ok(readdirSync(join(migrationsDir, "auth")).includes("0001_auth.sql"));
  // Sign-in copies the auth schema up verbatim (enforced below); the app's own
  // migrations must always be discoverable from the globbed directory.
  assert.ok(
    pendingMigrations(readdirSync(migrationsDir), []).some(({ name }) => name === "0002_rave.sql"),
  );
});

test("a duplicate migration number is rejected before anything applies", () => {
  assert.throws(
    () => pendingMigrations(["/migrations/0033_a.sql", "/migrations/0033_b.sql"], []),
    /Duplicate migration number 0033/,
  );
  assert.throws(
    () => assertUniqueMigrationOrder(["0028_a.sql", "0028_b.sql"]),
    /Duplicate migration number 0028/,
  );
  assert.throws(
    () => pendingMigrations(["0033_a.sql", "0033_b.sql"], ["0033_a.sql", "0033_b.sql"]),
    /Duplicate migration number 0033/,
  );
});

test("the same basename from two directories is not a duplicate number", () => {
  assert.doesNotThrow(() =>
    assertUniqueMigrationOrder(["/migrations/0001_auth.sql", "/migrations/auth/0001_auth.sql"]),
  );
});

test("migrationPrefix reads the numeric ordering prefix", () => {
  assert.equal(migrationPrefix("/migrations/0033_name.sql"), "0033");
  assert.equal(migrationPrefix("0001_auth.sql"), "0001");
  assert.equal(migrationPrefix("no_prefix.sql"), null);
});

test("this workspace's migrations have unique numbers", () => {
  const migrationsDir = join(projectRoot(), "migrations");
  assert.doesNotThrow(() => assertUniqueMigrationOrder(readdirSync(migrationsDir)));
});

test("the full chain preserves consolidated receipt actions and upgrades earlier table shapes", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  const dir = join(projectRoot(), "migrations");
  const plan = pendingMigrations(readdirSync(dir), []);
  const consolidated = readFileSync(join(dir, "0035_non_custodial_final_architecture.sql"), "utf8");
  try {
    for (const { name } of plan) await db.exec(readFileSync(join(dir, name), "utf8"));
    assert.deepEqual(pendingMigrations(readdirSync(dir), plan.map(({ name }) => name)), []);

    // Reproduce the older shapes that CREATE TABLE IF NOT EXISTS cannot repair.
    await db.exec(`
      ALTER TABLE cleared_provenance_allowance DROP COLUMN total_exited_external_atoms;
      ALTER TABLE onchain_economy_receipts DROP CONSTRAINT onchain_economy_receipts_action_type_check;
      ALTER TABLE onchain_economy_receipts ADD CONSTRAINT legacy_receipt_actions
        CHECK (action_type IN ('match_payout'));
    `);
    await db.exec(consolidated);
    await db.exec(consolidated);
    const wallet = "1".repeat(32);
    await db.query(`INSERT INTO cleared_provenance_allowance
      (user_id, embedded_pubkey, mint, updated_at) VALUES ('upgrade-user', $1, $1, 1)`, [wallet]);
    assert.equal((await db.query(`SELECT total_exited_external_atoms::text AS exits
      FROM cleared_provenance_allowance WHERE user_id = 'upgrade-user'`)).rows[0].exits, "0");
    const actions = [
      "match_payout", "exchange_trade", "bank_right_buy", "foreclosure", "backing_bet",
      "epoch_claim", "exchange_instant_buy", "exchange_bid_accept", "mortgage_disburse", "backing_payout",
    ];
    for (const action of actions) {
      await db.query(`INSERT INTO onchain_economy_receipts
        (action_type, user_id, mint, amount_atoms, tx_signature, slot, created_at)
        VALUES ($1, 'upgrade-user', $2, 1, $1, 1, 1)`, [action, wallet]);
    }
    await assert.rejects(db.query(`INSERT INTO onchain_economy_receipts
      (action_type, user_id, mint, amount_atoms, tx_signature, slot, created_at)
      VALUES ('unknown', 'upgrade-user', $1, 1, 'invalid', 1, 1)`, [wallet]), /check constraint/);
    await assert.rejects(db.exec("DELETE FROM onchain_economy_receipts"), /append-only/);
    assert.equal((await db.query(`SELECT to_regprocedure('guard_game_external_wallet_separation()') IS NOT NULL AS present`)).rows[0].present, true);
  } finally {
    await db.close();
  }
});

test("this workspace's auth schema copy is byte-identical to its source", () => {
  // An edited copy diverges silently: basename keying skips it on a database
  // that already ran the original, and applies it on a fresh PGLite preview.
  const pair = authSchemaCopy(projectRoot());
  if (pair === null) return; // sign-in off — nothing has been copied up
  assert.equal(
    pair.copy,
    pair.source,
    "migrations/0001_auth.sql has been edited — it must stay a verbatim copy of migrations/auth/0001_auth.sql",
  );
});

test("the copy check reads both files and catches an edit", () => {
  const root = mkdtempSync(join(tmpdir(), "auth-schema-"));
  mkdirSync(join(root, "migrations/auth"), { recursive: true });
  writeFileSync(join(root, "migrations/auth", AUTH_MIGRATION), "create table t ();\n");
  assert.equal(authSchemaCopy(root), null);

  writeFileSync(join(root, "migrations", AUTH_MIGRATION), "create table t ();\n");
  const same = authSchemaCopy(root);
  assert.equal(same.copy, same.source);

  writeFileSync(join(root, "migrations", AUTH_MIGRATION), "create table t (x int);\n");
  const drifted = authSchemaCopy(root);
  assert.notEqual(drifted.copy, drifted.source);
});
