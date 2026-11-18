import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reduce } from "../game/engine.ts";
import type { GameState, Player } from "../game/types.ts";
import { CLUSTER, GC_MINT, PROGRAM_ID, isBase58Pubkey, playerPda } from "./encoding.ts";
import {
  applyInitializePlayer,
  applyJoin,
  applySettleAdvance,
  applySettleMatch,
  applyTakeAdvance,
} from "./runtime.ts";

describe("solana encoding", () => {
  it("emits valid program addresses", () => {
    assert.equal(CLUSTER, "rave-local");
    assert.ok(isBase58Pubkey(PROGRAM_ID));
    assert.ok(isBase58Pubkey(GC_MINT));
    assert.ok(isBase58Pubkey(playerPda("alice")));
    assert.notEqual(playerPda("alice"), playerPda("bob"));
  });
});

describe("program runtime", () => {
  it("mints starter GC once", () => {
    const first = applyInitializePlayer(null, "u1", 100, 1);
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.player.gc, 100);
    const again = applyInitializePlayer(first.player, "u1", 100, 2);
    assert.equal(again.ok, false);
  });

  it("rejects a paid join without GC", () => {
    const p = { userId: "u1", pubkey: playerPda("u1"), gc: 40, locked: 0, borrowed: 0 };
    const r = applyJoin(p, 50, 3, "ROOM01");
    assert.equal(r.ok, false);
  });

  it("blocks borrowed value from entering a stake pool", () => {
    const p = { userId: "u1", pubkey: playerPda("u1"), gc: 80, locked: 0, borrowed: 20 };
    const r = applyJoin(p, 50, 4, "ROOM01");
    assert.equal(r.ok, false);
  });

  it("street join is free", () => {
    const p = { userId: "u1", pubkey: playerPda("u1"), gc: 100, locked: 0, borrowed: 0 };
    const r = applyJoin(p, 0, 5, "ROOM01");
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.player.gc, 100);
    assert.equal(r.vaultDelta, 0);
  });

  it("take + settle advance is a lock then a debit, never a mint", () => {
    const p = { userId: "u1", pubkey: playerPda("u1"), gc: 5000, locked: 0, borrowed: 0 };
    const take = applyTakeAdvance(p, 6, "ROOM01");
    assert.equal(take.ok, true);
    if (!take.ok) return;
    assert.equal(take.principal, 1000);
    assert.equal(take.fee, 20);
    assert.equal(take.extraMm, 1000);
    assert.equal(take.player.gc, 5000);
    assert.equal(take.player.locked, 1020);
    assert.equal(take.player.borrowed, 1000);
    assert.equal(take.chain.ix, "TakeAdvance");
    assert.equal(take.chain.gcDelta, 0);

    const paid = applyJoin(take.player, 50, 7, "ROOM01");
    assert.equal(paid.ok, false);

    const street = applyJoin(take.player, 0, 8, "ROOM01");
    assert.equal(street.ok, true);

    const settle = applySettleAdvance(take.player, take.principal, take.fee, 9, "ROOM01");
    assert.equal(settle.ok, true);
    if (!settle.ok) return;
    assert.equal(settle.player.gc, 3980);
    assert.equal(settle.player.locked, 0);
    assert.equal(settle.player.borrowed, 0);
    assert.equal(settle.chain.ix, "SettleAdvance");
    assert.equal(settle.chain.gcDelta, -1020);
    assert.ok(settle.player.gc <= p.gc);
  });

  it("practice advance has no 1,000-GC unlock", () => {
    const p = { userId: "u1", pubkey: playerPda("u1"), gc: 999, locked: 0, borrowed: 0 };
    const r = applyTakeAdvance(p, 1, "ROOM01");
    assert.equal(r.ok, true);
  });
});

function players(): Player[] {
  return [
    { id: "a", name: "Ada", token: "hat", cash: 1500, position: 0, inJail: false, jailTurns: 0, jailFreeCards: 0, bankrupt: false, isBot: false, wallet: "aaa" },
    { id: "bot", name: "Vega", token: "car", cash: 10, position: 0, inJail: false, jailTurns: 0, jailFreeCards: 0, bankrupt: true, isBot: true, wallet: "bbb" },
  ];
}

function finished(): GameState {
  const dummy = {
    version: 1 as const,
    phase: "lobby" as const,
    players: [] as Player[],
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
    mode: "normal" as const,
    timedEndsAt: null,
    startedAt: 1,
    winnerId: null,
    houseRules: { freeParkingJackpot: true, auctions: true },
    hostId: "a",
    roomCode: "ROOM01",
    lastUpdated: 1,
    rentFlags: {},
    lastPath: null,
    forceMoveAfterDebt: false,
  };
  const started = reduce(
    dummy,
    {
      type: "start",
      players: players().map((p) => ({ id: p.id, name: p.name, token: p.token, isBot: p.isBot, wallet: p.wallet })),
      mode: "normal",
      hostId: "a",
      roomCode: "ROOM01",
      seed: 1,
    },
    { actorId: "a", now: 1 },
  );
  const g = started.state;
  g.phase = "game_over";
  g.winnerId = "a";
  g.players[1]!.bankrupt = true;
  return g;
}

describe("settlement instruction", () => {
  it("street mints protocol drip to the human, never to bots", () => {
    const r = applySettleMatch(finished(), "street", 9, "ROOM01");
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.pot, 40);
    assert.equal(r.house, 0);
    assert.equal(r.credited.length, 1);
    assert.equal(r.credited[0]!.userId, "a");
    assert.equal(r.credited[0]!.gc, 40);
    assert.equal(r.chain.ix, "SettleMatch");
  });

  it("club does not mint — pot is the vault minus house", () => {
    const r = applySettleMatch(finished(), "club", 10, "ROOM01");
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.house, 2);
    assert.equal(r.pot, 48);
    assert.equal(r.credited[0]!.gc, 48);
    assert.equal(r.chain.data.minted, 0);
  });
});
