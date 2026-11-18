# Reward automation and match integrity

## Current implementation versus activation

The app now contains durable database-backed settlement crediting, five-hour reward collection, withdrawal and feature-purchase outboxes, verified-wallet challenges, and hardened authenticated match actions. These are exercised by database and cryptographic tests, not just calculator previews.

**Real transfers are not activated.** `payment-adapters.server.ts` deliberately rejects signing, discovery and verification until a reviewed escrow integration is supplied. `readiness.ts` keeps client requests disabled too. There is no generic treasury-transfer shortcut, mock signer, fake funded balance, or conversion from practice GC.

Required next inputs: the new token mint/network, deployed escrow program and instruction ABI, approved result-verification authority/trust model, custody/signing policy, card contracts/prices, and production auth/database/hosting configuration. Wallet ownership proof is not blanket authorization to spend a user's assets.

## Verified winnings to usable balances

1. A trusted indexer adapter discovers finalized escrow settlements; there is no public endpoint accepting client-reported winners.
2. The adapter independently verifies the allowed network/mint/program, fully funded entries, accepted authoritative match outcome, fee terms and retained custody. `payoutDisposition` must be `retained-in-escrow`: tokens already paid to a wallet must **not** be credited as a second withdrawable balance.
3. A transaction consumes a unique match/receipt and credits the winner's settled payout exactly once. The whole payout — returned stake plus profit — has just passed through a settled match, so the whole payout becomes seasoned (eligible for features, Banker tiers and staking). A deposit that never entered a settled game, and a cancelled-room refund, stay unseasoned. Replayed identical receipts are no-ops; conflicting receipts fail.
4. Assets are permanently bound to one configured network/mint/escrow for that ledger. Mainnet and devnet receipts cannot be mixed.
5. Feature purchases use trusted versioned catalog prices, never a client-specified cost. Available and seasoned balances decrease together; funds remain reserved until on-chain fulfillment is final. No feature prices are seeded or invented.

The current adapter contract uses one settlement/withdrawal/feature operation per chain receipt. Batched transactions need an explicitly reviewed instruction-level receipt identity rather than reusing a signature across operations.

## Rewards and Bank expenses

The hosted runner is scheduled every five minutes. It closes only completed Unix-aligned five-hour revenue epochs, then automatically credits funded claims to recipients' available balances. It does not make rewards purchase-eligible game winnings.

Bank expenses are reserved before Bank holder distributions. Bank class rewards use the approved 40/30/30 split of **net** Bank revenue. Each class, Mayor and Community divides its own budget by its actively staked cards. Per owner and per pool, 1–2 cards earn 100% each; at 3+, the first three earn 95% each and every additional card earns a flat 98%. Penalties, empty-pool budgets and integer dust remain reserved. New snapshots reject custom weights and use `active-equal-v1`; migrated historical snapshots retain their legacy basis.

## Game-wallet overdrafts

No unlock threshold. Maximum principal is 20% of unreserved eligible settled-game
proceeds, with one-time 2% interest (rounded up to token atoms). Normal-wallet
deposits, practice GC, collected rewards and borrowed principal cannot qualify.
`reserveGameOverdraft` moves principal plus interest out of both available and
eligible balances into reserve, inside a caller transaction. Loan proceeds are
gameplay-only; this helper never credits them to a spendable/stakeable account.
The verified single-mint settlement repays every entrant's matching overdraft from
that reserve, including losers, atomically with payout credit and receipt consumption.
Repaid records retain the lender's principal/interest amounts; they do not assert
that an on-chain repayment transfer occurred. Cancellation requires trusted proof
that gameplay funding was unused/returned. Apply migrations 0016 and 0017 first.
Live lending remains disabled pending reviewed funding/repayment adapters; the
mixed-token basket path is not silently bridged into this single-mint ledger.

### Finalized loan funding (migration 0018)

Reservation also creates a durable funding intent. The worker commits
`dispatching` before calling the funding adapter, then records the broadcast
signature. A lost signature or RPC timeout leaves collateral locked; later runs
reconcile by stable operation ID without resubmitting. The deployed custody
program must enforce that ID on chain before this adapter may be enabled.

Only a finalized proof binding the exact asset, borrower, match, principal and
operation ID to **gameplay-only** custody confirms funding. One receipt cannot
fund two loans. The worker never credits the loan to available or eligible funds.
Verified game settlement refuses any unresolved loan funding and rolls back
receipt consumption/payout credit together. Funding reconciliation runs before
settlement discovery. All confirmed borrowers repay from reserved collateral,
including those with no payout; external repayment transfers are still pending
custody integration, not claimed as completed by this accounting status.

Cancellation is allowed only before dispatch or after definitive non-funding.
Submitted, ambiguous and confirmed loans retain collateral; a funded cancelled
game needs a separately verified return-of-principal flow. Migrated reservations
start in reconciliation state, never in an automatically redispatched queue.
`paymentAdapters().overdrafts` remains disabled with no signer or RPC fallback.

Entitlement snapshots must be recorded before the epoch and are immutable, even when empty. The eventual custody program/verifier must enforce whole-epoch stake eligibility and canonical ownership; the browser preview registry is not a valid source. Expense approval is a trusted, auditable server operation, not a public form. Funding an expense liability is not proof a vendor was paid.

## Withdrawal and fulfillment safety

- Authenticated users can request withdrawals only to their cryptographically verified destination. Preview/shared `dev-user` identities cannot verify financial wallets or access financial APIs.
- Reserving the balance and recording an idempotent intent happen in one database transaction.
- The worker commits `dispatching` **before** any network submission. Network calls run outside database transactions.
- A timeout or lost signature leaves funds reserved. The next run reconciles the stable operation ID; it does not blindly send another payment.
- Dispatch requires an adapter whose deployed program enforces operation-ID uniqueness on-chain. An in-memory retry cache is insufficient.
- Only independently verified finality releases reserved balances as paid. Refunds require proof of definitive terminal failure, not merely a missing transaction at one RPC.
- A proven failed feature purchase restores its original eligible funds; a withdrawal never creates new eligibility.
- Catalog changes and wallet relinking cannot change the immutable price/destination of an already reserved intent.

## Anti-cheat coverage and limits

Authenticated server matches use strict action schemas, server-derived actors, revision checks, UUID replay receipts, row locks, and an append-only hash-linked event trail. Future RNG/decks are excluded from client responses. Dice are generated with the server CSPRNG; clients cannot submit dice or final state. Action rate checks reduce repeated-move spam. Result crediting and the existing practice settlement cannot race into duplicate payouts.

Public host-run rooms remain **practice-only and ineligible for token rewards**. A browser host and its broadcast state are not a paid-match oracle. Event hashes are audit commitments, not execution proofs; server-generated randomness is not publicly verifiable randomness. This work does not eliminate operator trust, collusion, multi-wallet play, device compromise or denial-of-service. Paid launch still needs a reviewed result oracle/execution verifier, randomness design, abuse monitoring, dispute/recovery policy, and independent security review.

## Operations

- Configure production persistent Postgres and real authentication; the embedded preview database is not financial custody storage.
- Set `CRON_SECRET` to an unpredictable secret of at least 32 characters in hosting settings. No default/dev bypass exists.
- Set `APP_ORIGIN` to the exact public origin for wallet challenges. Challenges bind domain, URI, network, user, session and nonce, expire after five minutes, and are consumed transactionally.
- Configure a hosting plan or external scheduler supporting five-minute invocations. A committed cron schedule does not mean a hosted worker is deployed or running.
- Until the escrow adapter is approved, authorized job calls intentionally return a blocked status instead of claiming payments succeeded.
- Run `npm run test:security`, `npm run test:economy`, `npm run test:game`, the UI checks, typecheck and the production build before release. Security tests use explicitly injected test adapters; no live token transfer is performed.
