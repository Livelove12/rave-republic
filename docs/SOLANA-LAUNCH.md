# Solana integration: implemented versus launch blockers

## Implemented

- Browser Phantom connection/disconnection and account-change handling.
- Real read-only Solana JSON-RPC balance reads with confirmed commitment.
- Genesis hash verification to reject a mislabelled network endpoint.
- SOL plus configured SPL mint balances, summed across token accounts using bigint.
- Devnet by default; mainnet can be selected for read-only balances.
- Balance reads do not sign transactions or transfer funds. Optional ownership verification explicitly requests a single-use message signature.
- Practice GC, simulated identifiers, and history are explicitly not on-chain assets.
- Unsigned wallet-address linking rejected rather than treated as proof of ownership.
- Session/domain/network-bound Ed25519 wallet challenges, expiring after five minutes and consumed transactionally.
- Durable reward, withdrawal and feature-purchase processing behind a disabled escrow-adapter boundary; see `AUTOMATION.md` for the implemented workflow and remaining activation requirements.

Deployment variables (public browser configuration, not secret keys):

| Variable | Default | Meaning |
| --- | --- | --- |
| `VITE_SOLANA_NETWORK` | `devnet` | `devnet` or `mainnet-beta` |
| `VITE_SOLANA_RPC_URL` | Public network endpoint | HTTPS RPC; allow browser CORS; never include a private API key |
| `VITE_SOLANA_TOKEN_MINT` | unset | Real token mint on the selected network |
| `VITE_SOLANA_TOKEN_SYMBOL` | `TOKEN` | Display only; the mint identifies the asset |

There is deliberately no `ENABLE_WAGERS` switch. Configuration alone cannot make a wager safe.

## Required before token buy-ins can launch

1. **Product and compliance:** choose token mint/token program, permitted regions and age controls, fees, payout formula, ties, disconnect policy, abandoned-room refunds, dispute and settlement timeouts. Obtain jurisdiction-specific legal review for paid wagering. Do not promise token appreciation or profits.
2. **Escrow program:** implement and deploy a reviewed Solana program with genuine PDAs, fixed mint and room rules, player-bound deposits, duplicate/replay prevention, checked integer arithmetic, vault accounting, pre-start withdrawal, timeout refunds, settlement authorization and single-use payouts. Handle Token-2022 extensions explicitly or disallow them.
3. **Verified identity:** the challenge flow is implemented; validate it end-to-end with production authentication and supported wallets before launch. A key-control signature does not establish age, jurisdiction, one-human-one-account, or authorization for future financial spending.
4. **Match integrity:** paid matches cannot trust the P2P host, predictable RNG or client-submitted final states. Use an authoritative audited rules service, verifiable randomness, authenticated actions, durable sequence-checked event logs and a clearly documented result-verification trust model.
5. **Funding verification:** build escrow instructions from reviewed IDL, simulate transactions, show mint/amount/fees, sign in wallet, confirm finality and verify accounts/mint/amount/instruction server-side. A transaction signature alone is not deposit proof. Retry with idempotent reconciliation.
6. **Payout and refunds:** derive immutable allocations from the verified match result; enforce that payouts + fee equal deposits. A bot cannot contribute a fictional stake. Implement permissionless timeout recovery and clear claim/refund state.
7. **Operations:** RPC monitoring, rate limits, durable workers, transactional database writes, failure recovery, program upgrade authority/multisig policy, independent security review and end-to-end devnet tests before mainnet enablement.

## Important existing limitations

`src/lib/solana/runtime.ts` and `encoding.ts` belong to a database-backed **simulation**. Their generated signatures and address-like IDs are not transactions, keypairs or program-derived addresses. Do not retrofit actual token transfers onto that ledger.

Practice multiplayer is host-authoritative and the host leaving can end the table. It is not a settlement oracle. Current database settlement is not a substitute for atomic on-chain escrow accounting.

The game is not ready to accept real funds. No contract deployment or monetary transaction has been performed by these changes.
