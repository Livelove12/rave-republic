# Multi-token USD wager entry

## Implemented and deliberately not activated

Multi-token entry extends the existing authenticated `rooms`, `room_seats`, verified-wallet proof, game-start reducer, payment-adapter boundary and economy worker. It is not a conversion from practice GC. Public host-run practice rooms remain unfunded practice games.

**Live deposits remain disabled** by `readiness.ts`, the existing wallet wager gate and the shared payment adapter. Only canonical USDC/USDT are seeded today (`0014`) plus their devnet test mints; no house, RR or PP mint is approved. Example symbols in tests are synthetic fixtures, not production token approvals. The data-driven onboarding path for the house token and later assets is in [ACCEPTED-TOKENS.md](./ACCEPTED-TOKENS.md). A supplied wallet address or API-project address is not assumed to be a mint.

The next activation inputs are approved mainnet SPL mints and decimals, a reviewed deployed escrow ABI and custody policy, quote authorization/expiry enforcement, exact-asset refund and multi-asset settlement support, production auth, and server-side provider credentials. The wallet panel does not construct or request an unknown escrow transaction. The entry panel can review a locked quote and verify the reviewed escrow transaction signature once that integration is supplied; it must not be presented as a complete live signing flow today.

## Pricing: Jupiter + Helius

- Jupiter Price API V3 (`https://api.jup.ag/price/v3`) supplies the approved mint's USD price.
- Helius proves the network genesis, initialized classic SPL mint/decimals and the time of Jupiter's source slot. Prices must be at most 30 seconds old, not future-dated and no more than 100 slots behind the chain.
- The exact JSON decimal price lexeme is decoded into an integer fraction using Node 24's JSON reviver source context. No double-precision multiplication is used for entry equality.
- Missing token prices, API errors/rate limits, missing credentials, wrong decimals/network, missing block times and stale slots block issuance. There is no assumed $1 stablecoin peg, symbol lookup, unreviewed DEX fallback or stale cached quote.
- Jupiter provides one market reference, not an executable swap quote or a trustless USD guarantee. Helius corroborates the chain evidence; it is **not** claimed to be an independent second price oracle. Token approval must consider liquidity/manipulation risk. No automatic token approval is implemented.
- Registry verification supports classic SPL and transfer-inert Token-2022 tokens. Escrow source now passes local-validator tests for both programs, but the new ABI is not deployed. Transfer fees/hooks, other unreviewed extensions and tokens over 18 decimals remain rejected; players must never receive less than quoted.

The current Jupiter and Helius integration documentation was checked during implementation. Jupiter currently permits low-rate keyless trials, but this production entry path requires server-side credentials so availability and usage can be controlled. Never put provider keys in `VITE_` variables, source, Git or browser requests. Rotate any key disclosed in chat before configuring the replacement in hosting secrets.

## Exact entry and permanent conversion

Room entry terms store a positive USD amount in millionths of a dollar (up to six entered decimals). Token quantity is an exact SPL base-unit integer. Pricing and conversion are rational fractions, not floats. The quote requires:

`token_atoms × price_numerator × 1,000,000 = entry_usd_micros × price_denominator × 10^token_decimals`

There is **no implicit tolerance or rounding**. If a live price makes exact equality impossible at a token's base-unit precision, that token's quote is rejected. This intentionally favors the requested equal-wager invariant over accepting a near-equal amount. Supporting broader rounded entries requires an explicitly approved precision/tolerance policy, not a hidden deviation.

For the exact example rates, a $10 room accepts 50 RR at $0.20, 200 PP at $0.05 or 10 USDT at $1. An underpayment, overpayment or different mint cannot occupy a seat. Rates are locked within their short freshness window and immutable after acceptance. Later price changes never reprice an accepted deposit or retry.

Each accepted row records mint, symbol, base-unit quantity, decimals, USD amount, exact USD price and source-slot/time, reciprocal token-per-USD conversion rate, finalized transaction signature/slot, acceptance timestamp and decoded escrow receipt. Quote, room terms and accepted-deposit rows reject updates/deletes at the database level.

## Verification and room integration

1. The user signs in and links a wallet through the existing Ed25519 ownership proof.
2. The existing create-room API accepts optional `wagerEntryUsd`; such a room cannot mix GC fees, advances or bots. It is created without claiming a funded creator seat.
3. The server chooses only a versioned approved mint and persists a short-lived quote bound to user, verified wallet, room, USD entry, mint, quantity, rate and escrow deployment.
4. The reviewed escrow adapter must decode the program's actual deposit operation and prove the quote/room/user binding and retained custody. A plain SPL transfer, a memo, a signed-but-failed transaction or browser result is insufficient.
5. The acceptance service independently queries Helius at **finalized** commitment, checks successful execution, the wallet signer and exact net debit/credit of the bound source and escrow token accounts. It also checks mint, decimals, network and quote-time window.
6. Only then does one database transaction consume the unique network/signature and quote, recheck room capacity/expiry, current approval and linked wallet, insert the immutable acceptance and claim the existing room seat. Identical retries are no-ops; conflicting and cross-room reuse fail. Concurrent acceptance cannot double-seat.
7. Existing game start requires all seats to have the same verified USD funding, including the creator. Each funded seat is passed to the unchanged Monopoly reducer with **$1,500 virtual starting cash**. Wager USD, quantity, price and practice advances do not alter it.

Quotes are not permission to transfer to an arbitrary room PDA. Expired, full, cancelled or otherwise rejected post-transfer requests require escrow reconciliation/refund; SQL cannot undo a finalized chain transfer. The reviewed program must enforce quote operation IDs, funding capacity and recoverable expired/cancelled deposits before activation.

## Refunds and settlement separation

The unified gameplay/reference journal and shared Bank treasury design are documented in [UNIFIED-GAME-CURRENCY.md](./UNIFIED-GAME-CURRENCY.md). The per-game USD/1,500 rate attributes every player/Bank/Free Parking cash change without touching the accepted SPL pool or manufacturing financial eligibility. The game wallet labels reference USD, actual mint-bound assets and unverified settlement separately.

The existing room-expiry/leave lifecycle cancels a waiting wager room and creates idempotent exact-asset refund intents for all accepted entries. Cancellation is not a completed payout. Refund processing uses the existing economy worker and shared payment adapter, retaining mint, amount and original verified wallet. It commits `dispatching` before submission, requires on-chain operation-ID idempotency and reconciles unknown broadcasts rather than resending. Only verified finality marks a refund confirmed. No GC or USD balance is manufactured.

Game completion records a pending independent wager-settlement intent and does not mint practice GC, add token atom amounts across different mints, assume a swap, or credit the single-mint winnings ledger. That ledger explicitly refuses known multi-token games. The subsequent [holdings-based basket settlement](./BASKET-SETTLEMENT.md) allocates each source lot proportionally to final eligible holdings and only credits the separate mixed-token claim ledger after independent finalized authorization/custody verification. Live activation still requires the reviewed deployed decoder/signer and on-chain allocation/withdrawal protection; no common-token swap is assumed.

## Testing and operations

- `npm run test:wagers`: exact example values, immutable metadata, stale/failed prices, Helius transaction evidence, wrong identity/mint/quantity/network, expiration during verification, duplicate/concurrent receipts, room capacity, standard engine balance, bot/advance rejection and exact-asset uncertain-refund reconciliation.
- Existing `test:game`, `test:economy`, `test:security` and `test:lifecycle` are regression gates. A single-mint settlement test verifies that a mixed-token game cannot credit it.
- `npm run check:wager-ui` mounts a development-only component fixture at mobile/desktop widths. It checks USD labels, the approved-token picker, wallet reuse and blocked controls. It does not approve real tokens, bypass authentication or send funds.
- Existing public-lobby/gameplay and production-build checks remain required.
- A live authenticated wallet-to-escrow signing/acceptance journey remains untested until real auth, approved mints, credentials and the reviewed deployed adapter are supplied. Tests inject explicit synthetic market and chain responses; they are not live deposits.

Production server secrets: `HELIUS_API_KEY` and `JUPITER_API_KEY`. Registry provisioning is a trusted administrative/database operation using reviewed mint metadata; no public mint-approval endpoint exists. The supplied chat credential is not stored by this implementation.
