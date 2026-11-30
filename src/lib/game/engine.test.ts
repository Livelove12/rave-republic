import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chooseAction } from "./ai.ts";
import { emptyLobby, evaluateTradeFairness, legalActions, reduce } from "./engine.ts";
import { assetValue, canBuildOn, calcRent, hasMonopoly, raisableCash } from "./rules.ts";
import { DEMO_RULES } from "./house-rules.ts";
import { CARDS, deckIds } from "./cards.ts";
import type { Action, GameState, Player, ReduceCtx } from "./types.ts";

const NOW = 1_700_000_000_000;

function players(): Player[] {
  return [
    { id: "a", name: "Ada", token: "hat", cash: 1500, position: 0, inJail: false, jailTurns: 0, jailFreeCards: 0, bankrupt: false, isBot: false, wallet: "aaa" },
    { id: "b", name: "Bea", token: "car", cash: 1500, position: 0, inJail: false, jailTurns: 0, jailFreeCards: 0, bankrupt: false, isBot: true, wallet: "bbb" },
  ];
}

function start(seed = 1, cashOverride?: Array<number | undefined>): GameState {
  const r = reduce(
    reduce(
      // dummy
      {
        version: 1,
        phase: "lobby",
        players: [],
        currentPlayerIndex: 0,
        lots: [],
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
        housesBank: 32,
        hotelsBank: 12,
        pot: 0,
        log: [],
        rng: 1,
        seq: 0,
        mode: "normal",
        timedEndsAt: null,
        startedAt: NOW,
        winnerId: null,
        houseRules: { freeParkingJackpot: true, auctions: true },
        hostId: "a",
        roomCode: "TEST",
        lastUpdated: NOW,
        rentFlags: {},
        lastPath: null,
        forceMoveAfterDebt: false,
      },
      {
        type: "start",
        players: players().map((p) => ({ id: p.id, name: p.name, token: p.token, isBot: p.isBot, wallet: p.wallet })),
        mode: "normal",
        seed,
        hostId: "a",
        roomCode: "TEST",
        houseRules: { freeParkingJackpot: true, auctions: true },
      },
      ctx("a"),
    ).state,
    { type: "end_turn" },
    ctx("a"),
  );
  // start already returns a live game — ignore the dummy end_turn
  const started = reduce(
    {
      version: 1,
      phase: "lobby",
      players: [],
      currentPlayerIndex: 0,
      lots: [],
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
      housesBank: 32,
      hotelsBank: 12,
      pot: 0,
      log: [],
      rng: 1,
      seq: 0,
      mode: "normal",
      timedEndsAt: null,
      startedAt: NOW,
      winnerId: null,
      houseRules: { freeParkingJackpot: true, auctions: true },
      hostId: "a",
      roomCode: "TEST",
      lastUpdated: NOW,
      rentFlags: {},
      lastPath: null,
      forceMoveAfterDebt: false,
    },
    {
      type: "start",
      players: players().map((p, i) => ({
        id: p.id,
        name: p.name,
        token: p.token,
        isBot: p.isBot,
        wallet: p.wallet,
        startingCash: cashOverride?.[i],
      })),
      mode: "normal",
      seed,
      hostId: "a",
      roomCode: "TEST",
    },
    ctx("a"),
  );
  assert.equal(started.ok, true);
  return started.state;
}

function ctx(actorId: string, dice?: [number, number]): ReduceCtx {
  return { actorId, now: NOW, diceOverride: dice };
}

function act(g: GameState, action: Action, actor: string, dice?: [number, number]): GameState {
  const r = reduce(g, action, ctx(actor, dice));
  assert.equal(r.ok, true, r.error);
  return r.state;
}

describe("tycoon engine", () => {
  it("starts with $1500 on GO", () => {
    const g = start();
    assert.equal(g.phase, "awaiting_roll");
    assert.equal(g.players[0]!.cash, 1500);
    assert.equal(g.players[0]!.position, 0);
    assert.equal(g.chanceDeck.length, 16);
    assert.equal(g.chestDeck.length, 17);
  });

  it("collects $200 for passing GO", () => {
    const g = act(start(), { type: "roll" }, "a", [6, 6]);
    // 12 steps from 0 lands on 12, does not pass GO extra
    assert.equal(g.players[0]!.position, 12);
    const g2 = act({ ...g, extraRoll: false, phase: "awaiting_roll", doublesCount: 0 }, { type: "roll" }, "a", [6, 6]);
    // 12 + 12 = 24, no GO
    assert.equal(g2.players[0]!.position, 24);
    const g3 = act({ ...g2, extraRoll: false, phase: "awaiting_roll", doublesCount: 0 }, { type: "roll" }, "a", [6, 6]);
    // 24+12=36
    assert.equal(g3.players[0]!.position, 36);
    const g4 = act({ ...g3, extraRoll: false, phase: "awaiting_roll", doublesCount: 0 }, { type: "roll" }, "a", [2, 2]);
    // 36+4 = 0 GO, collect 200
    assert.equal(g4.players[0]!.position, 0);
    assert.equal(g4.players[0]!.cash, 1700);
  });

  it("sends to jail on three doubles", () => {
    let g = start();
    g = act(g, { type: "roll" }, "a", [1, 1]);
    assert.equal(g.players[0]!.position, 2);
    assert.equal(g.phase, "card_drawn");
    g = act(g, { type: "acknowledge_card" }, "a");
    // may have moved; force next doubles from current
    g = { ...g, phase: "awaiting_roll", extraRoll: true, doublesCount: 1 };
    g = act(g, { type: "roll" }, "a", [2, 2]);
    g = { ...g, phase: "awaiting_roll", extraRoll: true, doublesCount: 2, pendingCard: null };
    g = act(g, { type: "roll" }, "a", [3, 3]);
    assert.equal(g.players[0]!.inJail, true);
    assert.equal(g.players[0]!.position, 10);
    assert.equal(g.extraRoll, false);
  });

  it("go-to-jail does not collect salary", () => {
    let g = start();
    g.players[0]!.position = 28;
    g = act(g, { type: "roll" }, "a", [1, 1]);
    assert.equal(g.players[0]!.position, 10);
    assert.equal(g.players[0]!.inJail, true);
    assert.equal(g.players[0]!.cash, 1500);
  });

  it("charges tax into the free-parking pot", () => {
    let g = start();
    g.players[0]!.position = 2;
    g = act(g, { type: "roll" }, "a", [1, 1]);
    assert.equal(g.players[0]!.position, 4);
    assert.equal(g.players[0]!.cash, 1300);
    assert.equal(g.pot, 200);
  });

  it("buys an unowned property", () => {
    let g = start();
    g = act(g, { type: "roll" }, "a", [1, 2]);
    assert.equal(g.phase, "awaiting_buy");
    assert.equal(g.players[0]!.position, 3);
    g = act(g, { type: "buy" }, "a");
    assert.equal(g.lots[3]!.ownerId, "a");
    assert.equal(g.players[0]!.cash, 1440);
  });

  it("pays doubled monopoly rent", () => {
    let g = start();
    g.lots[1]!.ownerId = "b";
    g.lots[3]!.ownerId = "b";
    g.players[0]!.position = 0;
    g = act(g, { type: "roll" }, "a", [1, 0 as unknown as number]);
    // diceOverride 1+0 is invalid die; use 1+2 to land on 3
    g = start();
    g.lots[1]!.ownerId = "b";
    g.lots[3]!.ownerId = "b";
    g = act(g, { type: "roll" }, "a", [1, 2]);
    assert.equal(g.players[0]!.position, 3);
    // Baltic base 4 * 2 monopoly = 8
    assert.equal(g.players[0]!.cash, 1492);
    assert.equal(g.players[1]!.cash, 1508);
  });

  it("enforces even-build across a color group", () => {
    const g = start();
    g.lots[6]!.ownerId = "a";
    g.lots[8]!.ownerId = "a";
    g.lots[9]!.ownerId = "a";
    g.phase = "post_move";
    assert.equal(hasMonopoly(g, "a", "lightblue"), true);
    assert.equal(canBuildOn(g, "a", 6).ok, true);
    const g2 = act(g, { type: "build", spaceId: 6 }, "a");
    assert.equal(g2.lots[6]!.houses, 1);
    assert.equal(canBuildOn(g2, "a", 6).ok, false);
    assert.equal(canBuildOn(g2, "a", 8).ok, true);
  });

  it("railroad rent scales 25/50/100/200 and chance doubles it", () => {
    const g = start();
    g.lots[5]!.ownerId = "b";
    g.lots[15]!.ownerId = "b";
    g.players[0]!.position = 5;
    g.rentFlags = { doubleRailroad: true };
    g.lastDiceTotal = 7;
    assert.equal(calcRent(g, 5, 7), 100);
    g.rentFlags = {};
    assert.equal(calcRent(g, 5, 7), 50);
    g.lots[25]!.ownerId = "b";
    g.lots[35]!.ownerId = "b";
    assert.equal(calcRent(g, 5, 7), 200);
  });

  it("utility rent is 4x or 10x dice", () => {
    const g = start();
    g.lots[12]!.ownerId = "b";
    assert.equal(calcRent(g, 12, 8), 32);
    g.lots[28]!.ownerId = "b";
    assert.equal(calcRent(g, 12, 8), 80);
    g.rentFlags = { utilityTen: true };
    g.lots[28]!.ownerId = null;
    assert.equal(calcRent(g, 12, 8), 80);
  });

  it("declining to buy opens an auction that can pass out unsold", () => {
    let g = start();
    g = act(g, { type: "roll" }, "a", [3, 3]);
    assert.equal(g.phase, "awaiting_buy");
    g = act(g, { type: "decline_buy" }, "a");
    assert.equal(g.phase, "auction");
    assert.ok(g.auction);
    // next player after lander is b
    assert.equal(g.auction!.awaitingId, "b");
    g = act(g, { type: "auction_pass" }, "b");
    g = act(g, { type: "auction_pass" }, "a");
    assert.equal(g.lots[6]!.ownerId, null);
  });

  it("transfers properties to the creditor on bankruptcy", () => {
    let g = start();
    g.lots[39]!.ownerId = "b";
    g.lots[39]!.houses = 5;
    g.players[0]!.position = 36;
    g.players[0]!.cash = 10;
    g = act(g, { type: "roll" }, "a", [1, 2]);
    assert.equal(g.phase, "awaiting_debt");
    g = act(g, { type: "declare_bankruptcy" }, "a");
    assert.equal(g.players[0]!.bankrupt, true);
    assert.equal(g.winnerId, "b");
    assert.equal(g.phase, "game_over");
  });

  it("returns lots to the bank when bankrupt to the bank", () => {
    let g = start();
    g.lots[1]!.ownerId = "a";
    g.players[0]!.position = 2;
    g.players[0]!.cash = 5;
    g = act(g, { type: "roll" }, "a", [1, 1]);
    assert.equal(g.phase, "awaiting_debt");
    g = act(g, { type: "declare_bankruptcy" }, "a");
    assert.equal(g.lots[1]!.ownerId, null);
    assert.equal(g.players[0]!.bankrupt, true);
  });

  it("will not let cash go negative on a jail fine", () => {
    let g = start();
    g.players[0]!.inJail = true;
    g.players[0]!.position = 10;
    g.players[0]!.cash = 20;
    g.phase = "jail_turn";
    g = act(g, { type: "jail_pay" }, "a");
    assert.equal(g.phase, "awaiting_debt");
    assert.equal(g.players[0]!.cash, 20);
    assert.ok(g.players[0]!.cash >= 0);
  });

  it("cycles a real shuffled deck instead of picking at random", () => {
    const g = start(42);
    const first = g.chanceDeck.slice();
    const g2 = start(42);
    assert.deepEqual(g2.chanceDeck, first);
    assert.equal(new Set(first).size, 16);
  });

  it("legal actions hide end-turn while extra roll is pending", () => {
    let g = start();
    g = act(g, { type: "roll" }, "a", [1, 1]);
    if (g.phase === "card_drawn") g = act(g, { type: "acknowledge_card" }, "a");
    if (g.phase === "awaiting_buy") g = act(g, { type: "decline_buy" }, "a");
    if (g.phase === "auction") {
      const a1 = g.auction!.awaitingId;
      g = act(g, { type: "auction_pass" }, a1);
      if (g.phase === "auction") {
        const a2 = g.auction!.awaitingId;
        g = act(g, { type: "auction_pass" }, a2);
      }
    }
    if (g.extraRoll && g.phase === "awaiting_roll") {
      const acts = legalActions(g, "a").map((a) => a.type);
      assert.ok(acts.includes("roll"));
      assert.ok(!acts.includes("end_turn"));
    }
  });

  it("bots always pick a legal action", () => {
    let g = start(99);
    for (let i = 0; i < 80; i++) {
      if (g.phase === "game_over") break;
      const actor =
        g.players.find((pl) => legalActions(g, pl.id).length > 0)?.id ?? g.players[g.currentPlayerIndex]!.id;
      const choice = chooseAction(g, actor);
      assert.ok(choice, `bot had no move in ${g.phase}`);
      const allowed = legalActions(g, actor);
      assert.ok(
        allowed.some((a) => a.type === choice.type),
        `illegal ${choice.type} in ${g.phase}`,
      );
      const r = reduce(g, choice, ctx(actor));
      assert.equal(
        r.ok,
        true,
        `${r.error} action=${JSON.stringify(choice)} phase=${g.phase} pos=${g.players.find((x) => x.id === actor)?.position} land=${g.landedSpaceId}`,
      );
      g = r.state;
    }
  });

  it("clears rentFlags on awaiting_buy so an extra roll does not double another railroad", () => {
    let g = start();
    g.rentFlags = { doubleRailroad: true };
    g.doublesCount = 1;
    g.players[0]!.position = 3;
    g.lots[15]!.ownerId = "b";
    g = act(g, { type: "roll" }, "a", [1, 1]);
    assert.equal(g.players[0]!.position, 5);
    assert.equal(g.phase, "awaiting_buy");
    assert.deepEqual(g.rentFlags, {});
    assert.equal(g.extraRoll, true);
    g = act(g, { type: "buy" }, "a");
    assert.equal(g.phase, "awaiting_roll");
    assert.deepEqual(g.rentFlags, {});
    const cashBefore = g.players[0]!.cash;
    g = act(g, { type: "roll" }, "a", [6, 4]);
    assert.equal(g.players[0]!.position, 15);
    assert.equal(g.players[0]!.cash, cashBefore - 25);
    assert.equal(g.players[1]!.cash, 1525);
  });

  it("jail_pay with $20 cash enters awaiting_debt and does not go negative", () => {
    let g = start();
    g.players[0]!.inJail = true;
    g.players[0]!.position = 10;
    g.players[0]!.cash = 20;
    g.phase = "jail_turn";
    const types = legalActions(g, "a").map((a) => a.type);
    assert.ok(types.includes("jail_pay"));
    g = act(g, { type: "jail_pay" }, "a");
    assert.equal(g.phase, "awaiting_debt");
    assert.equal(g.players[0]!.cash, 20);
    assert.equal(g.pendingDebt?.amount, 50);
  });

  it("bankruptcy to a player keeps mortgaged lots mortgaged and charges 10% interest", () => {
    let g = start();
    g.lots[1]!.ownerId = "a";
    g.lots[1]!.mortgaged = true;
    g.lots[39]!.ownerId = "b";
    g.lots[39]!.houses = 5;
    g.players[0]!.position = 36;
    g.players[0]!.cash = 10;
    g.players[1]!.cash = 1500;
    g = act(g, { type: "roll" }, "a", [1, 2]);
    assert.equal(g.phase, "awaiting_debt");
    g = act(g, { type: "declare_bankruptcy" }, "a");
    assert.equal(g.players[0]!.bankrupt, true);
    assert.equal(g.lots[1]!.ownerId, "b");
    assert.equal(g.lots[1]!.mortgaged, true);
    assert.equal(g.players[1]!.cash, 1500 + 10 - 3);
    assert.equal(g.pot, 0);
  });

  it("honors startingCash override and defaults others to 1500", () => {
    const g = start(1, [2000, undefined]);
    assert.equal(g.players[0]!.cash, 2000);
    assert.equal(g.players[1]!.cash, 1500);
  });

  it("cannot put 2 houses on one lot while another in the set has 0", () => {
    const g = start();
    g.lots[1]!.ownerId = "a";
    g.lots[3]!.ownerId = "a";
    g.phase = "post_move";
    const g2 = act(g, { type: "build", spaceId: 1 }, "a");
    assert.equal(g2.lots[1]!.houses, 1);
    assert.equal(g2.lots[3]!.houses, 0);
    assert.equal(canBuildOn(g2, "a", 1).ok, false);
    const r = reduce(g2, { type: "build", spaceId: 1 }, ctx("a"));
    assert.equal(r.ok, false);
    assert.equal(g2.lots[1]!.houses, 1);
    assert.equal(canBuildOn(g2, "a", 3).ok, true);
  });

  it("refuses bankruptcy while a mortgage still covers the debt", () => {
    let g = start();
    g.lots[1]!.ownerId = "a";
    g.players[0]!.position = 2;
    g.players[0]!.cash = 180;
    g = act(g, { type: "roll" }, "a", [1, 1]);
    assert.equal(g.phase, "awaiting_debt");
    assert.equal(g.pendingDebt?.amount, 200);
    const types = legalActions(g, "a").map((a) => a.type);
    assert.ok(types.includes("mortgage"));
    assert.ok(!types.includes("declare_bankruptcy"));
    const refused = reduce(g, { type: "declare_bankruptcy" }, ctx("a"));
    assert.equal(refused.ok, false);
    g = act(g, { type: "mortgage", spaceId: 1 }, "a");
    assert.equal(g.players[0]!.cash, 10); // The explicit mortgage also settles the tax.
    assert.notEqual(g.phase, "awaiting_debt");
    assert.equal(g.players[0]!.bankrupt, false);
  });

  it("birthday puts a broke player in debt instead of taking a partial chip", () => {
    let g = start();
    g.phase = "card_drawn";
    g.pendingCard = { deck: "chest", cardId: "cc-bday" };
    g.players[1]!.cash = 3;
    g = act(g, { type: "acknowledge_card" }, "a");
    assert.equal(g.phase, "awaiting_debt");
    assert.equal(g.pendingDebt?.playerId, "b");
    assert.equal(g.pendingDebt?.amount, 10);
    assert.equal(g.pendingDebt?.creditorId, "a");
    assert.equal(g.players[1]!.cash, 3);
    assert.equal(g.players[0]!.cash, 1500);
  });

  it("sells a whole hotel set when the bank cannot break a hotel", () => {
    let g = start();
    g.phase = "post_move";
    g.housesBank = 2;
    g.lots[1]!.ownerId = "a";
    g.lots[1]!.houses = 5;
    g.lots[3]!.ownerId = "a";
    g.lots[3]!.houses = 5;
    g.players[0]!.cash = 0;
    const hotels = g.hotelsBank;
    g = act(g, { type: "sell_building", spaceId: 1 }, "a");
    assert.equal(g.lots[1]!.houses, 0);
    assert.equal(g.lots[3]!.houses, 0);
    assert.equal(g.players[0]!.cash, 250);
    assert.equal(g.hotelsBank, hotels + 2);
    assert.equal(g.housesBank, 2);
  });

  it("auctions deeds unmortgaged when a player goes broke to the bank", () => {
    let g = startMany(["a", "b", "c"], true);
    g.lots[1]!.ownerId = "a";
    g.lots[3]!.ownerId = "a";
    g.lots[3]!.mortgaged = true;
    g.players[0]!.position = 2;
    g.players[0]!.cash = 5;
    g = act(g, { type: "roll" }, "a", [1, 1]);
    assert.equal(g.phase, "awaiting_debt");
    g = act(g, { type: "declare_bankruptcy" }, "a");
    assert.equal(g.players[0]!.bankrupt, true);
    assert.notEqual(g.phase, "game_over");
    assert.equal(g.phase, "auction");
    assert.equal(g.auction!.spaceId, 1);
    assert.equal(g.lots[1]!.ownerId, null);
    assert.equal(g.lots[1]!.mortgaged, false);
    assert.equal(g.lots[3]!.ownerId, null);
    assert.equal(g.lots[3]!.mortgaged, false);
    const first = g.auction!.awaitingId;
    g = act(g, { type: "auction_pass" }, first);
    if (g.phase === "auction" && g.auction!.spaceId === 1) {
      g = act(g, { type: "auction_pass" }, g.auction!.awaitingId);
    }
    assert.equal(g.phase, "auction");
    assert.equal(g.auction!.spaceId, 3);
  });

  it("lets a creditor keep or lift a mortgaged deed after bankruptcy", () => {
    let g = startMany(["a", "b", "c"], true);
    g.lots[1]!.ownerId = "a";
    g.lots[1]!.mortgaged = true;
    g.lots[39]!.ownerId = "b";
    g.lots[39]!.houses = 5;
    g.players[0]!.position = 36;
    g.players[0]!.cash = 10;
    g.players[1]!.cash = 1500;
    g = act(g, { type: "roll" }, "a", [1, 2]);
    g = act(g, { type: "declare_bankruptcy" }, "a");
    assert.equal(g.phase, "mortgage_decision");
    assert.equal(g.lots[1]!.ownerId, "b");
    assert.equal(g.lots[1]!.mortgaged, true);
    assert.equal(g.players[1]!.cash, 1510);
    g = act(g, { type: "mortgage_keep" }, "b");
    assert.equal(g.lots[1]!.mortgaged, true);
    assert.equal(g.players[1]!.cash, 1507);
    assert.notEqual(g.phase, "mortgage_decision");

    let lifted = startMany(["a", "b", "c"], true);
    lifted.lots[1]!.ownerId = "a";
    lifted.lots[1]!.mortgaged = true;
    lifted.lots[39]!.ownerId = "b";
    lifted.lots[39]!.houses = 5;
    lifted.players[0]!.position = 36;
    lifted.players[0]!.cash = 10;
    lifted = act(lifted, { type: "roll" }, "a", [1, 2]);
    lifted = act(lifted, { type: "declare_bankruptcy" }, "a");
    lifted = act(lifted, { type: "mortgage_lift" }, "b");
    assert.equal(lifted.lots[1]!.mortgaged, false);
    assert.equal(lifted.lots[1]!.ownerId, "b");
    assert.equal(lifted.players[1]!.cash, 1510 - 33);
  });

  it("charges 10% when a mortgaged deed is traded", () => {
    let g = start();
    g.phase = "post_move";
    g.lots[1]!.ownerId = "a";
    g.lots[1]!.mortgaged = true;
    g.lots[3]!.ownerId = "b";
    g = act(g, { type: "propose_trade", toId: "b", offerCash: 0, offerProps: [1], requestCash: 0, requestProps: [3] }, "a");
    g = act(g, { type: "respond_trade", accept: true }, "b");
    assert.equal(g.phase, "mortgage_decision");
    assert.equal(g.mortgageQueue?.[0]?.playerId, "b");
    assert.equal(g.lots[1]!.ownerId, "b");
    g = act(g, { type: "mortgage_keep" }, "b");
    assert.equal(g.lots[1]!.mortgaged, true);
    assert.equal(g.players[1]!.cash, 1500 - 3);
    assert.equal(g.lots[3]!.ownerId, "a");
  });

  it("shot clock declines a buy only after the bar expires", () => {
    let g = start();
    g = act(g, { type: "roll" }, "a", [1, 2]);
    assert.equal(g.turnDeadline, NOW + 90_000);
    assert.equal(g.phase, "awaiting_buy");
    const early = reduce(g, { type: "shot_clock" }, ctx("a"));
    assert.equal(early.ok, false);
    g = { ...g, turnDeadline: NOW - 1 };
    g = act(g, { type: "shot_clock" }, "a");
    assert.equal(g.phase, "auction");
  });

  it("lets a player rename their own seat without giving them clock time", () => {
    let g = start();
    g = act(g, { type: "roll" }, "a", [1, 2]);
    const deadline = g.turnDeadline;
    // "b" is not the turn actor, but may still rename themselves.
    const r = reduce(g, { type: "rename", name: "  Bea the Bold  " }, ctx("b"));
    assert.equal(r.ok, true);
    if (!r.ok) return;
    g = r.state;
    assert.equal(g.players.find((p) => p.id === "b")!.name, "Bea the Bold");
    assert.equal(g.players.find((p) => p.id === "a")!.name, "Ada");
    assert.equal(g.turnDeadline, deadline);
  });
});

describe("ownership, controlled events and obligation recovery", () => {
  it("detects purchase completion once and derives benefits immediately from deeds", () => {
    let g = startMany(["a", "b", "c"]);
    g.lots[1]!.ownerId = "a";
    g = act(g, { type: "roll" }, "a", [1, 2]);
    g = act(g, { type: "buy" }, "a");
    assert.equal(hasMonopoly(g, "a", "brown"), true);
    assert.equal(calcRent(g, 3, 3), 8);
    assert.equal(canBuildOn(g, "a", 1).ok, true);
    assert.equal(g.log.filter((row) => row.text.includes("completes the brown")).length, 1);
    g = act(g, { type: "end_turn" }, "a");
    assert.equal(g.log.filter((row) => row.text.includes("completes the brown")).length, 1);
  });

  it("recomputes group completion and loss on trades without stale benefits", () => {
    let g = startMany(["a", "b", "c"]);
    g.lots[1]!.ownerId = "a";
    g.lots[3]!.ownerId = "b";
    g = act(g, { type: "propose_trade", toId: "b", offerCash: 0, offerProps: [], requestCash: 0, requestProps: [3] }, "a");
    g = act(g, { type: "respond_trade", accept: true }, "b");
    assert.equal(g.phase, "awaiting_roll");
    assert.equal(hasMonopoly(g, "a", "brown"), true);
    assert.equal(calcRent(g, 1, 3), 4);
    g = act(g, { type: "propose_trade", toId: "b", offerCash: 0, offerProps: [3], requestCash: 0, requestProps: [] }, "a");
    g = act(g, { type: "respond_trade", accept: true }, "b");
    assert.equal(hasMonopoly(g, "a", "brown"), false);
    assert.equal(calcRent(g, 1, 3), 2);
    assert.equal(canBuildOn(g, "a", 1).ok, false);
  });

  it("completes a group through auction and bankruptcy transfers", () => {
    let g = startMany(["a", "b", "c"], true);
    g.lots[1]!.ownerId = "b";
    g = act(g, { type: "roll" }, "a", [1, 2]);
    g = act(g, { type: "decline_buy" }, "a");
    g = act(g, { type: "auction_bid", amount: 5 }, "b");
    g = act(g, { type: "auction_pass" }, "c");
    g = act(g, { type: "auction_pass" }, "a");
    assert.equal(hasMonopoly(g, "b", "brown"), true);
    assert.equal(g.log.filter((row) => row.text.includes("completes the brown")).length, 1);

    g = startMany(["a", "b", "c"], true);
    g.lots[1]!.ownerId = "a";
    g.lots[3]!.ownerId = "b";
    g.players[0]!.cash = 0;
    g.phase = "awaiting_debt";
    g.pendingDebt = { playerId: "a", amount: 100, creditorId: "b", reason: "rent" };
    g = act(g, { type: "declare_bankruptcy" }, "a");
    assert.equal(hasMonopoly(g, "b", "brown"), true);
    assert.equal(g.currentPlayerIndex, 1);
    assert.equal(g.phase, "awaiting_roll");
  });

  it("rejects developed requested deeds, duplicate deeds and unsafe cash atomically", () => {
    const g = startMany(["a", "b", "c"]);
    g.lots[1]!.ownerId = "b";
    g.lots[3]!.ownerId = "b";
    g.lots[1]!.houses = 1;
    const base: Extract<Action, { type: "propose_trade" }> = { type: "propose_trade", toId: "b", offerCash: 0, offerProps: [], requestCash: 0, requestProps: [3] };
    for (const action of [base, { ...base, requestProps: [3, 3] }, { ...base, offerCash: NaN }, { ...base, offerCash: 0.5 }]) {
      const r = reduce(g, action, ctx("a"));
      assert.equal(r.ok, false);
      assert.strictEqual(r.state, g);
    }
    assert.equal(reduce(g, { ...base, requestProps: [] }, ctx("c")).ok, false);
  });

  it("revalidates both sides at acceptance instead of trusting a stored offer", () => {
    const initial = startMany(["a", "b", "c"]);
    initial.lots[1]!.ownerId = "a";
    initial.lots[3]!.ownerId = "b";
    const offer = act(initial, { type: "propose_trade", toId: "b", offerCash: 10, offerProps: [1], requestCash: 0, requestProps: [3] }, "a");
    for (const change of [
      (g: GameState) => { g.lots[1]!.ownerId = "c"; },
      (g: GameState) => { g.lots[3]!.houses = 1; },
      (g: GameState) => { g.players[0]!.bankrupt = true; },
    ]) {
      const g = structuredClone(offer);
      change(g);
      const r = reduce(g, { type: "respond_trade", accept: true }, ctx("b"));
      assert.equal(r.ok, false);
      assert.strictEqual(r.state, g);
      assert.equal(g.players[1]!.cash, 1500);
    }
  });

  it("returns to the exact pre-trade phase on decline, cancellation and mortgage choices", () => {
    for (const phase of ["awaiting_roll", "post_move", "jail_turn"] as const) {
      for (const end of ["decline", "cancel", "keep", "lift", "surrender"] as const) {
        let g = startMany(["a", "b", "c"]);
        g.phase = phase;
        g.players[0]!.inJail = phase === "jail_turn";
        g.lots[1]!.ownerId = "a";
        g.lots[1]!.mortgaged = true;
        g = act(g, { type: "propose_trade", toId: "b", offerCash: 0, offerProps: [1], requestCash: 0, requestProps: [] }, "a");
        if (end === "cancel") g = act(g, { type: "cancel_trade" }, "a");
        else {
          g = act(g, { type: "respond_trade", accept: end !== "decline" }, "b");
          if (end === "keep" || end === "lift" || end === "surrender") {
            g = act(g, { type: `mortgage_${end}` }, "b");
            while (g.phase === "auction") g = act(g, { type: "auction_pass" }, g.auction!.awaitingId);
          }
        }
        assert.equal(g.phase, phase, `${phase}/${end}`);
        assert.equal(g.players[0]!.inJail, phase === "jail_turn");
      }
    }
  });

  it("keeps every registry event deterministic and nonnegative, including repairs and chained movement", () => {
    assert.equal(new Set(CARDS.map((c) => c.id)).size, CARDS.length);
    assert.equal(deckIds("chance").length, 16);
    assert.equal(deckIds("chest").length, 17);
    for (const card of CARDS) {
      const g = startMany(["a", "b", "c"]);
      g.phase = "card_drawn";
      g.pendingCard = { deck: card.deck, cardId: card.id };
      g.players[0]!.position = card.deck === "chance" ? 36 : 33;
      g.players.forEach((p) => { p.cash = 3; });
      g.lots[1]!.ownerId = "a";
      g.lots[1]!.houses = 1;
      g.lots[3]!.ownerId = "a";
      g.lots[3]!.houses = 5;
      const a = reduce(g, { type: "acknowledge_card" }, ctx("a"));
      const b = reduce(structuredClone(g), { type: "acknowledge_card" }, ctx("a"));
      assert.equal(a.ok, true, card.id);
      assert.deepEqual(a, b, card.id);
      assert.ok(a.state.players.every((p) => Number.isSafeInteger(p.cash) && p.cash >= 0), card.id);
      assert.equal(g.pendingCard.cardId, card.id, "input state is immutable");
    }
  });

  it("applies a Bank event only once, and fines defer instead of overdrawing", () => {
    let g = startMany(["a", "b", "c"]);
    const card = CARDS.find((c) => c.effect.kind === "money" && c.effect.amount > 0)!;
    g.phase = "card_drawn";
    g.pendingCard = { deck: card.deck, cardId: card.id };
    g = act(g, { type: "acknowledge_card" }, "a");
    const paid = g.players[0]!.cash;
    const replay = reduce(g, { type: "acknowledge_card" }, ctx("a"));
    assert.equal(replay.ok, false);
    assert.equal(replay.state.players[0]!.cash, paid);
    const fine = CARDS.find((c) => c.effect.kind === "money" && c.effect.amount < 0)!;
    g.phase = "card_drawn";
    g.players[0]!.cash = 1;
    g.pendingCard = { deck: fine.deck, cardId: fine.id };
    g = act(g, { type: "acknowledge_card" }, "a");
    assert.equal(g.phase, "awaiting_debt");
    assert.equal(g.players[0]!.cash, 1);
    assert.equal(g.pendingCard, null);
  });

  it("resumes collect-each debts after bankruptcy and mortgage choices without losing later payments", () => {
    let g = startMany(["a", "b", "c", "d"]);
    g.phase = "card_drawn";
    g.extraRoll = true;
    g.pendingCard = { deck: "chest", cardId: "cc-bday" };
    g.players[1]!.cash = 3;
    g.lots[1]!.ownerId = "b";
    g.lots[1]!.mortgaged = true;
    g.players[2]!.cash = 0;
    g.lots[3]!.ownerId = "c";
    g = act(g, { type: "acknowledge_card" }, "a");
    assert.equal(g.players[0]!.cash, 1510); // D paid immediately.
    g = act(g, { type: "declare_bankruptcy" }, "b");
    assert.equal(g.phase, "mortgage_decision");
    g = act(g, { type: "mortgage_keep" }, "a");
    assert.equal(g.pendingDebt?.playerId, "c");
    g = act(g, { type: "mortgage", spaceId: 3 }, "c");
    assert.equal(g.players[0]!.cash, 1520); // +3 recovered, -3 interest, +10 C.
    assert.equal(g.players[2]!.cash, 20);
    assert.equal(g.players[1]!.cash, 0);
    assert.equal(g.players[1]!.bankrupt, true);
    assert.equal(g.pendingDebt, null);
    assert.deepEqual(g.debtQueue, []);
    assert.equal(g.phase, "awaiting_roll");
    assert.equal(g.currentPlayerIndex, 0);
    assert.deepEqual(legalActions(g, "b"), []);
    assert.equal(reduce(g, { type: "declare_bankruptcy" }, ctx("b")).ok, false);
    assert.equal(reduce(g, { type: "mortgage", spaceId: 1 }, ctx("b")).ok, false);
  });

  it("distributes recovered Chairman cash to valid creditors, not the jackpot", () => {
    let g = startMany(["a", "b", "c"]);
    g.phase = "card_drawn";
    g.pendingCard = { deck: "chance", cardId: "ch-chair" };
    g.players[0]!.cash = 11;
    g = act(g, { type: "acknowledge_card" }, "a");
    assert.equal(g.pendingDebt?.amount, 100);
    assert.equal(raisableCash(g, "a"), 11);
    g = act(g, { type: "declare_bankruptcy" }, "a");
    assert.equal(g.players[1]!.cash, 1506);
    assert.equal(g.players[2]!.cash, 1505);
    assert.equal(g.pot, 0);
    assert.equal(g.currentPlayerIndex, 1);
    assert.equal(g.players.length, 3);
    assert.equal(assetValue(g, g.players[0]!), 0);
    assert.equal(g.players.reduce((sum, p) => sum + p.cash, 0), 3011);
  });

  it("preserves a replaced creditor identity in a pending obligation", () => {
    let g = startMany(["a", "b", "c"]);
    g.phase = "awaiting_debt";
    g.pendingDebt = { playerId: "a", creditorId: "b", amount: 10, reason: "card" };
    g = act(g, { type: "replace_slot", playerId: "new-b", name: "New B", token: "car", wallet: "new-b" }, "a");
    assert.equal(g.pendingDebt?.creditorId, "new-b");
    g = act(g, { type: "pay_debt" }, "a");
    assert.equal(g.players[1]!.cash, 1510);
    assert.equal(g.pot, 0);
  });

  it("finishes bank auctions, skips eliminated seats and locks final holdings against repeat processing", () => {
    let g = startMany(["a", "b", "c"], true);
    g.lots[1]!.ownerId = "a";
    g.lots[3]!.ownerId = "a";
    g.lots[3]!.mortgaged = true;
    g.players[0]!.cash = 1;
    g.phase = "awaiting_debt";
    g.pendingDebt = { playerId: "a", creditorId: "bank", amount: 200, reason: "tax" };
    g = act(g, { type: "declare_bankruptcy" }, "a");
    for (const id of [1, 3]) {
      assert.equal(g.auction?.spaceId, id);
      assert.ok(!g.auction?.remaining.includes("a"));
      g = act(g, { type: "auction_bid", amount: 5 }, "b");
      g = act(g, { type: "auction_pass" }, "c");
    }
    assert.equal(g.currentPlayerIndex, 1);
    assert.equal(g.phase, "awaiting_roll");
    assert.equal(assetValue(g, g.players[1]!), 1610);
    g = act(g, { type: "roll" }, "b", [1, 2]);
    g = act(g, { type: "end_turn" }, "b");
    assert.equal(g.currentPlayerIndex, 2);
    g.players[2]!.cash = 0;
    g.phase = "awaiting_debt";
    g.pendingDebt = { playerId: "c", creditorId: "b", amount: 100, reason: "rent" };
    g = act(g, { type: "declare_bankruptcy" }, "c");
    assert.equal(g.phase, "game_over");
    assert.equal(g.winnerId, "b");
    assert.equal(g.players.length, 3);
    assert.equal(assetValue(g, g.players[0]!), 0);
    assert.equal(assetValue(g, g.players[1]!), 1610);
    assert.equal(assetValue(g, g.players[2]!), 0);
    assert.equal(g.turnDeadline, null);
    assert.ok(g.log.some((row) => row.text.includes("A goes bankrupt")));
    for (const action of [{ type: "declare_bankruptcy" }, { type: "pay_debt" }, { type: "replace_slot", playerId: "new", name: "New", token: "dog", wallet: "new" }] as Action[]) {
      const replay = reduce(g, action, ctx("c"));
      assert.equal(replay.ok, false);
      assert.strictEqual(replay.state, g);
    }
  });
});

describe("trading Get Out of Jail Free cards", () => {
  function withCards() {
    let g = startMany(["a", "b", "c"]);
    // Exercise the real draw path: held cards must leave their source decks.
    g.players[0]!.position = 4;
    g.chanceDeck = ["ch-goojf", ...g.chanceDeck.filter((id) => id !== "ch-goojf")];
    g = act(g, { type: "roll" }, "a", [1, 2]);
    g = act(g, { type: "acknowledge_card" }, "a");
    g.currentPlayerIndex = 1;
    g.phase = "awaiting_roll";
    g.chestDeck = ["cc-goojf", ...g.chestDeck.filter((id) => id !== "cc-goojf")];
    g = act(g, { type: "roll" }, "b", [1, 1]);
    g = act(g, { type: "acknowledge_card" }, "b");
    g.currentPlayerIndex = 0;
    g.extraRoll = false;
    g.phase = "awaiting_roll";
    return g;
  }
  const offer: Extract<Action, { type: "propose_trade" }> = { type: "propose_trade", toId: "b", offerCash: 0, offerProps: [], requestCash: 50, requestProps: [], offerJailCards: 1, requestJailCards: 0 };

  it("transfers held cards for match cash once and returns the exact origin on use", () => {
    let g = withCards();
    g = act(g, offer, "a");
    g = act(g, { type: "respond_trade", accept: true }, "b");
    assert.equal(g.players[0]!.cash, 1550);
    assert.equal(g.players[1]!.cash, 1450);
    assert.deepEqual(g.players[0]!.jailFreeFrom, []);
    assert.deepEqual(g.players[1]!.jailFreeFrom, ["chest", "chance"]);
    assert.equal(g.players[1]!.jailFreeCards, 2);
    assert.ok(!g.chanceDeck.includes("ch-goojf"));
    assert.ok(!g.chestDeck.includes("cc-goojf"));
    const replay = reduce(g, { type: "respond_trade", accept: true }, ctx("b"));
    assert.equal(replay.ok, false);
    assert.strictEqual(replay.state, g);
    g.currentPlayerIndex = 1;
    g.phase = "jail_turn";
    g.players[1]!.inJail = true;
    g = act(g, { type: "jail_use_card" }, "b");
    assert.equal(g.chanceDeck.filter((id) => id === "ch-goojf").length, 1);
    assert.ok(!g.chestDeck.includes("cc-goojf"));
    assert.deepEqual(g.players[1]!.jailFreeFrom, ["chest"]);
  });

  it("exchanges both cards simultaneously without returning the just-received card", () => {
    let g = withCards();
    g = act(g, { ...offer, requestCash: 0, requestJailCards: 1 }, "a");
    g = act(g, { type: "respond_trade", accept: true }, "b");
    assert.deepEqual(g.players[0]!.jailFreeFrom, ["chest"]);
    assert.deepEqual(g.players[1]!.jailFreeFrom, ["chance"]);
    assert.equal(g.players.reduce((sum, p) => sum + p.jailFreeCards, 0), 2);
    assert.ok(!g.chanceDeck.includes("ch-goojf"));
    assert.ok(!g.chestDeck.includes("cc-goojf"));
  });

  it("declining, cancellation, unavailable counts and stale holdings never transfer cards or cash", () => {
    const initial = withCards();
    for (const end of ["decline", "cancel"] as const) {
      let g = act(initial, offer, "a");
      g = end === "decline" ? act(g, { type: "respond_trade", accept: false }, "b") : act(g, { type: "cancel_trade" }, "a");
      assert.deepEqual(g.players.map((p) => p.jailFreeFrom), initial.players.map((p) => p.jailFreeFrom));
      assert.deepEqual(g.players.map((p) => p.cash), initial.players.map((p) => p.cash));
    }
    for (const count of [-1, 0.5, NaN, 2, 3]) assert.equal(reduce(initial, { ...offer, offerJailCards: count }, ctx("a")).ok, false);
    const proposed = act(initial, offer, "a");
    proposed.players[0]!.jailFreeCards = 0;
    proposed.players[0]!.jailFreeFrom = [];
    const rejected = reduce(proposed, { type: "respond_trade", accept: true }, ctx("b"));
    assert.equal(rejected.ok, false);
    assert.strictEqual(rejected.state, proposed);
    assert.equal(proposed.players[1]!.cash, 1500);
  });

  it("does not invent missing legacy provenance or let bots give away cards as valueless", () => {
    const initial = withCards();
    const legacy = structuredClone(initial);
    delete legacy.players[0]!.jailFreeFrom;
    assert.equal(reduce(legacy, offer, ctx("a")).ok, false);
    let cashOnly = act(legacy, { ...offer, offerJailCards: 0 }, "a");
    cashOnly = act(cashOnly, { type: "respond_trade", accept: true }, "b");
    assert.equal(cashOnly.players[0]!.jailFreeCards, 1);
    const steal = act(initial, { ...offer, offerJailCards: 0, requestCash: 0, requestJailCards: 1 }, "a");
    assert.deepEqual(chooseAction(steal, "b"), { type: "respond_trade", accept: false });
  });
});

function startMany(ids: string[], allHuman = false): GameState {
  const tokens = ["hat", "car", "dog", "cat"] as const;
  const r = reduce(
    emptyLobby({ hostId: ids[0]!, roomCode: "TEST", now: NOW }),
    {
      type: "start",
      players: ids.map((id, i) => ({
        id,
        name: id.toUpperCase(),
        token: tokens[i] ?? "hat",
        isBot: !allHuman && i > 0,
        wallet: id,
      })),
      mode: "normal",
      seed: 1,
      hostId: ids[0]!,
      roomCode: "TEST",
    },
    ctx(ids[0]!),
  );
  assert.equal(r.ok, true, r.error);
  return r.state;
}

describe("ending criteria and voluntary forfeit", () => {
  const at = (actorId: string, now = NOW): ReduceCtx => ({ actorId, now });

  function startMulti(
    seats: Array<{ id: string; isBot?: boolean }>,
    bankruptcyLimit?: number,
  ): GameState {
    const tokens = ["hat", "car", "dog", "cat", "shoe"] as const;
    const r = reduce(
      emptyLobby({ hostId: seats[0]!.id, roomCode: "END1", now: NOW }),
      {
        type: "start",
        players: seats.map((s, i) => ({
          id: s.id,
          name: s.id.toUpperCase(),
          token: tokens[i] ?? "hat",
          isBot: Boolean(s.isBot),
          wallet: s.id,
        })),
        mode: "normal",
        seed: 7,
        houseRules: bankruptcyLimit != null ? { bankruptcyLimit } : undefined,
        hostId: seats[0]!.id,
        roomCode: "END1",
      },
      at(seats[0]!.id),
    );
    assert.equal(r.ok, true, r.error);
    return r.state;
  }

  it("clamps bankruptcyLimit to starting seats minus one and ends after N bankruptcies by highest net worth", () => {
    const clamped = startMulti([{ id: "a" }, { id: "b" }, { id: "c" }], 4);
    assert.equal(clamped.houseRules.bankruptcyLimit, 2);

    // 3-player game ending after 1 bankruptcy: highest remaining net worth wins immediately
    let g = startMulti([{ id: "a" }, { id: "b" }, { id: "c" }], 1);
    g.players[0]!.cash = 0;
    g.players[1]!.cash = 1200;
    g.players[2]!.cash = 1900;
    g.phase = "awaiting_debt";
    g.pendingDebt = { playerId: "a", amount: 500, creditorId: "bank", reason: "tax" };
    const r = reduce(g, { type: "declare_bankruptcy" }, at("a", NOW + 1000));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.state.phase, "game_over");
    assert.equal(r.state.winnerId, "c");

    // 4-player game ending after 2 eliminations: 1st elimination continues, 2nd ends it
    let g4 = startMulti([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }], 2);
    g4.players[0]!.cash = 0;
    g4.players[1]!.cash = 1800;
    g4.players[2]!.cash = 1400;
    g4.players[3]!.cash = 1800; // tied with b -> seat order breaks tie in favor of b
    g4.phase = "awaiting_debt";
    g4.pendingDebt = { playerId: "a", amount: 200, creditorId: "bank", reason: "tax" };
    const afterOne = reduce(g4, { type: "declare_bankruptcy" }, at("a", NOW + 1000));
    assert.equal(afterOne.ok, true, afterOne.error);
    assert.notEqual(afterOne.state.phase, "game_over");

    const afterTwo = reduce(afterOne.state, { type: "forfeit" }, at("c", NOW + 2000));
    assert.equal(afterTwo.ok, true, afterTwo.error);
    assert.equal(afterTwo.state.phase, "game_over");
    assert.equal(afterTwo.state.winnerId, "b");
  });

  it("liquidates forfeited assets at mortgage value and half-cost buildings without double-paying mortgaged deeds, splitting equally across remaining players (including bots) and the bank", () => {
    // 4 seats: 2 humans + 2 bots. Player "a" forfeits.
    // Remaining entities: b (human), bot1 (bot), bot2 (bot), bank => 4 entities.
    const g = startMulti([{ id: "a" }, { id: "b" }, { id: "bot1", isBot: true }, { id: "bot2", isBot: true }], 0);
    g.players[0]!.cash = 103;
    g.players[0]!.jailFreeCards = 1;
    g.players[0]!.jailFreeFrom = ["chance"];
    g.chanceDeck = g.chanceDeck.filter((id) => id !== "ch-goojf");
    // Space 1 (price 60, mortgage 30, houseCost 50 -> half 25): unmortgaged with 2 houses => 30 + 50 = 80
    g.lots[1] = { ownerId: "a", houses: 2, mortgaged: false };
    g.housesBank -= 2;
    // Space 3 (price 60, mortgage 30, houseCost 50 -> half 25): hotel (houses=5) => 30 + 125 = 155
    g.lots[3] = { ownerId: "a", houses: 5, mortgaged: false };
    g.hotelsBank -= 1;
    // Space 5 (Railroad, price 200, mortgage 100): already mortgaged => 0 (no double payout!)
    g.lots[5] = { ownerId: "a", houses: 0, mortgaged: true };
    // Total liquidated = 103 + 80 + 155 + 0 = 338
    // Entities = 3 remaining players + bank = 4 => share = floor(338/4) = 84, remainder = 2, bankShare = 86

    const housesBefore = g.housesBank;
    const hotelsBefore = g.hotelsBank;
    const r = reduce(g, { type: "forfeit" }, at("a", NOW + 1000));
    assert.equal(r.ok, true, r.error);
    const next = r.state;
    const a = next.players[0]!;
    assert.equal(a.bankrupt, true);
    assert.equal(a.forfeited, true);
    assert.equal(a.cash, 0);
    assert.equal(a.jailFreeCards, 0);
    assert.ok(next.chanceDeck.includes("ch-goojf"));
    assert.equal(next.lots[1]!.ownerId, null);
    assert.equal(next.lots[1]!.houses, 0);
    assert.equal(next.lots[3]!.ownerId, null);
    assert.equal(next.lots[3]!.houses, 0);
    assert.equal(next.lots[5]!.ownerId, null);
    assert.equal(next.lots[5]!.mortgaged, false);
    assert.equal(next.housesBank, housesBefore + 2);
    assert.equal(next.hotelsBank, hotelsBefore + 1);

    assert.equal(a.voluntaryForfeit?.holdings.total, 338);
    assert.equal(a.voluntaryForfeit?.share, 84);
    assert.equal(a.voluntaryForfeit?.remainder, 2);
    assert.equal(a.voluntaryForfeit?.bankShare, 86);
    assert.equal(next.forfeitureBankCash, 86);
    assert.equal(next.pot, 0);
    // Every remaining player (including bots) received 84 MM
    assert.equal(next.players[1]!.cash, 1584);
    assert.equal(next.players[2]!.cash, 1584);
    assert.equal(next.players[3]!.cash, 1584);
    // Exact conservation
    assert.equal(3 * 84 + 86, 338);
    // Bots cannot forfeit
    assert.equal(reduce(next, { type: "forfeit" }, at("bot1", NOW + 2000)).ok, false);
    // Already forfeited player cannot forfeit again
    assert.equal(reduce(next, { type: "forfeit" }, at("a", NOW + 2000)).ok, false);
  });

  it("preserves turn clock on out-of-turn forfeit and keeps auctions open for un-bid final bidder", () => {
    const g = startMulti([{ id: "a" }, { id: "b" }, { id: "c" }], 0);
    g.turnDeadline = NOW + 50_000;
    // Out-of-turn forfeit by c does not reset a's clock
    const r1 = reduce(g, { type: "forfeit" }, at("c", NOW + 5000));
    assert.equal(r1.ok, true, r1.error);
    assert.equal(r1.state.currentPlayerIndex, 0);
    assert.equal(r1.state.turnDeadline, NOW + 50_000);

    // Auction with 3 players: b passes, then c forfeits before a has had a chance to bid
    const g2 = startMulti([{ id: "a" }, { id: "b" }, { id: "c" }], 0);
    g2.phase = "auction";
    g2.auction = { spaceId: 1, highBid: 0, highBidderId: null, awaitingId: "c", remaining: ["c", "a"] };
    const r2 = reduce(g2, { type: "forfeit" }, at("c", NOW + 1000));
    assert.equal(r2.ok, true, r2.error);
    assert.equal(r2.state.phase, "auction");
    assert.equal(r2.state.auction?.awaitingId, "a");
    assert.deepEqual(r2.state.auction?.remaining, ["a"]);

    // Auction where high bidder forfeits reopens cleanly for surviving players
    const g3 = startMulti([{ id: "a" }, { id: "b" }, { id: "c" }], 0);
    g3.phase = "auction";
    g3.auction = { spaceId: 1, highBid: 50, highBidderId: "b", awaitingId: "c", remaining: ["b", "c", "a"] };
    const r3 = reduce(g3, { type: "forfeit" }, at("b", NOW + 1000));
    assert.equal(r3.ok, true, r3.error);
    assert.equal(r3.state.phase, "auction");
    assert.equal(r3.state.auction?.highBid, 0);
    assert.equal(r3.state.auction?.highBidderId, null);
    assert.deepEqual(r3.state.auction?.remaining.sort(), ["a", "c"]);
  });

  it("evaluates trade fairness using board base values + buildings within ±25% without restricting practice trades", () => {
    const g = start();
    // Boardwalk (#39) = $400 + 1 house ($200) = $600; Park Place (#37) = $350; Reading RR (#5) = $200.
    g.lots[39]!.ownerId = "a";
    g.lots[39]!.houses = 1;
    g.lots[37]!.ownerId = "a";
    g.lots[5]!.ownerId = "b";

    // Equal valuation: Boardwalk w/ 1 house ($600) vs Reading RR ($200) + $400 cash = $600 (0% deviation).
    const even = evaluateTradeFairness(g, {
      offerCash: 0,
      offerProps: [39],
      requestCash: 400,
      requestProps: [5],
      offerJailCards: 0,
      requestJailCards: 0,
    });
    assert.equal(even.offerValue, 600);
    assert.equal(even.requestValue, 600);
    assert.equal(even.deviationPercent, 0);
    assert.equal(even.fair, true);

    // Exact ±25% boundary: $400 vs $300 -> 25% deviation (allowed); $100 vs $75 -> 25% (allowed).
    g.lots[39]!.houses = 0; // Boardwalk base = $400
    const boundary = evaluateTradeFairness(g, {
      offerCash: 0,
      offerProps: [39],
      requestCash: 300,
      requestProps: [],
      offerJailCards: 0,
      requestJailCards: 0,
    });
    assert.equal(boundary.offerValue, 400);
    assert.equal(boundary.requestValue, 300);
    assert.equal(boundary.deviationPercent, 25);
    assert.equal(boundary.fair, true);

    const reverseBoundary = evaluateTradeFairness(g, {
      offerCash: 75,
      offerProps: [],
      requestCash: 100,
      requestProps: [],
      offerJailCards: 0,
      requestJailCards: 0,
    });
    assert.equal(reverseBoundary.deviationPercent, 25);
    assert.equal(reverseBoundary.fair, true);

    // Hotel valuation (houses = 5 -> 5 * $200 = $1000) + base $400 = $1400 vs $1000 cash -> 28.57% -> rejected.
    g.lots[39]!.houses = 5;
    const hotelTrade = evaluateTradeFairness(g, {
      offerCash: 0,
      offerProps: [39],
      requestCash: 1000,
      requestProps: [],
      offerJailCards: 0,
      requestJailCards: 0,
    });
    assert.equal(hotelTrade.offerValue, 1400);
    assert.equal(hotelTrade.requestValue, 1000);
    assert.equal(hotelTrade.fair, false);

    // Lopsided $400 Boardwalk for $1 chip dump -> 99.75% deviation -> rejected by guardrail.
    g.lots[39]!.houses = 0;
    const dump = evaluateTradeFairness(g, {
      offerCash: 0,
      offerProps: [39],
      requestCash: 1,
      requestProps: [],
      offerJailCards: 0,
      requestJailCards: 0,
    });
    assert.equal(dump.offerValue, 400);
    assert.equal(dump.requestValue, 1);
    assert.equal(dump.deviationPercent, 99.75);
    assert.equal(dump.fair, false);

    // Existing engine tradeError / reduce() for practice rooms stays unrestricted for that exact lopsided trade.
    g.phase = "post_move";
    const practiceProp = reduce(
      g,
      { type: "propose_trade", toId: "b", offerCash: 0, offerProps: [39], requestCash: 1, requestProps: [] },
      { actorId: "a", now: NOW + 1000 },
    );
    assert.equal(practiceProp.ok, true, practiceProp.error);
    const practiceAccept = reduce(
      practiceProp.state,
      { type: "respond_trade", accept: true },
      { actorId: "b", now: NOW + 2000 },
    );
    assert.equal(practiceAccept.ok, true, practiceAccept.error);
    assert.equal(practiceAccept.state.lots[39]!.ownerId, "b");
    assert.equal(practiceAccept.state.players[0]!.cash, 1501);
  });
});

describe("speed blitz and mixed-table endings", () => {
  it("forces a 15-minute match, two opening deeds per seat and mandatory auctions", () => {
    const started = reduce(
      emptyLobby({ hostId: "a", roomCode: "BLITZ", now: NOW }),
      {
        type: "start",
        players: ["a", "b", "c"].map((id, i) => ({ id, name: id.toUpperCase(), token: (["hat", "car", "dog"] as const)[i]!, isBot: i > 0, wallet: id })),
        mode: "normal",
        timedMinutes: 99,
        houseRules: { ...DEMO_RULES, speedBlitz: true, dealtAtStart: 0, forcedAuctions: false },
        hostId: "a",
        roomCode: "BLITZ",
      },
      ctx("a"),
    );
    assert.equal(started.ok, true, started.error);
    const g = started.state;
    assert.equal(g.mode, "timed");
    assert.equal(g.timedEndsAt! - NOW, 15 * 60_000);
    assert.equal(g.houseRules.dealtAtStart, 2);
    assert.equal(g.houseRules.forcedAuctions, true);
    for (const p of g.players) assert.equal(g.lots.filter(lot => lot?.ownerId === p.id).length, 2);
  });

  it("ends a mixed match when the last human is out and awards the richest bot", () => {
    const g = startMany(["a", "b", "c"]);
    g.players[0]!.cash = 0;
    g.players[1]!.cash = 2000;
    g.players[2]!.cash = 1400;
    g.phase = "awaiting_debt";
    g.pendingDebt = { playerId: "a", amount: 100, creditorId: "bank", reason: "tax" };
    const r = reduce(g, { type: "declare_bankruptcy" }, ctx("a"));
    assert.equal(r.ok, true, r.error);
    assert.equal(r.state.phase, "game_over");
    assert.equal(r.state.winnerId, "b");
    assert.ok(r.state.log.some(row => row.text.includes("All human players are out")));
  });

  it("leaves pure-bot simulations running after a single bankruptcy", () => {
    const g = startMany(["a", "b", "c"]);
    for (const p of g.players) p.isBot = true;
    g.players[1]!.cash = 0;
    g.phase = "awaiting_debt";
    g.pendingDebt = { playerId: "b", amount: 100, creditorId: "bank", reason: "tax" };
    const r = reduce(g, { type: "declare_bankruptcy" }, ctx("b"));
    assert.equal(r.ok, true, r.error);
    assert.notEqual(r.state.phase, "game_over");
    assert.equal(r.state.winnerId, null);
  });
});

describe("bot-initiated trades", () => {
  it("offers a fair two-way set completion without spamming the same opponent", () => {
    const g = startMany(["a", "b", "c"]);
    // b is one deed short of brown (#3) and can hand a the light-blue deed they need.
    g.lots[1]!.ownerId = "b";
    g.lots[3]!.ownerId = "a";
    g.lots[6]!.ownerId = "b";
    g.lots[8]!.ownerId = "a";
    g.lots[9]!.ownerId = "a";
    g.players[1]!.skill = "dealer";
    g.currentPlayerIndex = 1;
    g.phase = "awaiting_roll";

    const offer = chooseAction(g, "b");
    assert.equal(offer?.type, "propose_trade");
    assert.deepEqual((offer as Extract<Action, { type: "propose_trade" }>).requestProps, [3]);
    assert.deepEqual((offer as Extract<Action, { type: "propose_trade" }>).offerProps, [6]);
    assert.equal((offer as Extract<Action, { type: "propose_trade" }>).requestCash, 40);

    const proposed = act(g, offer!, "b");
    assert.equal(proposed.trade?.toId, "a");
    assert.equal(proposed.botTradeTurns?.b, 0);

    const accepted = act(proposed, { type: "respond_trade", accept: true }, "a");
    assert.equal(accepted.lots[6]!.ownerId, "a");
    assert.equal(accepted.lots[3]!.ownerId, "b");
    assert.notEqual(chooseAction(accepted, "b")?.type, "propose_trade");
  });
});
