# Accepted entry tokens

This is the operating policy for which SPL assets a USD wager room may offer.
Adding an asset is a reviewed **registry row**, not a code change: the server
reads `wager_supported_tokens` and the entry picker renders it automatically.
Live deposits remain disabled by the readiness gate and payment adapter until
the reviewed escrow integration is switched on.

## Policy

- The **house token** is the intended first-choice asset and default option once
  it is issued, reviewed and approved. Before issuance there is no row, so the
  picker shows a disabled "House token — not yet issued" slot that is never
  treated as an asset.
- **USDC and USDT** are the currently seeded assets: canonical Circle USDC and
  Tether USDT on `mainnet-beta`, plus Circle's devnet USDC and the devnet-only
  USDT test mint.
- **Additional tokens** may be approved later under the same rules. Nothing in
  the server or UI names a fixed list; ordering is house first, then
  `sort_order`, then symbol.
- Exactly **one approved version per `(network, mint)`** and **one house row per
  network** are enforced by partial unique indexes.

## Requirements before approval

1. `mainnet-beta` cluster. USD pricing requires a real market; the app deliberately
   refuses devnet prices and cannot enable wager deposits on devnet.
2. Classic SPL Token program (`TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`) **or**
   Token-2022 (`TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb`). Token-2022 is
   accepted only for mints whose extensions are inert for transfers
   (`MetadataPointer`, `TokenMetadata`, `ImmutableOwner`). Transfer fee, transfer
   hook, permanent delegate, confidential transfer, default-frozen state,
   interest-bearing, mint close authority, required memo and CPI guard are
   rejected: they change amounts, freeze accounts, move authority or execute
   code, which breaks exact-amount escrow accounting. The registry row must
   record the mint's actual program.
3. Verified mint metadata: initialized mint, matching decimals (0–18) and token
   program, and a mint/freeze authority policy you accept.
4. A live Jupiter Price API V3 quote for the mint, corroborated by Helius mint,
   network and source-slot checks. There is no assumed peg, symbol lookup or
   fallback price.
5. Liquidity and manipulation review. Jupiter is one market reference, not an
   executable swap guarantee.
6. Reviewed escrow custody, exact-asset refund and multi-asset settlement support
   for the new mint. The `token-interface` migration now builds and passes
   local-validator tests, including Token-2022 deposits/refunds/withdrawals and
   overdrafts. It is not deployed: registry/pricing support is not permission to
   accept deposits. A reviewed deployment and adapter are still required.

## Creating the house mint

`solana/scripts/create-house-mint.mjs` creates the classic SPL mint once the
decision is recorded. It is a dry run unless `CONFIRM=yes`, refuses an existing
keypair and needs `CONFIRM_MAINNET=yes` for mainnet.

```bash
cd solana
HOUSE_SYMBOL=RR HOUSE_NAME="Rave Republic" HOUSE_DECIMALS=6 HOUSE_SUPPLY=1000000 \
  node scripts/create-house-mint.mjs            # plan only
HOUSE_SYMBOL=RR ... CONFIRM=yes node scripts/create-house-mint.mjs
```

Defaults: mint authority stays on the deploy wallet, freeze authority is
dropped, and the keypair is written to the gitignored `.keys/`. The script
prints the reviewed registry row but never writes it. Token metadata
(name/symbol/logo) is attached separately before review.

## Entry fees

Wager entry is never charged a platform fee. The quoted and accepted deposit is
the exact USD entry converted at the locked price, so the player is credited the
full amount they paid in. A win is credited to the in-game wallet in full.

Real-money exits carry **0.3% (30 bps)**, split 20% Bank / 20% project-token
buyback-burn / 60% team-business, recorded in versioned terms
(`payout-fee-v1`). The fee is fixed on the immutable withdrawal request and the
destination receives the net amount; it is never applied retroactively.

## Onboarding a token

Registry writes are a privileged administrative/database operation. There is no
public mint-approval endpoint.

```sql
INSERT INTO wager_supported_tokens
  (network, mint, version, symbol, decimals, token_program, approved, house, sort_order)
VALUES
  ('mainnet-beta', '<MINT>', 'v1', '<SYMBOL>', 6,
   'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', true, false, 100)
ON CONFLICT (network, mint, version) DO UPDATE
  SET symbol = excluded.symbol,
      decimals = excluded.decimals,
      token_program = excluded.token_program,
      approved = excluded.approved;
```

The house token uses `house = true` and `sort_order = 0`; it must also satisfy
every requirement above before it is approved.

Ordering: the house row sorts first, USDT (`sort_order = 10`) precedes USDC
(`20`), and later assets default to `100` and sort by symbol. The entry picker
defaults to the house row when present, otherwise the first approved asset.

## Retiring a token

```sql
UPDATE wager_supported_tokens SET approved = false
 WHERE network = 'mainnet-beta' AND mint = '<MINT>';
```

Never delete rows. Accepted deposits, quotes, refund intents and settlement
records stay bound to the recorded mint, decimals and price, and the database
rejects updates/deletes on those records.

## Verification

- Confirm the mint/decimals via RPC before writing the row.
- Confirm Jupiter returns a price and that quote issuance passes the freshness
  and source-slot checks.
- Run `npm run test:wagers`, `npm run test:security` and `npm run check:wager-ui`.
- Confirm the room dropdown order and the default selection.
- Keep the payment adapter disabled until the escrow/custody review is complete;
  the registry only controls what a room may offer.

## Devnet

`assertWagerAdapters` pins `mainnet-beta` and `readWagerPrice` refuses non-mainnet
assets, so the app does not accept devnet wager deposits by design. The devnet
escrow program is exercised by `solana/tests/`, not through the browser wager
path. Practice rooms remain GC-only and unaffected.
