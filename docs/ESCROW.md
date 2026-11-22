# Escrow program (devnet first)

Program ID: `8aeDaW71vayy7maEf5BLrvW3BUNz4R3SvWzcXgfDNERF` (Anchor 0.32.1).
The deployed devnet lifecycle used classic SPL Token. The current source supports
classic SPL and transfer-inert Token-2022 through `token-interface`; the new ABI
has been built and tested locally, **not upgraded on devnet or deployed to mainnet**.

Source: `solana/programs/rave-escrow/src/lib.rs` — tests: `solana/tests/rave-escrow.ts`.

## Custody model

| Account | Seeds | Owner | Key? |
| --- | --- | --- | --- |
| `Config` | `["config"]` | program | no |
| `Room` | `["room", room_id, mint]` | program | no |
| Vault | `["vault", room]` | SPL Token, authority = room PDA | no |
| `Deposit` | `["deposit", room, player, operation_id]` | program | no |

No private key controls a vault. The only authority that can move funds out is
the `Config.admin` (settlement authority), plus the player for their own refund
while the room is open.

## Lifecycle

`initialize_config` → `create_room` → `open_vault` → `deposit`* → `lock_room`
→ `release`* (pay winners) + `refund`* (return losers) → `close_room`.

Enforced on chain:

- deposit only while open, only the exact room mint, only the exact entry
  amount, only from a token account the signer owns;
- the deposit PDA is the idempotency key — the same operation id can never be
  deposited or refunded twice;
- refunds go only to the depositor's own token account; the player may
  self-refund before `lock_room`, the settlement authority after;
- `release` only while locked, only by the settlement authority, only exact SPL
  amounts;
- `released + refunded <= deposited` always;
- `close_room` refuses unless the vault balance is zero **and**
  `released + refunded == deposited`, so no deposit can be stranded.

## Seasoned-funds rule (the escrow preserves it)

Money is only usable for in-game benefits once it has passed through a settled
match. The ledger credits `available += payout` and
`eligible_winnings += payout`, where `payout` is the winner's full settled
payout: their returned stake **plus** the profit (`src/lib/economy/automation.server.ts`).

Feature purchases, which unlock Banker tiers and staking benefits, require
`cost <= eligible_winnings` as well as `cost <= available`
(`src/lib/economy/feature-purchases.server.ts`). Therefore:

- a returned stake that was actually played is seasoned along with the profit;
- a fresh deposit that never entered a settled game stays unseasoned;
- a cancelled-room refund returns principal without seasoning it;
- the escrow adapter must pass each entrant's **stake** in `entries` so the
  payout arithmetic stays correct.

Regression: `ledger.test.ts` → "only money that passed through a settled match
becomes seasoned, capped by available backing".

## Commands

```bash
cd solana
npm install
anchor build                       # produces target/deploy/rave_escrow.so + idl
anchor test --provider.cluster localnet # local validator; never use devnet for this suite
node scripts/deploy.mjs            # devnet deploy (no solana CLI needed)
node scripts/devnet-e2e.mjs        # requires deploying the new ABI first
```

Keys involved (devnet only, gitignored):

- upgrade authority `CQjKjnmH3QSg3DVVNExXcpsB3Pphva1Bdx3P3eqaHxFP` — `.keys/deploy.json`
- settlement authority `8tjhpX3hd8vCfsME7E89aS6XKM1fKhoij8vG6VQxueyQ` — `.keys/escrow-admin.json`
- program keypair — `.keys/rave-escrow-program.json`

## Status

- Current source: 31 local-validator integration tests and 3 Rust unit tests pass.
  Both token programs cover entry, refunds, full in-game credit, fee-bearing
  withdrawals, sweep routing/replay, and collateralized overdrafts. Token-2022
  tests accept metadata-only deposits and reject transfer fees, transfer hooks,
  permanent delegates and memo-transfer account extensions.

- Program deployed to devnet; the recorded deposit/refund/release/close lifecycle passed.
- Re-proved end to end on real devnet USDT (`scripts/devnet-e2e.mjs`): create room
  and vault, deposit, reject duplicate/wrong-amount/stranger-refund/post-lock
  deposit, self-refund, second deposit, lock, release to winner, settle, close and
  reclaim rent. Every transaction finalized; vault and room closed at zero.
- `paymentAdapters()` stays `enabled: false`; no UI or gameplay code changed.
- Mainnet enabling additionally requires the mainnet deploy, an independent
  review, and the mainnet-only guard in `assertWagerAdapters` to be satisfied.

## Overdraft boundary

The deployed devnet program was built and validated only for the match escrow
lifecycle described above. The source tree also contains
`solana/programs/rave-escrow/src/credit.rs`, an experimental game-wallet
eligibility, collateral and overdraft extension. It now passes local-validator
integration tests for both token programs, but is not covered by the recorded
devnet lifecycle, has not been independently reviewed and is not enabled for
real users. Local validation is not a mainnet custody review.

Do not treat a plain SPL transfer to a user wallet as a gameplay-only loan
proof, and do not infer that deployed credit instructions exist from this file.

The server funding worker in `overdraft-funding.server.ts` now persists intent
before dispatch, requires finalized asset/owner/match/amount/operation-bound
funding proofs, and retains collateral on ambiguous outcomes. It is tested with
injected adapters, not a live loan signer. Its production adapter remains disabled.
Dedicated reviewed on-chain loan custody and return/repayment verification are
still required before any real-token overdraft can be offered.

## Exact-token and fee custody (new source ABI)

- `exact_token.rs` validates the mint and both token-account owners on every
  transfer. Only mint MetadataPointer/TokenMetadata and account ImmutableOwner
  extensions are accepted; unknown extensions fail closed. Transfers are checked
  against the mint/decimals. Legacy Room/Config/GameWallet layouts are unchanged.
- `credit_game_payout` credits the full game award with no fee. Refunds and
  entry remain fee-free. `withdraw_game_wallet(operation_id, gross)` and
  `release_with_fee(operation_id, gross)` calculate `floor(gross * 30 / 10000)`
  on chain, deliver net and transfer the fee to `["fee-vault", mint]`.
- Permanent `["payout", source, operation_id]` receipts prevent payout replay,
  including after a room closes. These receipts bind gross, fee, mint and
  destination. Operation IDs are scoped to the source; basket adapters still
  need reviewed entitlement/plan binding across source lots.
- `open_fee_vault` is admin-only and fixes three distinct destination token
  accounts in `["fee-routes", mint]` once. No route-change instruction exists.
  Use reviewed treasury destinations; do not initialize mainnet routes casually.
- `sweep_fees(operation_id, atoms)` is admin-only and can draw only from the
  separate fee vault, never room/player custody. Bank and buyback each receive
  `floor(atoms / 5)`; team receives the remainder. Sweep receipts are permanent
  and scoped by mint/operation ID. Aggregate fees before sweeping to reduce
  atom-rounding effects. This funds buyback/burn operations; it does **not**
  perform a swap or burn.
- `release` remains a trusted admin raw transfer for existing settlement flows;
  it is not a fee-enforcing withdrawal API. A reviewed adapter must use the
  correct instruction for each purpose and prove net delivery and fee custody.
  No production signer/decoder has been enabled.
- Updated instructions require mint accounts; game-wallet withdrawal also needs
  fee vault, receipt, config and system program. Update all clients with the new
  IDL when upgrading. The devnet smoke script is updated but has **not** been
  rerun against an upgraded program.
