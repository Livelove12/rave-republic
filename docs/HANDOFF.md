# Rave Republic handoff — 2026-12-01

## Current checkpoint

- Branch: `main`
- Commit: `3a96466` — `feat: finish audited multiplayer economy and table experience`
- `main` is **ahead of `origin/main` by 1**; nothing was pushed.
- `testing` is still at `1682b86` and was intentionally **not** updated, so no
  public Vercel deployment was triggered.
- Working tree is clean except for untracked `screenshots/` (70 paths). Do not
  commit them.
- Local preview: `http://127.0.0.1:8081/` via `npm run preview:restart`.
- Dev server: `http://localhost:8080` via `sh startup.sh`.

## What this commit contains

Security-audit remediation plus the approved gameplay/UX pass:

- Account, auth, wager, escrow, payout and settlement hardening from the audit.
- Non-custodial clearing, basket settlement, exchange, credit/backing and bank
  vault flows, with migrations `0027`–`0038`.
- Spectator mode for account rooms (`/watch/$code`) and practice rooms
  (`/demo/$code?watch=1`), with wallets, RNG and undealt decks stripped.
- Speed-Blitz host preset: 15-minute match, 2 opening deeds per seat, forced
  auctions. Parser and engine both normalize it.
- Bot-initiated fair trades with per-bot cooldown.
- AFK/auto-turn strike badges and a live match clock.
- Auction `+10/+50/+100` shortcuts; existing decision clock unchanged.
- Per-deed Trade shortcuts on your own and opponents' deeds, with the deed
  preselected when opened from an opponent's holdings.
- Post-match "Turning Point" recap; mixed-table auto-end when only bots remain
  (highest net worth wins, seat order breaks ties).
- Practice "Run It Back" rematch with monotonic `revision`/`seq`.
- Account rematch (`createRematchRoom`) that opens a fresh room with the same
  tier, seat limit, ruleset, house rules, mode and bot seats. Human opponents
  join with the new code and accept the rules themselves. Wager rooms are
  rejected so fresh USD entries and anti-collusion guards still apply.
- Rivalry records (`buildRivalries`) derived from settled match history, shown
  on `/profile` and `/wallet`; no new table or migration.
- Wallet Security Activity feed.
- `docs/FEATURE_DECISIONS.md` records implemented/deferred decisions and Neon
  integration notes.

## Verification already completed

- `test:security` 51/51
- `test:accounts` 41/41
- `test:game` 129/129
- `test:lifecycle` 26/26
- `test:game-currency` 13/13
- `test:wagers` 21/21
- `test:baskets` 23/23
- `npm run typecheck` pass
- `npm run build` pass
- `git diff --check` clean before commit
- Browser QA: home, Speed-Blitz start, holdings selector, opponent-deed Trade
  preselection, no horizontal overflow, no console errors.
- Account-only rivalry/rematch panels were **not** browser-rendered because
  preview sign-in requires email verification and no mail provider is
  configured. Their logic is covered by unit tests; typecheck/build pass.

## Blockers / required configuration

- Neon (Antigravity) quota exhausted until `2026-12-03T12:39:33Z`.
- Public auth deployment still needs `BREVO_API_KEY` or `RESEND_API_KEY`,
  `AUTH_EMAIL_FROM`, `CRON_SECRET`, and the `GROK_*` variables.
- Privy embedded-wallet provisioning is gated by Scale/custom-auth entitlement.
- Migrations `0021`–`0038` have **not** been applied to Neon production.
- Real-token custody/sending/withdrawals remain disabled.

## Recommended next steps

1. Do not merge `main` into `testing` until the Neon migration plan is confirmed.
   `testing` is the public Vercel branch.
2. Back up Neon, apply `0021`–`0038` in order, then run the full test suite
   against the migrated database.
3. Configure the auth mail provider and cron secret, then sign in with a real
   test account and browser-QA `/profile`, `/wallet`, rivalries, account
   rematch and the game-over recap.
4. After that, merge `main` into `testing` for public deployment.
5. Optional polish: add a "Rematch" action to settled rows in match history so
   it is discoverable outside the game-over screen.
6. Dialogue/personality lines remain deferred to separate work.

## Key files

- `src/lib/rave/api.ts` — room creation/join, rematch, match actions.
- `src/lib/rave/account-rematch.ts` — rematch permission and rules plan.
- `src/lib/rave/rivalries.ts` — derived head-to-head records.
- `src/components/rave/rivalries-panel.tsx` — shared profile/wallet panel.
- `src/components/rave/remote-table.tsx` — account game-over rematch flow.
- `src/lib/game/rematch.ts` — practice rematch helper.
- `src/lib/game/bot-trades.ts` — bot trade proposals.
- `src/lib/game/house-rules.ts` — Speed-Blitz normalization.
- `src/lib/multiplayer/spectator-state.ts` — spectator projection stripping.
- `src/routes/watch.$code.tsx`, `src/routes/api/watch.ts` — public spectator.
- `docs/FEATURE_DECISIONS.md` — approved/deferred feature decisions.
- `artifacts/neon-assist-handoff.md` — earlier Neon coordination notes.

## Ownership note

The user authorized ownership of Neon-reserved files for this pass, including
`src/lib/rave/api.ts` and `migrations/*`. Preserve the existing economy,
settlement and provenance contracts when integrating.
