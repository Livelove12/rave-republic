# Unified player identity and authentication

For automatic, provider-held game wallets (separate from external wallets and
GC), see [EMBEDDED-WALLETS.md](./EMBEDDED-WALLETS.md). Wallet identity provisioning
is gated; no real-token spending or key export is enabled by that rollout.

## Compatibility decision

The existing Better Auth `user.id` **is the internal player ID**. It is generated
by the authentication system independently of Google/email/wallet provider
subjects and never changes when a sign-in method or username changes. The new
`player_accounts.player_id` references that same ID, rather than introducing a
second competing identity ID. Existing `wallets.user_id`, room seats, live/saved
game actor IDs, event hashes and financial records are not rewritten.

`authMiddleware` exposes `playerId` and the existing `userId` compatibility alias.
The client exposes a separate `playerId` field without changing the meaning of
the established `user.id` consumed by the game. Local guests, `dev-user`, bots and
the protocol account are not authenticated human player accounts.

## Sign-in methods

- Google remains the existing `grok-google` broker integration. X and verified
  gate sessions are retained; no replacement authentication service was added.
- Email/password signup and login use Better Auth's existing credential system,
  with verified email, 12–128-character passwords and token-based recovery.
- A previously ownership-verified external Solana wallet can be explicitly
  enabled as an **additional** login method. It is not wallet-first signup.
  Login signs a single-use, origin/browser/purpose-bound message, then issues an
  ordinary Better Auth session for the same internal player ID.
- Connecting a wallet, verifying ownership, enabling wallet login and authorizing
  a transaction are separate capabilities. No transaction authorization, wallet
  provisioning, crypto custody or Helius Rings integration was added.

Better Auth is pinned to `1.7.27`, replacing the vulnerable audited `1.6.x`
installation. Generic broker providers now use the library's standard social
endpoints. Production broker configuration must allow:

```
https://<app-origin>/api/auth/callback/grok-google
https://<app-origin>/api/auth/callback/grok-x
```

The preview popup uses the same upgraded provider/session API and still
preserves its partitioned-cookie/bearer behavior.

## Secure linking and recovery

Settings uses **link**, not sign-in/provider switching. The current method must
have authenticated within five minutes; a server-created, short-lived link
intent binds OAuth state to the exact current session and provider. The callback
must still have that authoritative session. Matching email addresses alone do
not link accounts. A method already owned by another player cannot be reassigned.
Database uniqueness backs provider-subject ownership.

The last ordinary sign-in method cannot be removed. A database owner lock also
protects concurrent unlink requests. Internal player/provider ownership cannot
be mutated through a credential refresh. Username and method events are
append-only. Adding a credential does not create a new player or starter GC grant.

Password setup/recovery is sent only through the account email flow. Successful
password reset revokes existing sessions; reset links are single-use. Sessions
can be listed and individually revoked from the account page. Protected game
server functions bypass cookie cache and check active player status, so revocation
is not delayed by the five-minute display cache.

Disabling wallet login revokes wallet-derived sessions. Changing/removing the
ownership-verified external wallet also revokes its login grant and sessions.
Wallet login never grants access to a different player's profile or balance.

## Deployment prerequisites, not configured by this change

- Durable `DATABASE_URL`, stable `BETTER_AUTH_SECRET` and exact
  `BETTER_AUTH_URL`/application origin.
- Existing Google/broker credentials and approved callback URLs.
- Server-only `RESEND_API_KEY` and `AUTH_EMAIL_FROM` using an authorized sending
  domain. Account email links must match `BETTER_AUTH_URL` (or `APP_ORIGIN`).

No secrets are written into the repository. Missing email configuration fails
explicitly; no email/recovery token is printed or fabricated. The recovery UI uses
a non-enumerating response. Live Google and real email delivery require external
configuration verification before release; local mocked-provider tests do not
prove those production services are configured.

## Usernames and discovery

`player_accounts` has an immutable player-ID primary key and a unique lowercase
username. Each authenticated user gets an opaque generated handle in the same
transaction that creates the user. Existing human accounts are backfilled once.
Display names/tokens remain in the existing profile system; a display name is not
a unique username.

Custom usernames are ASCII, 3–24 characters, start with a letter and contain only
letters, numbers and underscores. Leading `@`, whitespace and case are normalized
at the boundary. Reserved names and system/staff/generated namespaces are
protected. Database constraints enforce the same ownership and reserved-name
rules. A username availability check is advisory; the unique claim at commit
decides a race.

Changes require the current profile version, append a history event and preserve
the old username claim permanently. Old names cannot be reassigned or silently
redirected. Existing game/transaction snapshots remain unchanged. Search matches
the current chosen username's literal prefix, requires at least three characters,
is authenticated/rate-limited, and returns at most ten minimal player cards.
It never returns wallet addresses, emails, credentials, balances or history.

The account page adds registration, availability checks and discovery to the
existing wallet/profile UI. The game lobby and waiting room no longer show
simulated/linked addresses as player identity. External wallet details are kept
inside a separate, optional section.

All account surfaces follow the existing Rave Republic tabletop design from the
approved desktop references: deep green felt, brushed-metal and dark teal
panels, gold display headings, cyan section labels, beveled glossy actions and
sunken input wells. They reuse `chrome-panel`, `chrome-inset`, `btn-gold`,
`btn-emerald`, `btn-bottom-bar`, `btn-red-pill`, `skeuo-title-plate`,
`font-display` and the felt palette rather than introducing a separate visual
system. Sign-in and recovery must feel like part of the game, not a detached SaaS
dashboard.

## Migration and rollout

`0021_player_identity.sql` is additive and repeatable. It creates player profiles,
permanent username claims, reserved names, account events, request limits, explicit
login/link challenges, opt-in wallet login grants and wallet-session mappings, plus
Better Auth's database rate-limit table. It backfills actual auth users only.

The provider-subject unique index deliberately fails on ambiguous existing
ownership: inspect duplicates instead of automatically merging accounts. Review
the deployed `_migrations` state and any pending `0019`/`0020` before rollout.
No production migration is applied by this implementation task.

Existing `wallets` is still the GC balance store. Its initial grant/history is
written only when the wallet insert actually succeeds; repeated/concurrent login
cannot duplicate initialization history. This authentication task does not enable
GC peer transfers or real-token transfers, convert practice credits, change game
rules, deploy contracts, or change fee/overdraft/staking policies.

## Verification

Run `npm run test:accounts`, root/Solana TypeScript checks and existing game,
lifecycle, economy, security, wager and basket suites. The account suite exercises
real Better Auth handlers over isolated PGlite, with local-only mail/provider test
doubles: verification, reset/replay, revocation, explicit cross-provider linking,
same-email takeover rejection, stale/revoked-session rejection, username races,
reserved names, permanent aliases, limited discovery, wallet message proof,
opt-in grants and wallet-session revocation.

No authentication bypass, test email inbox endpoint or test signer is installed
in the application. Use `DATABASE_URL=` for local builds/tests so the existing
build-time migrator cannot touch Neon. Keep the established `testing` deployment
branch policy; no push/deploy is implied by passing local tests.
