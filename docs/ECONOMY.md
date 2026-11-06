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
- Primary card purchases use eligible net settled winnings, not returned stake, deposits, practice credits, borrowed principal, or projected rewards. Eligibility accounting is not a second redeemable balance.
- No guaranteed yield, forced reinvestment, or dependence on future deposits to pay existing liabilities.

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
