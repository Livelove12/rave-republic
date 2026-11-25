# Rave Republic — Database Documentation

## 1. Migration Inventory (`migrations/0001` – `migrations/0026`)

Both `scripts/migrate.mjs` (deploy-time `pg` runner) and `src/lib/db.ts` (embedded PGLite runner) share `scripts/migration-plan.mjs`, sorting top-level `migrations/*.sql` files lexicographically and tracking applied basenames in `_migrations(name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ)`. Subdirectory `migrations/auth/` is intentionally excluded from automatic globbing.

| # | File | Purpose |
| --- | --- | --- |
| 0001 | `0001_auth.sql` | Better Auth tables (`user`, `session`, `account`, `verification`) |
| 0002 | `0002_rave.sql` | Core Monopoly tables (`wallets`, `rooms`, `room_seats`, `matches`, legacy `tx_log`) |
| 0003 | `0003_chain.sql` | Simulated chain instruction log (`chain_txs`) and wallet/room pubkey columns |
| 0004 | `0004_credit.sql` | Practice GC advance columns on `wallets` and `room_seats` |
| 0005 | `0005_house_rules.sql` | `rooms.house_rules`, `rooms.rules_stamp`, `room_seats.rules_stamp` |
| 0006 | `0006_public_practice_rooms.sql` | Public P2P practice directory (`public_practice_rooms`) |
| 0007 | `0007_match_integrity.sql` | `matches.action_revision`, append-only `match_events`, `match_action_receipts` |
| 0008 | `0008_economy_automation.sql` | Verified winnings, pools, epochs, snapshots, feature catalog/orders, withdrawals |
| 0009 | `0009_wallet_proof.sql` | `wallet_proof_challenges`, `verified_wallets` |
| 0010 | `0010_room_inactivity.sql` | `public_practice_rooms.creator_last_active_at` + partial open-room index |
| 0011 | `0011_multi_token_wagers.sql` | `wager_supported_tokens`, `room_wager_terms`, `wager_entry_quotes`, `wager_deposits`, refund/settlement intents |
| 0012 | `0012_game_currency_ledger.sql` | `match_currency_terms`, append-only `match_money_journal` |
| 0013 | `0013_basket_settlement.sql` | Multi-token `basket_*` settlement plans, receipts, lots, entitlements, withdrawals |
| 0014 | `0014_stablecoin_wager_tokens.sql` | Approved stablecoin wager token seed/configuration |
| 0015 | `0015_wager_token_display_order.sql` | Wager token display ordering |
| 0016 | `0016_game_wallet_overdraft.sql` | `economy_overdrafts` |
| 0017 | `0017_active_card_rewards.sql` | Active card reward columns |
| 0018 | `0018_overdraft_funding.sql` | `economy_overdraft_funding` |
| 0019 | `0019_payout_withdrawal_fee.sql` | Basket withdrawal fee columns and guard trigger |
| 0020 | `0020_economy_withdrawal_fee.sql` | Economy withdrawal fee columns and guard trigger |
| 0021 | `0021_player_identity.sql` | `player_accounts`, `player_username_claims`, `player_reserved_usernames`, `player_account_events`, `player_request_limits`, `player_auth_challenges`, `player_wallet_logins`, `player_wallet_sessions`, `rateLimit`, triggers & backfill |
| 0022 | `0022_embedded_wallets.sql` | `player_embedded_wallets`, `player_embedded_wallet_events`, wallet separation triggers & backfill |
| 0023 | `0023_game_point_ledger.sql` | `game_point_balances`, `game_point_entries`, `append_game_point_entry()`, wallet projection guard, legacy `tx_log` backfill |
| 0024 | `0024_game_point_provenance.sql` | `game_point_transfers`, `game_point_provenance`, `game_point_lots`, `game_point_consumptions`, `transfer_game_points()`, `game_point_lot_balances` & `game_point_integrity_issues` views |
| 0025 | `0025_account_security_hardening.sql` | Audit metadata secret guard, `BEFORE TRUNCATE` immutability triggers, `wallets_no_delete`, expanded reserved usernames & impersonation guard, hardened `transfer_game_points()` |
| 0026 | `0026_integration_review_indexes.sql` | 10 additive performance indexes for hot query paths across rooms, matches, auth, transfers, and wallet retries |

> **Runtime-created ephemeral tables:** `src/lib/multiplayer/signaling.server.ts` creates `webrtc_peers` and `webrtc_signals` lazily (`CREATE TABLE IF NOT EXISTS`) with index `webrtc_signals_inbox (room, to_peer, id)` for short-lived WebRTC SDP/ICE relay.

## 2. Schema Totals (Fresh DB, `0001`–`0026`)

- **Base Tables:** 61 (excluding `_migrations` and runtime WebRTC tables)
- **Views:** 2 (`game_point_lot_balances`, `game_point_integrity_issues`)
- **Indexes:** 144 (134 from `0001`–`0025` + 10 added in `0026`)
- **Triggers:** 42 DML triggers (`information_schema.triggers`) plus 6 `BEFORE TRUNCATE` statement triggers (`pg_trigger`, added in `0025`)
- **PL/pgSQL Functions:** 23

## 3. Core Tables by Domain

### Authentication & Player Identity
| Table | Primary Key | Key Constraints & Guarantees |
| --- | --- | --- |
| `user` | `id` | `UNIQUE(email)`; `AFTER INSERT` trigger `auth_user_player_identity` provisions `player_accounts` + `player_username_claims` atomically |
| `session` | `id` | `UNIQUE(token)`, `session_userId_idx("userId")` |
| `account` | `id` | `UNIQUE("providerId", "accountId")` (`auth_provider_subject_unique`); `BEFORE UPDATE/DELETE` trigger `auth_method_owner_guard` blocks reassigning `userId` and unlinking the last credential |
| `verification` | `id` | `verification_identifier_idx(identifier)` |
| `rateLimit` | `id` | `UNIQUE(key)` — Better Auth shared database rate-limit store |
| `player_accounts` | `player_id` (= `user.id`) | `UNIQUE(username)`, `player_username_search(username text_pattern_ops) WHERE status='active'`; `version` optimistic concurrency; immutable `player_id`/`created_at`; no DELETE/TRUNCATE |
| `player_username_claims` | `username` | `UNIQUE(username, player_id)`, `player_username_claims_player_idx(player_id)`; append-only (retired handles never recycled) |
| `player_reserved_usernames` | `username` | Seeded with system/staff/brand names (`admin`, `support`, `staff`, `wallet`, `escrow`, `house`, `dealer`, etc.) |
| `player_account_events` | `id` | `player_account_events_owner(player_id, created_at DESC, id)`; append-only; `BEFORE INSERT` trigger rejects sensitive keys (`password|secret|token|private|seed|mnemonic|email|cookie|authorization|apikey|api_key|bearer|key_hash`) |
| `player_request_limits` | `(actor, scope)` | Durable sliding/fixed-window rate-limit counters shared across serverless instances |
| `player_auth_challenges` | `id` | Single-use `provider-link` and `wallet-login` challenges; `player_auth_challenge_binding`, `player_auth_challenges_active_expiry_idx` |
| `player_wallet_logins` | `player_id` | `UNIQUE(pubkey)` — opt-in wallet login grant; revoked automatically if `verified_wallets` changes/deletes |
| `player_wallet_sessions` | `session_id` | `player_wallet_sessions_player_idx(player_id)` — maps wallet-derived sessions for targeted revocation |

### Embedded & External Wallets
| Table | Primary Key | Key Constraints & Guarantees |
| --- | --- | --- |
| `player_embedded_wallets` | `player_id` | `UNIQUE(address)`, `UNIQUE(provider_user_id)`, `UNIQUE(provider_wallet_id)`, `player_embedded_wallets_retry_idx(status, retry_at)`; `AFTER INSERT` on `player_accounts` queues row automatically; triggers block address reuse with `verified_wallets` and block changing bound provider IDs/address once set |
| `player_embedded_wallet_events` | `id` | Append-only wallet lifecycle events; no UPDATE/DELETE/TRUNCATE |
| `verified_wallets` | `user_id` | `UNIQUE(pubkey)`; `BEFORE INSERT/UPDATE` blocks overlap with `player_embedded_wallets`; `AFTER UPDATE/DELETE` revokes wallet login grants and wallet sessions |
| `wallet_proof_challenges` | `id` | `UNIQUE(nonce)`, rate & session indexes for single-use Ed25519 ownership proofs |

### Internal Game Points (GC) Ledger & Provenance
| Table / View | Primary Key | Key Constraints & Guarantees |
| --- | --- | --- |
| `wallets` | `user_id` | `gc_balance` is a trigger-protected projection of `game_point_balances.balance`; holds non-point gameplay profile (`display_name`, `token`, `locked_collateral`, `borrowed_amount`, `advance_principal`, `advance_fee`, `lifetime_gc`, `total_games`, `wins`, `reputation_score`, `banker_tier`); `wallets_no_delete` & `wallets_no_truncate` prevent deletion |
| `game_point_balances` | `account_id` | Authoritative running `balance` + monotonic `version`; write-guarded via function-scoped `rave.game_point_write = 'on'` |
| `game_point_entries` | `id` | `UNIQUE(account_id, seq)`, `UNIQUE(account_id, idempotency_key) WHERE idempotency_key IS NOT NULL`; append-only (no UPDATE/DELETE/TRUNCATE); `AFTER INSERT` trigger enforces provenance creation |
| `game_point_transfers` | `id` | `UNIQUE(sender_id, idempotency_key)`, sender & recipient timestamp indexes; deferred `CONSTRAINT TRIGGER` requires exact 2-leg (`in` + `out`) provenance pair |
| `game_point_provenance` | `entry_id` | `UNIQUE(transfer_id, direction)`; immutable classification, `original_reference`, `source_*`, `destination_*`, `originating_player_id`, `game_id` |
| `game_point_lots` | `id` | `UNIQUE(parent_consumption_id)`, `game_point_lots_account_idx(account_id, id)`; FIFO root & transfer-carried child lots |
| `game_point_consumptions` | `id` | `UNIQUE(debit_entry_id, lot_id)`, `game_point_consumptions_lot_idx(lot_id)`; immutable lot debits |
| `game_point_lot_balances` (view) | — | Derived `remaining = amount - sum(consumptions)` per lot |
| `game_point_integrity_issues` (view) | — | Read-only anomaly detector across entry provenance, sequence/balance chain, lot lineage, consumptions, and transfer pairs |
| `tx_log` (legacy) | `id` | Retained read-only historical table from `0002`; imported into `game_point_entries` by `0023`. Zero active code writes to `tx_log`. |

### Rooms, Matches & Integrity
| Table | Primary Key | Key Constraints & Guarantees |
| --- | --- | --- |
| `rooms` | `id` | `rooms_status_idx(status, created_at DESC)`, `rooms_open_expiry_idx(expiry_at) WHERE status='open'`, `rooms_creator_idx(creator_id, created_at DESC)`; `player_limit` 2–5 |
| `room_seats` | `(room_id, user_id)` | `room_seats_user_idx(user_id)` — drives `loadPlayerMatchHistory` by immutable account ID |
| `matches` | `id` | `UNIQUE(room_id)`, `matches_winner_idx(winner_id) WHERE winner_id IS NOT NULL`; stores serialized `GameState`, `action_revision`, `payouts`, `winner_id` |
| `match_events` | `(match_id, action_revision)` | `UNIQUE(match_id, action_id)`, `match_events_rate_idx(match_id, requested_by, occurred_at DESC)`; append-only hash-chained action log |
| `match_action_receipts` | `(match_id, action_id)` | `UNIQUE(match_id, action_revision)`; append-only idempotent response cache |
| `public_practice_rooms` | `code` | `public_practice_rooms_active`, `public_practice_rooms_creator_activity(creator_last_active_at) WHERE status='open'` |

### Gated Wagers, Match Currency & Basket Economy
- `wager_supported_tokens`, `room_wager_terms`, `wager_entry_quotes`, `wager_deposits`, `wager_refund_intents`, `wager_settlement_intents`
- `match_currency_terms`, `match_money_journal` (append-only per-match currency journal)
- `basket_settlement_plans`, `basket_settlement_receipts`, `basket_pool_lots`, `basket_entitlements`, `basket_withdrawals`, `basket_withdrawal_items`, `basket_market_refresh_limits`
- `economy_accounts`, `economy_asset_config`, `economy_pools`, `economy_settlements`, `economy_withdrawals`, `economy_overdrafts`, `economy_overdraft_funding`, `economy_bank_expenses`, `economy_epochs`, `economy_reward_snapshots`, `economy_reward_entitlements`, `economy_reward_claims`, `economy_feature_catalog`, `economy_feature_orders`

## 4. Database Trigger & Guard Matrix

| Protection | Enforced By |
| --- | --- |
| No direct GC balance edits | `wallets.game_point_wallet_guard`, `game_point_balances.game_point_balances_guard` |
| Append-only GC ledger & provenance | `game_point_entries.game_point_entries_append_only`, `provenance_immutable` (UPDATE/DELETE/TRUNCATE) |
| Balanced two-leg transfers | `game_point_transfers.game_point_transfer_pair` (deferred constraint trigger) |
| Active non-system transfer parties | `transfer_game_points()` under `FOR UPDATE` wallet lock |
| Immutable player identity & username rules | `player_accounts.player_identity_guard`, `player_username_claims.username_claims_immutable` |
| No unlinking last auth method or reassigning owner | `account.auth_method_owner_guard` |
| No TRUNCATE/DELETE on identity, audit, wallets | `*_no_truncate` triggers + `wallets.wallets_no_delete` |
| No credential/PII keys in audit logs | `player_account_events.player_account_events_metadata_guard` |
| Strict embedded vs. external wallet isolation | `player_embedded_wallets.embedded_wallet_not_external`, `verified_wallets.external_wallet_not_embedded` |
| Automatic wallet-login revocation on key change | `verified_wallets.verified_wallet_login_guard` |
| Append-only match history & receipts | `match_events.match_events_append_only`, `match_action_receipts.match_receipts_append_only`, `match_money_journal.immutable_match_money_journal` |

## 5. Indexes Added in Integration Review (`0026_integration_review_indexes.sql`)

All 10 indexes are strictly additive (`CREATE INDEX IF NOT EXISTS`) and map to verified queries:
1. `rooms_open_expiry_idx` — accelerates `expireStale()` open-room expiry sweep.
2. `rooms_creator_idx` — accelerates host room lookups.
3. `matches_winner_idx` — accelerates settled winner queries.
4. `match_events_rate_idx` — accelerates `mutateMatch()` 10-second per-actor action rate check.
5. `player_username_claims_player_idx` — accelerates per-player username claim history lookups.
6. `player_wallet_sessions_player_idx` — eliminates full table scan when revoking wallet-derived sessions.
7. `player_embedded_wallets_retry_idx` — accelerates pending/retry/stale-lease provisioning scans.
8. `player_auth_challenges_active_expiry_idx` — accelerates active challenge expiry sweeps.
9. `game_point_transfers_sender_idx` & `game_point_transfers_recipient_idx` — accelerates transfer history & support queries.
