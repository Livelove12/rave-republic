# Approved economy: implementation boundaries

## Rules approved by the owner

- A new token will be specified later. No mint, total supply, decimals, price, or game fee has been invented.
- **10% of total token supply** is reserved as Bank capital. This is not a transaction charge, reward income, or burn allocation.
- Eligible realized fee revenue is allocated Bank **40%**, Mayor **5%**, Community **25%**, House **30%**.
- Bank expenses are deducted from its allocation **before** distributions to Bank holders. Report gross allocation, approved expenses, net rewards and any uncovered expenses. No deductions from other pools or match escrow.
- Bank net rewards are subdivided Apex **40%**, Executive **30%**, Department **30%**.
- Reward accounting updates at **five-hour checkpoints**. A checkpoint is not a promise of income or an automatic wallet transfer. Match payout and withdrawal availability are separate from reward epochs.
- There is **no percentage-based burn fee**. The proposed daily revenue bonus has been removed.
- Bank cards: 100 lifetime identities, Apex 30 / Executive 30 / Department 40. Mayor: 2 identities.
- Community: **200 lifetime identities across all tiers**. Upgrades preserve the identity and change its tier. Burning or retiring an identity does not reopen issuance capacity.
- Primary card purchases, Banker tiers and staking positions use **seasoned funds**: only money that has passed through a settled match — the returned stake as well as the profit — qualifies. Fresh deposits, cancelled-room refunds, practice credits, borrowed principal and projected rewards do not. Eligibility accounting is not a second redeemable balance.
- No guaranteed yield, forced reinvestment, or dependence on future deposits to pay existing liabilities.

## Protocol map: identities, staking and rewards

**The asset gate.** Every benefit below is bought or staked with *seasoned funds*.
A settled match credits the winner's **full payout** — returned stake plus profit —
to `available` **and** `eligible_winnings` (`automation.server.ts`). Only the
`eligible_winnings` portion may be spent. Fresh deposits, cancelled-room refunds,
practice credits, borrowed principal and projected or collected epoch rewards stay
unseasoned. Epoch reward claims credit `available` only, so rewards are withdrawable
but cannot buy a card, a Banker tier or a staking position. Seasoning is an
eligibility gate, not proof of fair play; collusive self-play can game it and still
needs abuse monitoring.

**Identity supply (lifetime, never reopened).**

| Identity | Lifetime cap | Class split | Reward share basis |
| --- | --- | --- | --- |
| Bank Apex | 30 | — | net Bank × 40% ÷ active Apex cards |
| Bank Executive | 30 | — | net Bank × 30% ÷ active Executive cards |
| Bank Department | 40 | — | net Bank × 30% ÷ active Department cards |
| Mayor | 2 | — | Mayor pool ÷ active Mayor cards |
| Community | 200 across all tiers | tiers by approved config | Community pool ÷ active Community cards |

Bank cards total 100 and Community 200. An upgrade keeps the same identity and
changes its tier; burning/retiring never reopens a serial.

**Staking lifecycle (`src/lib/economy/cards.ts`).**

1. Acquire a card with seasoned funds at a trusted, versioned catalog price.
2. `stakeCard` binds the card to one position ID. A position belongs to one owner,
   and a card can hold only one position.
3. While staked the card cannot be transferred, retired or upgraded, and only cards
   staked inside a position count toward `qualifyPosition`.
4. `unstakeCard` clears the position; transfer/retire/upgrade then become available.
5. Epoch entitlement snapshots are written **before** the epoch and are immutable.
   Every pool uses equal shares per actively staked card; custom weights are rejected.
   The eventual custody/verifier must prove whole-epoch stake
   eligibility and canonical ownership; the browser registry is not a valid source.
6. Qualification (`Tier 1`: Mayor ≥ 1 + Apex ≥ 5 + Executive ≥ 3 + Department ≥ 8;
   `Tier 2`: Apex ≥ 5 + Executive ≥ 2 + Department ≥ 5) is read-only today. It
   reports `entitlementConfigured: false` and `rewardWeight: null`; the mentioned
   3%/2% are **not** reward weights.

**Reward flow, per completed five-hour epoch.** Verified match fees only:
Bank 40% → deduct approved Bank expenses → split net 40/30/30 across Apex /
Executive / Department; each class, Mayor (5%) and Community (25%) divides its pool
equally among actively staked cards. House 30% is reserved, not distributed. Empty-pool and integer-dust
amounts stay reserved. Bank expenses carry forward and never draw from another pool,
player principal or the 10%-of-supply capital reservation. Collected claims land in
`available`; they do not become seasoned.

**Multi-card earnings, per player and per pool.** One or two active cards each
earn 100% of the equal base share. At three or more, the first three earn 95%
each; every additional card earns a flat 98%, never a cumulative reduction.
Canonical card-ID order makes assignment deterministic. Withheld amounts remain
reserved and are not redistributed. Counts never combine separate pools.
Existing snapshots keep their legacy basis; new snapshots use `active-equal-v1`.

**Game-wallet overdraft.** The normal wallet cannot qualify for borrowing or
staking. Only unreserved settled-game proceeds qualify. Borrow at most 20% of
that eligible balance, with one-time 2% interest and no progression unlock.
Principal plus interest is reserved immediately, unavailable for spending,
withdrawal, cards, staking or further collateral. Loan principal is separately
restricted to gameplay and never credited as eligible funds. At game end, debit
the reserve even if this player's payout is zero; credit their verified payout
independently in the same transaction. Interest rounds up to the smallest token
unit. Cancellation before dispatch or after definitive non-funding releases
collateral without interest. Ambiguous or confirmed funding keeps collateral locked.

`overdraft.ts` implements exact per-mint accounting; `overdraft.server.ts` reserves
collateral and the verified settlement path records repayment for all borrowers.
Migrations 0016–0018 are required. Finalized gameplay-only funding is required
before repayment accounting; one receipt cannot fund multiple loans. These are internal accounting operations, not
on-chain loan transfers. Live loan funding, cancellation verification and lender
repayment custody still require reviewed adapters; payments remain disabled.
Practice GC advances are simulations and cannot qualify a real-token game wallet.

**Not the same thing as in-game GC tiers.** `UNLOCKS.banker1/2/3`
(2,500 / 5,000 / 10,000 GC) are gameplay progression gates. Bank Apex/Executive/
Department and Mayor/Community are protocol identities with lifetime supply caps;
GC thresholds do not mint them.

## What these changes implement

`src/lib/economy/policy.ts` is the shared approved policy. The ledger and card modules implement deterministic accounting and identity rules with unit tests. The public `/economy` screen exposes the policy and an explicit hypothetical allocation calculator. No calculator value is a balance or an on-chain transaction.

The ledger is an application-domain reference, **not custody, a deployed Solana program, or a verified settlement oracle**. Its authorized-input trust boundary must be respected: a caller cannot turn arbitrary receipts or a browser game result into real funded income. A local test or a populated model is not evidence of on-chain holdings.

The additional durable service in `automation.server.ts` connects verified escrow settlements to balances, epoch rewards, withdrawals and versioned feature-purchase reservations. It does not activate the missing token/contract. See `AUTOMATION.md` for the adapter trust boundary, scheduler and remaining release gates.

## Bank expense policy

Only approved, auditable expenses belong in the Bank ledger. Record a unique expense reference, time, amount and evidence before the epoch closes. Do not silently edit expenses after rewards vest. Recognizing an expense liability does not itself prove payment to a vendor.

Net reward allocation cannot become negative. Any uncovered expense liability must be reported and handled explicitly, never silently covered from other holders' pools, player principal, or unreserved capital. Bank capital disbursements require separately approved capital governance; the 10% supply reservation alone does not authorize spending it.

## Unconfigured features remain blocked

- Real token mint/deposits/withdrawals and winner payout transactions.
- Card purchase prices, minting program, staking custody and on-chain reward claims.
- Community rarity names, upgrade authorizations, weights and achievement verification.
- Actual lending/overdrafts, collateral valuation and liquidation.
- Expense approval authority, spending limits, payment integration and disputes.
- Paid-match result verification, randomness, regional eligibility and recovery rules.

No permission to deploy or move funds is inferred from approval to implement the model. See `SOLANA-LAUNCH.md` for the security and legal release gates.

## Five-hour boundaries

Epochs are consecutive five-hour intervals from the Unix epoch, not intervals reset at midnight. Five does not divide a 24-hour day; a midnight-reset schedule would introduce a short interval and is intentionally avoided. The preview shows the next boundary in UTC, with the schedule basis disclosed.

## Verification

Run the targeted economy tests and the UI smoke checks defined in `package.json`. Tests must cover integer conservation and rounding, expense timing and deduction, once-only receipts and claims, supply-cap boundaries, identity-preserving upgrades, owner checks, and winnings-only spending. Live-token validation additionally requires a separately deployed devnet program and adversarial end-to-end tests.
