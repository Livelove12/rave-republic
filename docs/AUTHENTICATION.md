# Rave Republic — Authentication Documentation

This document details the complete authentication architecture, session lifecycle, account linking rules, recovery flows, and operational prerequisites. See also [PLAYER-ACCOUNTS.md](./PLAYER-ACCOUNTS.md) for identity compatibility notes.

## 1. Engine & Configuration (`src/lib/auth/server.ts`)

- **Library:** Self-hosted Better Auth `1.7.27` mounted at `/api/auth/*` (`src/routes/api/auth/$.ts`).
- **Identity Key:** Better Auth's `user.id` is the single immutable internal player ID (`player_accounts.player_id`). Inserting into `"user"` fires `AFTER INSERT` trigger `auth_user_player_identity`, which atomically creates the player's `player_accounts` row (with generated placeholder handle `p_<hex>` and `username_chosen = false`), records the initial claim in `player_username_claims`, and fires `queue_embedded_wallet` to create a `pending` row in `player_embedded_wallets`.
- **Database Backing:** Uses PostgreSQL (`pg.Pool`) when `DATABASE_URL` is set, or embedded PGLite via `pgliteDialect` in local/preview mode.
- **Tri-Mode Safety:**
  - **Deployed (`DATABASE_URL` + auth enabled):** Real Better Auth sessions persisted in Postgres; `BETTER_AUTH_URL` and `BETTER_AUTH_SECRET` required.
  - **Preview (`*.grok-sandbox.com`):** Real federated sign-in via preview client + PGLite; partitioned-iframe bearer token forwarding via `authMiddleware.client` and Better Auth `bearer()` plugin.
  - **Auth Disabled (`VITE_AUTH_ENABLED=false`):** Fails closed if `DATABASE_URL` is set (`requireUserId()` throws rather than sharing `dev-user`).

## 2. Supported Sign-In Methods

### A. Google & X (Federated OAuth)
- Configured via Better Auth `genericOAuth` federating to `GROK_AUTH_ISSUER` (`grok-google`, `grok-x`) with `scopes: ["openid", "profile", "email"]` and `authorizationUrlParams: { idp, prompt: "login" }`.
- OAuth tokens are encrypted at rest (`account.encryptOAuthTokens: true`).
- Production callback URLs required on the broker:
  - `https://<app-origin>/api/auth/callback/grok-google`
  - `https://<app-origin>/api/auth/callback/grok-x`

### B. Email & Password
- Enabled via `src/lib/auth/email-password.ts` (`emailAndPasswordEnabled = true`).
- Password policy: 12–128 characters (`minPasswordLength: 12`, `maxPasswordLength: 128`).
- `requireEmailVerification: true`, `sendOnSignUp: true`, `sendOnSignIn: true`, `autoSignInAfterVerification: false`.
- `revokeSessionsOnPasswordReset: true`.
- Email delivery (`src/lib/auth/account-email.server.ts`): Server-only Resend HTTPS API (`RESEND_API_KEY`, `AUTH_EMAIL_FROM`, `BETTER_AUTH_URL`/`APP_ORIGIN`). Validates that verification/reset URLs match the exact configured app origin and `http:`/`https:` scheme. Fails explicitly when unconfigured — never prints or fabricates tokens.

### C. Optional Linked Solana Wallet Sign-In
- **Opt-in only, never signup:** A player must first sign in via Google/X/email, verify ownership of an external Solana wallet (`verified_wallets`), and explicitly toggle wallet login on via `POST /api/auth/wallet-login/permission` with a fresh session (`<= 5 minutes`).
- **Challenge (`POST /api/auth/wallet-login/challenge`):** Checks exact `Origin`, rate-limits (`5 / 300s` by pubkey hash), stores single-use challenge in `player_auth_challenges` (5-minute TTL), binds browser via `__Host-rave-wallet-login` (`HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`).
- **Verify (`POST /api/auth/wallet-login/verify`):** Checks exact `Origin` and `__Host-rave-wallet-login` cookie, rate-limits outside transaction (`5 / 300s` by challenge hash), locks challenge + `player_wallet_logins` + `verified_wallets` + active `player_accounts`, verifies canonical Ed25519 signature over purpose/origin/binding/nonce message, marks challenge used, issues standard Better Auth session, records mapping in `player_wallet_sessions`, rechecks active grant under lock to close disable races, clears challenge cookie, and logs `wallet-sign-in`.
- **Revocation:** Disabling wallet login or changing/deleting `verified_wallets` automatically deletes all rows in `"session"` referenced by `player_wallet_sessions` for that player.

## 3. Session Protection & Cookie Hardening

- **Host-locked cookies:** All Better Auth cookies use the `__Host-` prefix (`__Host-grok-auth.session_token`, `__Host-grok-auth.session_data`, `__Host-grok-auth.account_data`, `__Host-grok-auth.dont_remember`) with `secure: true`, `sameSite: "lax"`, `path: "/"`, and no `Domain` attribute — preventing sibling-subdomain cookie tossing.
- **Immediate revocation enforcement:** Although `session.cookieCache` (5 min) speeds up UI display checks, `getSessionUser()` (`src/lib/auth/verify.server.ts`) calls `auth.api.getSession({ headers, query: { disableCookieCache: true } })` and queries `player_accounts.status = 'active'` on every protected server function.
- **Fresh authentication window (`FRESH_AUTH_MS = 300_000`):** Sensitive operations (`/link-social`, `/unlink-account`, `/change-password`, `/set-password`, `/revoke-sessions`, `/revoke-other-sessions`, `/wallet-login/permission`) enforce a session created within the last 5 minutes via `playerSecurity` plugin `before` hook + `assertFreshAuthentication()`.
- **Origin & CSRF isolation:** `trustedOrigins` in Better Auth + `assertSameSiteRequest()` in `authMiddleware`.

## 4. Explicit Account Linking & Anti-Takeover Guards

- `disableImplicitLinking: true`, `trustedProviders: []`, `requireLocalEmailVerified: true`, `allowDifferentEmails: true`.
- **Matching email is NEVER authority to auto-merge accounts.** Signing in with Google using the same email as an existing credential account rejects with `account_not_linked` rather than silently attaching the provider.
- **Interactive linking flow (`SignInSettings`):**
  1. Caller initiates `/link-social` with a fresh authoritative session (`idToken` shortcut is rejected).
  2. `playerSecurity` rate-limits (`5 / 300s`), inserts a 5-minute `provider-link` row in `player_auth_challenges` bound to `authBinding(session.session.id)` and `provider`, and attaches `raveLinkIntent` to server OAuth state.
  3. On callback (`databaseHooks.account.create.before`), the server verifies the current authoritative session still matches `state.link.userId`, atomically consumes the `provider-link` challenge (`used_at = clock_timestamp()`), and records `sign-in-method-linked`. Revoked or mismatched sessions fail closed.
- **Database ownership guards (`0021_player_identity.sql`):**
  - `UNIQUE("providerId", "accountId")` prevents one provider identity from belonging to two players.
  - `auth_method_owner_guard` trigger blocks changing `account."userId"` and blocks deleting the last sign-in method (using a per-user `FOR UPDATE` lock to close concurrent unlink races).

## 5. Account Recovery

- **Email password recovery:** Initiated from `/login` ("Forgot password?") or `/wallet` (`SignInSettings` -> "Set or recover email password", requiring `emailVerified = true`).
- **Non-enumerating UI:** Recovery form always displays a generic confirmation message when accepted.
- **Token completion (`/reset-password`):** Calls `authClient.resetPassword({ token, newPassword })`, clears the token from browser history (`window.history.replaceState`), consumes the token once, revokes all prior sessions (`revokeSessionsOnPasswordReset: true`), and logs `password-reset` when authenticated.
- **Identity & asset continuity:** Recovery restores access to the exact same `player_accounts.player_id`, `@username`, GC ledger balance, match history, and embedded game wallet (never creating a duplicate account or new starter grant).
