# Rave Republic — Economy & Gameplay Wiring Blueprint

> **Audit Scope:** Strictly read-only repository inspection prior to further economy wiring. No application source files, SQL migrations, or stylesheets were modified while generating this document.

---

## 0. Executive Summary & Database Stack Reality Check

Before wiring new economy flows, note the exact runtime stack verified in this codebase:

- **Database Engine:** **PostgreSQL** (not Supabase or MySQL), abstracted by [`src/lib/db.ts`](src/lib/db.ts):
  - **Production / Deployed (`DATABASE_URL` set):** Neon PostgreSQL via `node-postgres` (`pg.Pool`) with normalized JSON-safe OID parsers (`OID_INT8` → `Number`, `OID_DATE` → `'YYYY-MM-DD'`, `OID_INTERVAL` → string).
  - **Local Dev / Preview fallback (`DATABASE_URL` unset):** Embedded `@electric-sql/pglite` WASM instance sharing global HMR state and auto-applying `/migrations/*.sql`.
- **Schema Source of Truth:** 26 sequential SQL migrations in `migrations/0001_auth.sql` through `migrations/0026_integration_review_indexes.sql` (plus `migrations/auth/0001_auth.sql`). Tables and triggers must be defined in `migrations/`, never inline inside server functions.
- **Transaction & Serialization Primitive:** [`withSqlTransaction()`](src/lib/db.ts#L218) runs a single connection (`BEGIN` / `COMMIT` / `ROLLBACK` on Neon; `pg.transaction()` on PGLite). External RPC / Solana broadcasts must never occur inside an open DB transaction—persist an idempotent intent/outbox record first and reconcile separately.
- **Strict Custody & Ledger Isolation:** The codebase intentionally separates **ephemeral match cash (`$1,500 MM`)**, **multi-asset mainnet SPL Game Balance holdings (`basket_*`)**, **single-mint protocol epoch accounting (`economy_*`)**, **internal practice GC (`wallets.gc_balance` / `game_point_*`)**, and **read-only outside Solana wallets (`verified_wallets`)**.

---

## 1. Where Player Balances Are Stored & Updated

Balances live in five strictly separated layers across PostgreSQL and Solana:

### A. In-Game Match Currency (`$1,500 MM` Virtual Monopoly Cash)
- **Live Game State Storage:** `matches.state` (`jsonb` in `0002_rave.sql`), containing `players[].cash` and `lots[]`. Ephemeral per match; resets when a match ends.
- **Funded Match Audit Journal (`0012_game_currency_ledger.sql`):**
  - `match_currency_terms` (`match_id`, `room_id`, `entry_usd_micros`, `starting_units = 1500`, `version = 'monopoly-reference-v1'`).
  - `match_money_journal` (`match_id`, `action_revision`, `operation_id`, `payload`).
- **Immutability Triggers (`0012`):** `immutable_match_currency_terms` and `immutable_match_money_journal` execute `prevent_match_history_mutation()` on `UPDATE`/`DELETE`.
- **Maintained By (`src/lib/economy/game-currency.server.ts`):**
  - `initializeGameCurrency()` called inside `doStartMatch()` ([`src/lib/rave/api.ts:887`](src/lib/rave/api.ts#L887)).
  - `recordGameCurrency()` called inside `mutateMatch()` ([`src/lib/rave/api.ts:1270`](src/lib/rave/api.ts#L1270)).
  - `readGameWallet()` returned in `playAction`, `tickBots`, and `getMatch` responses for funded wager rooms.

### B. Mainnet Multi-Asset SPL Game Balance Wallet (`USDC`, `USDT`, WL SPL)
This layer implements the anti-whale skill gate: tokens enter only via verified funded match entries and settled match outcomes—never direct top-up or demo play.

- **Approved Tokens & Room Escrow Terms (`0011_multi_token_wagers.sql`, `0014_stablecoin_wager_tokens.sql`, `0015_wager_token_display_order.sql`):**
  - `wager_supported_tokens` (`network`, `mint`, `version`, `symbol`, `decimals`, `token_program`, `approved`, `house` unique per network, `sort_order`).
  - `room_wager_terms` (`room_id`, `network`, `escrow_program`, `entry_usd_micros`, `version = 'usd-exact-v1'`).
  - `wager_entry_quotes` (short-lived live price quotes per player/room/mint).
  - `wager_deposits` (finalized on-chain deposit proofs: `token_atoms`, `usd_micros`, `price`, `conversion_rate`, `signature`, `slot`, `receipt`).
  - `wager_refund_intents` (cancelled/expired room refund queue) & `wager_settlement_intents` (`status`: `'awaiting-verifier' | 'verified' | 'blocked'`).
  - **Trigger (`0011`):** `protect_wager_records()` makes `room_wager_terms`, `wager_entry_quotes`, and `wager_deposits` strictly append-only.
- **Multi-Asset Entitlements & Payout Withdrawals (`0013_basket_settlement.sql`, `0019_payout_withdrawal_fee.sql`):**
  - `basket_settlement_plans` (`plan_hash`, `state_hash`, `action_revision`, `payload`) → derived deterministically by `derivePlan()` / `queueBasketSettlement()` in [`src/lib/economy/basket-settlement.server.ts`](src/lib/economy/basket-settlement.server.ts).
  - `basket_settlement_receipts` (`network`, `signature`, `slot`, `proof`) → verified by `verifyAndCreditBasket()` + `verifyBasketCustody()` ([`src/lib/solana/helius-baskets.server.ts`](src/lib/solana/helius-baskets.server.ts)).
  - `basket_pool_lots` (`deposit_id`, `accepted_atoms`, `allocated_atoms`, `fee_atoms = 0`, `remaining_atoms`).
  - `basket_entitlements` (`deposit_id`, `user_id`, `atoms`, `reference_usd`) — player's claimable in-game SPL balance per won deposit lot.
  - `basket_withdrawals` & `basket_withdrawal_items` (`status`: `'queued' | 'dispatching' | 'submitted' | 'confirmed' | 'failed'`, plus immutable `fee_bps` and `fee_atoms` fixed at request time for the `0.3%` / `30 bps` exit payout fee in `0019`).
  - **Triggers (`0013`, `0019`):** `protect_basket_withdrawal_request()` (validates immutable request fields and state transitions) and `basket_append_only` (`prevent_match_history_mutation()` on plans, receipts, lots, entitlements, items).
- **UI & API Surfaces:**
  - Server actions: `getEconomyAccount`, `getBasketMarketValues`, `withdrawBasketFunds`, `syncMainnetSettlements` ([`src/lib/economy/account-api.ts`](src/lib/economy/account-api.ts)).
  - Custody adapter: [`src/lib/economy/mainnet-vault-adapter.server.ts`](src/lib/economy/mainnet-vault-adapter.server.ts) + [`src/lib/economy/payment-adapters.server.ts`](src/lib/economy/payment-adapters.server.ts), gated by `isMainnetVaultConfigured()` ([`src/lib/economy/readiness.ts`](src/lib/economy/readiness.ts)).
  - UI presentation: [`src/routes/wallet.tsx`](src/routes/wallet.tsx) + [`src/components/rave/game-balance-stage.tsx`](src/components/rave/game-balance-stage.tsx) + [`src/components/rave/basket-account.tsx`](src/components/rave/basket-account.tsx).

### C. Single-Mint Economy Protocol & Epoch Rewards Ledger (`0008`, `0016`–`0018`, `0020`)
- **Account & Settlement Tables (`0008_economy_automation.sql`):**
  - `economy_asset_config` (`id = 1`, `network`, `mint`, `escrow_program`).
  - `economy_accounts` (`user_id`, `available`, `eligible_winnings <= available`, `reserved`).
  - `economy_settlements` (`source = 'solana-escrow'`, `gross = fee + payout`).
  - `economy_withdrawals` (`status` state machine, plus `fee_bps` / `fee_atoms` added in `0020_economy_withdrawal_fee.sql` guarded by `protect_economy_withdrawal_request()`).
- **5-Hour Epoch Revenue & Card Rewards (`0008`, `0017`):**
  - `economy_epochs` (`start_at`, `end_at`, `revenue`, `bank_expenses`, `allocation`).
  - `economy_pools` (`'bank'`, `'mayor'`, `'community'`, `'house'`, `'remainder'`, `'bank-expenses'`).
  - `economy_bank_expenses`, `economy_reward_snapshots` (`reward_basis`: `'legacy' | 'active-equal-v1'` in `0017`), `economy_reward_entitlements` (`category`: `'apex' | 'executive' | 'department' | 'mayor' | 'community'`), `economy_reward_claims`.
  - Feature purchases & collateral overdrafts: `economy_feature_catalog`, `economy_feature_orders`, `economy_overdrafts` (`0016`, max 1 active `'reserved'` overdraft per user), `economy_overdraft_funding` (`0018`).
- **Services:** `src/lib/economy/automation.server.ts`, `ledger.ts`, `overdraft.server.ts`, `overdraft-funding.server.ts`, `feature-purchases.server.ts`, and `src/components/rave/economy-dashboard.tsx`.

### D. Legacy Internal Practice Ledger & Player Stats (`0002`, `0003`, `0004`, `0023`, `0024`, `0025`)
- **Primary Player Record (`wallets` table in `0002` + later columns):**
  - Career & Identity columns written directly inside `roomTransaction()`: `display_name`, `token`, `reputation_score`, `banker_tier`, `total_games`, `wins`, `lifetime_gc`, `locked_collateral`, `borrowed_amount`, `advance_principal`, `advance_fee`, `solana_pubkey`, `linked_wallet`.
- **Append-Only Point Balance & Provenance Ledger (`0023_game_point_ledger.sql`, `0024_game_point_provenance.sql`):**
  - `game_point_balances` (`account_id`, `balance`, `version`) + `game_point_entries` (`seq`, `kind`, `amount`, `delta`, `balance_before`, `balance_after`, `source`, `idempotency_key`).
  - Provenance/FIFO lots: `game_point_transfers`, `game_point_provenance`, `game_point_lots`, `game_point_consumptions`.
  - **Trigger Enforcement:** `game_point_balances_guard` and `game_point_wallet_guard` raise `'Game point balances are maintained by the ledger'` if any query updates `wallets.gc_balance` directly without `set_config('rave.game_point_write', 'on', true)` inside `append_game_point_entry()`.
  - Updated via [`recordGc()`](src/lib/rave/api.ts#L249) → `appendGamePointEntry()` in [`src/lib/economy/game-point-ledger.server.ts`](src/lib/economy/game-point-ledger.server.ts).

### E. External Wallet & Embedded Custody Separation (`0009`, `0021`, `0022`)
- **External Wallet Links:** `verified_wallets` & `wallet_proof_challenges` (`0009_wallet_proof.sql`), verified via Ed25519 challenge-response in `src/lib/solana/wallet-proof.server.ts`. Read-only outside SOL/SPL/Token-2022 balances + Jupiter USD quotes come from [`readExternalWalletSnapshotServer()`](src/lib/solana/external-rpc.server.ts) and [`useExternalWallet()`](src/components/rave/use-external-wallet.ts).
- **Embedded Auto-Wallet:** `player_embedded_wallets` & `player_embedded_wallet_events` (`0022_embedded_wallets.sql`), automatically queued by DB trigger `provision_player_identity()` / `queue_player_embedded_wallet()` and protected by `guard_game_external_wallet_separation()` so an embedded address can never collide with a user's `verified_wallets` external address.

---

## 2. Where Rooms Are Created, Joined, & Filled With Bots

There are two separate room pipelines sharing one unified lobby listing model (`src/components/rave/lobby-rooms.ts`):

### A. Authenticated & Mainnet Account Rooms (`rooms` + `room_seats` in `src/lib/rave/api.ts`)
| Stage | Server Function & Helper | Table Writes & Key Guards |
| :--- | :--- | :--- |
| **Create Room** | `createRoom` → [`doCreateRoom()`](src/lib/rave/api.ts#L743) | Rate limit `'room-create'` (`15/60s`). If `wagerUsdMicros` is set: `assertPaymentReadiness()`, inserts `rooms` (`status='open'`, `expiry_at = now + ROOM_TTL_MS`, `house_rules = DEMO_RULES`), then `configureRoomWager()` writes `room_wager_terms` (no auto-seat until deposit). For non-wager rooms: calls `seatPlayer()` immediately (rolls back room on failure). |
| **Join (Free/Practice)** | `joinRoom` → [`seatPlayer()`](src/lib/rave/api.ts#L664) | Locks `rooms FOR UPDATE`, checks `roomInactive()` / `player_limit` / `status === 'open'`, assigns non-conflicting token from `TOKENS_CYCLE`, locks player wallet, inserts `room_seats (is_bot=false)`, updates `vault_gc`. Rejects immediately if `wagerTerms()` exists. |
| **Join (Mainnet SPL Wager)** | `quoteWagerEntry` + `commitWagerEntry` ([`src/lib/economy/wager-api.ts`](src/lib/economy/wager-api.ts), [`wagers.server.ts`](src/lib/economy/wagers.server.ts)) | Player requests live token quote (`issueWagerQuote`), signs SPL `TransferChecked` + Memo via `buildSplEntryTransaction()` ([`spl-transfer.ts`](src/lib/solana/spl-transfer.ts)), waits for finality (`waitForFinalizedSignature`), then `commitWagerDeposit()` verifies on-chain transfer against `vaultOwner` and seats player in `room_seats`. |
| **Fill With Bots** | `fillBots` → [`doFillBots()`](src/lib/rave/api.ts#L791) | Host-only (`room.creator_id === userId`). **Strictly blocked on USD wager rooms** (`if (await wagerTerms(sql, id))` error). Fills remaining seats (`seatNo < player_limit`) with `bot-${id}-${seatNo}`, `is_bot = true`, names from `BOT_NAMES`, updates `creatorActivity()`. |
| **Instant Bot Match** | `dropInStreet` ([`src/lib/rave/api.ts:1070`](src/lib/rave/api.ts#L1070)) | Single atomic `withSqlTransaction` chaining `doCreateRoom(street, 4 players)` → `doFillBots()` → `doStartMatch()`. |
| **Start Match** | `startMatch` → [`doStartMatch()`](src/lib/rave/api.ts#L824) | Verifies host, checks `assertWagerRoomFunded()` & creator funded deposit if wagered, enforces `seats.length >= min_players (2)` and human `rules_stamp` agreement when `humans.length >= 2`. Calls `reduce(emptyLobby(...), { type: 'start' })` using CSPRNG `randomInt`, inserts `matches (status='live')`, sets `rooms.status='live'`. |
| **Inactivity & Cancellation** | [`src/lib/multiplayer/room-lifecycle.server.ts`](src/lib/multiplayer/room-lifecycle.server.ts), `touchRoom`, `expireStale`, `expireOne` | Enforces `CREATOR_INACTIVITY_MS = 5 * 60_000`. Unfilled rooms expire once `expiry_at <= now` and `seats < player_limit`; `touchRoom` resets deadline only for `creator_id`. Wager rooms trigger `cancelWagerRoom()` queueing `wager_refund_intents`. |

### B. Public Practice / Demo Rooms (`public_practice_rooms` in `src/lib/multiplayer/`)
- **API Route & Handler:** [`src/routes/api/rooms.ts`](src/routes/api/rooms.ts) → [`handlePracticeRooms()`](src/lib/multiplayer/practice-rooms.server.ts) (authenticated by SHA-256 `host_key_hash`, supporting `op: 'create' | 'update' | 'activity'`).
- **Peer Sync / Relay:** [`src/routes/api/rtc.ts`](src/routes/api/rtc.ts) + [`src/lib/multiplayer/signaling.server.ts`](src/lib/multiplayer/signaling.server.ts).
- **UI Routes & Components:**
  - Discovery Directory: `/lobby` → [`DedicatedLobby`](src/components/rave/dedicated-lobby.tsx) + [`RoomListingRow`](src/components/rave/room-listing.tsx).
  - Setup Studio: `/create` → [`CreateRoomStudio`](src/components/rave/create-room-studio.tsx) + [`create-room-validation.ts`](src/components/rave/create-room-validation.ts).
  - Staging Waitroom: `/room/$code` → [`RoomWait`](src/components/rave/room-wait.tsx) + [`waiting-room-state.ts`](src/components/rave/waiting-room-state.ts).

---

## 3. Where Player-to-Player Trades Are Validated

Player-to-player trades are strictly **in-game Monopoly property/cash/jail-card swaps** (never real wallet or SPL transfers). Validation runs across three ordered layers:

1. **Schema & Transport Layer ([`src/lib/game/action-validation.ts`](src/lib/game/action-validation.ts)):**
   - `actionSchema` uses strict Zod objects (`.strict()` rejects unknown fields, injected actor IDs, or client state):
     - `propose_trade`: `toId` (`1..256`), `offerCash` & `requestCash` (`int >= 0 <= MAX_SAFE_INTEGER`), `offerProps` & `requestProps` (deduplicated space indices `0..39`), optional `offerJailCards` / `requestJailCards` (`0..2`).
     - `respond_trade`: `{ type: "respond_trade", accept: z.boolean() }`.
     - `cancel_trade`: `{ type: "cancel_trade" }`.
2. **Authoritative Server Gate ([`mutateMatch()` in `src/lib/rave/api.ts:1221`](src/lib/rave/api.ts#L1221)):**
   - Locks `matches FOR UPDATE`, verifies caller is a seated human (`!s.is_bot`).
   - Enforces replay/concurrency protection via `replayDecision(currentRevision, expectedRevision, requestHash, receipt, userId)` against `match_action_receipts`.
   - Enforces rate cap (`< 30` events per 10 seconds in `match_events`), overrides RNG/dice server-side with `node:crypto` `randomInt`, writes hash-chained `match_events`, and appends `match_money_journal` for wager rooms.
3. **Deterministic Game Engine Rules ([`src/lib/game/engine.ts`](src/lib/game/engine.ts)):**
   - **[`tradeError()`](src/lib/game/engine.ts#L1159):** Rejects bankrupt or identical players (`from.id === to.id`), negative/unsafe cash, insufficient `from.cash` or `to.cash`, jail-free card mismatch or missing `jailFreeFrom` provenance, duplicate/unowned space IDs (`g.lots[id]?.ownerId !== owner.id`), and any deed belonging to a color group that currently has buildings (`buildingsOnGroup(g, space.color) > 0`).
   - **[`case "propose_trade"`](src/lib/game/engine.ts#L1585):** Only allowed by `currentPlayer(g)` during `"post_move" | "awaiting_roll" | "jail_turn"`; stores `g.trade` with `returnPhase` and moves `g.phase` to `"trading"`.
   - **[`case "respond_trade"`](src/lib/game/engine.ts#L1611):** Verifies `ctx.actorId === t.toId`. On accept, re-runs `tradeError()`, verifies both sides hold enough cash after the trade to pay the 10% mortgage interest on received mortgaged properties (`due(fromMortgaged)` / `due(toMortgaged)`), swaps cash/jail-free cards/deeds atomically, and pushes received mortgaged properties onto `openMortgageQueue()`.

---

## 4. Where Match Winners Are Declared & Settled

### A. Engine Winner Declaration ([`src/lib/game/engine.ts`](src/lib/game/engine.ts) & [`src/lib/game/end-game.ts`](src/lib/game/end-game.ts))
All match endings set `g.phase = "game_over"` and `g.winnerId`:
1. **Last Survivor / Bankruptcy Cap ([`finishNormal()`](src/lib/game/engine.ts#L75)):** Fires when `activePlayers(g).length === 1` OR `bankruptcyEndingReached(g)` (configurable `bankruptcyLimit` clamped to `[1 .. min(4, players.length - 1)]`). Winner is the highest `assetValue(g, p)` among surviving players (seat order breaks ties).
2. **Timed Clock Expiry ([`finishTimed()`](src/lib/game/engine.ts#L66)):** Fires via `maybeTimeout()` when `mode === 'timed'` and `now >= timedEndsAt`; ranks alive players by `assetValue(g, p)`.
3. **Turn Limit ([`passTurn()`](src/lib/game/engine.ts#L302)):** Fires when `houseRules.turnLimit > 0` and `turnsPlayed >= limit * players.length`; ranks alive players by `assetValue(g, p)`.
4. **Voluntary Forfeit / Inactivity Elimination (`forfeit`, `inactivity`, [`end-game.ts`](src/lib/game/end-game.ts)):** `forfeitQuote()` liquidates assets cleanly and distributes shares across active survivors + Bank before triggering `finishNormal()` / `finishElimination()`.

### B. Authoritative Settlement ([`settleIfNeeded()` in `src/lib/rave/api.ts:1112`](src/lib/rave/api.ts#L1112))
Runs inside the `mutateMatch()` transaction as soon as `state.phase === "game_over"` (idempotent if `matches.status === 'settled'`):

- **Path 1 — Funded USD / Mainnet SPL Wager Rooms (`wagerTerms` present):**
  1. Inserts `wager_settlement_intents (match_id, room_id, status='awaiting-verifier')`.
  2. Updates human `wallets`: increments `total_games` and `wins` (`state.winnerId === p.id ? 1 : 0`).
  3. Marks `matches (status='settled', winner_id=state.winnerId, ended_at=now)` and `rooms (status='settled')`.
  4. **Async / On-Demand SPL Allocation ([`basket-settlement.server.ts`](src/lib/economy/basket-settlement.server.ts)):**
     - `queueBasketSettlement()` locks `matches FOR UPDATE OF m`, reconciles final `match_money_journal` against `gameplayBalances(state)`, computes net-worth/proportional allocations via `planBasketSettlement()` ([`basket-settlement.ts`](src/lib/economy/basket-settlement.ts)), and stores immutable `basket_settlement_plans`.
     - `verifyAndCreditBasket()` verifies finalized on-chain custody + event hash proof via `mainnet-vault-adapter.server.ts` / `verifyBasketCustody()`, inserts `basket_settlement_receipts`, `basket_pool_lots`, and `basket_entitlements`, and flips `wager_settlement_intents.status = 'verified'`.
     - Executed automatically via [`syncMainnetSettlements()`](src/lib/economy/account-api.ts#L83) or background job runner [`jobs.server.ts`](src/lib/economy/jobs.server.ts).

- **Path 2 — Free / Practice Account Rooms (`!wagerTerms`):**
  1. Calls `applySettleMatch(state, stake_tier, slot, room.id)` → [`computePayouts()`](src/lib/rave/settlement.ts#L46) (`rankPlayers()` by `assetValue`, `matchPot()`, `splitPot()` weighted `[50, 28, 15, 7, 4]`, bots receive `0`).
  2. Appends immutable `game_point_entries` (`source='match_payout'`), updates `wallets` (`lifetime_gc`, `total_games`, `wins`, `reputation_score += reputationDelta()`, `banker_tier`), settles any open `advance_principal` / `advance_fee`, and marks `matches` & `rooms` `'settled'`.

---

## 5. Exact Visual Design System & Glossy Web 2.0 UI Reference

All new economy/gameplay UI must inherit the **Classic 2011 Tabletop Monopoly** design language defined in [`src/styles.css`](src/styles.css) and [`src/components/rave/economy-dashboard.css`](src/components/rave/economy-dashboard.css). Do **not** introduce generic flat dark SaaS cards or unstyled controls.

### A. Typography Stack (`src/styles.css` lines 1–7)
| Variable / Role | Font Family Stack | Usage |
| :--- | :--- | :--- |
| `--font-display` | `"Oswald", "Segoe UI", sans-serif` | Panel titles (`.account-title`), uppercase labels (`.account-label`), hero figures (`.ext-hero-balance`), buttons (`.bar-btn`, `.buy-btn`), badges |
| `--font-body` | `"Roboto Condensed", "Segoe UI", sans-serif` | Body text, room/table rows, classic bevel buttons (`.classic-btn`), tile labels |
| `--font-mono` | `"JetBrains Mono", ui-monospace, monospace` | Tabular currency/balances, wallet addresses, tx hashes, step kickers (`.create-step-kicker`), rank metrics |
| `.classic-logo-word` | `"Arial Black", "Helvetica Neue", Impact, sans-serif` | Heavy stroked red-enamel game wordmark |

### B. Color Variables & Palette Tokens (`src/styles.css` lines 8–21 & 491–509)
- **Tabletop Sage Surfaces (Backdrop / Board Tiles):** `--c-sage: #d9e8cf`, `--c-sage-2: #caddbd`, `--c-sage-3: #b6cea6`, `--c-sage-4: #a3bf92`.
- **Deep Teal Chrome Panels & Recesses:** `--c-teal: #0d4744`, `--c-teal-2: #145853`, `--c-teal-3: #1d6a63`, `--c-teal-deep: #082e2c`, `--color-felt: #0c1e18`.
- **Cyan Rim Highlights & Copy:** `--c-cyan: #8ed8d1`, `--c-cyan-bright: #c3f6f0` (labels: `#a9e9df`, readable teal-panel body text: `#d9f3ec` / `--c-cream: #fbf9ee`).
- **Accents & Status:** `--c-cash: #7ee95b` (`#8ef06a` / `#b6f27a` positive/cash), `--color-gold: #c8a400` (`#ffe66a` focus ring & highlight), `--c-red: #c9241c` (`#ffb4a8` dark-surface error alert text), `--c-navy: #20304c`, `--c-ink: #13231b` (dark ink on sage surfaces, `#0c3e3b` for links outside dark panels).

### C. Core Glossy Web 2.0 Component Classes (`src/styles.css`)
- **Shell & Topbar:**
  - `.classic-screen` (sunburst pale sage backdrop with `<ClassicSkyline />`)
  - `.classic-topbar` (12px rounded dark-teal beveled bar with 2px `#8ed8d1` outer ring + inner specular highlight)
  - `.classic-topbar-link` (`min-height: 44px`, `[data-status="active"]` renders `#ffe66a` text + bottom `2px` underline)
  - `.classic-account-trigger` (compact rounded pill trigger for player dropdown menu)
  - `.classic-logo` (`--bar` / `--banner` / `--hero` skewed red enamel badge with dark stroke & inner highlight) & `.classic-banner-title`
- **Containers & Insets:**
  - `.classic-panel` (`8px` radius, teal vertical gradient, `2px solid #082e2c` + `0 0 0 2px #8ed8d1` outer cyan glow + inner white top sheen)
  - `.classic-stage` / `.classic-stage-inner` (elevated hero showcase frame)
  - `.account-panel-inset` & `.sunken-recess` (dark sunken wells `#0a3633` -> `#0e423f` with top inner drop shadow for inputs, stats, empty states)
  - `.classic-dialog-overlay` & `.classic-dialog-content` (Radix dialog modal shell)
  - `.economy-panel`, `.economy-header`, `.economy-amount-row`, `.economy-field`, `.economy-preview-banner` (in `economy-dashboard.css`; wrapped in `.classic-screen` overrides in `styles.css:6023`)
- **Glossy Multi-Stop Bevel Buttons (`styles.css:589-668`):**
  - `.classic-btn`: Specular multi-stop chrome-blue bevel (`#f7fbff` -> `#adbed8` -> `#8fa4c5` -> `#eef5ff`), `2px solid #1b2433`, `border-radius: 9px`, inner white inset ring, hover brighten + 1px press.
  - `.classic-btn--green`: Mint/emerald glossy bevel (`#f8fff2` -> `#a7d894` -> `#7fbb6b` -> `#e9f9df`), `#0d2b18` dark ink.
  - `.classic-btn--red`: Enamel red glossy bevel (`#ff9a8a` -> `#bd1c11` -> `#8d0c06`), `#fff5f3` text.
  - `.classic-btn--tiny` (`28px` height, `6px` radius, `10px` font) & `.ext-action-pill` (`50px` height, `9999px` pill for Wallet Send/Deposit/Play/Economy).
  - *Note:* Older auth/account panels still expose `.btn-gold`, `.btn-emerald`, `.btn-red-pill`, `.slate-btn`, which `.classic-screen` maps onto the same glossy bevel fills (`styles.css:5972-6020`). Prefer `.classic-btn` variants on all new UI.
- **Domain Component Patterns (`styles.css:6198-6875`):**
  - **Wallet:** `.wallet-account-trigger`, `.wallet-account-menu`, `.wallet-account-item`, `.wallet-pill` (`--ok`, `--warn`), `.ext-hero-balance` (`clamp(44px, 7.5vw, 64px)` `Oswald`), `.ext-perf-badge--up` / `--down`, `.ext-action-row`, `.ext-row`, `.ext-token-icon--usd`.
  - **Lobby & Setup:** `.lobby-chip` (`.is-active` emerald bevel), `.lobby-room-row` (`4px` state left border: `#8ef06a` waiting, `#ffe66a` filling, `#8ed8d1` active, `#c86d63` unavailable), `.lobby-code-chip`, `.lobby-pips` / `.lobby-pip.is-filled`, `.rule-pill-active` / `.rule-pill-inactive`.
  - **Waiting Room & Auxiliary:** `.wait-seat-grid`, `.wait-seat-card` / `.wait-seat-card.is-vacant` (dashed seat border), `.rankings-spotlight`, `.rankings-row` (`.is-you`), `.rankings-rank--1|2|3|you`, `.rankings-stats`, `.settings-nav-btn`, `.gold-ring` / `.gold-ring-wait`, `.help-info-trigger`.

---

## 6. Blueprint Review: Gaps Found & Tightening Recommendations for Next Prompts

Inspection of the current wiring uncovered six concrete integration gaps that should be addressed in the upcoming economy prompts:

1. **Correct Database Terminology in Prompts:**
   - Replace any "Supabase/MySQL" references with **PostgreSQL (`migrations/*.sql` + `withSqlTransaction` in `src/lib/db.ts`)** so generated SQL uses Postgres `numeric(78,0)`, `jsonb`, `FOR UPDATE`, `set_config`, and `bigint` timestamps rather than MySQL/Supabase syntax.
2. **Gap 1 — Funded Wager Matches Do Not Update `reputation_score` or `banker_tier`:**
   - In [`settleIfNeeded()`](src/lib/rave/api.ts#L1131-L1136), funded wager matches increment `total_games` and `wins`, whereas free matches ([lines 1153–1167](src/lib/rave/api.ts#L1153-L1167)) also update `reputation_score` (`reputationDelta`) and `banker_tier`.
   - **Tightening Action:** Compute `rankPlayers(state)` and update `reputation_score` on funded match settlement too so funded winners advance on `/rankings`.
3. **Gap 2 — Immediate `queueBasketSettlement()` Inside `settleIfNeeded()`:**
   - Currently [`settleIfNeeded()`](src/lib/rave/api.ts#L1128) inserts `wager_settlement_intents(status='awaiting-verifier')` without calling [`queueBasketSettlement(sql, matchId, Date.now())`](src/lib/economy/basket-settlement.server.ts#L71) inside the same game-over transaction.
   - **Tightening Action:** Invoke `queueBasketSettlement()` atomically at game over so `basket_settlement_plans` and `plan_hash` are frozen immediately alongside `matches.status = 'settled'`.
4. **Gap 3 — Explicit Bridge Between Multi-Asset Payout Fees (`basket_*`) and Epoch Pools (`economy_*`):**
   - `0019_payout_withdrawal_fee.sql` collects a `0.3%` fee (`fee_atoms`) per SPL mint on `basket_withdrawals`, while `0008_economy_automation.sql` tracks a **single-mint** `economy_pools` / 5-hour `economy_epochs` system (`70% Bank / 10% Mayor / 10% Community / 10% House`).
   - **Tightening Action:** Decide explicitly in the next schema/service prompt whether `economy_epochs` sweeps USDC/USDT/WL fee revenue via per-mint epoch ledgers or converts/normalizes realized fees before populating `economy_accounts.eligible_winnings`—without violating the single-mint guard in `0008` or letting practice `gc_balance` ever bridge into `economy_*`.
5. **Gap 4 — Lock Ordering & Trigger Compliance:**
   - Keep strict PostgreSQL lock ordering across all new services: `matches` → `rooms` → `wallets` (`ORDER BY user_id COLLATE "C"`) → `game_point_balances` / `basket_*`. Never issue Solana RPC calls inside `withSqlTransaction()`.
6. **Gap 5 — Wire `/economy` From Read-Only Preview Calculator to Live Authenticated Player State:**
   - [`EconomyDashboard`](src/components/rave/economy-dashboard.tsx) currently renders policy documentation plus a local hypothetical `AllocationCalculator`, while `EconomyAccount` / `BasketAccount` surface account pieces. Tightening prompts should clearly separate **live player economy eligibility (unlocked exclusively by finished game-room SPL outcomes, keeping whales out)**, **real epoch pool balances / claim actions from DB**, and **0.3% payout withdrawals**, styled strictly with `.classic-panel` / `.classic-btn` and dark-ink contrast rules outside panels.

### Recommended Next Prompt Sequence (Tightened)
1. **Prompt A (Settlement & Fee-Bridge Backend):** Add `reputation_score` + atomic `queueBasketSettlement()` inside `settleIfNeeded()`, define how `0.3%` withdrawal fees & realized protocol fees fund 5-hour `economy_epochs`, and expose real economy eligibility + claimable epoch balance endpoints in Postgres (`migrations/0027_*.sql` + server tests).
2. **Prompt B (Live Economy & Claim UI):** Wire `/economy` to live authenticated player eligibility, epoch countdown/pool balances, and claim actions using `.classic-panel` / `.classic-btn` tabletop patterns without hypothetical/fabricated yield copy.
3. **Prompt C (End-to-End Escrow & Concurrency Verification):** Run transactional Postgres tests (`test:wagers`, `test:baskets`, `test:accounts`, `test:lifecycle`, `test:security`) and live Playwright QA before deploying.
