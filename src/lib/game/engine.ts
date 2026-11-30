import { COLOR_HEX, groupIds, isOwnable, mortgageValue, RAILROADS, SPACES, unmortgageCost, UTILITIES } from "./board.ts";
import { bankruptcyEndingReached, bankruptcyTarget, forfeitQuote } from "./end-game.ts";
import { CARD_BY_ID, deckIds } from "./cards.ts";
import { nextDie, shuffleInPlace } from "./rng.ts";
import { newPropertyHistory, recordPropertyChanges, recordRentReceipt } from "./property-history.ts";
import { activity, insights, REACTIONS, recordMatchMilestones } from "./match-insights.ts";
import {
  activePlayers,
  assetValue,
  buildingRepairBill,
  buildingsOnGroup,
  calcRent,
  canBuildOn,
  canMortgage,
  canSellBuilding,
  canUnmortgage,
  currentPlayer,
  hasMonopoly,
  nearestOf,
  ownedSpaceIds,
  playerById,
  raisableCash,
} from "./rules.ts";
import {
  GO_SALARY,
  HOTELS_IN_BANK,
  HOUSES_IN_BANK,
  JAIL_FINE,
  SHOT_CLOCK_MS,
  STARTING_CASH,
  type Action,
  type ColorGroup,
  type GameState,
  type MortgageChoice,
  type Player,
  type ReduceCtx,
  type ReduceResult,
  type TradeState,
} from "./types.ts";

function clone<T>(v: T): T {
  return structuredClone(v);
}

function fail(state: GameState, error: string): ReduceResult {
  return { state, ok: false, error };
}

function log(g: GameState, now: number, text: string) {
  g.seq += 1;
  g.log.unshift({ id: g.seq, at: now, text });
  if (g.log.length > 100) g.log.length = 100;
}

function payInto(g: GameState, amount: number) {
  if (g.houseRules.freeParkingJackpot) g.pot += amount;
}

function maybeTimeout(g: GameState, now: number): boolean {
  if (g.mode !== "timed" || !g.timedEndsAt || now < g.timedEndsAt || g.phase === "game_over") {
    return false;
  }
  finishTimed(g, now);
  return true;
}

function finishTimed(g: GameState, now: number) {
  const alive = activePlayers(g);
  alive.sort((a, b) => assetValue(g, b) - assetValue(g, a));
  g.winnerId = alive[0]?.id ?? null;
  g.phase = "game_over";
  g.extraRoll = false;
  log(g, now, `Clock hits zero. ${alive[0]?.name ?? "Nobody"} wins on net worth.`);
}

function finishNormal(g: GameState, now: number) {
  const alive = activePlayers(g);
  if (alive.length !== 1 && !bankruptcyEndingReached(g)) return;
  alive.sort((a, b) => assetValue(g, b) - assetValue(g, a));
  g.winnerId = alive[0]!.id;
  g.phase = "game_over";
  g.extraRoll = false;
  log(g, now, alive.length === 1 ? `${alive[0]!.name} is the last tycoon standing.`
    : `${bankruptcyTarget(g)} bankruptcies / forfeits reached. ${alive[0]!.name} wins on net worth (seat order breaks ties).`);
}

export function emptyLobby(opts: {
  hostId: string;
  roomCode: string;
  now: number;
  rng?: number;
}): GameState {
  return {
    version: 1,
    phase: "lobby",
    players: [],
    currentPlayerIndex: 0,
    lots: SPACES.map((s) => (isOwnable(s) ? { ownerId: null, houses: 0, mortgaged: false } : null)),
    doublesCount: 0,
    extraRoll: false,
    lastDice: null,
    lastDiceTotal: 0,
    pendingDebt: null,
    pendingCard: null,
    landedSpaceId: null,
    auction: null,
    trade: null,
    chanceDeck: [],
    chestDeck: [],
    housesBank: HOUSES_IN_BANK,
    hotelsBank: HOTELS_IN_BANK,
    pot: 0,
    log: [],
    rng: opts.rng ?? 1,
    seq: 0,
    mode: "normal",
    timedEndsAt: null,
    startedAt: opts.now,
    winnerId: null,
    houseRules: { freeParkingJackpot: true, auctions: true },
    hostId: opts.hostId,
    roomCode: opts.roomCode,
    lastUpdated: opts.now,
    rentFlags: {},
    lastPath: null,
    forceMoveAfterDebt: false,
    debtQueue: [],
    auctionQueue: [],
    eliminationPlayerId: null,
    mortgageQueue: [],
    turnDeadline: null,
  };
}

function startGame(g: GameState, action: Extract<Action, { type: "start" }>, now: number) {
  if (action.players.length < 2 || action.players.length > 5) {
    throw new Error("Need 2–5 players");
  }
  const tokens = new Set<string>();
  for (const p of action.players) {
    if (tokens.has(p.token)) throw new Error("Duplicate token");
    tokens.add(p.token);
  }
  g.players = action.players.map((p) => ({
    id: p.id,
    name: p.name.slice(0, 18) || "Player",
    ...(p.username ? { username: p.username } : {}),
    token: p.token,
    cash: p.startingCash ?? action.houseRules?.initialCash ?? STARTING_CASH,
    position: 0,
    inJail: false,
    jailTurns: 0,
    jailFreeCards: 0,
    jailFreeFrom: [],
    bankrupt: false,
    isBot: p.isBot,
    wallet: p.wallet,
    skill: p.isBot ? p.skill : undefined,
  }));
  g.currentPlayerIndex = 0;
  g.phase = "awaiting_roll";
  g.doublesCount = 0;
  g.extraRoll = false;
  g.lastDice = null;
  g.lastDiceTotal = 0;
  g.pendingDebt = null;
  g.pendingCard = null;
  g.landedSpaceId = null;
  g.auction = null;
  g.trade = null;
  g.houseRules = {
    freeParkingJackpot: action.houseRules?.freeParkingJackpot ?? true,
    auctions: action.houseRules?.auctions ?? true,
    ...action.houseRules,
  };
  g.houseRules.bankruptcyLimit = bankruptcyTarget(g);
  if (g.houseRules.speedBlitz) {
    g.houseRules.dealtAtStart = 2;
    g.houseRules.auctions = true;
    g.houseRules.forcedAuctions = true;
  }
  g.housesBank = g.houseRules.totalHouses ?? HOUSES_IN_BANK;
  g.hotelsBank = g.houseRules.totalHotels ?? HOTELS_IN_BANK;
  const parked = g.houseRules.freeParking;
  g.pot = parked === 250 || parked === 500 ? parked : 0;
  g.winnerId = null;
  g.mode = g.houseRules.speedBlitz ? "timed" : action.mode;
  g.timedEndsAt = g.mode === "timed" ? now + (g.houseRules.speedBlitz ? 15 : Math.max(1, action.timedMinutes ?? 30)) * 60_000 : null;
  g.startedAt = now;
  g.hostId = action.hostId;
  g.roomCode = action.roomCode;
  g.lots = SPACES.map((s) => (isOwnable(s) ? { ownerId: null, houses: 0, mortgaged: false } : null));
  g.propertyHistory = newPropertyHistory(now);
  insights(g, now, true);
  g.rng = action.seed ?? g.rng ?? 1;
  dealOpening(g);
  const chance = deckIds("chance");
  g.rng = shuffleInPlace(chance, g.rng);
  g.chanceDeck = chance;
  const chest = deckIds("chest");
  g.rng = shuffleInPlace(chest, g.rng);
  g.chestDeck = chest;
  if (g.houseRules.bidToStart) orderByBid(g);
  g.rentFlags = {};
  g.lastPath = null;
  g.forceMoveAfterDebt = false;
  g.debtQueue = [];
  g.auctionQueue = [];
  g.eliminationPlayerId = null;
  g.mortgageQueue = [];
  g.turnDeadline = null;
  log(g, now, `Table is live. ${g.players[0]!.name} rolls first.`);
}

function orderByBid(g: GameState) {
  const rolls = g.players.map((p) => {
    const a = nextDie(g.rng);
    g.rng = a.rng;
    const b = nextDie(g.rng);
    g.rng = b.rng;
    log(g, g.startedAt, `${p.name} bids ${a.value}+${b.value} to start.`);
    return { p, n: a.value + b.value };
  });
  rolls.sort((x, y) => y.n - x.n);
  g.players = rolls.map((r) => r.p);
  g.currentPlayerIndex = 0;
  log(g, g.startedAt, `${g.players[0]!.name} won the bid and rolls first.`);
}

function dealOpening(g: GameState) {
  const deal = g.houseRules.dealtAtStart ?? 0;
  if (!deal) return;
  const ids = SPACES.filter((s) => isOwnable(s)).map((s) => s.id);
  g.rng = shuffleInPlace(ids, g.rng || 1);
  const per = deal === "all" ? Math.ceil(ids.length / g.players.length) : deal;
  let n = 0;
  for (const id of ids) {
    if (n >= per * g.players.length) break;
    const player = g.players[n % g.players.length]!;
    const lot = g.lots[id];
    if (lot) lot.ownerId = player.id;
    n += 1;
  }
  log(g, g.startedAt, `Dealt ${deal === "all" ? "the board" : deal + " deeds each"} before the first roll.`);
}

function salaryPay(g: GameState, exactLand: boolean): number {
  const base = g.houseRules.salary ?? GO_SALARY;
  return exactLand && g.houseRules.doubleGo ? base * 2 : base;
}

function bailAmount(g: GameState): number {
  return g.houseRules.bail ?? JAIL_FINE;
}

function jailCap(g: GameState): number {
  return g.houseRules.maxJailTurns ?? 3;
}

function taxDue(g: GameState, spaceId: number, payer: Player): number {
  const space = SPACES[spaceId];
  if (!space) return 0;
  if (spaceId === 4) {
    const flat = g.houseRules.incomeTaxAmount ?? space.tax ?? 0;
    if (flat > 0) return flat;
    const rate = g.houseRules.incomeTaxRate ?? 0;
    return Math.floor((payer.cash * rate) / 100);
  }
  if (spaceId === 38) return g.houseRules.luxuryTax ?? space.tax ?? 0;
  return space.tax ?? 0;
}

function aliveIndex(g: GameState, from: number): number {
  const n = g.players.length;
  for (let step = 1; step <= n; step++) {
    const idx = (from + step) % n;
    if (!g.players[idx]!.bankrupt) return idx;
  }
  return from;
}

function passTurn(g: GameState, now: number) {
  const finished = currentPlayer(g);
  if (!finished.isBot && !finished.bankrupt) {
    if (g.automaticTurn?.playerId === finished.id && g.automaticTurn.turn === (g.turnsPlayed ?? 0)) {
      const inactivity = finished.inactivity!;
      inactivity.consecutiveAutoTurns += 1;
      g.automaticTurn = null;
      log(g, now, `${finished.name}: automatic turn ${inactivity.consecutiveAutoTurns}/3 completed.`);
      if (inactivity.consecutiveAutoTurns >= 3) {
        finished.forfeited = true;
        inactivity.forfeitedAt = now;
        inactivity.forfeitedHoldings = inactivity.holdings.total;
        log(g, now, `${finished.name} forfeits after 3 automatic turns. Original holdings: ${inactivity.holdings.total}.`);
        // Reuse the existing bank-elimination, building return and auction rules.
        // Do not restore old assets or fabricate money to match the valuation.
        bankruptPlayer(g, finished, now);
        return;
      }
    } else {
      // Only a completed manual turn resets the sequence (not renames, clicks,
      // rejected moves, or another player's auction decision).
      delete finished.inactivity;
    }
  }
  g.automaticTurn = null;
  g.turnsPlayed = (g.turnsPlayed ?? 0) + 1;
  const limit = g.houseRules.turnLimit ?? 0;
  if (limit > 0 && g.turnsPlayed >= limit * g.players.length) {
    const alive = activePlayers(g);
    alive.sort((a, b) => assetValue(g, b) - assetValue(g, a));
    g.winnerId = alive[0]?.id ?? null;
    g.phase = "game_over";
    g.extraRoll = false;
    log(g, now, `Turn limit reached. ${alive[0]?.name ?? "Nobody"} wins on net worth.`);
    return;
  }
  g.currentPlayerIndex = aliveIndex(g, g.currentPlayerIndex);
  g.doublesCount = 0;
  g.extraRoll = false;
  g.rentFlags = {};
  g.forceMoveAfterDebt = false;
  const p = currentPlayer(g);
  g.phase = p.inJail ? "jail_turn" : "awaiting_roll";
  log(g, now, `${p.name}'s turn.`);
}

function rollPair(g: GameState, ctx: ReduceCtx): [number, number] {
  if (ctx.diceOverride) return [ctx.diceOverride[0], ctx.diceOverride[1]];
  const a = nextDie(g.rng);
  g.rng = a.rng;
  const b = nextDie(g.rng);
  g.rng = b.rng;
  return [a.value, b.value];
}

function pathFrom(from: number, steps: number): number[] {
  const path: number[] = [];
  for (let i = 1; i <= steps; i++) path.push((from + i) % 40);
  return path;
}

function moveSteps(g: GameState, p: Player, steps: number, now: number) {
  const from = p.position;
  const path = pathFrom(from, steps);
  for (const id of path) {
    p.position = id;
    if (id === 0) {
      const pay = salaryPay(g, id === path[path.length - 1]);
      p.cash += pay;
      log(g, now, `${p.name} ${id === path[path.length - 1] ? "landed on" : "passed"} GO and collected ${pay}.`);
    }
  }
  g.lastPath = [from, ...path];
  g.landedSpaceId = p.position;
}

function advanceTo(g: GameState, p: Player, dest: number, collectGo: boolean, now: number) {
  const from = p.position;
  if (from === dest) {
    g.lastPath = [from];
    g.landedSpaceId = dest;
    return;
  }
  const path: number[] = [];
  let i = from;
  do {
    i = (i + 1) % 40;
    path.push(i);
    if (i === 0 && collectGo) {
      const pay = salaryPay(g, i === dest);
      p.cash += pay;
      log(g, now, `${p.name} ${i === dest ? "landed on" : "passed"} GO and collected ${pay}.`);
    }
  } while (i !== dest);
  p.position = dest;
  g.lastPath = [from, ...path];
  g.landedSpaceId = dest;
}

function sendToJail(g: GameState, p: Player, now: number) {
  p.position = 10;
  p.inJail = true;
  p.jailTurns = 0;
  g.doublesCount = 0;
  g.extraRoll = false;
  g.lastPath = [g.landedSpaceId ?? p.position, 10];
  g.landedSpaceId = 10;
  log(g, now, `${p.name} is sent to Jail.`);
}

function beginDebt(g: GameState, p: Player, amount: number, creditorId: PendingCreditor, reason: string, spaceId?: number) {
  g.pendingDebt = { playerId: p.id, amount, creditorId, reason, ...(spaceId == null ? {} : { spaceId }) };
  g.phase = "awaiting_debt";
}

type PendingCreditor = NonNullable<GameState["pendingDebt"]>["creditorId"];

function tryCharge(
  g: GameState,
  p: Player,
  amount: number,
  now: number,
  creditorId: PendingCreditor,
  reason: string,
  spaceId?: number,
): boolean {
  if (amount <= 0) return true;
  if (p.cash >= amount) {
    p.cash -= amount;
    settleCredit(g, p, amount, creditorId, now);
    recordRentReceipt(g, spaceId, p.id, creditorId, amount, now);
    return true;
  }
  beginDebt(g, p, amount, creditorId, reason, spaceId);
  log(g, now, `${p.name} owes ${amount} (${reason}) and must raise funds.`);
  return false;
}

function settleCredit(g: GameState, from: Player, amount: number, creditorId: PendingCreditor, now: number) {
  if (creditorId === "bank") {
    payInto(g, amount);
    return;
  }
  if (creditorId === "pot") {
    g.pot += amount;
    return;
  }
  if (creditorId === "split") {
    const others = activePlayers(g).filter((x) => x.id !== from.id);
    if (others.length === 0) return;
    const share = Math.floor(amount / others.length);
    let rem = amount - share * others.length;
    for (const o of others) {
      const extra = rem > 0 ? 1 : 0;
      if (rem > 0) rem -= 1;
      o.cash += share + extra;
    }
    return;
  }
  const to = playerById(g, creditorId);
  if (to && !to.bankrupt) to.cash += amount;
  else payInto(g, amount);
}

function resumeDebtQueue(g: GameState, now: number): boolean {
  const q = g.debtQueue ?? [];
  while (q.length > 0) {
    const next = q[0]!;
    const debtor = playerById(g, next.playerId);
    if (!debtor || debtor.bankrupt) {
      q.shift();
      continue;
    }
    if (debtor.cash >= next.amount) {
      q.shift();
      debtor.cash -= next.amount;
      settleCredit(g, debtor, next.amount, next.creditorId, now);
      recordRentReceipt(g, next.spaceId, debtor.id, next.creditorId, next.amount, now);
      log(g, now, `${debtor.name} pays ${next.amount} (${next.reason}).`);
      continue;
    }
    q.shift();
    g.debtQueue = q;
    beginDebt(g, debtor, next.amount, next.creditorId, next.reason, next.spaceId);
    log(g, now, `${debtor.name} owes ${next.amount} (${next.reason}) and must raise funds.`);
    return true;
  }
  g.debtQueue = [];
  return false;
}

function afterLandingPhase(g: GameState) {
  g.rentFlags = {};
  if (g.extraRoll) g.phase = "awaiting_roll";
  else g.phase = "post_move";
}

function resolveLanding(g: GameState, p: Player, now: number) {
  const space = SPACES[p.position]!;
  g.landedSpaceId = p.position;
  log(g, now, `${p.name} lands on ${space.name}.`);

  if (space.kind === "go_to_jail") {
    sendToJail(g, p, now);
    g.phase = "post_move";
    g.extraRoll = false;
    return;
  }
  if (space.kind === "tax") {
    const amt = taxDue(g, p.position, p);
    const paid = tryCharge(g, p, amt, now, "bank", space.name);
    if (paid) {
      log(g, now, `${p.name} pays ${amt} tax.`);
      afterLandingPhase(g);
    }
    return;
  }
  if (space.kind === "free_parking") {
    const gift = g.houseRules.freeParking;
    if (gift === 250 || gift === 500) {
      p.cash += gift;
      log(g, now, `${p.name} collects $${gift} for Free Parking.`);
    } else if (g.houseRules.freeParkingJackpot && g.pot > 0) {
      p.cash += g.pot;
      log(g, now, `${p.name} scoops the Free Parking pot (${g.pot}).`);
      g.pot = 0;
    }
    afterLandingPhase(g);
    return;
  }
  if (space.kind === "chance" || space.kind === "chest") {
    drawCard(g, p, space.kind === "chance" ? "chance" : "chest", now);
    return;
  }
  if (space.kind === "go" || space.kind === "jail") {
    afterLandingPhase(g);
    return;
  }
  if (isOwnable(space)) {
    const lot = g.lots[space.id]!;
    if (!lot.ownerId) {
      g.rentFlags = {};
      g.phase = "awaiting_buy";
      return;
    }
    if (lot.ownerId === p.id || lot.mortgaged) {
      g.rentFlags = {};
      afterLandingPhase(g);
      return;
    }
    const rent = calcRent(g, space.id, g.lastDiceTotal);
    g.rentFlags = {};
    if (rent <= 0) {
      afterLandingPhase(g);
      return;
    }
    const owner = playerById(g, lot.ownerId);
    const paid = tryCharge(g, p, rent, now, lot.ownerId, `rent on ${space.name}`, space.id);
    if (paid) {
      log(g, now, `${p.name} pays ${rent} rent to ${owner?.name ?? "owner"}.`);
      afterLandingPhase(g);
    }
    return;
  }
  afterLandingPhase(g);
}

function drawCard(g: GameState, _p: Player, deck: "chance" | "chest", now: number) {
  const pile = deck === "chance" ? g.chanceDeck : g.chestDeck;
  if (pile.length === 0) {
    const held = heldGoojfIds(g);
    const ids = deckIds(deck).filter((id) => !held.has(id));
    g.rng = shuffleInPlace(ids, g.rng);
    if (deck === "chance") g.chanceDeck = ids;
    else g.chestDeck = ids;
  }
  const live = deck === "chance" ? g.chanceDeck : g.chestDeck;
  const cardId = live.shift();
  if (!cardId) {
    afterLandingPhase(g);
    return;
  }
  const def = CARD_BY_ID[cardId];
  if (!def) {
    afterLandingPhase(g);
    return;
  }
  if (def.effect.kind !== "jail_free") live.push(cardId);
  g.pendingCard = { deck, cardId };
  g.phase = "card_drawn";
  log(g, now, `${def.title}`);
}

function applyCard(g: GameState, p: Player, now: number) {
  const pending = g.pendingCard;
  g.pendingCard = null;
  if (!pending) {
    afterLandingPhase(g);
    return;
  }
  const def = CARD_BY_ID[pending.cardId];
  if (!def) {
    afterLandingPhase(g);
    return;
  }
  const effect = def.effect;
  switch (effect.kind) {
    case "advance":
      advanceTo(g, p, effect.dest, effect.collectGo, now);
      resolveLanding(g, p, now);
      return;
    case "reading_rr":
      advanceTo(g, p, 5, true, now);
      resolveLanding(g, p, now);
      return;
    case "nearest_railroad": {
      const dest = nearestOf(p.position, RAILROADS);
      g.rentFlags = { doubleRailroad: true };
      advanceTo(g, p, dest, true, now);
      resolveLanding(g, p, now);
      return;
    }
    case "nearest_utility": {
      const dest = nearestOf(p.position, UTILITIES);
      g.rentFlags = { utilityTen: true };
      const rolled = nextDie(g.rng);
      g.rng = rolled.rng;
      const d2 = nextDie(g.rng);
      g.rng = d2.rng;
      g.lastDice = [rolled.value, d2.value];
      g.lastDiceTotal = rolled.value + d2.value;
      advanceTo(g, p, dest, true, now);
      resolveLanding(g, p, now);
      return;
    }
    case "money": {
      if (effect.amount >= 0) {
        p.cash += effect.amount;
        log(g, now, `${p.name} collects ${effect.amount}.`);
        afterLandingPhase(g);
      } else {
        const amt = -effect.amount;
        const paid = tryCharge(g, p, amt, now, "bank", def.title);
        if (paid) {
          log(g, now, `${p.name} pays ${amt}.`);
          afterLandingPhase(g);
        }
      }
      return;
    }
    case "jail_free":
      addJailFree(p, pending.deck);
      log(g, now, `${p.name} keeps a Get Out of Jail Free card.`);
      afterLandingPhase(g);
      return;
    case "back": {
      const dest = (p.position - effect.steps + 40) % 40;
      g.lastPath = [p.position, dest];
      p.position = dest;
      g.landedSpaceId = dest;
      resolveLanding(g, p, now);
      return;
    }
    case "jail":
      sendToJail(g, p, now);
      g.phase = "post_move";
      g.extraRoll = false;
      return;
    case "repairs": {
      const bill = buildingRepairBill(g, p.id, effect.house, effect.hotel);
      const paid = tryCharge(g, p, bill, now, "bank", "repairs");
      if (paid) {
        log(g, now, `${p.name} pays ${bill} in repairs.`);
        afterLandingPhase(g);
      }
      return;
    }
    case "chairman": {
      const others = activePlayers(g).filter((x) => x.id !== p.id);
      const total = 50 * others.length;
      const paid = tryCharge(g, p, total, now, "split", "Chairman of the Board");
      if (paid) {
        log(g, now, `${p.name} pays each player $50.`);
        afterLandingPhase(g);
      }
      return;
    }
    case "birthday":
    case "collect_each": {
      const amt = effect.amount;
      const others = activePlayers(g).filter((x) => x.id !== p.id);
      const queue = [];
      for (const o of others) {
        if (o.cash >= amt) {
          o.cash -= amt;
          p.cash += amt;
        } else {
          queue.push({ playerId: o.id, amount: amt, creditorId: p.id, reason: def.title });
        }
      }
      log(g, now, `${p.name} calls in ${amt} from each player.`);
      g.debtQueue = queue;
      if (resumeDebtQueue(g, now)) return;
      afterLandingPhase(g);
      return;
    }
    default:
      afterLandingPhase(g);
  }
}

function startAuction(g: GameState, spaceId: number, declinerId: string, now: number) {
  const remaining = activePlayers(g).map((p) => p.id);
  if (remaining.length === 0) {
    afterLandingPhase(g);
    return;
  }
  const startIdx = remaining.indexOf(declinerId);
  const ordered =
    startIdx >= 0 ? [...remaining.slice(startIdx + 1), ...remaining.slice(0, startIdx + 1)] : remaining;
  g.auction = {
    spaceId,
    highBid: 0,
    highBidderId: null,
    awaitingId: ordered[0]!,
    remaining: ordered,
  };
  g.phase = "auction";
  log(g, now, `Auction: ${SPACES[spaceId]!.name}.`);
}

function closeAuction(g: GameState, now: number) {
  const a = g.auction;
  g.auction = null;
  if (!a) {
    afterLandingPhase(g);
    return;
  }
  const space = SPACES[a.spaceId]!;
  if (a.highBidderId && a.highBid > 0) {
    const winner = playerById(g, a.highBidderId);
    const lot = g.lots[a.spaceId];
    if (winner && lot && winner.cash >= a.highBid) {
      winner.cash -= a.highBid;
      lot.ownerId = winner.id;
      log(g, now, `${winner.name} wins ${space.name} for ${a.highBid}.`);
    } else if (winner && lot) {
      beginDebt(g, winner, a.highBid, "bank", `auction ${space.name}`);
      lot.ownerId = winner.id;
      return;
    }
  } else {
    log(g, now, `${space.name} is unsold.`);
  }
  if (g.eliminationPlayerId || (g.auctionQueue?.length ?? 0) > 0 || g.managementReturnPhase) {
    finishElimination(g, now);
    return;
  }
  afterLandingPhase(g);
}

function applyBuild(g: GameState, p: Player, spaceId: number, now: number): string | null {
  const check = canBuildOn(g, p.id, spaceId);
  if (!check.ok) return check.reason;
  const space = SPACES[spaceId]!;
  const lot = g.lots[spaceId]!;
  const cost = space.houseCost ?? 0;
  p.cash -= cost;
  if (lot.houses === 4) {
    g.housesBank += 4;
    g.hotelsBank -= 1;
    lot.houses = 5;
    log(g, now, `${p.name} builds a hotel on ${space.name}.`);
  } else {
    g.housesBank -= 1;
    lot.houses += 1;
    log(g, now, `${p.name} builds a house on ${space.name} (${lot.houses}).`);
  }
  return null;
}

function distressSellGroup(g: GameState, p: Player, color: ColorGroup, now: number) {
  let cash = 0;
  for (const id of groupIds(color)) {
    const lot = g.lots[id];
    const space = SPACES[id]!;
    if (!lot || lot.ownerId !== p.id || lot.houses <= 0) continue;
    const half = Math.floor((space.houseCost ?? 0) / 2);
    if (lot.houses === 5) {
      g.hotelsBank += 1;
      cash += half * 5;
    } else {
      g.housesBank += lot.houses;
      cash += half * lot.houses;
    }
    lot.houses = 0;
  }
  p.cash += cash;
  log(g, now, `${p.name} sells the ${color} buildings back to the bank for ${cash}.`);
}

function applySell(g: GameState, p: Player, spaceId: number, now: number): string | null {
  const check = canSellBuilding(g, p.id, spaceId);
  if (!check.ok) return check.reason;
  const space = SPACES[spaceId]!;
  const lot = g.lots[spaceId]!;
  if (lot.houses === 5 && g.housesBank < 4 && space.color) {
    distressSellGroup(g, p, space.color, now);
    return null;
  }
  const refund = Math.floor((space.houseCost ?? 0) / 2);
  if (lot.houses === 5) {
    g.hotelsBank += 1;
    g.housesBank -= 4;
    lot.houses = 4;
    p.cash += refund;
    log(g, now, `${p.name} sells the hotel on ${space.name}.`);
  } else {
    lot.houses -= 1;
    g.housesBank += 1;
    p.cash += refund;
    log(g, now, `${p.name} sells a house on ${space.name}.`);
  }
  return null;
}

function stripBuildingsToBank(g: GameState, playerId: string, now: number, refund: boolean) {
  for (let i = 0; i < SPACES.length; i++) {
    const lot = g.lots[i];
    const space = SPACES[i]!;
    if (!lot || lot.ownerId !== playerId || lot.houses <= 0) continue;
    const p = playerById(g, playerId);
    if (lot.houses === 5) {
      g.hotelsBank += 1;
      if (refund && p) p.cash += Math.floor((space.houseCost ?? 0) / 2) * 5;
    } else {
      g.housesBank += lot.houses;
      if (refund && p) p.cash += Math.floor((space.houseCost ?? 0) / 2) * lot.houses;
    }
    lot.houses = 0;
  }
  log(g, now, `Buildings on ${playerById(g, playerId)?.name ?? "player"}'s lots return to the bank.`);
}

function returnJailCard(g: GameState, deck: "chance" | "chest") {
  const id = GOOJF_ID[deck];
  const pile = deck === "chance" ? g.chanceDeck : g.chestDeck;
  if (!pile.includes(id)) pile.push(id);
}

const GOOJF_ID: Record<"chance" | "chest", string> = {
  chance: "ch-goojf",
  chest: "cc-goojf",
};

function jailFreeOriginOf(p: Player): Array<"chance" | "chest"> {
  if (!p.jailFreeFrom) p.jailFreeFrom = [];
  return p.jailFreeFrom;
}

function syncJailFree(p: Player) {
  p.jailFreeCards = jailFreeOriginOf(p).length;
}

function addJailFree(p: Player, deck: "chance" | "chest") {
  jailFreeOriginOf(p).push(deck);
  syncJailFree(p);
}

function consumeJailFree(p: Player): "chance" | "chest" | null {
  const from = jailFreeOriginOf(p);
  if (from.length > 0) {
    const origin = from.pop()!;
    syncJailFree(p);
    return origin;
  }
  if (p.jailFreeCards > 0) {
    p.jailFreeCards -= 1;
    return "chance";
  }
  return null;
}

function heldGoojfIds(g: GameState): Set<string> {
  const held = new Set<string>();
  for (const pl of g.players) {
    const from = pl.jailFreeFrom ?? [];
    if (from.length > 0) {
      for (const d of from) held.add(GOOJF_ID[d]);
    } else if (pl.jailFreeCards > 0) {
      held.add(GOOJF_ID.chance);
      if (pl.jailFreeCards > 1) held.add(GOOJF_ID.chest);
    }
  }
  return held;
}

function chargeMortgageInterest(g: GameState, cred: Player, spaceId: number, now: number) {
  const space = SPACES[spaceId]!;
  const interest = Math.floor(mortgageValue(space) * 0.1);
  if (interest <= 0) return;
  const pay = Math.min(cred.cash, interest);
  cred.cash -= pay;
  if (pay < interest) {
    log(g, now, `${cred.name} pays ${pay} of ${interest} mortgage interest on ${space.name} (lot stays mortgaged).`);
  } else {
    log(g, now, `${cred.name} pays ${pay} mortgage interest on ${space.name}.`);
  }
}

function transferGoojf(from: Player, to: Player) {
  const src = jailFreeOriginOf(from);
  if (src.length === 0 && from.jailFreeCards > 0) {
    for (let i = 0; i < from.jailFreeCards; i++) {
      jailFreeOriginOf(to).push(i % 2 === 0 ? "chance" : "chest");
    }
  } else {
    jailFreeOriginOf(to).push(...src);
  }
  from.jailFreeFrom = [];
  from.jailFreeCards = 0;
  syncJailFree(to);
}

function takeTradeJailCards(player: Player, count: number): Array<"chance" | "chest"> {
  const origins = jailFreeOriginOf(player);
  // Positive counts were checked against exact provenance before any mutation.
  const cards = count > 0 ? origins.splice(origins.length - count, count) : [];
  if (count > 0) syncJailFree(player);
  return cards;
}

function returnAllJailFree(g: GameState, p: Player) {
  const from = jailFreeOriginOf(p);
  if (from.length === 0 && p.jailFreeCards > 0) {
    for (let i = 0; i < p.jailFreeCards; i++) {
      returnJailCard(g, i % 2 === 0 ? "chance" : "chest");
    }
  } else {
    while (from.length > 0) returnJailCard(g, from.pop()!);
  }
  p.jailFreeFrom = [];
  p.jailFreeCards = 0;
}

function mortgageInterestOf(spaceId: number): number {
  return Math.floor(mortgageValue(SPACES[spaceId]!) * 0.1);
}

function openMortgageQueue(g: GameState, items: MortgageChoice[], now: number): boolean {
  const q = items.filter((item) => {
    const lot = g.lots[item.spaceId];
    const who = playerById(g, item.playerId);
    return !!lot && lot.ownerId === item.playerId && lot.mortgaged && !!who && !who.bankrupt;
  });
  if (q.length === 0) return false;
  g.mortgageQueue = q;
  g.phase = "mortgage_decision";
  const first = q[0]!;
  const who = playerById(g, first.playerId);
  log(g, now, `${who?.name ?? "Player"} must settle the mortgage on ${SPACES[first.spaceId]!.name}.`);
  return true;
}

function startNextBankAuction(g: GameState, now: number): boolean {
  const q = g.auctionQueue ?? [];
  while (q.length > 0) {
    const id = q.shift()!;
    const lot = g.lots[id];
    if (!lot || lot.ownerId) continue;
    lot.mortgaged = false;
    lot.houses = 0;
    g.auctionQueue = q;
    const bankruptAuctions = g.houseRules.auctionBankrupt ?? g.houseRules.auctions;
    if (!bankruptAuctions || activePlayers(g).length < 2) {
      continue;
    }
    const decliner = g.eliminationPlayerId ?? currentPlayer(g).id;
    startAuction(g, id, decliner, now);
    if (g.phase === "auction") {
      log(g, now, `${SPACES[id]!.name} is up unmortgaged.`);
      return true;
    }
  }
  g.auctionQueue = [];
  return false;
}

function finishElimination(g: GameState, now: number) {
  if (g.phase === "game_over") return;
  if (resumeDebtQueue(g, now)) return;
  if (startNextBankAuction(g, now)) return;
  const dead = g.eliminationPlayerId;
  g.eliminationPlayerId = undefined;
  if (dead && currentPlayer(g).id === dead) passTurn(g, now);
  else resumeManagement(g);
}

function resumeManagement(g: GameState) {
  if (g.managementReturnPhase) {
    g.phase = g.managementReturnPhase;
    delete g.managementReturnPhase;
  } else if (currentPlayer(g).inJail) g.phase = "jail_turn";
  else afterLandingPhase(g);
}

function advanceMortgageQueue(g: GameState, now: number) {
  const q = g.mortgageQueue ?? [];
  q.shift();
  while (q.length > 0) {
    const item = q[0]!;
    const lot = g.lots[item.spaceId];
    const who = playerById(g, item.playerId);
    if (lot?.ownerId === item.playerId && lot.mortgaged && who && !who.bankrupt) {
      g.mortgageQueue = q;
      g.phase = "mortgage_decision";
      log(g, now, `${who.name} must settle the mortgage on ${SPACES[item.spaceId]!.name}.`);
      return;
    }
    q.shift();
  }
  g.mortgageQueue = [];
  if (g.eliminationPlayerId || (g.auctionQueue?.length ?? 0) > 0) finishElimination(g, now);
  else resumeManagement(g);
}

function bankruptPlayer(g: GameState, p: Player, now: number) {
  if (p.bankrupt) return;
  const debt = g.pendingDebt;
  const creditorId = debt?.creditorId ?? "bank";
  stripBuildingsToBank(g, p.id, now, true);

  const cash = p.cash;
  p.cash = 0;
  let mortgagedIds: number[] = [];
  let bankIds: number[] = [];

  if (typeof creditorId === "string" && creditorId !== "bank" && creditorId !== "pot" && creditorId !== "split") {
    const cred = playerById(g, creditorId);
    if (cred && !cred.bankrupt) {
      cred.cash += cash;
      recordRentReceipt(g, debt?.spaceId, p.id, cred.id, cash, now, true);
      transferGoojf(p, cred);
      for (const id of ownedSpaceIds(g, p.id)) {
        const lot = g.lots[id]!;
        lot.ownerId = cred.id;
        lot.houses = 0;
        if (lot.mortgaged) mortgagedIds.push(id);
      }
      log(g, now, `${p.name} goes bankrupt. Assets pass to ${cred.name}.`);
    } else {
      bankIds = absorbByBank(g, p, cash, now);
    }
  } else if (creditorId === "split") {
    // Chairman obligations belong to the surviving players, not Free Parking.
    // Recover only actual cash/building-sale proceeds; never mint the shortfall.
    settleCredit(g, p, cash, "split", now);
    log(g, now, `${p.name}'s remaining ${cash} is shared among the other players.`);
    bankIds = absorbByBank(g, p, 0, now);
  } else {
    bankIds = absorbByBank(g, p, cash, now);
  }

  p.jailFreeCards = 0;
  p.jailFreeFrom = [];
  p.bankrupt = true;
  p.inJail = false;
  g.pendingDebt = null;
  g.auction = null;
  g.trade = null;
  g.eliminationPlayerId ??= p.id;
  if (activePlayers(g).length === 1 || bankruptcyEndingReached(g)) {
    const cred = typeof creditorId === "string" ? playerById(g, creditorId) : undefined;
    if (cred) for (const id of mortgagedIds) chargeMortgageInterest(g, cred, id, now);
  }
  finishNormal(g, now);
  if (g.phase === "game_over") {
    g.debtQueue = [];
    g.auctionQueue = [];
    g.mortgageQueue = [];
    g.eliminationPlayerId = undefined;
    return;
  }
  if (mortgagedIds.length) {
    const credId = creditorId as string;
    if (openMortgageQueue(g, mortgagedIds.map((spaceId) => ({ playerId: credId, spaceId })), now)) return;
  }
  g.auctionQueue = [...(g.auctionQueue ?? []), ...bankIds];
  finishElimination(g, now);
}

function forfeitPlayer(g: GameState, p: Player, now: number) {
  const quote = forfeitQuote(g, p, now);
  p.voluntaryForfeit = quote;
  stripBuildingsToBank(g, p.id, now, false);
  returnAllJailFree(g, p);
  for (const id of ownedSpaceIds(g, p.id)) g.lots[id] = { ownerId: null, houses: 0, mortgaged: false };
  p.cash = 0;
  p.bankrupt = true;
  p.forfeited = true;
  p.inJail = false;
  for (const id of quote.recipientIds) playerById(g, id)!.cash += quote.share;
  g.forfeitureBankCash = (g.forfeitureBankCash ?? 0) + quote.bankShare;
  log(g, now, `${p.name} forfeits. ${quote.holdings.total} MM liquidated: ${quote.share} each to ${quote.recipientIds.length} remaining ${quote.recipientIds.length === 1 ? "player" : "players"} and the bank; ${quote.remainder} MM change stays with the bank. Deeds return to the bank.`);

  // Remove only this seat's obligations; unrelated decisions continue normally.
  const wasDebtor = g.pendingDebt?.playerId === p.id;
  const wasMortgageActor = g.mortgageQueue?.[0]?.playerId === p.id;
  if (wasDebtor) g.pendingDebt = null;
  if (g.pendingDebt?.creditorId === p.id) g.pendingDebt.creditorId = "bank";
  g.debtQueue = (g.debtQueue ?? []).filter(d => d.playerId !== p.id)
    .map(d => d.creditorId === p.id ? { ...d, creditorId: "bank" } : d);
  g.mortgageQueue = (g.mortgageQueue ?? []).filter(item => item.playerId !== p.id);
  if (g.automaticTurn?.playerId === p.id) g.automaticTurn = null;
  const currentLeft = currentPlayer(g).id === p.id;
  if (currentLeft) {
    g.eliminationPlayerId = p.id;
    g.pendingCard = null;
    g.forceMoveAfterDebt = false;
    delete g.managementReturnPhase;
  }
  if (g.trade && (currentLeft || g.trade.fromId === p.id || g.trade.toId === p.id)) {
    g.phase = g.trade.returnPhase ?? "post_move";
    g.trade = null;
  }
  finishNormal(g, now);
  if (g.phase === "game_over") {
    g.pendingDebt = null;
    g.pendingCard = null;
    g.auction = null;
    g.trade = null;
    g.debtQueue = [];
    g.auctionQueue = [];
    g.mortgageQueue = [];
    g.eliminationPlayerId = null;
    return;
  }
  if (g.auction) {
    if (g.auction.highBidderId === p.id) {
      // No second-highest bid is stored: reopen rather than inventing a bid.
      startAuction(g, g.auction.spaceId, p.id, now);
    } else {
      const idx = g.auction.remaining.indexOf(p.id);
      const nextId = idx >= 0 ? g.auction.remaining[(idx + 1) % g.auction.remaining.length] : undefined;
      g.auction.remaining = g.auction.remaining.filter(id => id !== p.id);
      if (g.auction.remaining.length === 0 || (g.auction.remaining.length === 1 && g.auction.highBidderId === g.auction.remaining[0])) {
        closeAuction(g, now);
      } else if (g.auction.awaitingId === p.id) {
        g.auction.awaitingId = nextId && g.auction.remaining.includes(nextId) ? nextId : g.auction.remaining[0]!;
      }
    }
    return;
  }
  if (g.pendingDebt || g.mortgageQueue.length) return;
  if (currentLeft || wasDebtor || wasMortgageActor) finishElimination(g, now);
}

function absorbByBank(g: GameState, p: Player, cash: number, now: number): number[] {
  payInto(g, cash);
  returnAllJailFree(g, p);
  const ids = ownedSpaceIds(g, p.id);
  for (const id of ids) {
    const lot = g.lots[id]!;
    lot.ownerId = null;
    lot.houses = 0;
    lot.mortgaged = false;
  }
  log(g, now, `${p.name} goes bankrupt to the bank. Mortgages are cancelled.`);
  return ids;
}

function isTurnActor(g: GameState, actorId: string): boolean {
  if (g.phase === "auction") return g.auction?.awaitingId === actorId;
  if (g.phase === "trading") return true;
  if (g.phase === "awaiting_debt") return g.pendingDebt?.playerId === actorId;
  if (g.phase === "mortgage_decision") return g.mortgageQueue?.[0]?.playerId === actorId;
  return currentPlayer(g)?.id === actorId;
}

function managementOk(g: GameState): boolean {
  return g.phase === "post_move" || g.phase === "awaiting_roll" || g.phase === "jail_turn" || g.phase === "awaiting_debt";
}

export const MAX_TRADE_DEVIATION_PERCENT = 25;

export type TradeValuationInput = Pick<
  TradeState,
  "offerCash" | "requestCash" | "offerProps" | "requestProps" | "offerJailCards" | "requestJailCards"
>;

export interface TradeFairnessResult {
  fair: boolean;
  offerValue: number;
  requestValue: number;
  deviationPercent: number;
}

/**
 * Computes official board base value for both sides of a trade
 * (`cash + base property purchase prices + house/hotel build cost`)
 * and rejects trades deviating by more than ±25% of the higher side.
 */
export function evaluateTradeFairness(state: GameState, trade: TradeValuationInput): TradeFairnessResult {
  const sideBaseValue = (cash: number, propIds: number[]): number => {
    let total = Number.isSafeInteger(cash) && cash > 0 ? cash : 0;
    for (const id of new Set(propIds)) {
      const space = SPACES[id];
      if (!space || !isOwnable(space)) continue;
      total += space.price ?? 0;
      const lot = state.lots[id];
      if (space.kind === "property" && lot && lot.houses > 0) {
        total += lot.houses * (space.houseCost ?? 0);
      }
    }
    return total;
  };

  const offerValue = sideBaseValue(trade.offerCash, trade.offerProps);
  const requestValue = sideBaseValue(trade.requestCash, trade.requestProps);
  const maxValue = Math.max(offerValue, requestValue);
  if (maxValue === 0) {
    return { fair: true, offerValue: 0, requestValue: 0, deviationPercent: 0 };
  }
  const diff = Math.abs(offerValue - requestValue);
  const fair = diff * 100 <= maxValue * MAX_TRADE_DEVIATION_PERCENT;
  const deviationPercent = Math.round((diff / maxValue) * 10_000) / 100;
  return { fair, offerValue, requestValue, deviationPercent };
}

function tradeError(g: GameState, from: Player, to: Player, terms: Pick<NonNullable<GameState["trade"]>, "offerCash" | "requestCash" | "offerProps" | "requestProps" | "offerJailCards" | "requestJailCards">): string | null {
  if (from.bankrupt || to.bankrupt || from.id === to.id) return "Invalid partner";
  if (![terms.offerCash, terms.requestCash].every((cash) => Number.isSafeInteger(cash) && cash >= 0)) return "Bad cash";
  if (from.cash < terms.offerCash || to.cash < terms.requestCash) return "Not enough trade cash";
  for (const [player, count] of [[from, terms.offerJailCards ?? 0], [to, terms.requestJailCards ?? 0]] as const) {
    const held = player.jailFreeFrom?.length || player.jailFreeCards;
    if (!Number.isSafeInteger(count) || count < 0 || count > 2 || count > held) return "Jail-free cards changed or unavailable";
    if (count > 0 && player.jailFreeFrom?.length !== player.jailFreeCards) return "Card origin unavailable in this saved match; use the card in jail instead";
  }
  if ((terms.offerJailCards ?? 0) + (terms.requestJailCards ?? 0) > 0 && [from, to].some((player) => (player.jailFreeFrom?.length ?? 0) !== player.jailFreeCards)) return "Card origin unavailable in this saved match; use the card in jail instead";
  for (const [owner, ids] of [[from, terms.offerProps], [to, terms.requestProps]] as const) {
    if (new Set(ids).size !== ids.length) return "Duplicate deeds";
    for (const id of ids) {
      const space = SPACES[id];
      if (!Number.isInteger(id) || !space || !isOwnable(space) || g.lots[id]?.ownerId !== owner.id) return "Trade ownership changed";
      if (space.color && buildingsOnGroup(g, space.color) > 0) return "Sell buildings before trading a monopoly color";
    }
  }
  return null;
}

export function clockActor(g: GameState): string | null {
  if (g.phase === "game_over" || g.phase === "lobby") return null;
  if (g.phase === "auction") return g.auction?.awaitingId ?? null;
  if (g.phase === "awaiting_debt") return g.pendingDebt?.playerId ?? null;
  if (g.phase === "trading" && g.trade) return g.trade.toId;
  if (g.phase === "mortgage_decision") return g.mortgageQueue?.[0]?.playerId ?? null;
  return currentPlayer(g)?.id ?? null;
}

/** Continue only control already granted by this turn's expired shot clock. */
export function automaticTurnActor(g: GameState): string | null {
  const turn = g.automaticTurn;
  if (!turn || g.phase === "game_over" || g.phase === "lobby" || turn.turn !== (g.turnsPlayed ?? 0)) return null;
  const player = currentPlayer(g);
  return player.id === turn.playerId && !player.bankrupt && clockActor(g) === player.id ? player.id : null;
}

function timeoutAction(g: GameState, actorId: string): Action | null {
  const legal = legalActions(g, actorId);
  const has = (t: Action["type"]) => legal.find((a) => a.type === t);
  if (g.phase === "auction") return has("auction_pass") ?? null;
  if (g.phase === "awaiting_buy") return has("decline_buy") ?? null;
  if (g.phase === "card_drawn") return has("acknowledge_card") ?? null;
  if (g.phase === "trading") return legal.find((a) => a.type === "respond_trade" && !a.accept) ?? null;
  if (g.phase === "mortgage_decision") return has("mortgage_keep") ?? has("mortgage_lift") ?? has("mortgage_surrender") ?? null;
  if (g.phase === "awaiting_debt") return has("pay_debt") ?? has("mortgage") ?? has("sell_building") ?? has("declare_bankruptcy") ?? null;
  if (g.phase === "jail_turn") return has("jail_use_card") ?? has("jail_roll") ?? null;
  if (g.phase === "awaiting_roll") return has("roll") ?? null;
  if (g.phase === "post_move") return has("end_turn") ?? null;
  return legal[0] ?? null;
}

function reduceInner(state: GameState, action: Action, ctx: ReduceCtx): ReduceResult {
  if (action.type === "start") {
    const g = emptyLobby({ hostId: action.hostId, roomCode: action.roomCode, now: ctx.now });
    try {
      startGame(g, action, ctx.now);
    } catch (e) {
      return fail(state, e instanceof Error ? e.message : "Cannot start");
    }
    g.lastUpdated = ctx.now;
    return { state: g, ok: true };
  }

  if (state.phase === "lobby" && action.type !== "replace_slot") {
    return fail(state, "Game has not started");
  }
  if (state.phase === "game_over") {
    return fail(state, "Game is over");
  }

  const g = clone(state);
  g.lastUpdated = ctx.now;
  g.lastPath = null;
  if (g.phase === "card_drawn" && !g.pendingCard) afterLandingPhase(g);
  if (maybeTimeout(g, ctx.now)) return { state: g, ok: true };

  if (action.type === "replace_slot") {
    const bot = g.players.find((x) => x.isBot && !x.bankrupt);
    if (!bot) return fail(state, "No open seat");
    if (g.players.some((x) => x.id === action.playerId && x.id !== bot.id)) {
      return fail(state, "Already seated");
    }
    const oldId = bot.id;
    for (const lot of g.lots) {
      if (lot?.ownerId === oldId) lot.ownerId = action.playerId;
    }
    if (g.pendingDebt?.playerId === oldId) g.pendingDebt.playerId = action.playerId;
    if (g.pendingDebt?.creditorId === oldId) g.pendingDebt.creditorId = action.playerId;
    if (g.trade?.fromId === oldId) g.trade.fromId = action.playerId;
    if (g.trade?.toId === oldId) g.trade.toId = action.playerId;
    if (g.auction) {
      g.auction.remaining = g.auction.remaining.map((id) => (id === oldId ? action.playerId : id));
      if (g.auction.awaitingId === oldId) g.auction.awaitingId = action.playerId;
      if (g.auction.highBidderId === oldId) g.auction.highBidderId = action.playerId;
    }
    if (g.debtQueue) {
      for (const d of g.debtQueue) {
        if (d.playerId === oldId) d.playerId = action.playerId;
        if (d.creditorId === oldId) d.creditorId = action.playerId;
      }
    }
    if (g.mortgageQueue) {
      for (const item of g.mortgageQueue) {
        if (item.playerId === oldId) item.playerId = action.playerId;
      }
    }
    bot.id = action.playerId;
    bot.name = action.name.slice(0, 18);
    bot.token = action.token;
    bot.wallet = action.wallet;
    bot.isBot = false;
    log(g, ctx.now, `${bot.name} sat down at the table.`);
    return { state: g, ok: true };
  }

  if (action.type === "shot_clock") {
    const continuing = automaticTurnActor(g);
    if (!continuing && (g.turnDeadline == null || ctx.now < g.turnDeadline)) return fail(state, "Clock still running");
    const actor = clockActor(g);
    const next = actor ? timeoutAction(g, actor) : null;
    if (!actor || !next) return { state: g, ok: true };
    const player = playerById(g, actor)!;
    if (!player.isBot && actor === currentPlayer(g).id && !continuing) {
      player.inactivity ??= {
        consecutiveAutoTurns: 0,
        holdings: {
          capturedAt: ctx.now, cash: player.cash, total: assetValue(g, player), jailFreeCards: player.jailFreeCards,
          deeds: ownedSpaceIds(g, actor).map((spaceId) => ({ spaceId, houses: g.lots[spaceId]!.houses, mortgaged: g.lots[spaceId]!.mortgaged })),
        },
      };
      g.automaticTurn = { playerId: actor, turn: g.turnsPlayed ?? 0 };
      log(g, ctx.now, `${player.name}'s clock expired. Automatic play takes this turn.`);
    }
    // Inner reduction keeps this an automatic action rather than a manual return.
    return reduceInner(g, next, { ...ctx, actorId: actor });
  }

  // An active player may rename their own seat (even out of turn), but
  // bankrupt players and no-op renames cannot bump match revisions.
  if (action.type === "rename") {
    const me = playerById(g, ctx.actorId);
    if (!me) return fail(state, "Invalid player");
    if (me.bankrupt) return fail(state, "Bankrupt players cannot rename");
    if (typeof action.name !== "string") return fail(state, "Enter a name");
    const name = action.name.trim().slice(0, 18);
    if (!name) return fail(state, "Enter a name");
    if (me.name === name) return fail(state, "Name is unchanged");
    me.name = name;
    log(g, ctx.now, `${name} is now at the table.`);
    return { state: g, ok: true };
  }

  if (action.type === "forfeit") {
    const me = playerById(g, ctx.actorId);
    if (!me || me.bankrupt || me.isBot) return fail(state, "Only an active human player can forfeit their own seat");
    forfeitPlayer(g, me, ctx.now);
    return { state: g, ok: true };
  }

  if (!isTurnActor(g, ctx.actorId) && action.type !== "respond_trade" && action.type !== "propose_trade") {
    return fail(state, "Not your action");
  }

  const p = playerById(g, ctx.actorId);
  if (!p || p.bankrupt) return fail(state, "Invalid player");

  switch (action.type) {
    case "roll": {
      if (g.phase !== "awaiting_roll") return fail(state, "Cannot roll now");
      if (p.inJail) return fail(state, "Use a jail action");
      const [v1, v2] = rollPair(g, ctx);
      g.lastDice = [v1, v2];
      g.lastDiceTotal = v1 + v2;
      const doubles = v1 === v2;
      log(g, ctx.now, `${p.name} rolls ${v1}+${v2}${doubles ? " (doubles)" : ""}.`);
      if (doubles) g.doublesCount += 1;
      else g.doublesCount = 0;
      if (g.doublesCount >= 3) {
        log(g, ctx.now, `${p.name} rolled doubles three times.`);
        sendToJail(g, p, ctx.now);
        g.phase = "post_move";
        g.extraRoll = false;
        return { state: g, ok: true };
      }
      g.extraRoll = doubles;
      moveSteps(g, p, g.lastDiceTotal, ctx.now);
      resolveLanding(g, p, ctx.now);
      return { state: g, ok: true };
    }
    case "jail_roll": {
      if (g.phase !== "jail_turn" || !p.inJail) return fail(state, "Not in jail");
      const [v1, v2] = rollPair(g, ctx);
      g.lastDice = [v1, v2];
      g.lastDiceTotal = v1 + v2;
      const doubles = v1 === v2;
      log(g, ctx.now, `${p.name} rolls ${v1}+${v2} from jail.`);
      const forced = p.jailTurns >= jailCap(g) - 1;
      if (doubles || forced) {
        if (forced && !doubles) {
          const fine = bailAmount(g);
          const paid = tryCharge(g, p, fine, ctx.now, "bank", "jail fine");
          if (!paid) {
            g.forceMoveAfterDebt = true;
            return { state: g, ok: true };
          }
          log(g, ctx.now, `${p.name} pays ${fine} to leave jail.`);
        }
        p.inJail = false;
        p.jailTurns = 0;
        g.extraRoll = false;
        g.doublesCount = 0;
        moveSteps(g, p, g.lastDiceTotal, ctx.now);
        resolveLanding(g, p, ctx.now);
        return { state: g, ok: true };
      }
      p.jailTurns += 1;
      log(g, ctx.now, `${p.name} stays in jail (${p.jailTurns}/${jailCap(g)}).`);
      g.phase = "post_move";
      g.extraRoll = false;
      return { state: g, ok: true };
    }
    case "jail_pay": {
      if (g.phase !== "jail_turn" || !p.inJail) return fail(state, "Not in jail");
      const fine = bailAmount(g);
      const paid = tryCharge(g, p, fine, ctx.now, "bank", "jail fine");
      if (!paid) return { state: g, ok: true };
      p.inJail = false;
      p.jailTurns = 0;
      g.phase = "awaiting_roll";
      g.extraRoll = false;
      log(g, ctx.now, `${p.name} pays ${fine} and is free.`);
      return { state: g, ok: true };
    }
    case "jail_use_card": {
      if (g.phase !== "jail_turn" || !p.inJail) return fail(state, "Not in jail");
      const origin = consumeJailFree(p);
      if (!origin) return fail(state, "No Get Out of Jail Free card");
      returnJailCard(g, origin);
      p.inJail = false;
      p.jailTurns = 0;
      g.phase = "awaiting_roll";
      log(g, ctx.now, `${p.name} uses a Get Out of Jail Free card.`);
      return { state: g, ok: true };
    }
    case "buy": {
      if (g.phase !== "awaiting_buy") return fail(state, "Nothing to buy");
      const spaceId = g.landedSpaceId ?? p.position;
      const space = SPACES[spaceId]!;
      const lot = g.lots[spaceId];
      if (!lot || lot.ownerId || !isOwnable(space) || space.price == null) {
        return fail(state, "Cannot buy this");
      }
      if (p.cash < space.price) return fail(state, "Not enough cash");
      p.cash -= space.price;
      lot.ownerId = p.id;
      g.rentFlags = {};
      log(g, ctx.now, `${p.name} buys ${space.name} for ${space.price}.`);
      afterLandingPhase(g);
      return { state: g, ok: true };
    }
    case "decline_buy": {
      if (g.phase !== "awaiting_buy") return fail(state, "Nothing to decline");
      const spaceId = g.landedSpaceId ?? p.position;
      g.rentFlags = {};
      const forcedBuy = g.houseRules.forcedAuctions ?? g.houseRules.auctions;
      if (forcedBuy) startAuction(g, spaceId, p.id, ctx.now);
      else {
        log(g, ctx.now, `${p.name} declines ${SPACES[spaceId]!.name}.`);
        afterLandingPhase(g);
      }
      return { state: g, ok: true };
    }
    case "auction_bid": {
      const a = g.auction;
      if (g.phase !== "auction" || !a) return fail(state, "No auction");
      if (a.awaitingId !== p.id) return fail(state, "Not your bid");
      const min = minAuctionBid(g);
      if (!Number.isSafeInteger(action.amount) || action.amount < min) return fail(state, `Bid at least ${min}`);
      if (p.cash < action.amount) return fail(state, "Not enough cash");
      a.highBid = action.amount;
      a.highBidderId = p.id;
      const idx = a.remaining.indexOf(p.id);
      const next = a.remaining[(idx + 1) % a.remaining.length]!;
      a.awaitingId = next;
      log(g, ctx.now, `${p.name} bids ${action.amount}.`);
      if (a.remaining.length === 1) closeAuction(g, ctx.now);
      return { state: g, ok: true };
    }
    case "auction_pass": {
      const a = g.auction;
      if (g.phase !== "auction" || !a) return fail(state, "No auction");
      if (a.awaitingId !== p.id) return fail(state, "Not your bid");
      const idx = a.remaining.indexOf(p.id);
      const nextId = a.remaining[(idx + 1) % a.remaining.length]!;
      a.remaining = a.remaining.filter((id) => id !== p.id);
      log(g, ctx.now, `${p.name} passes.`);
      if (a.remaining.length === 0) {
        closeAuction(g, ctx.now);
        return { state: g, ok: true };
      }
      if (a.remaining.length === 1 && a.highBidderId === a.remaining[0]) {
        closeAuction(g, ctx.now);
        return { state: g, ok: true };
      }
      a.awaitingId = a.remaining.includes(nextId) ? nextId : a.remaining[0]!;
      return { state: g, ok: true };
    }
    case "acknowledge_card": {
      if (g.phase !== "card_drawn" || !g.pendingCard) return fail(state, "No card");
      applyCard(g, p, ctx.now);
      return { state: g, ok: true };
    }
    case "build": {
      if (!managementOk(g) || g.phase === "awaiting_debt") {
        if (g.phase !== "post_move" && g.phase !== "awaiting_roll" && g.phase !== "jail_turn") {
          return fail(state, "Cannot build now");
        }
      }
      const err = applyBuild(g, p, action.spaceId, ctx.now);
      if (err) return fail(state, err);
      return { state: g, ok: true };
    }
    case "sell_building": {
      if (!managementOk(g)) return fail(state, "Cannot sell now");
      const err = applySell(g, p, action.spaceId, ctx.now);
      if (err) return fail(state, err);
      return { state: g, ok: true };
    }
    case "mortgage": {
      if (!managementOk(g)) return fail(state, "Cannot mortgage now");
      const check = canMortgage(g, p.id, action.spaceId);
      if (!check.ok) return fail(state, check.reason);
      const space = SPACES[action.spaceId]!;
      const lot = g.lots[action.spaceId]!;
      lot.mortgaged = true;
      p.cash += mortgageValue(space);
      log(g, ctx.now, `${p.name} mortgages ${space.name}.`);
      return { state: g, ok: true };
    }
    case "unmortgage": {
      if (!managementOk(g) || g.phase === "awaiting_debt") {
        if (g.phase === "awaiting_debt") return fail(state, "Pay your debt first");
      }
      if (!managementOk(g)) return fail(state, "Cannot unmortgage now");
      const check = canUnmortgage(g, p.id, action.spaceId);
      if (!check.ok) return fail(state, check.reason);
      const space = SPACES[action.spaceId]!;
      const lot = g.lots[action.spaceId]!;
      const cost = unmortgageCost(space, g.houseRules.mortgageRate ?? 10);
      p.cash -= cost;
      lot.mortgaged = false;
      log(g, ctx.now, `${p.name} lifts the mortgage on ${space.name}.`);
      return { state: g, ok: true };
    }
    case "pay_debt": {
      const d = g.pendingDebt;
      if (g.phase !== "awaiting_debt" || !d || d.playerId !== p.id) return fail(state, "No debt");
      if (p.cash < d.amount) return fail(state, "Still short");
      p.cash -= d.amount;
      settleCredit(g, p, d.amount, d.creditorId, ctx.now);
      recordRentReceipt(g, d.spaceId, p.id, d.creditorId, d.amount, ctx.now);
      log(g, ctx.now, `${p.name} settles ${d.amount} (${d.reason}).`);
      g.pendingDebt = null;
      if (resumeDebtQueue(g, ctx.now)) return { state: g, ok: true };
      if (g.forceMoveAfterDebt) {
        g.forceMoveAfterDebt = false;
        p.inJail = false;
        p.jailTurns = 0;
        g.extraRoll = false;
        g.doublesCount = 0;
        moveSteps(g, p, g.lastDiceTotal, ctx.now);
        resolveLanding(g, p, ctx.now);
      } else if (p.inJail && d.reason === "jail fine") {
        p.inJail = false;
        p.jailTurns = 0;
        g.phase = "awaiting_roll";
      } else if (g.eliminationPlayerId || (g.auctionQueue?.length ?? 0) > 0) {
        finishElimination(g, ctx.now);
      } else {
        afterLandingPhase(g);
      }
      return { state: g, ok: true };
    }
    case "declare_bankruptcy": {
      if (g.phase !== "awaiting_debt" || g.pendingDebt?.playerId !== p.id) {
        return fail(state, "No pending debt");
      }
      if (raisableCash(g, p.id) >= g.pendingDebt.amount) {
        return fail(state, "Raise cash first — sell buildings or mortgage");
      }
      bankruptPlayer(g, p, ctx.now);
      return { state: g, ok: true };
    }
    case "mortgage_keep":
    case "mortgage_lift":
    case "mortgage_surrender": {
      const item = g.mortgageQueue?.[0];
      if (g.phase !== "mortgage_decision" || !item || item.playerId !== p.id) return fail(state, "No mortgage to settle");
      const lot = g.lots[item.spaceId];
      const space = SPACES[item.spaceId]!;
      if (!lot || lot.ownerId !== p.id || !lot.mortgaged) {
        advanceMortgageQueue(g, ctx.now);
        return { state: g, ok: true };
      }
      const interest = mortgageInterestOf(item.spaceId);
      const lift = unmortgageCost(space, g.houseRules.mortgageRate ?? 10);
      if (action.type === "mortgage_lift") {
        if (p.cash < lift) return fail(state, "Not enough to lift");
        p.cash -= lift;
        lot.mortgaged = false;
        log(g, ctx.now, `${p.name} lifts ${space.name} for ${lift}.`);
      } else if (action.type === "mortgage_keep") {
        if (p.cash < interest) return fail(state, "Not enough for 10% interest");
        p.cash -= interest;
        log(g, ctx.now, `${p.name} pays ${interest} and keeps ${space.name} mortgaged.`);
      } else {
        lot.ownerId = null;
        lot.mortgaged = false;
        lot.houses = 0;
        g.auctionQueue = [...(g.auctionQueue ?? []), item.spaceId];
        log(g, ctx.now, `${p.name} cannot cover ${space.name}. It goes to auction.`);
      }
      advanceMortgageQueue(g, ctx.now);
      return { state: g, ok: true };
    }
    case "propose_trade": {
      if (g.phase !== "post_move" && g.phase !== "awaiting_roll" && g.phase !== "jail_turn") {
        return fail(state, "Cannot trade now");
      }
      if (currentPlayer(g).id !== p.id) return fail(state, "Not your turn to trade");
      if (action.toId === p.id) return fail(state, "Cannot trade with yourself");
      const other = playerById(g, action.toId);
      if (!other || other.bankrupt) return fail(state, "Invalid partner");
      const err = tradeError(g, p, other, action);
      if (err) return fail(state, err);
      g.trade = {
        id: `t${g.seq + 1}`,
        fromId: p.id,
        toId: action.toId,
        offerCash: action.offerCash,
        offerProps: action.offerProps,
        requestCash: action.requestCash,
        requestProps: action.requestProps,
        offerJailCards: action.offerJailCards ?? 0,
        requestJailCards: action.requestJailCards ?? 0,
        returnPhase: g.phase,
      };
      g.phase = "trading";
      if (p.isBot) (g.botTradeTurns ??= {})[p.id] = g.turnsPlayed ?? 0;
      log(g, ctx.now, `${p.name} proposes a trade to ${other.name}.`);
      return { state: g, ok: true };
    }
    case "respond_trade": {
      const t = g.trade;
      if (g.phase !== "trading" || !t) return fail(state, "No trade");
      if (ctx.actorId !== t.toId) return fail(state, "Not your trade to answer");
      if (!action.accept) {
        log(g, ctx.now, `${p.name} declines the trade.`);
        g.trade = null;
        g.managementReturnPhase = t.returnPhase;
        resumeManagement(g);
        return { state: g, ok: true };
      }
      const from = playerById(g, t.fromId);
      const to = playerById(g, t.toId);
      if (!from || !to) return fail(state, "Players gone");
      const err = tradeError(g, from, to, t);
      if (err) return fail(state, err);
      const toMortgaged = t.offerProps.filter((id) => g.lots[id]?.mortgaged);
      const fromMortgaged = t.requestProps.filter((id) => g.lots[id]?.mortgaged);
      const due = (ids: number[]) => ids.reduce((sum, id) => sum + mortgageInterestOf(id), 0);
      const fromAfter = from.cash - t.offerCash + t.requestCash;
      const toAfter = to.cash + t.offerCash - t.requestCash;
      if (fromAfter < due(fromMortgaged) || toAfter < due(toMortgaged)) {
        return fail(state, "Need 10% cash for mortgaged deeds");
      }
      from.cash -= t.offerCash;
      to.cash += t.offerCash;
      to.cash -= t.requestCash;
      from.cash += t.requestCash;
      // Extract both sides before crediting either side: simultaneous exchanges
      // must not accidentally hand the just-received card straight back.
      const offeredCards = (t.offerJailCards ?? 0) > 0 ? takeTradeJailCards(from, t.offerJailCards ?? 0) : [];
      const requestedCards = (t.requestJailCards ?? 0) > 0 ? takeTradeJailCards(to, t.requestJailCards ?? 0) : [];
      for (const deck of offeredCards) addJailFree(to, deck);
      for (const deck of requestedCards) addJailFree(from, deck);
      for (const id of t.offerProps) {
        const lot = g.lots[id];
        if (lot) lot.ownerId = to.id;
      }
      for (const id of t.requestProps) {
        const lot = g.lots[id];
        if (lot) lot.ownerId = from.id;
      }
      log(g, ctx.now, `${to.name} accepts the trade.`);
      g.trade = null;
      g.managementReturnPhase = t.returnPhase;
      const queue: MortgageChoice[] = [
        ...toMortgaged.map((spaceId) => ({ playerId: to.id, spaceId })),
        ...fromMortgaged.map((spaceId) => ({ playerId: from.id, spaceId })),
      ];
      if (openMortgageQueue(g, queue, ctx.now)) return { state: g, ok: true };
      resumeManagement(g);
      return { state: g, ok: true };
    }
    case "cancel_trade": {
      if (g.phase !== "trading" || !g.trade) return fail(state, "No trade");
      if (ctx.actorId !== g.trade.fromId && ctx.actorId !== g.hostId) return fail(state, "Cannot cancel");
      g.managementReturnPhase = g.trade.returnPhase;
      g.trade = null;
      resumeManagement(g);
      log(g, ctx.now, `Trade cancelled.`);
      return { state: g, ok: true };
    }
    case "end_turn": {
      if (g.phase !== "post_move") return fail(state, "Cannot end turn yet");
      if (g.extraRoll) return fail(state, "You rolled doubles — roll again");
      passTurn(g, ctx.now);
      return { state: g, ok: true };
    }
  }
  return fail(g, "Unknown action");
}

export function reduce(state: GameState, action: Action, ctx: ReduceCtx): ReduceResult {
  // Social actions never reclaim automatic turns, move tokens or reset clocks.
  if (action.type === "react") {
    const p = playerById(state, ctx.actorId);
    if (!p || p.bankrupt || state.phase === "lobby" || state.phase === "game_over" || !Object.hasOwn(REACTIONS, action.reaction)) return fail(state, "Reaction unavailable");
    const last = state.insights?.reactions[p.id];
    if (last != null && ctx.now - last < 3000) return fail(state, "Wait a moment before reacting again");
    const g = clone(state);
    insights(g, ctx.now).reactions[p.id] = ctx.now;
    activity(g, ctx.now, `${p.name}: ${REACTIONS[action.reaction]}`, g.players.map(player => player.id));
    g.revision = (state.revision ?? 0) + 1;
    return { state: g, ok: true };
  }
  // A valid gameplay action reclaims control, but resets the streak only when
  // the turn actually ends. Failed actions cannot change the saved sequence.
  const manualReturn = action.type !== "shot_clock" && action.type !== "rename" && action.type !== "replace_slot"
    && state.automaticTurn?.playerId === ctx.actorId;
  const input = manualReturn ? { ...state, automaticTurn: null } : state;
  let result = reduceInner(input, action, ctx);
  if (!result.ok) return { ...result, state };
  // Complete the existing obligation within the player's explicit liquidation
  // action. No autonomous asset selection, roll or turn advancement is added.
  const debt = result.state.pendingDebt;
  if ((action.type === "mortgage" || action.type === "sell_building") && debt?.playerId === ctx.actorId && result.state.phase === "awaiting_debt" && (playerById(result.state, ctx.actorId)?.cash ?? 0) >= debt.amount) {
    const paid = reduceInner(result.state, { type: "pay_debt" }, ctx);
    if (!paid.ok) return { ...paid, state };
    result = paid;
  }
  result.state.revision = (state.revision ?? 0) + 1;
  // Only mixed tables finish this way; pure-bot simulations retain normal play.
  if (result.state.phase !== "game_over" && result.state.phase !== "lobby"
    && result.state.players.some(p => !p.isBot)
    && result.state.players.every(p => p.isBot || p.bankrupt)) {
    const seatOf = (id: string) => result.state.players.findIndex(p => p.id === id);
    const survivors = activePlayers(result.state).sort((a, b) => assetValue(result.state, b) - assetValue(result.state, a) || seatOf(a.id) - seatOf(b.id));
    result.state.winnerId = survivors[0]?.id ?? null;
    result.state.phase = "game_over";
    result.state.extraRoll = false;
    result.state.trade = null;
    result.state.auction = null;
    result.state.pendingCard = null;
    result.state.automaticTurn = null;
    log(result.state, ctx.now, `All human players are out. ${survivors[0]?.name ?? "Nobody"} wins on net worth (seat order breaks ties).`);
  }
  // A rename is a social action, not a turn action: it must not buy extra
  // time on the shot clock.
  if (action.type === "rename") return result;
  recordPropertyChanges(state, result.state, action.type, ctx.now);
  recordMatchMilestones(state, result.state, ctx.now);
  if (action.type === "replace_slot") {
    const old = state.players.find((p) => p.isBot && !p.bankrupt);
    if (old && result.state.insights?.players[old.id]) {
      result.state.insights.players[action.playerId] = result.state.insights.players[old.id]!;
      delete result.state.insights.players[old.id];
    }
  }
  if (!state.trade && result.state.trade) activity(result.state, ctx.now, `${playerById(result.state, result.state.trade.fromId)?.name} offered a trade to ${playerById(result.state, result.state.trade.toId)?.name}.`, [result.state.trade.fromId, result.state.trade.toId]);
  if (state.trade && !result.state.trade) activity(result.state, ctx.now, action.type === "respond_trade" && action.accept ? "Trade accepted." : "Trade closed without acceptance.", [state.trade.fromId, state.trade.toId]);
  if (!state.auction && result.state.auction) activity(result.state, ctx.now, `Auction opened: ${SPACES[result.state.auction.spaceId]!.name}.`, result.state.auction.remaining, result.state.auction.spaceId);
  if (action.type !== "replace_slot") {
    // Ownership remains derived from deeds, not a competing cache. This covers
    // purchases, auctions, trades and bankruptcy transfers alike.
    for (const color of Object.keys(COLOR_HEX) as ColorGroup[]) {
      const ownerId = result.state.lots[groupIds(color)[0]!]?.ownerId;
      if (!ownerId || !hasMonopoly(result.state, ownerId, color) || hasMonopoly(state, ownerId, color)) continue;
      const owner = playerById(result.state, ownerId);
      log(result.state, ctx.now, `${owner?.name ?? "Player"} completes the ${color === "lightblue" ? "light blue" : color === "darkblue" ? "dark blue" : color} color group.`);
    }
  }
  if (result.state.phase === "game_over" || result.state.phase === "lobby") result.state.turnDeadline = null;
  else if (action.type === "forfeit" && clockActor(state) === clockActor(result.state) && state.phase === result.state.phase) result.state.turnDeadline = state.turnDeadline;
  else result.state.turnDeadline = ctx.now + SHOT_CLOCK_MS;
  return result;
}

export function minAuctionBid(g: GameState): number {
  const a = g.auction;
  if (!a) return 10;
  return a.highBid + 5;
}

export function legalActions(g: GameState, actorId: string): Action[] {
  if (g.phase === "game_over" || g.phase === "lobby") return [];
  const p = playerById(g, actorId);
  if (!p || p.bankrupt) return [];
  const out: Action[] = [];

  if (g.phase === "trading" && g.trade) {
    if (actorId === g.trade.toId) {
      out.push({ type: "respond_trade", accept: true });
      out.push({ type: "respond_trade", accept: false });
    }
    if (actorId === g.trade.fromId) out.push({ type: "cancel_trade" });
    return out;
  }

  if (g.phase === "auction" && g.auction?.awaitingId === actorId) {
    const min = minAuctionBid(g);
    if (p.cash >= min) out.push({ type: "auction_bid", amount: min });
    out.push({ type: "auction_pass" });
    return out;
  }

  if (g.phase === "card_drawn" && g.pendingCard && currentPlayer(g).id === actorId) {
    out.push({ type: "acknowledge_card" });
    return out;
  }

  if (g.phase === "awaiting_buy" && currentPlayer(g).id === actorId) {
    const spaceId = g.landedSpaceId ?? p.position;
    const space = SPACES[spaceId];
    const lot = g.lots[spaceId];
    if (space && lot && !lot.ownerId && isOwnable(space) && space.price != null && p.cash >= space.price) {
      out.push({ type: "buy" });
    }
    out.push({ type: "decline_buy" });
    return out;
  }

  if (g.phase === "mortgage_decision" && g.mortgageQueue?.[0]?.playerId === actorId) {
    const item = g.mortgageQueue[0]!;
    const space = SPACES[item.spaceId]!;
    const interest = mortgageInterestOf(item.spaceId);
    const lift = unmortgageCost(space, g.houseRules.mortgageRate ?? 10);
    if (p.cash >= interest) out.push({ type: "mortgage_keep" });
    if (p.cash >= lift) out.push({ type: "mortgage_lift" });
    if (out.length === 0) out.push({ type: "mortgage_surrender" });
    return out;
  }

  if (g.phase === "awaiting_debt" && g.pendingDebt?.playerId === actorId) {
    if (p.cash >= g.pendingDebt.amount) out.push({ type: "pay_debt" });
    for (const id of ownedSpaceIds(g, p.id)) {
      if (canSellBuilding(g, p.id, id).ok) out.push({ type: "sell_building", spaceId: id });
      if (canMortgage(g, p.id, id).ok) out.push({ type: "mortgage", spaceId: id });
    }
    if (raisableCash(g, actorId) < g.pendingDebt.amount) out.push({ type: "declare_bankruptcy" });
    return out;
  }

  const isCurrent = currentPlayer(g).id === actorId;
  if (!isCurrent) return out;

  if (g.phase === "jail_turn") {
    out.push({ type: "jail_pay" });
    if (p.jailFreeCards > 0 || (p.jailFreeFrom?.length ?? 0) > 0) out.push({ type: "jail_use_card" });
    out.push({ type: "jail_roll" });
  } else if (g.phase === "awaiting_roll") {
    out.push({ type: "roll" });
  } else if (g.phase === "post_move" && !g.extraRoll) {
    out.push({ type: "end_turn" });
  }

  if (g.phase === "post_move" || g.phase === "awaiting_roll" || g.phase === "jail_turn") {
    for (const id of ownedSpaceIds(g, actorId)) {
      if (canBuildOn(g, actorId, id).ok) out.push({ type: "build", spaceId: id });
      if (canSellBuilding(g, actorId, id).ok) out.push({ type: "sell_building", spaceId: id });
      if (canMortgage(g, actorId, id).ok) out.push({ type: "mortgage", spaceId: id });
      if (canUnmortgage(g, actorId, id).ok) out.push({ type: "unmortgage", spaceId: id });
    }
  }

  return out;
}
