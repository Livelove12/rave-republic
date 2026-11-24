# Automatic game wallet identity (Privy)

## Four separate records

- **Player account:** existing Better Auth `user.id` / `player_accounts.player_id`.
  Google, verified email/password and explicitly linked external-wallet sign-in
  authenticate this account; usernames never become ownership keys.
- **Game wallet:** `player_embedded_wallets`, one row per player, linked to the
  actual Privy user DID and provider wallet ID. Provider IDs are not game IDs.
  No application-generated wallet key, seed, MPC share or recovery secret exists.
- **External wallet:** existing optional Phantom proof in `verified_wallets`.
  This is the connection used for wagers, not the embedded game wallet. The two
  address namespaces cannot overlap.
- **Game points:** append-only `game_point_entries` with `game_point_balances`
  and the guarded `wallets.gc_balance` projection (see `GAME-POINTS.md`). Neither
  GC nor match cash is token collateral or a withdrawable provider balance.

## Automatic lifecycle and recovery

Migration `0022_embedded_wallets.sql` inserts a durable pending wallet intent
whenever a real player account is inserted, and backfills existing players.
Verified signup, email verification and session creation invoke provisioning.
Unverified email registration queues the intent but does not allocate provider
resources before email ownership is proved. A root-level authenticated bootstrap
also reconciles pending/retry intents on any page, not just `/wallet`.

The server looks up Privy by `custom_user_id = player_id`, never by email. It
creates a user-owned Solana wallet under an approved **deny-all policy**. No
browser SDK or second login flow is required. It checks provider-linked account
ownership, embedded/non-imported status, wallet ID/address, policy IDs and the
absence of additional signers before recording the mapping. A browser cannot
submit an address, provider subject, private key or signing proof for this flow.

Concurrent requests use a durable 90-second lease, with a 60-second failure
cooldown. Existing custom-auth users are reconciled before creation. Wallets
created for an existing user have a deterministic, app-unique provider
`external_id`, so lost responses can be reconciled even after the provider's
24-hour idempotency window. A provider outage leaves a retry state, not a new
account or failed login. Only fixed error codes are persisted; raw provider
errors, bodies and credentials are never logged or returned.

Recovering email/password or signing in with another **already linked** method
retains the same player ID and wallet mapping. Recovery never deletes, rotates or
recreates the wallet. A revoked mapping cannot silently be revived. Provider-side
signing/recovery authorization must still be configured and tested before real
funds are enabled; restoring an app session is not blanket spending authority.

## Transfer boundaries

- There is no direct deposit, receive-address, QR, top-up or import/export flow.
- A future send may select an external address or another player's **current
  username**. The server rejects raw known game-wallet addresses, self-sends,
  retired usernames and inactive/unready recipients. Destination resolution is
  server-only and is **not** a payment authorization.
- There is no public username-to-wallet-address API. Confirmation must bind the
  resolved immutable player/wallet, asset, amount, network and request ID before
  submission, rather than resolving a mutable username again later.
- Username-based player-to-player sends are allowed by the product rule; direct
  external deposits/self top-ups are not. Solana itself cannot prevent someone
  sending unsolicited tokens to a public address. Such transfers must never
  automatically credit game points or supported balances.
- **Sending, wager custody and balance crediting remain disabled.** This change
  implements account/wallet identity, not a payment adapter or GC-token bridge.

## Privy setup — owner action required

1. Sign in at <https://dashboard.privy.io> and create a Rave Republic app. Prefer
   a separate test app first. Do not enable funding, cross-app wallet access,
   delegated signers or key export for this integration.
2. Request **Custom authentication** under **Integrations → Built-in**. The app's
   dashboard showed a **Scale** requirement on 2026-11-23. The public pricing
   page checked on 2026-11-24 lists JWT authentication under Developer features;
   confirm actual app entitlement with Privy before enabling provisioning. Do
   not upgrade or purchase a plan without the owner's approval.
3. In **User management → Authentication → JWT integration**, use the existing
   game authentication authority and `sub` as the ID claim. For the intended
   server-only signing architecture choose **server-side only**, not browser
   JWT authentication. Register the game's public verification key/JWKS when
   signing is implemented; never paste the private key into Privy or the client.
4. Create a **Solana policy** containing an unconditional **DENY** rule for
   method `*`, with an empty conditions list. This denies signing and key/seed
   export while identity setup is tested. The integration fetches and validates
   this policy before provisioning; an allow rule causes a closed failure.
   Do not relax the policy to make an incomplete transfer path work.
5. In Vercel project `raverepublicstart`, add these **server-only** variables to
   the intended environment, through the dashboard's encrypted env settings:
   - `PRIVY_APP_ID`
   - `PRIVY_APP_SECRET` (secret; never send it in chat)
   - `PRIVY_GAME_WALLET_POLICY_ID`
   - `PRIVY_EMBEDDED_WALLETS_ENABLED=true`
   There is no `VITE_PRIVY_*` variable and no provider token endpoint.
6. Apply `0021_player_identity.sql` then `0022_embedded_wallets.sql` in order
   through the existing migrator. Keep the feature disabled until the database
   and stable production authentication are configured. Missing settings show
   an explicit unavailable state; the app never fabricates a ready wallet.
7. Verify with the test app: one provider wallet after concurrent sign-ins,
   failed-provider recovery, password reset retaining the same mapping, account
   switching, denied export/signing, and no keys/addresses in browser responses.
   Then separately review signing authorization, MFA, custody, payment amounts,
   idempotency, settlement and fee accounting before any real-funds launch.

The app does not claim Privy wallets are intrinsically non-exportable. Privy
supports export; the approved provider policy denies it, and the app exposes no
export or seed-phrase interface. Policy owners/admins must protect policy-update
authority and monitor changes. This is a provider enforcement requirement, not a
hidden-button security model.

## Live authentication prerequisites

Email/password already uses Better Auth verification/reset flows. Configure
`RESEND_API_KEY` and verified `AUTH_EMAIL_FROM`, plus a stable `BETTER_AUTH_SECRET`,
`BETTER_AUTH_URL` and `APP_ORIGIN`. Google currently uses the `grok-google` broker:
it needs production `GROK_AUTH_CLIENT_ID`, `GROK_AUTH_CLIENT_SECRET` and issuer
settings accepting `https://raverepublicstart.vercel.app/api/auth/callback/grok-google`.
The shared preview OAuth client is not a production client. Direct Google OAuth
would need a separate explicit provider implementation and registered callback;
do not enter a `/callback/google` URL for the current broker implementation.

`main` deploys nothing; the public Vercel production branch remains `testing`.
Never deploy an auth-enabled build without usable production sign-in/recovery.

### Provisioning checkpoint (2026-11-24)

Privy app and deny-all policy have been created. Vercel Production contains the
Privy credentials/policy ID and stable `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`
and `APP_ORIGIN`. Embedded wallet provisioning remains disabled. Production
email sender/API credentials and Google broker credentials are still required.

The owner requested a cheaper wallet option. Crossmint's
[published pricing](https://www.crossmint.com/pricing) offers 5,000 monthly active
embedded wallets free, then $0.01 per additional active wallet. Its
[bring-your-own-auth guide](https://docs.crossmint.com/wallets/guides/bring-your-own-auth.md)
documents custom JWT integration. This is a candidate, not a verified drop-in
replacement: confirm Solana signing/export restrictions and production account
entitlement before changing providers. No provider switch or paid upgrade has
been made. Privy's [pricing page](https://www.privy.io/pricing) and the observed
dashboard entitlement differ, so reconfirm that first to avoid needless migration.

## References consulted

- skills.sh: first-party `better-auth/skills` → `better-auth-best-practices`
  (session/auth hooks and explicit account linking). Guidance is reference only.
- Privy: [server-side user wallets](https://docs.privy.io/recipes/wallets/server-side-user-wallets),
  [create user](https://docs.privy.io/api-reference/users/create),
  [query users](https://docs.privy.io/user-management/users/managing-users/querying-users),
  [external IDs](https://docs.privy.io/wallets/wallets/external-ids), and
  [policy enforcement](https://docs.privy.io/controls/policies/overview).
