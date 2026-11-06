# Reward automation and match integrity

## Current implementation versus activation

The app now contains durable database-backed settlement crediting, five-hour reward collection, withdrawal and feature-purchase outboxes, verified-wallet challenges, and hardened authenticated match actions. These are exercised by database and cryptographic tests, not just calculator previews.

**Real transfers are not activated.** `payment-adapters.server.ts` deliberately rejects signing, discovery and verification until a reviewed escrow integration is supplied. `readiness.ts` keeps client requests disabled too. There is no generic treasury-transfer shortcut, mock signer, fake funded balance, or conversion from practice GC.

Required next inputs: the new token mint/network, deployed escrow program and instruction ABI, approved result-verification authority/trust model, custody/signing policy, card contracts/prices, and production auth/database/hosting configuration. Wallet ownership proof is not blanket authorization to spend a user's assets.

## Verified winnings to usable balances

1. A trusted indexer adapter discovers finalized escrow settlements; there is no public endpoint accepting client-reported winners.
2. The adapter independently verifies the allowed network/mint/program, fully funded entries, accepted authoritative match outcome, fee terms and retained custody. `payoutDisposition` must be `retained-in-escrow`: tokens already paid to a wallet must **not** be credited as a second withdrawable balance.
3. A transaction consumes a unique match/receipt and credits the winner's net prize exactly once. Only profit beyond the winner's own entry becomes feature-purchase eligible. Replayed identical receipts are no-ops; conflicting receipts fail.
4. Assets are permanently bound to one configured network/mint/escrow for that ledger. Mainnet and devnet receipts cannot be mixed.
5. Feature purchases use trusted versioned catalog prices, never a client-specified cost. Available and eligible winnings decrease together; funds remain reserved until on-chain fulfillment is final. No feature prices are seeded or invented.

The current adapter contract uses one settlement/withdrawal/feature operation per chain receipt. Batched transactions need an explicitly reviewed instruction-level receipt identity rather than reusing a signature across operations.

## Rewards and Bank expenses

The hosted runner is scheduled every five minutes. It closes only completed Unix-aligned five-hour revenue epochs, then automatically credits funded claims to recipients' available balances. It does not make rewards purchase-eligible game winnings.

Bank expenses are reserved before Bank holder distributions. Bank class rewards use the approved 40/30/30 split of **net** Bank revenue, with fixed supply denominators 30/30/40; Mayor shares use the supply of 2. Unissued/ineligible allocations and integer dust remain reserved. Community distributions require explicit approved weights; missing configuration does not produce rewards.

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
