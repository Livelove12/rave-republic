// @ts-check
/**
 * Migration bookkeeping shared by the two appliers — `scripts/migrate.mjs`
 * (deploy, `readdir`) and `src/lib/db.ts` (PGLite preview, `import.meta.glob`).
 *
 * Applied files are keyed by BASENAME, so the same file applies once no matter
 * which directory it is globbed from. That is what makes the auth schema safe to
 * copy from `migrations/auth/` into `migrations/` when an app turns sign-in on:
 * a database that already has `0001_auth.sql` will not re-run it.
 *
 * Neither applier descends into subdirectories, so `migrations/auth/*.sql` is
 * out of scope for both until it is copied up.
 */

/**
 * The `_migrations` key for a migration path (or bare filename).
 * @param {string} path
 * @returns {string}
 */
export function migrationName(path) {
  return path.split("/").pop() ?? path;
}

/**
 * @param {string} path
 * @returns {boolean}
 */
export function isMigrationFile(path) {
  return path.endsWith(".sql");
}

/**
 * The numeric ordering prefix of a migration ("0033" from "0033_name.sql").
 * @param {string} path
 * @returns {string | null}
 */
export function migrationPrefix(path) {
  const match = /^(\d+)/.exec(migrationName(path));
  return match ? match[1] : null;
}

/**
 * Code-point order, never locale order. `localeCompare` resolves ties through
 * the machine's ICU locale, so two deploys could apply the same files in
 * different orders.
 * @param {{ name: string }} a
 * @param {{ name: string }} b
 */
function compareMigrations(a, b) {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * Reject two migration files that share a numeric prefix.
 *
 * Ordering is filename-only and `_migrations` is keyed by basename, so a
 * duplicate number is not a cosmetic clash: both files apply, and whichever
 * spelling sorts first can decide the schema: CREATE TABLE IF NOT EXISTS
 * does not reconcile divergent definitions of an existing table. Fail loudly
 * instead of allowing parallel migration authors to reuse a number.
 *
 * @param {Iterable<string>} paths
 */
export function assertUniqueMigrationOrder(paths) {
  /** @type {Map<string, string>} */
  const byPrefix = new Map();
  for (const path of paths) {
    if (!isMigrationFile(path)) continue;
    const name = migrationName(path);
    const prefix = migrationPrefix(name);
    if (prefix === null) continue;
    const seen = byPrefix.get(prefix);
    if (seen !== undefined && seen !== name) {
      throw new Error(
        `Duplicate migration number ${prefix}: "${seen}" and "${name}". ` +
          "Migrations apply in filename order, so sharing a number makes the " +
          "effective schema depend on spelling. Renumber one before applying.",
      );
    }
    byPrefix.set(prefix, name);
  }
}

/**
 * Migrations in `paths` that are not yet in `applied`, in apply order.
 * Non-`.sql` entries (a `readdir` also yields `migrations/auth/`) are dropped.
 * @param {Iterable<string>} paths
 * @param {Iterable<string>} applied
 * @returns {Array<{ name: string, path: string }>}
 */
export function pendingMigrations(paths, applied) {
  const entries = [...paths];
  assertUniqueMigrationOrder(entries);
  const done = new Set(applied);
  return entries
    .filter(isMigrationFile)
    .map((path) => ({ name: migrationName(path), path }))
    .sort(compareMigrations)
    .filter(({ name }) => !done.has(name));
}
