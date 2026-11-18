import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SPACES } from "./board.ts";
import { CARDS, CARD_BY_ID, deckIds } from "./cards.ts";
import { emptyLobby, legalActions, reduce } from "./engine.ts";
import { nextDie } from "./rng.ts";
import type { GameState, ReduceCtx } from "./types.ts";

const NOW = 1_700_000_000_000;
const TOKENS = ["hat", "car", "dog", "cat"] as const;

function startMany(ids: string[]): GameState {
  const r = reduce(
    emptyLobby({ hostId: ids[0]!, roomCode: "TEST", now: NOW }),
    {
      type: "start",
      players: ids.map((id, i) => ({
        id,
        name: id.toUpperCase(),
        token: TOKENS[i] ?? "hat",
        isBot: i > 0,
        wallet: id,
      })),
      mode: "normal",
      seed: 7,
      hostId: ids[0]!,
      roomCode: "TEST",
    },
    ctx(ids[0]!),
  );
  assert.equal(r.ok, true, r.error);
  return r.state;
}

function ctx(actorId: string, dice?: [number, number]): ReduceCtx {
  return { actorId, now: NOW, diceOverride: dice };
}

function act(g: GameState, action: Parameters<typeof reduce>[1], actor: string, dice?: [number, number]): GameState {
  const r = reduce(g, action, ctx(actor, dice));
  assert.equal(r.ok, true, r.error);
  return r.state;
}

/** Present a card as if it had just been drawn, without touching the deck. */
function drawn(g: GameState, cardId: string, position: number): GameState {
  const def = CARD_BY_ID[cardId];
  assert.ok(def, cardId);
  g.phase = "card_drawn";
  g.pendingCard = { deck: def.deck, cardId };
  g.players[0]!.position = position;
  g.seq += 1;
  return g;
}

function applyCard(cardId: string, position?: number): GameState {
  const def = CARD_BY_ID[cardId]!;
  const g = startMany(["a", "b", "c"]);
  return act(drawn(g, cardId, position ?? (def.deck === "chance" ? 36 : 33)), { type: "acknowledge_card" }, "a");
}

interface Expected {
  /** Cash delta from the $1500 starting stack. */
  delta: number;
  position: number;
  phase: string;
  jail?: boolean;
  jailFree?: 0 | 1;
  /** A second card handled by the landing (Go back 3 from Chance lands on Chest). */
  followUpDeck?: "chance" | "chest";
}

/**
 * Every card with the exact outcome it must produce from the canonical setup:
 * seat A on Chance 36 (or Chest 33) holding $1500, no deeds owned.
 */
const EXPECTED: Record<string, Expected> = {
  "ch-boardwalk": { delta: 0, position: 39, phase: "awaiting_buy" },
  "ch-go": { delta: 200, position: 0, phase: "post_move" },
  "ch-illinois": { delta: 200, position: 24, phase: "awaiting_buy" },
  "ch-stcharles": { delta: 200, position: 11, phase: "awaiting_buy" },
  "ch-rr-1": { delta: 200, position: 5, phase: "awaiting_buy" },
  "ch-rr-2": { delta: 200, position: 5, phase: "awaiting_buy" },
  "ch-util": { delta: 200, position: 12, phase: "awaiting_buy" },
  "ch-div": { delta: 50, position: 36, phase: "post_move" },
  "ch-goojf": { delta: 0, position: 36, phase: "post_move", jailFree: 1 },
  "ch-back3": { delta: 0, position: 33, phase: "card_drawn", followUpDeck: "chest" },
  "ch-jail": { delta: 0, position: 10, phase: "post_move", jail: true },
  "ch-repairs": { delta: 0, position: 36, phase: "post_move" },
  "ch-speeding": { delta: -15, position: 36, phase: "post_move" },
  "ch-reading": { delta: 200, position: 5, phase: "awaiting_buy" },
  "ch-chair": { delta: -100, position: 36, phase: "post_move" },
  "ch-loan": { delta: 150, position: 36, phase: "post_move" },

  "cc-go": { delta: 200, position: 0, phase: "post_move" },
  "cc-seed": { delta: 200, position: 33, phase: "post_move" },
  "cc-cented": { delta: -50, position: 33, phase: "post_move" },
  "cc-pump": { delta: 50, position: 33, phase: "post_move" },
  "cc-goojf": { delta: 0, position: 33, phase: "post_move", jailFree: 1 },
  "cc-jail": { delta: 0, position: 10, phase: "post_move", jail: true },
  "cc-mcap": { delta: 100, position: 33, phase: "post_move" },
  "cc-mega": { delta: 100, position: 33, phase: "post_move" },
  "cc-cashback": { delta: 20, position: 33, phase: "post_move" },
  "cc-bday": { delta: 20, position: 33, phase: "post_move" },
  "cc-jup": { delta: 100, position: 33, phase: "post_move" },
  "cc-rug1": { delta: -50, position: 33, phase: "post_move" },
  "cc-rug2": { delta: -50, position: 33, phase: "post_move" },
  "cc-consult": { delta: 25, position: 33, phase: "post_move" },
  "cc-street": { delta: 0, position: 33, phase: "post_move" },
  "cc-beauty": { delta: 10, position: 33, phase: "post_move" },
  "cc-airdrop": { delta: 100, position: 33, phase: "post_move" },
};

describe("Chance and Community Chest", () => {
  it("registers every card exactly once under the right deck", () => {
    assert.equal(new Set(CARDS.map((c) => c.id)).size, CARDS.length);
    assert.deepEqual(new Set(deckIds("chance")), new Set(CARDS.filter((c) => c.deck === "chance").map((c) => c.id)));
    assert.deepEqual(new Set(deckIds("chest")), new Set(CARDS.filter((c) => c.deck === "chest").map((c) => c.id)));
    assert.equal(deckIds("chance").length, 16);
    assert.equal(deckIds("chest").length, 17);
    assert.deepEqual(new Set(Object.keys(EXPECTED)), new Set(CARDS.map((c) => c.id)), "every card has an expectation");
  });

  for (const card of CARDS) {
    it(`${card.deck}: ${card.id} takes its effect`, () => {
      const want = EXPECTED[card.id]!;
      const g = applyCard(card.id);
      const a = g.players[0]!;
      assert.equal(a.cash, 1500 + want.delta, "cash");
      assert.equal(a.position, want.position, "position");
      assert.equal(g.phase, want.phase, "phase");
      if (want.jail) {
        assert.equal(a.inJail, true, "in jail");
        assert.equal(a.jailTurns, 0, "jail turns reset");
        assert.equal(g.extraRoll, false, "jail ends the roll");
      } else {
        assert.equal(a.inJail ?? false, false, "not jailed");
      }
      assert.equal(a.jailFreeCards, want.jailFree ?? 0, "jail-free hand");
      if (want.followUpDeck) {
        assert.equal(g.pendingCard?.deck, want.followUpDeck, "second card drawn");
        assert.notEqual(g.pendingCard?.cardId, card.id, "not the same card");
      } else {
        assert.equal(g.pendingCard, null, "card cleared");
      }
    });
  }

  it("advances without paying GO when the destination is already ahead", () => {
    for (const [id, dest] of [
      ["ch-boardwalk", 39],
      ["ch-illinois", 24],
      ["ch-stcharles", 11],
      ["ch-reading", 5],
    ] as const) {
      const g = applyCard(id, (dest + 39) % 40);
      assert.equal(g.players[0]!.position, dest, id);
      assert.equal(g.players[0]!.cash, 1500, `${id} must not collect GO salary`);
    }
  });

  it("nearest Railroad finds the next one, then charges double rent", () => {
    const cases: Array<[number, number, number]> = [
      [0, 5, 0],
      [6, 15, 0],
      [16, 25, 0],
      [26, 35, 0],
      [36, 5, 200],
    ];
    for (const [from, dest, salary] of cases) {
      const g = applyCard("ch-rr-1", from);
      assert.equal(g.players[0]!.position, dest, `${from} -> ${dest}`);
      assert.equal(g.players[0]!.cash, 1500 + salary, `salary from ${from}`);
    }

    const owned = startMany(["a", "b", "c"]);
    owned.lots[15]!.ownerId = "b";
    owned.players[0]!.position = 6;
    owned.phase = "card_drawn";
    owned.pendingCard = { deck: "chance", cardId: "ch-rr-1" };
    const charged = act(owned, { type: "acknowledge_card" }, "a");
    assert.equal(charged.players[0]!.cash, 1450, "one railroad doubled: 25 -> 50");
    assert.equal(charged.players[1]!.cash, 1550);
    assert.equal(charged.phase, "post_move");

    const two = startMany(["a", "b", "c"]);
    two.lots[5]!.ownerId = "b";
    two.lots[15]!.ownerId = "b";
    two.players[0]!.position = 6;
    two.phase = "card_drawn";
    two.pendingCard = { deck: "chance", cardId: "ch-rr-2" };
    const doubled = act(two, { type: "acknowledge_card" }, "a");
    assert.equal(doubled.players[0]!.cash, 1400, "two railroads doubled: 50 -> 100");
    assert.equal(doubled.players[1]!.cash, 1600);
  });

  it("nearest Utility always rolls fresh dice and charges ten times", () => {
    const g = startMany(["a", "b", "c"]);
    g.lots[12]!.ownerId = "b";
    g.players[0]!.position = 0;
    g.phase = "card_drawn";
    g.pendingCard = { deck: "chance", cardId: "ch-util" };
    const first = nextDie(g.rng);
    const second = nextDie(first.rng);
    const total = first.value + second.value;
    const after = act(g, { type: "acknowledge_card" }, "a");
    assert.equal(after.players[0]!.position, 12);
    assert.equal(after.players[0]!.cash, 1500 - 10 * total);
    assert.equal(after.players[1]!.cash, 1500 + 10 * total);
    assert.deepEqual(after.lastDice, [first.value, second.value], "the card throw is shown");
    assert.equal(after.lastDiceTotal, total);
  });

  it("repairs bill every house and hotel the player holds", () => {
    for (const [id, houseFee, hotelFee] of [
      ["ch-repairs", 25, 100],
      ["cc-street", 40, 115],
    ] as const) {
      const g = startMany(["a", "b", "c"]);
      g.lots[1]!.ownerId = "a";
      g.lots[1]!.houses = 2;
      g.lots[3]!.ownerId = "a";
      g.lots[3]!.houses = 5;
      g.lots[6]!.ownerId = "a";
      g.lots[6]!.houses = 1;
      g.lots[8]!.ownerId = "b";
      g.lots[8]!.houses = 4;
      const bill = 2 * houseFee + hotelFee + houseFee;
      const after = act(drawn(g, id, CARD_BY_ID[id]!.deck === "chance" ? 36 : 33), { type: "acknowledge_card" }, "a");
      assert.equal(after.players[0]!.cash, 1500 - bill, `${id} bill`);
      assert.equal(after.players[1]!.cash, 1500, `${id} leaves other owners alone`);
    }
  });

  it("pays each opponent on Chairman and collects from each on birthday/drop", () => {
    const chairman = applyCard("ch-chair");
    assert.equal(chairman.players[0]!.cash, 1400);
    assert.equal(chairman.players[1]!.cash, 1550);
    assert.equal(chairman.players[2]!.cash, 1550);
    assert.equal(chairman.pot, 0, "split payments never leak to the pot");

    for (const [id, each] of [
      ["cc-bday", 10],
      ["cc-mcap", 50],
    ] as const) {
      const g = applyCard(id);
      assert.equal(g.players[0]!.cash, 1500 + each * 2, `${id} collects`);
      assert.equal(g.players[1]!.cash, 1500 - each, `${id} opponent pays`);
      assert.equal(g.players[2]!.cash, 1500 - each, `${id} opponent pays`);
    }
  });

  it("defers a card payment instead of overdrawing", () => {
    const g = startMany(["a", "b", "c"]);
    g.players[0]!.cash = 5;
    const after = act(drawn(g, "ch-speeding", 36), { type: "acknowledge_card" }, "a");
    assert.equal(after.players[0]!.cash, 5);
    assert.equal(after.phase, "awaiting_debt");
    assert.deepEqual(after.pendingDebt && { amount: after.pendingDebt.amount, playerId: after.pendingDebt.playerId }, { amount: 15, playerId: "a" });
    assert.equal(after.pendingCard, null);
  });

  it("draws, keeps and returns each Get Out of Jail Free card to its own deck", () => {
    for (const deck of ["chance", "chest"] as const) {
      const id = deck === "chance" ? "ch-goojf" : "cc-goojf";
      const g = startMany(["a", "b", "c"]);
      const field = deck === "chance" ? "chanceDeck" : "chestDeck";
      g[field] = [id, ...g[field].filter((c) => c !== id)];
      g.players[0]!.position = deck === "chance" ? 5 : 0;
      g.phase = "awaiting_roll";
      const rolled = act(g, { type: "roll" }, "a", [1, 1]);
      assert.equal(rolled.pendingCard?.cardId, id, `${deck} draw`);
      const kept = act(rolled, { type: "acknowledge_card" }, "a");
      assert.equal(kept.players[0]!.jailFreeCards, 1);
      assert.deepEqual(kept.players[0]!.jailFreeFrom, [deck]);
      assert.ok(!kept[field].includes(id), "held card leaves the deck");

      kept.players[0]!.inJail = true;
      kept.phase = "jail_turn";
      kept.currentPlayerIndex = 0;
      const used = act(kept, { type: "jail_use_card" }, "a");
      assert.equal(used.players[0]!.inJail, false);
      assert.equal(used.players[0]!.jailFreeCards, 0);
      assert.equal(used.phase, "awaiting_roll");
      assert.equal(used[field].filter((c) => c === id).length, 1, `${deck} deck gets the card back once`);
    }
  });

  it("reshuffles without ever filling the deck with a held jail-free card", () => {
    let g = startMany(["a", "b", "c"]);
    g.chanceDeck = ["ch-goojf", ...g.chanceDeck.filter((c) => c !== "ch-goojf")];
    g.players[0]!.position = 5;
    g.phase = "awaiting_roll";
    const drawnHand = act(g, { type: "roll" }, "a", [1, 1]);
    g = act(drawnHand, { type: "acknowledge_card" }, "a");
    assert.equal(g.players[0]!.jailFreeCards, 1);
    g.chanceDeck = [];
    for (let i = 0; i < 24; i++) {
      g.players[0]!.position = 5;
      g.players[0]!.inJail = false;
      g.players[0]!.jailTurns = 0;
      g.phase = "awaiting_roll";
      g.extraRoll = false;
      g.doublesCount = 0;
      g.pendingCard = null;
      g.pendingDebt = null;
      g.debtQueue = [];
      g.rentFlags = {};
      const roll = act(g, { type: "roll" }, "a", [1, 1]);
      assert.equal(roll.pendingCard?.deck, "chance");
      assert.notEqual(roll.pendingCard?.cardId, "ch-goojf", "held card must not be drawn again");
      g = act(roll, { type: "acknowledge_card" }, "a");
    }
    assert.equal(g.players[0]!.jailFreeCards, 1, "still held exactly once");
    assert.ok(!g.chanceDeck.includes("ch-goojf"), "held card never returns to the live deck");
  });

  it("draws and applies every card through a real dice landing", () => {
    for (const card of CARDS) {
      const g = startMany(["a", "b", "c"]);
      const field = card.deck === "chance" ? "chanceDeck" : "chestDeck";
      g[field] = [card.id, ...g[field].filter((c) => c !== card.id)];
      g.players[0]!.position = card.deck === "chance" ? 5 : 0;
      g.phase = "awaiting_roll";
      const landed = act(g, { type: "roll" }, "a", [1, 1]);
      assert.equal(landed.phase, "card_drawn", card.id);
      assert.equal(landed.pendingCard?.cardId, card.id, `${card.id} drawn from the deck`);
      const after = reduce(landed, { type: "acknowledge_card" }, ctx("a"));
      assert.equal(after.ok, true, `${card.id}: ${after.error ?? ""}`);
      assert.notEqual(after.state.pendingCard?.cardId, card.id, `${card.id} acknowledged once`);
      assert.ok(after.state.players.every((p) => Number.isSafeInteger(p.cash) && p.cash >= 0), card.id);
      const replay = reduce(after.state, { type: "acknowledge_card" }, ctx("a"));
      assert.equal(replay.ok, false, `${card.id} cannot apply twice`);
    }
  });

  it("advance cards leave unowned arrivals buyable and owned arrivals charged", () => {
    const buyable = applyCard("ch-stcharles");
    assert.deepEqual(
      legalActions(buyable, "a").filter((x) => x.type === "buy" || x.type === "decline_buy").map((x) => x.type),
      ["buy", "decline_buy"],
    );
    assert.equal(SPACES[buyable.players[0]!.position]!.name, "St. Charles Place");

    const owned = startMany(["a", "b", "c"]);
    owned.lots[11]!.ownerId = "b";
    owned.players[0]!.position = 8;
    owned.phase = "card_drawn";
    owned.pendingCard = { deck: "chance", cardId: "ch-stcharles" };
    const charged = act(owned, { type: "acknowledge_card" }, "a");
    assert.equal(charged.players[0]!.cash, 1490, "unimproved St. Charles rent is $10");
    assert.equal(charged.players[1]!.cash, 1510);
  });
});
