# Rave Republic — Outstanding Issues & Release Prerequisites

This document lists every known outstanding issue, external service prerequisite, pre-existing gap, and intentionally deferred capability identified during the Prompts 1–9 integration review. Nothing listed here is marked complete.

## 1. External Service Prerequisites (Not Verifiable by Local Mocked Tests)

Passing local PGlite and mocked-provider automated tests do **not** prove external production services are configured or reachable. Each item below must be verified in staging/production before launch:

| # | Area | Status | What Must Be Verified Live |
| --- | --- | --- | --- |
| 1 | **Google OAuth (`grok-google`) & X (`grok-x`)** | Code complete, live broker unverified | Production `GROK_AUTH_ISSUER`, `GROK_AUTH_CLIENT_ID`, `GROK_AUTH_CLIENT_SECRET`, and allowlisted callback URLs (`https://<origin>/api/auth/callback/grok-google`, `.../grok-x`). |
| 2 | **Email Verification & Password Recovery (Resend)** | Code complete, live delivery unverified | Production `RESEND_API_KEY`, verified sending domain in `AUTH_EMAIL_FROM`, exact `BETTER_AUTH_URL` origin match, inbox deliverability & spam checks. Currently fails closed when env vars are absent. |
| 3 | **Privy Embedded Game Wallets** | Provisioning pipeline complete & gated; live Privy API unverified | Server-only `PRIVY_APP_ID` and `PRIVY_APP_SECRET`, custom-auth wallet provisioning, export-disabled policy, and retry behavior against live Privy API. |
| 4 | **Real-Token Wagers, Escrow & Basket Payouts** | Intentionally gated (`assertPaymentReadiness()`) | Solana RPC / Helius finality, Jupiter pricing feeds, escrow authority custody, withdrawal workers, and `SOLANA-LAUNCH.md` launch checklist. Practice GC remains completely separate. |
| 5 | **Multi-Connection PostgreSQL Contention Verification** | Test exists (`scripts/game-point-postgres.test.mjs`), skipped locally without `GAME_POINT_TEST_DATABASE_URL` | Run `GAME_POINT_TEST_DATABASE_URL=<disposable-pg-url> node --test scripts/game-point-postgres.test.mjs` against real PostgreSQL/Neon to verify multi-connection locking outside PGlite. |

## 2. Pre-Existing Repository & Operational Issues Found During Review

| Severity | Issue | Location | Recommended Follow-Up |
| --- | --- | --- | --- |
| **Medium** | **Stale Grok starter-template tests in `npm run test` (`scripts/**/*.test.mjs`) fail on customized app** | `scripts/with-app-env.test.mjs`, `scripts/migrate.test.mjs`, `scripts/brand-check.test.mjs`, `scripts/write-atomic.test.mjs` | Those starter-template tests assert `VITE_AUTH_ENABLED === 'false'`, `migrations/` is empty, and `.grok/skills/og/references` exists. Because Rave Republic enables auth and ships 26 migrations, `npm run test` fails on the `scripts/**/*.test.mjs` prefix before reaching the `src/` unit tests. Do not silently delete them without deciding whether to update template assertions or split `test:template` from `test:app`. |
| **Medium** | **Better Auth client IP forwarding not configured for reverse proxies** | `src/lib/auth/server.ts` | Better Auth logs a warning (`Rate limiting could not determine a client IP and is falling back to a single shared per-path bucket`). Configure `advanced.ipAddress.ipAddressHeaders` and `trustedProxies` to match Vercel/CDN headers before high-traffic production launch so one user cannot exhaust the shared auth rate-limit bucket for others. |
| **Medium** | **Database role separation for trigger-enforced immutability** | `migrations/0023` – `0025`, `scripts/migrate.mjs` | PostgreSQL triggers guard `wallets`, `game_point_*`, and `player_*` against accidental/application mutations, `DELETE`, and `TRUNCATE`, but a database owner/superuser role can bypass or alter triggers. Run migrations under an owner role and the live application under a least-privilege runtime role (`SELECT`/`INSERT`/`UPDATE` only where needed, no `DDL` ownership). |
| **Low** | **Unauthenticated `/reset-password` audit event attribution** | `src/lib/auth/player-security-plugin.ts` | `hooks.after` logs `password-reset` to `player_account_events` only when an authoritative session exists. Because a user resetting a forgotten password is usually signed out, that unauthenticated reset consumes the Better Auth verification token and revokes sessions, but does not emit a `player_account_events` row unless hooked at `databaseHooks.user.update` or `account.update`. |
| **Low** | **Authenticated E2E browser smoke tests require a live signed-in session** | `scripts/*-smoke.mjs` | Unauthenticated/dev-mode browser smoke scripts do not exercise live Google OAuth, real email verification, or authenticated `/wallet` transfers. Add a dedicated staging E2E harness with a real test account. |
| **Low** | **Security activity UI panel not yet rendered on `/wallet`** | `src/lib/player/api.ts` (`getMySecurityEvents`), `src/routes/wallet.tsx` | `getMySecurityEvents` is implemented, auth-guarded, and tested, but not yet rendered as a visible "Recent security activity" section on `/wallet`. |
| **Low** | **Legacy `tx_log` table still present in schema** | `migrations/0002_rave.sql`, `migrations/0023_game_point_ledger.sql` | Zero active code writes to `tx_log`; `listTxLog` reads `game_point_entries`. `tx_log` is retained strictly as historical read-only archive after `0023` backfill. |
| **Low** | **`banker_tier` recomputation order after advance settlement** | `src/lib/rave/api.ts` (`settleIfNeeded`) | `settleIfNeeded` updates `wallets.banker_tier` immediately after crediting match payout, then calls `settleSeatAdvance` which may debit advance repayment + fee. Recomputing `banker_tier` after `settleSeatAdvance` would eliminate a rare edge-case tier lag until next match. |
| **Info** | **Untracked local `screenshots/` directory** | `screenshots/` | Left untracked intentionally per repository rules (never commit screenshots, `.keys/`, `.grok/`, or `.env*`). |

## 3. Intentionally Out-of-Scope / Deferred Features

- **No financial / crypto transfer UI for embedded game wallets:** `resolveGameWalletSendTarget()` exists server-side with tests, but sending/depositing/exporting from embedded wallets is intentionally not live yet (`docs/EMBEDDED-WALLETS.md`).
- **No GC withdrawal, redemption, or token conversion:** Internal Game Points (GC) remain permanently non-redeemable practice credit.
- **No changes to Monopoly timed-play cutoff policy:** Timed games retain immediate deadline settlement by `assetValue` (see `docs/GAMEPLAY-INTEGRITY.md`).
- **No push or deployment performed:** All commits remain local per repository policy until explicitly reviewed and pushed by the maintainer.
