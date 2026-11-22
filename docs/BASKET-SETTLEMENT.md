# Holdings-based mixed-SPL settlement

## What is implemented, and what is not live

The existing `game_over` / winner determination, bankruptcy, three-automatic-turn forfeiture, room completion and `wager_settlement_intents` remain authoritative. No Monopoly reducer or practice-GC payout rule changed. The existing authenticated wallet proof, disabled payment-adapter boundary and economy worker are reused.

The new basket path prepares an immutable payout plan, independently verifies retained escrow custody and authorization, credits mint-bound claims atomically, reserves withdrawals and reconciles finalized payments. It never feeds mixed assets into the old single-mint `economy_accounts` or its feature-winnings ledger. It never credits public host-run practice results.

**Real payments remain disabled.** Production has no configured reviewed basket escrow decoder, claim authorizer, signer or deployed operation-ID protections. All new funded test journeys use explicit synthetic pricing/program/RPC fixtures, not actual transactions. Supplying a public wallet address or an RPC key does not activate settlement.

## Eligible holdings and pool shares

- Final holdings use the engine's existing `assetValue`: cash, owned deeds (mortgaged deeds at the existing mortgage valuation), and buildings.
- Eligible holdings are zero for bankrupt or forfeited seats. Bots cannot fund a wager game. A forfeited player's original `inactivity.holdings` and `forfeitedHoldings` remain in the settlement audit; they are not restored, paid out or subtracted a second time from the token pool.
- In normal last-player-standing games, the sole eligible survivor receives all allocatable pool assets. In timed/turn-limited games, each eligible player's share is their final eligible holdings divided by total eligible holdings. The existing winner/tie ordering is checked, not replaced.
- No eligible holdings, an inconsistent winner, missing final journal, missing action event or invalid conversion records block financial settlement. They do not manufacture a fallback payout or undo the independently completed game.

This is **proportional ownership of the actual funded pool**, not a promise to redeem all Monopoly holdings at an unlimited fixed USD rate. GO/card/mortgage issuance can change relative holdings, but cannot manufacture tokens. The room's locked USD/1,500 reference remains available for gameplay attribution. A separate Bank-funded fixed-redemption/top-up product is not implied by this pool-share settlement.

For the three accepted $10 deposits—50 RR, 200 PP, 10 USDT—the accepted reference is $30. If final eligible holdings are 3,000 / 1,500 / 1,500, the shares are 1/2 / 1/4 / 1/4. The first player's basket is 25 RR, 100 PP and 5 USDT, with $15 entry-rate attribution. Their original mint does not restrict their claim. No swap is required.

## Original conversion records and exact arithmetic

Each source lot retains accepted base units, mint/network/decimals/symbol, original Jupiter rational price and source metadata, accepted USD millionths, reciprocal conversion rate, deposit signature, acceptance time, escrow/vault identities and corresponding 1,500-unit starting credit. The planner rechecks the accepted exact equality; it never requests a new price to calculate entitlement.

For each deposit lot and eligible player:

`allocated_atoms = floor(accepted_lot_atoms × eligible_holdings / total_eligible_holdings)`

The associated historical USD attribution is an exact fraction:

`allocated_atoms × accepted_lot_usd_micros / accepted_lot_atoms`

Individual source lots remain separate even when they have the same mint but different accepted prices. Available/reserved/withdrawn token totals may be aggregated **within** a mint/network; their historical USD attribution is summed from the original lots. Atoms of different mints are never added into one token balance.

Indivisible remainder atoms remain explicitly unallocated in escrow. They are not secretly awarded to a winner, charged as a fee, burned, or released to the House. No dust-sweep permission is implemented. Their disposition needs a separately approved policy.

Current market marks are an optional user-initiated read, limited to 20 assets per request and one refresh per account per 15 seconds across server instances, using the existing fresh Jupiter/Helius path. Missing/stale/failed marks display as unavailable, not zero or an assumed stablecoin peg. A current mark is labelled separately, includes the source time and is bound to the quantity displayed. Token-price gains/losses change current market values, **not** the accepted reference, entitlement atoms or historical records. No USD-price guarantee is made.

## Fees: user clarification preserved

Inspection found no 0.5% conversion-fee implementation. The user corrected that reference to the previously discussed **0.3%** transaction fee. Its scope is marketplace / eligible peer protocol transfers and real-money withdrawals, with 20% Bank, 20% project-token buyback/burn funding and 60% team/business. It is never applied to game entry or the automatic in-game win credit, and never to ordinary Monopoly payments.

`holdings-basket-v1` records a zero match-settlement fee and a `payout-fee-v1`
withdrawal fee of 30 bps. Settlement does not create or change the separate
marketplace fee, and performs no conversion/swap/buyback/burn. A later rate
change needs versioned terms accepted before the game, not a retroactive
deduction. Solana network costs remain distinct from platform fees.

**Entry is never charged a platform fee.** The accepted deposit is the exact
USD entry converted at the locked price (`exactTokenAtoms`), with no bps
deduction on the way in.

**A win is credited to the in-game wallet in full.** Settlement allocations are
recorded with `settlementBps: 0`; the winner can spend, stake or hold them
inside the game before any real-money movement.

**Payout fee: 0.3% (30 bps), version `payout-fee-v1`.** It applies to real-money
exits — withdrawal to a verified wallet now, and marketplace/eligible peer
protocol transfers when those exist — never to entry or the in-game credit. The
agreed split is 20% Bank / 20% project-token buyback-burn / 60% team-business.
The rate is fixed on the immutable withdrawal request (`fee_bps`, `fee_atoms`),
the destination receives the net (`amount - fee`), the vault debits the gross,
and the retained atoms stay in escrow until a reviewed sweep moves them to the
split destinations. A different rate is a new version recorded before the game,
never a retroactive deduction.

The single-mint economy withdrawal path uses the same `payout-fee-v1` policy: the
fee is fixed on the immutable request (`fee_bps`, `fee_atoms`), the wallet
receives the net, and the request cannot be edited afterwards. It remains
disabled with the other payment adapters until custody is reviewed.

## Settlement flow and atomicity

1. Existing completion commits the final authoritative state and settlement intent with the normal action event/receipt. It does not credit a token balance just because `matches.status` says `settled`.
2. The existing worker derives `basket_settlement_plans` from that state, its final money-journal revision and immutable accepted deposits. The canonical plan and full state are hashed; plan rows are append-only. Planning is asynchronous so a zero-denominator financial outcome cannot roll back a valid game ending.
3. A reviewed server-only adapter must decode a **successful finalized on-chain allocation authorization** binding match, room, complete plan hash, final state hash, final action-event hash and revision. It must prove retained custody and exclusive per-deposit allocation, not a reusable generic balance screenshot, memo or client winner assertion.
4. Independently, Helius verifies network, mint program/decimals, successful finalized authorization transaction/slot, and finalized token-account custody at or after that slot. Source vaults are grouped before checking required backing. The decoder must prove game-specific encumbrances when vaults are shared across games; a whole account balance alone does not establish ownership of that balance.
5. In one transaction, the service locks the match and room in consistent order, rederives the exact plan, rejects cancellation/refund reservations, consumes the unique receipt, allocates each deposit once, inserts all eligible claims and marks the settlement intent verified. Any failure rolls the entire credit back. Concurrent/replayed settlement cannot credit twice.

`basket_pool_lots` enforces `accepted = allocated + fee + remainder`. Immutable `basket_entitlements` hold source-lot/user claims. No second mutable token balance is independently incremented: available funds are derived from immutable claims minus active/confirmed withdrawal allocations, avoiding materialized-balance drift.

## Withdrawal flow

The existing authenticated economy account now includes a separate mixed-token wallet. It displays available SPL quantities, entry-rate USD attribution, optional current marks, reserved/withdrawn quantities and status history. Returned stake from a settled match is seasoned together with the profit; a deposit that never entered a settled match stays unseasoned.

The user selects a supported token and exact decimal quantity. The server requires the real authenticated user, launch gate, currently approved classic SPL or transfer-inert Token-2022 metadata and linked verified destination. A transaction takes a stable per-user lock, enforces request-ID payload consistency, locks eligible claims and reserves exact source-lot amounts. Concurrent requests cannot spend the same claim. A partial reserve rolls back if any later insert fails. Assets spanning incompatible escrow deployments require separately reviewed routing rather than an invented swap or signer.

The worker commits `dispatching` before calling the reviewed signer. Only that first transition submits. The adapter must enforce the operation ID and source entitlements **on chain**. `dispatching` or `submitted` operations reconcile by operation ID, including when the signature was lost. They are never blindly resent. Pending/unknown outcomes remain reserved. Only a reviewed, definitively terminal/non-executable failure releases a reservation.

For confirmation, a program-specific decoder binds the operation ID and immutable allocation hash. Independently, finalized Helius transaction evidence must show the exact mint/decimals, gross source-vault debits, net credited to the verified destination and the recorded fee credited to the canonical `["fee-vault", mint]` PDA with config-PDA authority. A gross/net difference alone is not proof of retained fees. Underpayment, diverted fees, wrong recipient, failed transactions, mismatched signatures or changed operations cannot complete a withdrawal. Confirmed/failed requests and all allocation items are immutable; a confirmed claim cannot be spent again.

## Reconciliation

The immutable plan contains all accepted source lots, final/winner/forfeiture holdings, shares, fee terms, each recipient's source-lot quantities/USD attribution and unallocated atoms. The receipt stores finalized proof and slot. Withdrawal items and final confirmations retain the subsequent actual distributions.

For each source lot, the reconciliation helper checks:

`accepted_atoms = available_claims + reserved_withdrawals + confirmed_distributions + fee_atoms + unallocated_atoms`

Expected retained custody is accepted atoms minus independently confirmed distributions (or separately confirmed refunds for cancelled rooms). Settlement custody was independently observed at the recorded slot. These ledger-expected balances are not mislabelled as a continuously live RPC audit; out-of-band custody changes need fresh reconciliation and must be impossible under the reviewed escrow authority before launch. A failed proof, actual shortage or unresolved refund blocks credits; excess unregistered vault tokens are never silently added to the pot.

## Verification and activation

- `npm run test:baskets`: synthetic accepted deposits, timed/normal outcomes, forfeiture, mixed-token payouts, original/current price separation, source-lot conservation/dust, custody/proof failures, duplicate/concurrent settlement, secure reservations, finality, unknown broadcasts, terminal failures, immutability and rollback.
- Existing gameplay, wager, currency-journal, lifecycle, economy and security suites remain regression gates.
- `npm run check:integrity` rejects signed-out basket withdrawal and private account-mark requests without an authentication bypass.
- Browser checks must cover disabled controls and mobile/desktop layout; a signed-in live wallet/escrow payout remains untested until actual test access, approved mints, deployed program, independent verifier and custody/signing implementation are supplied.

No real deposit, claim authorization, withdrawal, fee, burn, swap or funded Bank top-up was executed by this implementation.

The escrow source now includes fee collection, fixed per-mint 20/20/60 sweep
routes and permanent payout/sweep receipts, tested on a local validator for
classic SPL and Token-2022. These instructions are not deployed or wired into
the production basket signer. Per-withdrawal fees across multiple source lots
need an adapter that preserves the aggregate immutable fee, rather than
independently rounding each source chunk. See [ESCROW.md](./ESCROW.md).
