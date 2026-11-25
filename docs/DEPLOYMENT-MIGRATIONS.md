# Rave Republic — Deployment & Migration Instructions

## 1. Environment Variables Checklist

### Required for Production (Auth + Database)
| Variable | Scope | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Server only | PostgreSQL / Neon connection string. Required for durable accounts, ledger, and matches. |
| `VITE_AUTH_ENABLED` | Build + Server | Must be `true` in production. Setting `false` with `DATABASE_URL` fails closed. |
| `BETTER_AUTH_URL` | Server | Exact canonical HTTPS origin (e.g. `https://play.raverepublic.app`). Used for OAuth callbacks and email link origin verification. |
| `BETTER_AUTH_SECRET` | Server only | High-entropy 32+ byte random secret. Rotating invalidates active sessions. |
| `GROK_AUTH_ISSUER` | Server | Grok auth broker issuer URL. |
| `GROK_AUTH_CLIENT_ID` / `GROK_AUTH_CLIENT_SECRET` | Server only | Per-app broker OAuth client credentials. Broker must whitelist `https://<origin>/api/auth/callback/grok-google` and `.../grok-x`. |

### Required for Email Verification & Password Recovery
| Variable | Scope | Purpose |
| --- | --- | --- |
| `RESEND_API_KEY` | Server only | Resend API key for transactional verification and reset emails. |
| `AUTH_EMAIL_FROM` | Server only | Verified sender address on an authorized sending domain. |
| `APP_ORIGIN` | Server (fallback) | Fallback origin if `BETTER_AUTH_URL` is unset. |

### Optional — Automatic Embedded Game Wallets (Privy)
| Variable | Scope | Purpose |
| --- | --- | --- |
| `PRIVY_APP_ID` | Server only | Privy application ID. |
| `PRIVY_APP_SECRET` | Server only | Privy application secret (never exposed to browser). |
| `PRIVY_API_URL` | Server (optional) | Defaults to `https://api.privy.io`. |

> Without Privy variables configured, account creation still queues `player_embedded_wallets` rows in `pending` state and displays a clear non-blocking status; no login or practice gameplay is broken.

### Gated — Real-Token Wagers & Economy (Off by Default)
Real-token wagers, withdrawals, and automated settlement jobs remain hard-gated behind `src/lib/economy/readiness.ts` (`assertPaymentReadiness()`). Do not enable payment readiness until external Solana RPC/escrow, multi-token oracle, and settlement worker checks are independently verified (see [SOLANA-LAUNCH.md](./SOLANA-LAUNCH.md), [SOLANA-SETUP.md](./SOLANA-SETUP.md), [ESCROW.md](./ESCROW.md)).

## 2. Pre-Migration Checks (Production Postgres / Neon)

Before applying migrations `0021`–`0026` to an existing database:

1. **Take a database snapshot / branch backup** in Neon (or `pg_dump`).
2. **Inspect `_migrations`** to confirm which files are already applied (`0001`–`0020`):
   ```sql
   SELECT name, applied_at FROM _migrations ORDER BY name;
   ```
3. **Check for duplicate provider subjects** (migration `0021` creates `UNIQUE("providerId", "accountId")` on `account` and intentionally fails rather than auto-merging ambiguous accounts):
   ```sql
   SELECT "providerId", "accountId", count(*)
   FROM "account"
   GROUP BY 1, 2
   HAVING count(*) > 1;
   ```
   Resolve any duplicate rows manually before running `0021`.
4. **Inspect legacy `wallets` vs `tx_log` counts** (for audit comparison before `0023` backfill):
   ```sql
   SELECT count(*) AS wallets, sum(gc_balance) AS total_gc FROM wallets;
   SELECT count(*) AS legacy_tx_rows FROM tx_log;
   ```

## 3. Running Migrations

### Automated Deploy Path
`npm run build` runs:
1. `node scripts/with-app-env.mjs vite build`
2. `node scripts/package-pglite.mjs`
3. `npm run db:migrate` (`node scripts/migrate.mjs`)

When `DATABASE_URL` is set, `scripts/migrate.mjs` applies every pending `.sql` file in `migrations/` (non-recursive, sorted lexicographically) inside its own `BEGIN ... COMMIT` transaction and records it in `_migrations`.

### Manual Pre-Deploy Migration Run (Recommended for Production)
```bash
DATABASE_URL="postgres://..." npm run db:migrate
```

### Safe Local Builds (Never Touch Production DB)
Always clear `DATABASE_URL` for local builds and tests so the build-time migrator skips remote Postgres:
```bash
DATABASE_URL= npm run build
```

## 4. Post-Migration Verification Queries

After migrations `0021`–`0026` finish, run these read-only checks against production Postgres:

```sql
-- 1. Confirm all 26 migrations recorded
SELECT name, applied_at FROM _migrations ORDER BY name;

-- 2. Confirm every human user has a player_accounts row and queued embedded wallet
SELECT count(*) AS missing_accounts
FROM "user" u LEFT JOIN player_accounts p ON p.player_id = u.id
WHERE p.player_id IS NULL;

SELECT count(*) AS missing_embedded_wallets
FROM player_accounts p LEFT JOIN player_embedded_wallets e ON e.player_id = p.player_id
WHERE e.player_id IS NULL;

-- 3. Confirm zero GC ledger / provenance integrity issues
SELECT * FROM game_point_integrity_issues LIMIT 20;

-- 4. Confirm wallets.gc_balance matches game_point_balances.balance for all accounts
SELECT count(*) AS drifted_wallets
FROM wallets w
LEFT JOIN game_point_balances b ON b.account_id = w.user_id
WHERE b.account_id IS NULL OR w.gc_balance <> b.balance;
```

All four diagnostic queries must return `0` rows / `0` counts.

## 5. Rollback & Safety Notes

- Migrations `0021`–`0026` are **additive** and **idempotent** (`IF NOT EXISTS`, `CREATE OR REPLACE FUNCTION`, `ON CONFLICT DO NOTHING`).
- **Do not drop `game_point_entries`, `game_point_provenance`, `player_accounts`, or `player_username_claims` on an application rollback** — rolling back application code while leaving additive tables intact preserves audit history and player balances.
- For an emergency full rollback prior to live traffic, restore the pre-migration Neon snapshot/branch taken in Step 2.
- **Branch & deploy policy:** Never push or deploy automatically from local verification. Follow the repository's `testing` branch verification workflow before promoting to production.
