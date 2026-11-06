# Room lifecycle and turn inactivity

## Existing mechanics retained

- Public practice rooms: database listing → relay seating/character picks → existing eight-second full-table countdown → host starts the shared game reducer. Manual early start and bot fill remain available.
- Authenticated rooms: database seats, house-rule acceptance and host start. Entry refunds continue through the existing expiry path, now transactional and serialized against joins/start.
- The existing `SHOT_CLOCK_MS = 90_000` and table timer are unchanged. This is the existing per-decision clock: accepted game decisions renew it as before. No five-minute active-game clock was added.

## Waiting rooms

A listed public room stores creator activity separately from its heartbeat. Genuine pointer/key interactions inside the waiting room refresh the server activity time using the creator's existing secret capability; automated polling, guest activity and directory updates do not. Authenticated rooms reuse `expiry_at` as the creator-activity deadline and require the verified creator session to refresh it.

An under-capacity, unstarted room cancels at five consecutive minutes without creator activity. Full rooms retain their existing start process. Started games are excluded. Existing directory/relay polling enforces the database deadline; a closed tab cannot keep a room alive, and cancelled rooms cannot be reopened or joined by an old link. With no requests at all, the durable status is updated on the next poll/request; expired rooms are never returned as joinable.

## Automatic turns and forfeiture

An expired shot clock selects the existing legal timeout action. If it is the current human player's turn, the reducer snapshots their holdings and grants automatic control for that turn only. The existing automatic-action scheduler continues normal rolls, card acknowledgement, purchase decline, auctions, debt resolution and turn ending through the reducer. It pauses whenever another human has a decision, preserving that person's clock.

The counter advances at turn completion, not per action or dice roll. Doubles and jail attempts remain normal Monopoly actions. A player's next turn waits for its own 90-second clock to expire; a previous timeout never arms automatic play early on future turns. A successful manual gameplay action can reclaim control, but only a completed manual turn resets the sequence. Renames and invalid actions do not reset it.

After the third completed consecutive automatic turn, the player is marked forfeited and eliminated using the existing bankruptcy-to-bank building/deed/auction rules. `inactivity.forfeitedHoldings` uses the original immutable snapshot's `total` (the game's existing asset valuation). Cash, deeds, buildings, mortgage status and jail-free-card count are retained in that snapshot for audit. Asset cleanup uses actual remaining game assets: no old assets are recreated, no other owner's deeds are seized, and no new financial fee or token transfer is invented.

Public practice rooms remain browser-host-authoritative: closing the host still ends the room under existing behavior. This feature does not introduce a background game server or make practice outcomes valid token settlements.

## Bidding

The auction amount starts at the current high bid. Minus/plus move it in steps of five, with the current bid as the lower bound and available cash as the upper bound. Submission requires at least five more than the current bid. A new bidder/auction resets the amount to the latest current bid.

## Verification

- `npm run test:lifecycle`: deterministic engine and PGlite tests for clock boundaries, complete-turn counting, doubles/jail, player return, snapshot preservation, forfeiture, auctions, room expiry/reset/fill/start and non-revival.
- `npm run check:lifecycle-ui`: development-only auction fixtures at mobile/desktop widths and virtual advancement of the actual browser shot clock. No production test endpoint or authentication bypass is installed.
- Existing game, security, lobby and production-build checks remain release gates. Authenticated browser coverage still requires a real signed-in test session.
