# Rave Republic — API Documentation

All application RPCs are implemented as TanStack Start `createServerFn` endpoints plus four HTTP route handlers (`/api/auth/$`, `/api/rooms`, `/api/rtc`, `/api/economy/jobs`).

## 1. Global Authorization & Input Contract

- **Authentication middleware (`authMiddleware`, `src/lib/auth/middleware.ts`):**
  - Enforces same-site request origin (`assertSameSiteRequest()`).
  - Resolves session authoritatively via `auth.api.getSession({ headers, query: { disableCookieCache: true } })`, bypassing the 5-minute display cookie cache so revocations take immediate effect.
  - Verifies `player_accounts.status = 'active'` before proceeding.
  - Rejects unauthenticated callers with `UnauthorizedError` (HTTP `401`, message `"Unauthorized"`).
  - When `DATABASE_URL` is configured with `VITE_AUTH_ENABLED=false`, fails closed instead of falling back to `dev-user`.
- **Input validation:** Mutation endpoints validate inputs with fail-closed `z.strictObject(...)` schemas, rejecting unexpected fields such as client-supplied `userId`, `balance`, or `role`.
- **Rate limiting:** Durable PostgreSQL counters in `player_request_limits` run on the outer connection outside rollbackable transactions so failed attempts still consume quota.

## 2. Player Identity & Security API (`src/lib/player/api.ts`)

| Endpoint | Method | Input Schema | Rate Limit | Response / Notes |
| --- | --- | --- | --- | --- |
| `getMyPlayerAccount` | GET | none | — | `{ playerId, username, usernameChosen, version, name, token }`. Active real player only. |
| `checkUsername` | POST | `{ username: string(1..50) }` | 30 / 60s | `{ username, available, reason }`. Advisory check (ASCII format, reserved list, impersonation rules, claims table). |
| `registerUsername` | POST | `{ username: string(1..50), expectedVersion: int >= 0 }` | 15 attempts / 3600s (outer) + 5 changes / 86400s (tx) | Updates username atomically via optimistic locking (`version`), permanently archives prior claim, logs `username-changed`. Returns updated `PlayerAccount`. |
| `searchPlayers` | POST | `{ query: string(3..50) }` | 20 / 60s | Bounded literal-prefix search (max 10 active players with chosen usernames). Returns only `{ playerId, username, name, token }` — never emails, wallets, or balances. |
| `getMySecurityEvents` | GET | none | — | Latest 50 append-only audit events (`{ id, kind, metadata, createdAt }`) for the signed-in player. |

## 3. Embedded Game Wallet API (`src/lib/player/embedded-wallet-api.ts`)

| Endpoint | Method | Input Schema | Rate Limit | Response / Notes |
| --- | --- | --- | --- | --- |
| `getMyGameWallet` | GET | none | — | `{ status: 'pending' \| 'provisioning' \| 'ready' \| 'retry' \| 'revoked', providerConfigured: boolean }`. Never exposes wallet address or provider IDs. |
| `syncMyGameWallet` | POST | none | 10 / 60s | Triggers leased, idempotent server-side Privy wallet provisioning/retry for `context.playerId`. Accepts no browser wallet parameters. |

## 4. Internal Game Points (GC) API (`src/lib/economy/game-point-api.ts`)

| Endpoint | Method | Input Schema | Rate Limit | Response / Notes |
| --- | --- | --- | --- | --- |
| `getGamePointAccount` | GET | none | — | Single `REPEATABLE READ READ ONLY` snapshot returning `{ exists, balance, version, projection, reconciled, entries (latest 50), audit, origins, provenance, provenanceAudit, playerUsernames }`. Read-only; no browser credit/debit endpoint exists. |
| `sendGamePoints` | POST | `{ username: string(3..50), amount: int(1..1_000_000), requestId: uuid }` | 20 / 60s (outer) | Transfers internal practice GC by active chosen recipient username (`senderId` from verified session). Idempotent on `send:<requestId>`; enforces spendable balance (`gc_balance - locked_collateral`); preserves FIFO provenance lots; records `game-point-transfer` audit event. |

## 5. Room, Profile & Gameplay API (`src/lib/rave/api.ts`)

| Endpoint | Method | Input Schema | Rate Limit | Behavior |
| --- | --- | --- | --- | --- |
| `getMyWallet` | GET | none | — | Ensures active player account & wallet exist; returns `WalletView` with `gc` sourced from `coalesce(game_point_balances.balance, wallets.gc_balance)` and `username` from `player_accounts`. |
| `updateMyProfile` | POST | `{ name: string(1..60), token: TokenId }` | 20 / 60s (outer) | Updates display name (trimmed to 18 chars) & board piece; logs `profile-updated` (`{ piece }`). Does not modify `player_accounts.username`. |
| `linkSolanaWallet` | POST | `{ pubkey: string }` | — | **Explicitly rejected** (throws) because raw pubkeys are not ownership proof; directs callers to `requestWalletChallenge` / `verifyWalletChallenge`. |
| `listChainTx` | GET | none | — | Latest 40 simulated chain instructions scoped to `context.userId`. |
| `listTxLog` | GET | none | — | Compatibility history endpoint backed by `listGamePointEntries` (latest 40 ledger entries; `amount` = signed delta). |
| `listRooms` | GET | none | — | Sweeps stale open rooms (`expireStale`), returns up to 40 public `open`/`live` rooms with hydrated host & seat `@username`s. |
| `getRoom` | GET | `{ id: roomCode }` | — | Locks room, checks 5-minute creator inactivity, expires if stale, returns `{ ok, room }` or `{ ok: false, error }`. |
| `touchRoom` | POST | `{ id: /^[A-Z0-9]{1,8}$/ }` | — | Creator-only heartbeat refreshing `rooms.expiry_at` by `ROOM_TTL_MS` (5 min) while `status = 'open'`. |
| `createRoom` | POST | `{ tier, playerLimit?(2..5), ruleset?, name?, token?, advance?, wagerEntryUsd? }` | 15 / 60s (outer) | Creates 2–5 player room; verifies active account and tier minimum GC; seats creator (unless gated USD wager room). |
| `joinRoom` | POST | `{ id, name?, token?, advance? }` | — | Resolves active account, checks room expiry/capacity, locks entry GC via ledger, seats player. |
| `leaveRoom` | POST | `{ id }` | — | Open-room exit; refunds entry GC via ledger, voids seat advance; if creator or last human leaves, expires room and refunds remaining humans. |
| `fillBots` | POST | `{ id, advance? }` | — | Host-only; fills remaining seats up to `player_limit` with bots (disallowed on USD wager rooms). Refreshes creator activity. |
| `proposeHouseRules` | POST | `{ id, rules }` | — | Host-only (must be seated); clamps `bankruptcyLimit <= player_limit - 1`; resets seat rule acceptances; refreshes creator activity. |
| `acceptHouseRules` | POST | `{ id }` | — | Seated human accepts current `rules_stamp`; refreshes creator activity if caller is creator. |
| `startMatch` | POST | `{ id }` | — | Host-only; requires `>= min_players` and all human rule acceptances; starts deterministic engine with server CSPRNG seed, inserts `matches`, sets `rooms.status = 'live'`, hydrates `@username`s on returned `publicMatchState`. |
| `dropInStreet` | POST | `{ name?, token?, advance? }?` | — | Convenience 1-click practice Street room + bots + immediate match start inside one transaction. |
| `playAction` | POST | `playActionSchema` (`roomId`, `actionId`, `expectedRevision`, `action`) | 30 actions / 10s per match | Locked match mutation: validates seated human, idempotent receipt (`match_action_receipts`), revision check, server CSPRNG dice, pure reducer, wager currency journal (if wager), settlement if `game_over`, hash-chained `match_events`. Returns hydrated `publicMatchState`. |
| `tickBots` | POST | `matchRequestSchema` (`roomId`, `actionId`, `expectedRevision`) | 30 actions / 10s per match | Advances due bot action or expired shot-clock automatic turn through the same locked `mutateMatch` transaction. |
| `getMatch` | GET | `{ roomId }` | — | Seated-player-only live/settled match read with hydrated `@username`s and `publicMatchState`. |
| `listMyMatchHistory` | GET | none | — | Latest 30 matches linked to immutable `context.userId` via `room_seats`, with current `@username`s hydrated for all human seats and winner. |

## 6. External Wallet Verification API (`src/lib/solana/phantom.ts`)

| Endpoint | Method | Input Schema | Behavior |
| --- | --- | --- | --- |
| `requestWalletChallenge` | POST | `{ pubkey: string(32..44) }` | Issues single-use Ed25519 challenge bound to user, session, origin, network, and nonce. |
| `verifyWalletChallenge` | POST | `{ challengeId: uuid, signature: string(88) }` | Verifies canonical base64 Ed25519 signature over exact message; persists `verified_wallets` (rejects embedded wallet addresses). |
| `getVerifiedWallet` | GET | none | Returns caller's ownership-verified external Solana pubkey, if any. |

## 7. Gated Wager & Economy APIs (`src/lib/economy/wager-api.ts`, `account-api.ts`)

All endpoints require `authMiddleware`, reject `dev-user`, and (for mutations) enforce `assertPaymentReadiness()` server-side:
- `getWagerConfiguration` (GET), `quoteWagerEntry` (POST), `commitWagerEntry` (POST)
- `getEconomyAccount` (GET), `buyEconomyFeature` (POST), `withdrawEconomyFunds` (POST), `withdrawBasketFunds` (POST), `getBasketMarketValues` (GET)

## 8. HTTP Route Handlers

| Route | Methods | Auth / Guards | Purpose |
| --- | --- | --- | --- |
| `/api/auth/$` | GET, POST | Better Auth + `trustedOrigins` + DB rate limits + `playerSecurity` plugin | All Better Auth routes (OAuth, email/password, verification, reset, sessions, linking) plus `/wallet-login/{challenge,verify,permission,status}`. |
| `/api/rooms` | GET, POST | Same-origin check, 2 KB body limit, SHA-256 `host_key_hash` | Public P2P practice room directory (`create`, `update`, `activity`) with automatic 5-minute creator inactivity expiration. |
| `/api/rtc` | GET, POST | Zod validation, 256 KB payload cap, `practiceRoomClosed` check (HTTP `410`) | Ephemeral WebRTC signaling relay for P2P practice rooms. |
| `/api/economy/jobs` | GET, POST | Bearer job secret / timing-safe auth (`src/lib/economy/job-auth.server.ts`) | Scheduled background workers for gated economy settlement/withdrawal reconciliation. |
