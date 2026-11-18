# Gameplay integrity and touch navigation

## Existing rules retained

- Standard starting cash is 1,500. One internal Monopoly currency is used regardless of entry mint. Engine events never credit permanent accounts or move tokens.
- The existing central registry contains 16 Chance and 17 Community Chest cards. Their effects, amounts, shuffled deck cycling, movement, repairs, Bank payouts and jail cards are unchanged. Equal state, action and reducer context produce equal outcomes. Authenticated matches use server-owned randomness and immutable action receipts; clients cannot submit an event result or dice.
- Virtual Bank payouts intentionally create **match-only** cash. They are not promises of new escrow assets. Real basket allocations remain limited to the verified deposited pool.
- Public practice games remain host-authoritative. They are not wager games and are not claimed to provide authenticated server authority.
- Ownership and monopoly benefits are derived directly from deeds. Completion is now recorded in match history after purchases, auctions, trades and creditor transfers; no ownership cache is introduced.
- Jail, even building/selling, hotel distress sales, mortgage interest, bankrupt deed auctions, 90-second decisions and three-automatic-turn forfeiture are retained. Original forfeiture snapshots are not rewritten.
- Insolvency means cash **plus available building-sale proceeds and unmortgaged deed mortgage value** cannot cover the pending obligation (`raisableCash`). A cash shortage alone is not insolvency. The existing liquidation actions remain available before bankruptcy.
- Bankruptcy transfers recoverable assets/cash, retains the eliminated seat and history, and removes that seat from future decisions. Recoverable Chairman cash is now shared with the surviving creditors, using the existing deterministic remainder order, instead of incorrectly entering Free Parking. Uncovered amounts are not fabricated; deeds still follow the existing Bank-auction path for this split obligation.

## Correctness changes

- Validate cash, deed uniqueness, ownership and the no-buildings transfer rule on **both** sides of a trade, again at acceptance. Only the current player may initiate a trade, matching the existing controls.
- Preserve the interrupted phase through acceptance, cancellation, mortgage choices and surrendered-deed auctions. Pre-roll trades must not silently consume the roll.
- Preserve a replacement practice seat's creditor and trade references, as well as its deeds and queued debts.
- Keep queued collect-each obligations running through creditor mortgage decisions and eliminations; reject repeat bankruptcy and post-game seat changes.
- Game-over display separates cash from property value instead of labelling total net worth as property value, and displays total holdings for surviving seats.
- Existing match action receipts, atomic money journal, settlement intents, verified basket receipts and immutable entitlements continue to provide duplicate protection. No conversion, fee, allocation or withdrawal rule is changed.

## Cutoff policy flagged, not changed

Timed play currently ends immediately at its deadline and ranks by the existing `assetValue` of posted cash/deeds/buildings. Pending obligations are not deducted as hypothetical transactions. Turn-limited play retains its existing end-of-turn cutoff and tie order. Waiting for pending debt/auctions to finish, netting unpaid obligations, or assigning auction proceeds to multiple creditors would change rules and requires a separate decision. This change does not claim those alternate policies are implemented.

## Touch experience

- Phones/tablets can enlarge the board, drag using native two-axis scrolling and return to fit view. Enlarging centers on the selected space or current token.
- A labelled space picker provides an alternative to small board tiles. Explicit inspection brings the existing details panel into view; automatic game updates do not force page scrolling.
- Dragged/cancelled touches cannot trigger trailing deed selection. Gestures never roll dice, spend money, accept trades or settle matches. Browser pinch zoom is not disabled.
- Main controls have at least 44-pixel touch height/width on compact layouts. Form text is 16 pixels to avoid mobile input zoom. History shows the newest events and wraps long text.
- Keyboard controls and reduced-motion inspection remain available. No new jail behavior, swipe-to-confirm, real-money operation or financial launch gate is introduced.

## Per-match property deeds

- The enhanced property document opens only after an explicit board tap/click, space-picker choice or holdings-card selection. Automatic landing selection continues to show the previous normal turn/purchase/deed presentation.
- Every **new match** starts each property's rent total and receipt count at zero. Nothing is carried between matches or stored as lifetime account earnings. A deed's total stays with that land across ownership changes within the match, with actual payer/payee names recorded at payment time.
- Only real engine rent cash movements count: immediate rent, later debt payment, or the actual cash recovered in rent bankruptcy. Unpaid bills, deed transfers, purchase prices, auction bids, mortgages, card transfers and notional asset valuations do not become rent income.
- New pending rent obligations carry their property ID. Clients cannot submit receipt amounts, origins or totals. Authenticated action/state/receipt transactions remain the authority; the inspector cannot settle finances.
- Recent ownership, building, mortgage and rent activity is retained per property (latest 24 entries). Aggregate match rent and receipt counts are never truncated with the recent list. Historical authenticated action events remain append-only.
- Older saved matches without this data explicitly show incomplete tracking; no totals are reconstructed from the bounded text log. Saving/reloading preserves new per-match history.
- Swipe the document's color band, use previous/next buttons, or focus the band and use arrow keys to browse. Vertical scrolling and pinch zoom remain available. Swiping never builds or transacts.
- A Build tab appears only when `legalActions` permits building on that specific property for the acting player. Its explicit button uses the existing server/reducer build action, cash, monopoly, mortgage, even-build and supply checks. It adds no building shortcut or new rule.

## Newly requested option: trade jail-free cards

Trades may include zero to two held Get Out of Jail Free cards from either side. Counts are checked at proposal **and** acceptance; both sides are extracted before either receives cards. Exact Chance/Chest origins move with the cards, and using one later returns it to its original deck once. Declines, cancellations and rejected/stale offers do not move cards. Missing legacy provenance cannot be traded by guessing its origin. Practice bots value held cards using the existing jail fine when evaluating trades. Jail exit mechanics themselves are unchanged.
