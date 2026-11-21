# Escrow program (devnet first)

Program ID: `8aeDaW71vayy7maEf5BLrvW3BUNz4R3SvWzcXgfDNERF` (Anchor 0.32.1, SPL Token only).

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
anchor test                        # local validator, full lifecycle
node scripts/deploy.mjs            # devnet deploy (no solana CLI needed)
node scripts/devnet-e2e.mjs        # real USDT deposit/refund/release proof
```

Keys involved (devnet only, gitignored):

- upgrade authority `CQjKjnmH3QSg3DVVNExXcpsB3Pphva1Bdx3P3eqaHxFP` — `.keys/deploy.json`
- settlement authority `8tjhpX3hd8vCfsME7E89aS6XKM1fKhoij8vG6VQxueyQ` — `.keys/escrow-admin.json`
- program keypair — `.keys/rave-escrow-program.json`

## Status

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
eligibility, collateral and overdraft extension. It is not covered by the
deployed lifecycle test, has not been independently reviewed, and has not been
exercised end-to-end on any cluster. Treat it as unreviewed source, not
available credit custody.

Do not treat a plain SPL transfer to a user wallet as a gameplay-only loan
proof, and do not infer that deployed credit instructions exist from this file.

The server funding worker in `overdraft-funding.server.ts` now persists intent
before dispatch, requires finalized asset/owner/match/amount/operation-bound
funding proofs, and retains collateral on ambiguous outcomes. It is tested with
injected adapters, not a live loan signer. Its production adapter remains disabled.
Dedicated reviewed on-chain loan custody and return/repayment verification are
still required before any real-token overdraft can be offered.
