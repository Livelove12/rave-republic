# Unified Monopoly currency and shared Bank treasury

## Current implementation

The inspection confirmed that `Player.cash` already is a single token-independent Monopoly balance. Property buying, rent, auctions, cash/property trades, cards, mortgages, building refunds, jail payments and bankruptcy all run through the existing reducer. There is no RR balance, PP balance or token conversion in a gameplay action. Wager games still give every human exactly 1,500 units. Cash-only transfers already use the existing mutually accepted trade mechanism; no new unrestricted payment rule was added.

Before this change, `tx_log` recorded practice GC activity, while `match_events` and action receipts recorded authoritative moves, not a structured money journal. The real-money account/withdrawal worker remains a separate **single-mint** ledger. Those records must not be relabelled as a multi-token balance.

`match_currency_terms` now locks the room's USD entry reference against 1,500 Monopoly units at game start. Every accepted deposit retains its original immutable USD/SPL quote and receipt. Different tokens at the same USD entry produce the same Monopoly rate. Different games retain their own rate; later prices never rewrite it.

For a $10 room: 1,500 Monopoly units represent a $10 **accounting reference**, so 750 units represent $5. A 750-unit payment between an RR depositor and a PP depositor debits/credits exactly 750 on the same ledger. It does not move tokens, restrict the recipient to RR/PP, or automatically authorize a real payout.

The new append-only `match_money_journal` records:

- One balanced **net** transaction per authoritative action revision, including no-cash actions for revision continuity.
- Player accounts, the Monopoly Bank, the Free Parking pot and the original-entry funding counteraccount.
- Before/after unit balances, the underlying action and actor, and each posting's exact signed USD numerator/1,500 denominator. Display rounding never changes attribution.
- Positive Bank balances for net collections and negative Bank balances for net game issuance, both at the same room rate. GO plus rent in one roll is a single balanced multi-account transaction, not a guessed pairing of net amounts.

The journal shares the existing match lock, revision check, state/event/action-receipt transaction. Identical retries do not post twice; changed payloads, missing revisions, stale state and changed participant identities fail closed. No second mutable player balance was introduced. No existing game engine rule was changed. Existing pre-journal games are not silently backfilled or declared financially verified.

The wager table's expandable game wallet separates:

1. Monopoly cash and its game-specific USD reference.
2. The underlying pool, grouped by network/mint, with original accepted contributions and asset-bound reserved/completed refunds.
3. Unverified financial entitlement, explicitly **not** a withdrawable balance.
4. The unavailable multi-asset withdrawal service, distinct from existing single-mint withdrawal records. Real-money exits carry the versioned 0.3% payout fee (`payout-fee-v1`); entry and the in-game win credit carry none.

Monopoly cash, asset net worth, winnings and financial eligibility are not interchangeable. Deeds are not silently cashed out. The subsequent user-approved [holdings-based basket settlement](./BASKET-SETTLEMENT.md) uses final eligible net worth as proportional weights over the actual source-token pool, not guaranteed unlimited USD redemption. Its separate claims become available only after finalized escrow authorization/custody verification. No treasury mint or Bank top-up is invented.

## Proposed system: one Bank wallet serving many games

This is the next integration design, **not a claim that a Bank wallet, reserve allocator or treasury signer has been deployed**.

Use a **shared treasury + per-game reserve subledger + idempotent settlement worker**. One wallet can own multiple SPL associated token accounts; each mint is still a different asset. Prefer reviewed program custody and/or multisig-controlled authority over an ordinary hot wallet.

### Ownership, custody and funding are separate checks

- Prove control of the approved Bank wallet with a domain-bound, single-use ownership challenge. A public address is not ownership proof.
- Verify the actual finalized network, mint, decimals and token movement/balance through Helius. Record each capital funding operation exactly once, independently from player deposits.
- Verify that the intended escrow/signing controls prevent allocated assets from being spent elsewhere. A balance snapshot or signed message alone does not lock funds or guarantee solvency.
- The approved 10% supply allocation is a capital policy, not a deposit receipt. Until approved mint, supply, funded quantity and custody are verified, funded Bank capital remains unknown—not 10% of an invented supply.

### Reserve capacity globally, allocate it per game

Partition actual treasury assets by network/mint and funding source. Within one atomic database transaction, lock the applicable treasury asset/funding rows, check unallocated capacity, and create a unique game reservation with an immutable conversion reference and operation ID. Concurrent games must never reserve the same token atoms.

The partition must account for unallocated funds, active game reservations, and independently reserved obligations without double-counting overlapping commitments. Player deposits and pending refunds are not free Bank capital. A game reservation cannot be released merely because the browser says the game ended.

Each game has its own reference rate, entry escrow, Bank allocation, net Bank exposure and settlement state. The treasury dashboard sums liabilities for monitoring, but never adds RR atoms to PP atoms. In-game ordinary payments update ledger ownership/attribution only—no swap, transfer or new wallet per move.

### Bank and House have different roles

The Monopoly Bank pays GO/cards and collects the payments the current game rules assign to it. Free Parking follows the existing rules. The new journal values all of those flows at the game's locked rate.

The platform House is a separate financial counterparty. Only explicitly approved fees/realized settlement revenue may accrue to it; buying a deed or paying a Monopoly tax is **not automatically platform revenue**. A later reviewed financial journal must carry House obligations using the same game reference and apply the existing Bank/Mayor/Community/House revenue policy to actual eligible revenue, not virtual money. The separate 0.3% payout fee is recorded on the withdrawal request, not charged to Monopoly money.

### Verify and settle, then release capacity

The reviewed settlement authority must bind the authoritative action history, all immutable deposit rates, Bank reservation and final entitlements. It must reconcile a concrete mint-by-mint payout basket or an approved alternative denomination. Receiving value is not restricted to the recipient's original deposit mint, but the system cannot promise an unavailable payout token without liquidity/conversion rules.

Reserve withdrawal assets before dispatch. A worker persists a stable operation ID before calling the signer, reconciles uncertain broadcasts without blind resends, and marks completion only after independent finality. Release game reservations only after verified settlement/refund obligations have been resolved. Ordinary gameplay never invokes this worker for a cash payment.

### A finite reserve is not an unlimited guarantee

Normal Monopoly can issue additional cash repeatedly through GO, cards and mortgages. Neither wallet verification nor the 10% allocation establishes an upper bound on exposure. A fixed USD reference also does not eliminate token-price risk.

Before live activation, choose and fund an explicit exposure/top-up policy, safety buffer and failure/reconciliation policy. Do not change normal Monopoly rules to hide insufficient backing, silently dilute the locked rate, use other games' reserves, or mark an unfunded liability eligible for withdrawal. Preserve gameplay accounting while keeping financial settlement blocked when backing cannot be proven.

## Verification and remaining activation inputs

`npm run test:game-currency` exercises exact game rates, cross-token cash transfers, GO/rent in one action, bank costs/refunds, auctions, taxes/Free Parking, atomic rollback, append-only records, retries and asset-bound refunds. Existing gameplay, wager, lifecycle and security suites remain required.

Live financial operation still requires the approved Bank wallet/mint/supply, reviewed custody and signer, funded capital evidence, global reservation implementation, exposure/top-up policy, payout denomination/asset-allocation rules, independent settlement authority and rotated server-only provider credentials. All live payment gates remain disabled. No funded reserve, token settlement, mixed-token winnings credit or withdrawal is fabricated by the reference journal.

## Follow-up product/fee requirements (recorded, not activated)

The user clarified that the **0.3% transaction fee** applies to marketplace activity, eligible player-to-player protocol transfers and real-money withdrawals, but not to ordinary Monopoly cash payments, game entry or the automatic in-game win credit. Of the collected fee: **20% returns to the Bank wallet, 20% funds project-token buybacks/burns, and 60% funds the team/business**. These are percentages of the fee, not of the full transaction value. Atom rounding is floor on the requested amount; minimums and the escrow sweep to the three destinations still need specification before enabling collection. This proposal does not silently replace the existing allocations for other revenue sources.

Only the user's own approved SPL token would be bought and burned. The requested irregular timing should be implemented later as bounded randomized windows within explicit daily/weekly budgets—not an unbounded trading bot or promised price support. Require an approved mint, reviewed signer, liquid allowed routes, maximum slippage/price impact, spend ceilings, protected reserves, idempotent outbox operations and separate finalized swap/burn receipts. An unknown transaction outcome cannot be resent blindly; acquired tokens are not considered burned until the actual burn finalizes. No dates or budgets have been chosen and no automation is scheduled by this change.

Potential later features, subject to separate approval:

- A player-to-player certificate/card marketplace with clear ownership, transfer and staking lock rules. Trading a card must not duplicate its reward entitlement or reset lifetime supply limits.
- Monopoly-themed player-funded service bounties and club challenges; escrow the actual prize before accepting entries, with explicit completion/dispute rules.
- Cosmetic auctions, collectibles and room customization that do not alter standard match cash or promise financial returns.
- Staking/boost certificates that divide a capped, funded reward budget rather than manufacture a guaranteed yield. Define eligibility, expenses and the maximum budget before offering rewards.

These are design candidates, not shipped NFT, staking, marketplace, buyback or transfer functionality.
