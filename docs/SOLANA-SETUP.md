# Solana activation runbook (devnet first)

Working checklist for bringing the real Solana path up. **Devnet only until the
security and legal gates in `SOLANA-LAUNCH.md` are signed off.** Nothing in this
file turns on real deposits, payouts or mainnet money.

## What the code needs

| Layer | Needs | Where |
| --- | --- | --- |
| Browser balances | `VITE_SOLANA_NETWORK`, `VITE_SOLANA_RPC_URL` (public, no key), `VITE_SOLANA_TOKEN_MINT`, `VITE_SOLANA_TOKEN_SYMBOL` | Vercel env + local `app-env.json` |
| Server RPC | `HELIUS_API_KEY` | Vercel env; read by `helius-wagers.server.ts` |
| Prices | `JUPITER_API_KEY` | Vercel env; read by `wager-prices.server.ts` |
| Database | `DATABASE_URL` | Neon |
| Jobs | `CRON_SECRET`, `APP_ORIGIN` | Vercel env |
| Escrow | reviewed SPL escrow program + adapter replacing the blocked stub | `src/lib/economy/payment-adapters.server.ts` |
| Token allowlist | one row in `wager_supported_tokens` | Postgres |

Browser RPC must never contain a private API key. Helius serves the server; the
public endpoint serves the browser.

Local server secrets live in `.grok/server.env` (gitignored, `chmod 600`), loaded by
`npm run dev` / `npm run preview` through `node --env-file-if-exists`. Production
values are set in the Vercel project env instead; nothing secret is committed.

```sh
# .grok/server.env  (never committed)
HELIUS_API_KEY=…
JUPITER_API_KEY=…
```

## Accounts and keys to create

1. **Devnet SOL for the CLI/upgrade wallet**
   - Wallet: `BNgpr1sTQ56qK1FUAEkSwuhzQXsZM5WXjSbPc4YZQDdP`
   - https://faucet.solana.com (paste address, pick 2.5–5 SOL)
   - Needs ~2–3 SOL for program deploy, plus rent for the mint.
2. **Helius** — https://dashboard.helius.dev → API key → devnet RPC URL.
   Server env only.
3. **Jupiter** — https://portal.jup.ag → API key for the price API.
4. **Phantom (player wallet, devnet)** — https://phantom.app/download
   - Settings → Developer Settings → Change Network → Devnet.
   - Create a throwaway devnet wallet; put its address in `VITE_` notes only.
5. **Vercel** — project → Settings → Environment Variables for the vars above.
6. **Neon** — confirm the project and branch used by production/preview.

## Devnet token

Mint keypair generated locally at `.keys/devnet-mint.json` (gitignored).
Deploy/mint authority: `.keys/deploy.json` (`CQjKjnmH3QSg3DVVNExXcpsB3Pphva1Bdx3P3eqaHxFP`).

- Mint address: `BbNdxDB61bPDTwtDL5TdN5rnmeGHy7rveSo3XKSUEVyV`
- Program: legacy SPL Token (`Tokenkeg…`)
- Decimals: 6, no freeze authority
- Supply: 100,000 minted to the player wallet's ATA `8AwV9FDFcJqGndHFFTLmfWffd4tvCe6tSfEEM7JK5PCa`
- Player wallet: `Dw2hw7ehEAowxGkD6jqcxHUip9m1nWdhtZWM1YX48NUt` (2.5 SOL)

## Approved wager tokens

Only stablecoins are approved until the project token exists
(`migrations/0014_stablecoin_wager_tokens.sql`). Payments stay disabled until the
reviewed escrow adapter lands; this list only controls what a room may offer.

The entry dropdown has a fixed order: **house token first, then USDT, then USDC**
(`migrations/0015_wager_token_display_order.sql`). Until the project token is
issued there is no house row, so the first slot renders as a disabled "not yet
issued" placeholder — it is never a selectable asset. When the token exists,
insert it with `house = true` and `sort_order = 0`.

| Cluster | Symbol | Mint | Notes |
| --- | --- | --- | --- |
| mainnet-beta | USDC | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | Circle, 6 decimals |
| mainnet-beta | USDT | `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB` | Tether, 6 decimals |
| devnet | USDC | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` | Circle devnet mint, 6 decimals |
| devnet | USDT | `E93QG5hCWT3aEzU1gxQRyWhWCr6Ld4kGu8xi3LiT1F9L` | devnet-only test mint, 6 decimals |

The devnet USDT test mint has no freeze authority and keeps its mint authority on
`.keys/deploy.json` so local runs can top up balances. 100,000 test USDT sit in
the player ATA `BPRLWkTkfQAwQxGRtUdzaozriaJQUKLR7enW8MPkTeZ7`. Devnet USDC must be
requested from Circle's faucet — we cannot mint it.

## Two bugs found while testing real devnet

1. **Truncated genesis hashes.** `network.ts` and `helius-wagers.server.ts` compared
   against 32-character prefixes, so every real RPC failed the network check and
   balances never loaded. Both now use the full hashes, with a regression test.
2. **The local Solana CLI cannot talk HTTP.** `solana` / `spl-token` 3.0.13 send a
   malformed request line (`POST / ` with no HTTP version), so every public RPC
   answers 400. Chain operations here use a small `@solana/web3.js` script instead
   (`/tmp/solsetup`, not part of the repo). Browser and server `fetch` are unaffected.

## Status

- [x] Upgrade wallet funded on devnet
- [x] Devnet mint created and funded
- [x] Real balance read verified: 2.5 SOL + 100,000 RR for the player wallet
- [x] Helius key stored (server-side `.grok/server.env`, gitignored; Vercel env pending)
- [x] Jupiter key stored (server key, Price-capable; devnet has no priced token, so `readWagerPrice` still refuses non-mainnet by design)
- [x] `VITE_` vars set locally and on Vercel (redeploy `A5aYLXqne`, bundle verified: `devnet` + mint `BbNd…EVyV` + symbol `RR`)
- [x] Wager allowlist limited to USDC/USDT (`0014`), no project token
- [x] Entry dropdown ordered house → USDT → USDC (`0015`); house slot disabled until issued
- [x] Escrow program builds and passes its local-validator lifecycle suite (`anchor test`)
- [x] Production hotfix shipped on `testing` (`f7eabad` = `a66cb57` + genesis fix + `0014`), gameplay untouched
- [ ] `main` is still ahead of `testing` by the deed/currency work; merge when you want those live
- [ ] Default browser token still points at the devnet RR mint — switch once the stablecoin UI choice is decided
- [ ] Phantom devnet wallet funded for manual testing
- [ ] Escrow program written, reviewed and deployed to devnet
- [ ] Adapter implemented and `enabled` flipped for devnet only
- [ ] End-to-end deposit → match → settle → withdraw on devnet
- [ ] Mainnet review (legal, program audit, multisig upgrade authority)
