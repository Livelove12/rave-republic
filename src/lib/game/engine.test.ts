import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chooseAction } from "./ai.ts";
import { emptyLobby, legalActions, reduce } from "./engine.ts";
import { canBuildOn, calcRent, hasMonopoly } from "./rules.ts";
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
    assert.ok(g.players[0]!.cash >= 200);
    g = act(g, { type: "pay_debt" }, "a");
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
    let g = startMany(["a", "b", "c"]);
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
    let g = startMany(["a", "b", "c"]);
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

    let lifted = startMany(["a", "b", "c"]);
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

function startMany(ids: string[]): GameState {
  const tokens = ["hat", "car", "dog", "cat"] as const;
  const r = reduce(
    emptyLobby({ hostId: ids[0]!, roomCode: "TEST", now: NOW }),
    {
      type: "start",
      players: ids.map((id, i) => ({
        id,
        name: id.toUpperCase(),
        token: tokens[i] ?? "hat",
        isBot: i > 0,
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
