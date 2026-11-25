# Rave Republic — Transaction & Accounting Documentation

This document specifies the internal Game Points (GC) accounting engine, provenance lot model, peer transfer mechanics, match settlement integration, and reconciliation guarantees. See also [GAME-POINTS.md](./GAME-POINTS.md), [UNIFIED-GAME-CURRENCY.md](./UNIFIED-GAME-CURRENCY.md), and [BASKET-SETTLEMENT.md](./BASKET-SETTLEMENT.md).

> **Strict financial boundary:** Internal Game Points (GC) are non-redeemable practice credits. GC has zero withdrawal, redemption, token conversion, or staking-eligibility pathway. Real-token wagers and basket payouts live in completely separate tables and remain hard-gated behind `assertPaymentReadiness()`.

## 1. Authoritative Ledger Model (`0023_game_point_ledger.sql`)

| Component | Role | Mutability |
| --- | --- | --- |
| `game_point_entries` | Authoritative append-only journal of every non-zero GC delta (`seq`, `kind`, `amount`, `delta`, `balance_before`, `balance_after`, `description`, `source`, `idempotency_key`, `room_id`, `match_id`, `event_id`, `metadata`, `created_at`) | Append-only (triggers block `UPDATE`, `DELETE`, `TRUNCATE`) |
| `game_point_balances` | Locked running `balance` and monotonic `version` (= entry count) per account | Written exclusively inside `append_game_point_entry()` (`SET rave.game_point_write = 'on'`) |
| `wallets.gc_balance` | Read-compatible projection kept atomically equal to `game_point_balances.balance` | Direct `UPDATE wallets SET gc_balance = ...` rejected by `game_point_wallet_guard` |

### Atomic Write Sequence (`append_game_point_entry()`)
Every GC balance change executes as one PL/pgSQL call:
1. Validates `kind` (`credit` requires `delta > 0`; `debit` requires `delta < 0`; `adjustment` requires `delta <> 0`), non-empty `description` (<= 240 chars), `source` (<= 64 chars), and `idempotency_key` (<= 160 chars).
2. Pre-checks `(account_id, idempotency_key)` for exact replay vs payload conflict.
3. Locks `wallets` row `FOR UPDATE` first (matching gameplay's deterministic lock order to prevent deadlocks), then locks `game_point_balances` `FOR UPDATE`.
4. Re-checks idempotency key under lock.
5. Rejects overdraft (`balance + delta < 0`).
6. Appends `game_point_entries` with `seq = version + 1`, updates `game_point_balances`, and updates `wallets.gc_balance`.
7. Fires `AFTER INSERT` trigger `game_point_entry_provenance` to record provenance and update FIFO lots in the same transaction.

## 2. Balance Provenance & FIFO Lot Accounting (`0024_game_point_provenance.sql`)

Every `game_point_entries` row has exactly one immutable `game_point_provenance` row classifying the credit/debit into one of seven categories:
- `promotional` (e.g., `wallet_initialization` starter grant)
- `game_earned`
- `match_settlement` (`match_payout`, `room_refund`, `room_expiry`)
- `administrative_adjustment` (`migration`, support corrections)
- `internal_transfer` (player-to-player GC transfers)
- `game_spend` (`room_entry`, `advance_settlement`, `house_fee`)
- `legacy_unknown` (historical `tx_log` rows imported without guessing an origin)

### Lot & Consumption Rules
- **Credit (`delta > 0`):** Creates a lot in `game_point_lots` (`root_entry_id = entry.id`, `amount = delta`). Before creating lots, `record_game_point_provenance()` verifies that existing remaining lots sum to `entry.balance_before`, halting further movement if corruption is ever detected.
- **Debit (`delta < 0`):** Consumes existing lots in deterministic FIFO order (`ORDER BY id ASC`) via immutable rows in `game_point_consumptions` until `-delta` is fully accounted for.
- **Remaining balance per lot:** Derived read-only via view `game_point_lot_balances` (`amount - sum(consumptions)`), never stored as a mutable counter.
- **Origin attribution (`readPointOrigins`):** Aggregates positive remaining lots by `root_entry_id`, exposing the true original credits inside a player's current balance.

## 3. Username-Based Peer Transfers (`sendGamePoints` + `transfer_game_points()`)

1. **Authorization & outer rate limit (`src/lib/economy/game-point-api.ts`):**
   - Sender is strictly `context.userId` from `authMiddleware`.
   - Verifies active sender account (`readPlayerAccount`), then enforces outer rate limit (`20 / 60s`, scope `game-point-transfer`) outside the transaction so failed attempts cannot roll back the counter.
2. **Recipient resolution:** Normalizes `@username` and queries `player_accounts JOIN wallets WHERE username = $1 AND status = 'active' AND username_chosen FOR SHARE OF p`. Rejects unknown, retired, unchosen, suspended, or self targets.
3. **Atomic DB execution (`transfer_game_points()`, hardened in `0025`):**
   - Rejects `protocol`, `dev-user`, `bot-*`, non-positive amounts, and self-transfers.
   - Locks both `wallets` rows in canonical `ORDER BY user_id COLLATE "C" FOR UPDATE` order (deadlock-free).
   - Verifies both accounts are `active` in `player_accounts` under lock.
   - Checks `UNIQUE(sender_id, idempotency_key)` (`send:<uuid>`): identical retries return the existing transfer without double-posting; conflicting replays raise `"Game point idempotency conflict"`.
   - Enforces spendable balance: `gc_balance - locked_collateral >= amount` (locked room/advance collateral cannot be transferred out).
   - Inserts `game_point_transfers`, posts sender `debit` (`transfer:<id>:out`) and recipient `credit` (`transfer:<id>:in`).
   - Child lots created for the recipient inherit `parent_consumption_id` and `root_entry_id` from each FIFO lot consumed from the sender — preserving original provenance across partial, multi-hop, and circular transfers without relabelling the recipient's existing balance.
   - Deferred `CONSTRAINT TRIGGER` (`game_point_transfer_pair`) aborts the transaction if a transfer does not have exactly two balanced legs (`in` and `out`).
4. **Audit & UI Display:** Logs `game-point-transfer` (`{ transferId, amount }`) in `player_account_events`. `getGamePointAccount()` hydrates `@username` labels (`playerUsernames`) so `/wallet` displays counterparty handles (`@username` / `You` / `Rave Treasury`) rather than raw internal player IDs.

## 4. Gameplay Integration & Idempotency Keys

All Monopoly GC movements route through `recordGc()` (`src/lib/rave/api.ts`) -> `appendGamePointEntry()`. Zero-delta operations (advance collateral lock, advance void) write no ledger entry.

| Operation | Source | Provenance Classification | Idempotency Key |
| --- | --- | --- | --- |
| New player starter balance | `wallet_initialization` | `promotional` | `wallet:init:<userId>` |
| Direct wallet seed (non-zero insert) | `wallet_opening` | `promotional` | `wallet:opening:<userId>` |
| Room entry lock | `room_entry` | `game_spend` | `room:join:<roomId>:<userId>:<chainSig>` |
| Leave-room refund | `room_refund` | `match_settlement` | `room:leave:<roomId>:<userId>:<chainSig>` |
| Expired-room refund | `room_expiry` | `match_settlement` | `room:expire:<roomId>:<userId>` |
| Match payout | `match_payout` | `match_settlement` | `match:<matchId>:payout:<userId>` |
| Match house cut (`protocol`) | `house_fee` | `game_spend` | `match:<matchId>:house` |
| Advance settlement repayment | `advance_settlement` | `game_spend` | `room:<roomId>:advance-settle:<userId>` |
| Advance fee (`protocol`) | `house_fee` | `game_spend` | `room:<roomId>:advance-fee:<userId>` |
| Peer GC transfer | `internal_transfer` | `internal_transfer` | `send:<requestId>` (legs `transfer:<id>:{out,in}`) |
| Legacy `tx_log` import / gap | `legacy` / `migration` | `legacy_unknown` / `administrative_adjustment` | `legacy:tx:<id>`, `migration:gap:<id>`, `migration:reconcile:<userId>` |

## 5. Reconciliation & Integrity Verification

- **`auditGamePointAccount(sql, accountId)`:** Verifies `game_point_balances.balance === sum(game_point_entries.delta) === wallets.gc_balance` and `version === count(entries)`.
- **`auditPointProvenance(sql, accountId)`:** Verifies ledger sum, lot balance (`sum(remaining)`), wallet projection, entry version, and checks `game_point_integrity_issues` for any anomaly across `entry_provenance`, `sequence_or_balance_chain`, `lot_lineage`, `consumption_account`, or `transfer_pair`.
- **`getGamePointAccount()`:** Executes inside `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY` so balance, latest 50 entries, origins, provenance, and both audits reflect one consistent committed snapshot.
- **First-visit wallet ordering:** `/wallet` awaits `getMyWallet()` before opening `getGamePointAccount()` so a brand-new player's wallet initialization commits before the repeatable-read snapshot opens.
