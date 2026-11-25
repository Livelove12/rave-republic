# Rave Republic — Final System Architecture

This document summarizes the integrated Rave Republic Monopoly platform architecture after Prompts 1–9, covering authentication, unified player identity, automatic embedded game wallets, the internal Game Points (GC) ledger with provenance, gameplay/room integration, and security hardening.

> **Core architectural invariant:** The established Monopoly game engine (`src/lib/game/engine.ts`), room lifecycle (`src/lib/multiplayer/room-lifecycle.server.ts`), waiting-room creator inactivity timer (5 minutes, exempt once live), and per-turn shot clock (`SHOT_CLOCK_MS = 90_000`, max 3 consecutive automatic turns, immutable holdings snapshot) are preserved intact. No second game engine or second timer system was introduced.

## 1. High-Level Layers

| Layer | Responsibility | Key Modules |
| --- | --- | --- |
| **Web UI (TanStack Start + React 19)** | Classic Monopoly felt tabletop, lobby, waiting room, live play, account/wallet management, sign-in & recovery | `src/routes/index.tsx`, `src/routes/login.tsx`, `src/routes/reset-password.tsx`, `src/routes/wallet.tsx`, `src/routes/room.$code.tsx`, `src/routes/play.$code.tsx`, `src/routes/demo.$code.tsx`, `src/routes/economy.tsx` |
| **Authentication & Session Layer** | Self-hosted Better Auth (`1.7.27`) with federated Google/X via Grok broker, verified Email/Password, optional ownership-verified Solana wallet login, explicit session-bound account linking | `src/lib/auth/server.ts`, `src/lib/auth/verify.server.ts`, `src/lib/auth/middleware.ts`, `src/lib/auth/player-security-plugin.ts`, `src/lib/auth/account-email.server.ts` |
| **Unified Player Identity** | Immutable internal `player_id` (= `user.id`), unique case-insensitive ASCII `@username`, permanent retired-username reservation, bounded prefix discovery, append-only audit trail | `src/lib/player/accounts.server.ts`, `src/lib/player/usernames.ts`, `src/lib/player/api.ts`, `src/lib/rave/player-identity.server.ts` |
| **Embedded Game Wallet (Gated)** | Provider-held Privy game wallet queued automatically per active player, strictly separated from external wager wallets and GC; no client export/receive/send enabled | `src/lib/player/embedded-wallets.server.ts`, `src/lib/player/privy.server.ts`, `src/lib/player/wallet-lifecycle.ts`, `src/lib/player/embedded-wallet-api.ts` |
| **Internal Game Points (GC) Ledger & Provenance** | Append-only double-checked GC accounting (`game_point_entries`, `game_point_balances`, `wallets.gc_balance` projection) plus FIFO lot lineage (`game_point_provenance`, `game_point_lots`, `game_point_consumptions`, `game_point_transfers`) | `src/lib/economy/game-point-ledger.server.ts`, `src/lib/economy/game-point-provenance.server.ts`, `src/lib/economy/game-point-api.ts` |
| **Multiplayer Room & Gameplay Engine** | 2–5 player authenticated rooms + public WebRTC P2P practice rooms; deterministic pure reducer; server-authoritative CSPRNG dice, revision checks, idempotent action receipts, hash-chained `match_events` | `src/lib/game/engine.ts`, `src/lib/game/end-game.ts`, `src/lib/game/action-validation.ts`, `src/lib/rave/api.ts`, `src/lib/multiplayer/practice-rooms.server.ts`, `src/lib/multiplayer/signaling.server.ts` |
| **Gated Real-Token Wager & Economy Layer** | Multi-token SPL wager quotes/deposits, match currency journal, multi-token basket settlement, withdrawals, and automated jobs (fail-closed until payment readiness checks pass) | `src/lib/economy/wagers.server.ts`, `src/lib/economy/game-currency.server.ts`, `src/lib/economy/basket-settlement.server.ts`, `src/lib/economy/automation.server.ts`, `src/lib/economy/readiness.ts` |
| **Persistence** | PostgreSQL (`pg` via `DATABASE_URL`) in deployed environments; embedded PGLite in local/preview environments, executing the identical 26 SQL migrations | `src/lib/db.ts`, `scripts/migrate.mjs`, `scripts/migration-plan.mjs`, `migrations/0001_*.sql` – `0026_*.sql` |

## 2. Separation of Four Distinct Domains

A primary design boundary across the entire repository is strict separation between four distinct concepts that must never be conflated:

1. **Player Identity (`user.id` / `player_accounts.player_id`):** Immutable internal primary key owned by the app. Sign-in providers (Google, X, email/password, optional linked wallet) and mutable `@username` handles attach to this single ID. Changing sign-in methods or usernames never alters room ownership, match history, or balances.
2. **Internal Game Points (`GC`):** Non-redeemable practice credit tracked exclusively through `append_game_point_entry()` and `transfer_game_points()`. Cannot be withdrawn, sold, converted, or used as staking/collateral for external financial payouts.
3. **In-Match Cash (`MM` / `matches.state` / `match_money_journal`):** Per-match Monopoly bankroll (starting at 1,500) scoped strictly to a single match. Never leaves the match or mutates external accounts directly.
4. **Wallets (Embedded vs. External):**
   - **Embedded game wallet (`player_embedded_wallets`):** Automatically queued per player account; no deposit/receive address or private key is exposed to clients; database triggers forbid reusing an external wallet address.
   - **External Solana wallet (`verified_wallets`):** Optional Phantom/Solana wallet verified via single-use Ed25519 challenge for gated wagers and optional opt-in sign-in; database triggers forbid reusing an embedded wallet address.

## 3. Gameplay & Account Integration Flow

1. **Authentication:** Every server function in `src/lib/rave/api.ts`, `src/lib/player/api.ts`, `src/lib/player/embedded-wallet-api.ts`, `src/lib/economy/game-point-api.ts`, `src/lib/economy/wager-api.ts`, `src/lib/economy/account-api.ts`, and `src/lib/solana/phantom.ts` enforces `authMiddleware` (same-site origin check + authoritative session check bypassing the 5-minute cookie cache + active `player_accounts.status = 'active'` check).
2. **Room Entry & Identity Resolution:** `ensurePlayer()` and `seatPlayer()` call `resolveRoomAccount()` (`src/lib/rave/player-identity.server.ts`), binding every human seat to their immutable `player_accounts.player_id`. Rooms support 2–5 players (`createRoom`, `lobby.tsx`, `room-wait.tsx`).
3. **Username Hydration:** Outgoing views (`readWallet`, `loadSeats`, `toRoomView`, `getMatch`, `mutateMatch`, `doStartMatch`, `loadPlayerMatchHistory`, `getGamePointAccount`) hydrate current `@username` values from `player_accounts` without mutating persisted `matches.state` ownership keys (`player.id`) or action/state hashes.
4. **Match Settlement & History:** Practice GC settlements call `recordGc()` -> `appendGamePointEntry()` with deterministic idempotency keys (`match:<matchId>:payout:<userId>`, `match:<matchId>:house`, `room:<roomId>:advance-settle:<userId>`). Match history queries `room_seats JOIN matches JOIN rooms` by immutable `rs.user_id = $1`, preserving full history across username changes.
5. **Preserved Timers:**
   - **Waiting room:** 5-minute creator inactivity deadline (`CREATOR_INACTIVITY_MS = 300_000`, `rooms.expiry_at` for authenticated rooms and `public_practice_rooms.creator_last_active_at` for practice rooms). Exempt once a room is full or `status = 'live'`/`'playing'`.
   - **Active gameplay:** Single existing per-decision `SHOT_CLOCK_MS = 90_000` inside `src/lib/game/engine.ts`. Automatic turns never fire before `turnDeadline`; 3 consecutive completed automatic turns trigger forfeiture using the original immutable holdings snapshot; completing a manual turn resets the counter.

## 4. Subsystem Documentation Index

- Database schema, triggers, indexes: [DATABASE.md](./DATABASE.md)
- API contracts, validators, rate limits: [API.md](./API.md)
- Authentication, linking, recovery: [AUTHENTICATION.md](./AUTHENTICATION.md) & [PLAYER-ACCOUNTS.md](./PLAYER-ACCOUNTS.md)
- GC accounting, transfers, provenance: [ACCOUNTING.md](./ACCOUNTING.md) & [GAME-POINTS.md](./GAME-POINTS.md)
- Embedded game wallets: [EMBEDDED-WALLETS.md](./EMBEDDED-WALLETS.md)
- Room lifecycle & timers: [ROOM-LIFECYCLE.md](./ROOM-LIFECYCLE.md)
- Gameplay integrity & rules: [GAMEPLAY-INTEGRITY.md](./GAMEPLAY-INTEGRITY.md)
- Security review & controls: [SECURITY-REVIEW.md](./SECURITY-REVIEW.md)
- Test report (20-point matrix): [TEST-REPORT.md](./TEST-REPORT.md)
- Deployment & migration runbook: [DEPLOYMENT-MIGRATIONS.md](./DEPLOYMENT-MIGRATIONS.md)
- Outstanding issues & release prerequisites: [OUTSTANDING-ISSUES.md](./OUTSTANDING-ISSUES.md)
