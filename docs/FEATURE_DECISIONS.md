# Feature decisions — 2026-11-29

Approved: Trade shortcut on both own and opponents' deeds; publicly watchable
tables; smarter trade-initiating bots; AFK strike badges; post-match recap;
rematch and rivalry records; Speed-Blitz preset; ending mixed games when only
bots remain; Security Activity; auction increment shortcuts; timer-render and
unused lobby wiring cleanup.

Keep the existing decision clock. Do not add a shorter auction timer or Max
Affordable. No Build Max, Auto-End Empty Turn, advance rebalancing, trade
fairness meter, color-set hints/presets, heat maps, or seasonal rule rotations.
Existing server-side financial trade restrictions remain enforced.

Dialogue is deferred to separate work. Actual actions determine the words for
human/bot seats; no personality picker or typing required. Explore playful
crypto-flavored phrases later, e.g. "Still holding", "That rent hit like gas
fees", "Diamond hands, empty pockets", "Liquidity secured", "Not your keys,
not your deeds". These are brainstorming notes, not implemented dialogue.

User explicitly authorized ownership of necessary Neon-reserved files for this
feature pass, including rave/api.ts and migrations. Document integration changes
for Neon; preserve existing economy and settlement work.

## Implementation status

Implemented and verified locally:

- Per-deed Trade shortcuts on your own and opponents' deeds, with the deed
  preselected as "you want" when opened from an opponent's holdings.
- Public spectator routes for account rooms (`/watch/$code`) and practice rooms
  (`/demo/$code?watch=1`), with wallets, RNG and undealt decks stripped.
- Bot-initiated fair trades with a per-bot cooldown.
- AFK/auto-turn strike badges plus a live match clock.
- Auction `+10/+50/+100` shortcuts; the existing decision clock is unchanged.
- Speed-Blitz host preset (15 minutes, 2 deeds each, forced auctions), editable
  by the host and normalized by both the parser and the engine.
- Post-match "Turning Point" recap and mixed-table auto-end when only bots
  remain (highest net worth wins; seat order breaks ties).
- Practice "Run It Back" rematch that keeps `revision`/`seq` monotonic, so a
  delayed move from the previous game cannot apply to the new one.
- Rivalry records derived from settled match history (`buildRivalries`), shown
  on the profile and wallet. No new table or migration: history remains the
  single source of truth.
- Account rematch (`createRematchRoom`): a seated player opens a fresh room with
  the same tier, seat limit, ruleset, house rules, mode and bot seats. Other
  humans join with the new code and accept the copied rules themselves; nobody
  is seated or charged without consent. Wager rooms must create a new wager
  room from the Lobby so fresh USD entries and escrow guards still apply.
- Security Activity feed on `/wallet`.
- Shared `RivalriesPanel` used by both profile and wallet.

Remaining or intentionally deferred:

- Dialogue and personality lines (separate work).
- Shared table/lobby primitive extraction beyond the panels where duplication
  is already real; avoid destabilizing table chrome for its own sake.

## Neon integration notes

### Free Parking takeover — 2026-12-01

The Economy page integrates the standalone Free Parking Jackpot overview and
verified SPL settlement pipeline (`free-parking-settlement.server.ts`):
round pot, countdown, last buyer, ticket price, account ticket count, recorded
dividends, recent buys, and finalized on-chain receipts. Amounts are explicitly
mint base units; arbitrary configured mints are not mislabelled as USDC.

All write actions (`purchaseFreeParkingTickets`, `claimMyFreeParkingDividends`,
`settleFreeParkingRound`) now execute off-DB SPL transfers (embedded wallet ->
vault for ticket buys; vault -> player for dividends and jackpot settlement),
verify finalized on-chain movement via Helius RPC (`verifyFinalizedSplMovement`)
before mutating PostgreSQL accounting, and fail closed whenever vault or
embedded signer credentials are not configured in the environment.
The board Free Parking rule is independent and unchanged.

- No migrations were added for this pass. Rivalries are derived from existing
  match history, and rematches create ordinary `rooms`/`room_seats` rows.
- `src/lib/rave/api.ts` gained `createRematchRoom`; it reuses `doCreateRoom`,
  the existing entry/advance guards, and the existing house-rule acceptance
  stamp. Wager terms are detected and rejected rather than bypassed.
- Economy, settlement, payout and clearing files were not changed by the
  rematch/rivalry work.
