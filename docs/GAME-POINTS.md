# Internal game points (GC) ledger

GC is practice credit inside Rave Republic. It is **not** a token, a deposit, a
withdrawal, a stablecoin balance or any other external financial asset. Nothing
in this subsystem talks to a chain, a provider wallet or a payment processor.

The ledger is separate from:

- **Match cash** (`matches.state` / `match_money_journal`) — the Monopoly
  engine's per-game bankroll, which never leaves the match.
- **Embedded game wallet** (`player_embedded_wallets`) — identity and future
  provider integration, holding no GC.
- **External wallet** (`verified_wallets`) — the wager connection.

## Source of truth

Migration `0023_game_point_ledger.sql` adds:

| Table | Role |
| --- | --- |
| `game_point_entries` | Append-only transaction history. Authoritative. |
| `game_point_balances` | Locked running balance + `version`, one row per account. |
| `wallets.gc_balance` | Read projection, kept in sync by the same statement. |

`wallets.gc_balance` is retained so existing reads and the wallet screen keep
working, but it is not editable on its own: triggers reject a direct
`UPDATE wallets SET gc_balance = ...` or `UPDATE game_point_balances` unless the
function-scoped flag `rave.game_point_write` is set by the ledger function.
The flag is restored on return, including inside an outer transaction. Direct
entry inserts and balance inserts are guarded; history rejects `UPDATE`,
`DELETE` and `TRUNCATE`. These are accidental-write guards, not a security
boundary against a database owner who can change functions or settings.

Balance is therefore reproducible as `sum(delta)` over the account's entries,
and `auditGamePointAccount()` verifies entry sum, stored balance and projection
agree.

## Recording a change

Application code never writes a balance. It calls one function:

```ts
await appendGamePointEntry(sql, {
  accountId: userId,
  kind: "debit",              // credit | debit | adjustment
  delta: -entryGc,            // signed; amount stored as abs(delta)
  description: "Entry lock for room AB12CD34",
  source: "room_entry",       // machine-readable origin
  idempotencyKey: "room:join:AB12CD34:user_123:<chain-sig>",
  roomId: "AB12CD34",
  matchId: null,
  metadata: { ix: "JoinRoom", entry: 50 },
});
```

`append_game_point_entry()` runs as a single PL/pgSQL statement:

1. Validates kind/sign/description/source and rejects a zero delta.
2. Pre-checks the idempotency key.
3. Locks the wallet first, matching gameplay's wallet-before-balance lock order.
4. `SELECT ... FOR UPDATE` on the balance row — concurrent requests queue.
5. Re-checks the idempotency key **after** acquiring the lock.
6. Rejects an overdraw (`balance + delta < 0`).
7. Inserts the entry with `seq = version + 1`, increments the balance/version,
   and updates the `wallets` projection.

Because steps 4–7 are one statement, concurrent requests cannot interleave,
lose an update, duplicate a sequence or produce a wrong balance.

## Entry fields

- `kind`, `amount` (absolute), `delta` (signed)
- `balance_before`, `balance_after`
- `description` (1–240 chars, required)
- `source` (1–64 chars, machine origin, e.g. `match_payout`, `house_fee`,
  `migration`)
- `idempotency_key` (required, unique per account)
- `room_id`, `match_id`, `event_id` (nullable origin references; deliberately no
  FK because rooms and matches can be purged)
- `metadata` (bounded JSONB; no secrets)
- `created_at` (server time)

## Idempotency

`UNIQUE (account_id, idempotency_key)`. Retrying the same logical operation with
the same key and identical kind, delta, description, source, origin references
and metadata returns the original entry and moves nothing. A changed payload raises
"Game point idempotency conflict", which the TypeScript wrapper surfaces as
`GamePointLedgerError("duplicate")`.

Call sites use stable keys:

| Operation | Key |
| --- | --- |
| Wallet initialization | `wallet:init:<user>` |
| Wallet insert seed | `wallet:opening:<user>` |
| Room entry | `room:join:<room>:<user>:<chain-sig>` |
| Room refund | `room:leave:<room>:<user>:<chain-sig>` |
| Room expiry refund | `room:expire:<room>:<user>` |
| Advance settlement | `room:<room>:advance-settle:<user>` |
| Advance fee | `room:<room>:advance-fee:<user>` |
| Match payout | `match:<matchId>:payout:<user>` |
| House cut | `match:<matchId>:house` |
| Legacy import | `legacy:tx:<tx_log id>` |
| Migration reconcile | `migration:reconcile:<user>` |

## Reading

- `readGamePointBalance(sql, accountId)` — ledger balance, version, projection and
  a `reconciled` flag. Missing account returns `exists: false` with zero, never
  invented points.
- `listGamePointEntries(sql, accountId, { limit, beforeId })` — newest first,
  cursor-paged.
- `auditGamePointAccount(sql, accountId)` — read-only integrity check.
- `getGamePointAccount` (`game-point-api.ts`) — the authenticated player's
  balance, latest 50 entries and audit, from one repeatable-read snapshot.
  The account screen consumes this API. Read-only from the browser; there is no
  client-callable credit/debit endpoint.
- `listTxLog` (`rave/api.ts`) — compatibility history API, now mapped from ledger
  entries (`amount` is the signed delta).

## Adjustments

`kind: "adjustment"` carries an explicit signed delta and a mandatory
description. It exists for migration reconciliation and support corrections.
Adjustments still go through the same lock, idempotency and append-only rules;
no admin path may mutate a balance directly.

## Balance provenance

`0024_game_point_provenance.sql` adds accounting origin without changing a single
historical entry. GC is still practice credit; provenance never grants staking,
overdraft, loan, reward or external-asset eligibility.

| Table | Role |
| --- | --- |
| `game_point_provenance` | One immutable row per entry: classification, original reference, source/destination, originating player, game and transfer link. |
| `game_point_lots` | Original credits and transfer-carried child lots. A lot is never relabelled. |
| `game_point_consumptions` | Which lot amounts each debit consumed (deterministic FIFO). |
| `game_point_transfers` | One paired sender/recipient transfer operation. |
| `game_point_integrity_issues` | Read-only diagnostics: missing provenance, broken sequence/balance chain, bad lot lineage, invalid consumption and unpaired transfers. |

Classifications are `promotional`, `game_earned`, `match_settlement`,
`administrative_adjustment`, `internal_transfer`, `game_spend` and
`legacy_unknown`. `legacy_unknown` is explicit: imported history is not guessed
into a category.

Every new entry records the original transaction reference (its idempotency key,
or an explicit `originalReference`), the associated room/match/event, the
originating player where relevant, and whether it is an `in` or `out` leg. The
browser never supplies any of these fields.

### Player transfers

`transfer_game_points()` is one SQL statement: it locks both wallets in
canonical username order, checks spendable GC (balance minus existing collateral
locks), inserts one transfer row, then appends the sender debit and recipient
credit. Errors roll back the transfer, both entries and all lots. The deferred
pair trigger rejects a committed transfer that does not have exactly one `out`
and one `in` leg.

The recipient's existing lots are untouched. The transferred amount is carried
as child lots of the sender's original lots, so a recipient with mixed origins
keeps each origin's remaining amount instead of having the whole balance
attributed to the latest sender. Multiple hops and circular transfers retain the
root origin.

The authenticated sender is always the session user. The recipient is resolved
from an active, chosen username; no account id or balance is accepted from the
browser. `sendGamePoints` uses a client operation id as the idempotency key so an
uncertain retry cannot post twice, and applies the shared per-player rate limit.

### Reconciliation

`auditPointProvenance()` checks that the ledger balance, entry count/version,
wallet projection and remaining lot total agree, and collects integrity issues.
`record_game_point_provenance()` refuses to append when existing lots do not sum
to the entry's `balance_before`, so detected corruption blocks further movement
rather than silently compounding. An operator repair requires a reviewed,
explicit correction; provenance rows, lots, consumptions and transfers reject
`UPDATE`, `DELETE` and `TRUNCATE`.

The wallet screen shows the current balance split by original credit, each
entry's classification and counterparty, and whether origins reconcile. This is
internal accounting only and must not be presented as ownership of a token.

## Migration and backfill

`0023` seeds one balance row per wallet, imports legacy `tx_log` rows as
`source = 'legacy'` using their recorded before/after deltas (legacy `amount` was
operation size, not signed delta). Missing openings and discontinuities receive
explicit `migration:gap:<tx id>` adjustments so the audit trail is continuous.
Zero-delta legacy rows stay in `tx_log`. The migration then appends at most one
`source = 'migration'` adjustment per account so the ledger matches the wallet
balance players already see. Accounts with entries are skipped on rerun, so
neither existing history nor live balances are recomputed or repaired silently.

New wallets inserted with a non-zero balance get exactly one opening entry via
an `AFTER INSERT` trigger. `ensurePlayer` inserts zero and appends a credit, so a
new account also has exactly one starting transaction.

## Invariants to preserve

1. Every balance change has an entry; no direct writes to `gc_balance`.
2. Entries are never updated or deleted.
3. An account's balance equals the sum of its deltas.
4. Zero-delta operations (advance lock, void, collateral-only changes) write no
   entry.
5. Idempotency keys are derived from the operation's natural identity, not from
   a timestamp or random value.
6. GC never becomes withdrawable, redeemable or convertible. On-platform
   player-to-player transfers are internal bookkeeping and preserve origin.
7. Every entry has exactly one provenance row; a credit's lots sum to its delta
   and a debit consumes exactly `-delta` across existing lots.

## Tests

`npm run test:game-points` (PGlite, real migrations `0002`, `0023` and `0024`)
covers history fields, replay payload conflicts, queued appends, overdraw
rejection, function-scoped guards, rollback, append-only history, malformed
input, incomplete legacy backfill, repeatability, opening entries, provenance
lots, multi-hop and circular transfers, conflicting transfer replays, forged
provenance, reconciliation and privileged corruption detection.

For actual multi-connection contention, run
`GAME_POINT_TEST_DATABASE_URL=<disposable-postgres-url> node --test scripts/game-point-postgres.test.mjs`.
It creates and removes its own schema and tests simultaneous credits, retries,
competing debits, post-lock replay, rollback and repeatable-read snapshots.
It never reads the application's `DATABASE_URL`; without a test URL it skips.
