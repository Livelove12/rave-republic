import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { changeUsername, readPlayerAccount } from "../player/accounts.server.ts";
import {
  appendGamePointEntry,
  auditGamePointAccount,
  gamePointKindForDelta,
  readGamePointBalance,
} from "../economy/game-point-ledger.server.ts";
import { auditPointProvenance } from "../economy/game-point-provenance.server.ts";
import { botAction } from "../game/bots.ts";
import { automaticTurnActor, emptyLobby, reduce } from "../game/engine.ts";
import { standings } from "../game/match-insights.ts";
import { assetValue } from "../game/rules.ts";
import { SHOT_CLOCK_MS, type Action, type GameState, type TokenId } from "../game/types.ts";
import { applyPracticeRequest, type PracticeReceipts } from "../multiplayer/match-protocol.ts";
import { authenticatedRoomInactive, CREATOR_INACTIVITY_MS } from "../multiplayer/room-lifecycle.server.ts";
import { applySettleMatch } from "../solana/runtime.ts";
import { PROTOCOL_USER, ROOM_TTL_MS, STARTER_GC } from "./constants.ts";
import {
  hydrateStateUsernames,
  loadPlayerMatchHistory,
  resolveRoomAccount,
} from "./player-identity.server.ts";

const NOW = 1_850_000_000_000;
const MIGRATIONS = [
  "0001_auth.sql",
  "0002_rave.sql",
  "0003_chain.sql",
  "0004_credit.sql",
  "0005_house_rules.sql",
  "0006_public_practice_rooms.sql",
  "0007_match_integrity.sql",
  "0009_wallet_proof.sql",
  "0010_room_inactivity.sql",
  "0011_multi_token_wagers.sql",
  "0021_player_identity.sql",
  "0023_game_point_ledger.sql",
  "0024_game_point_provenance.sql",
];

async function setupDb() {
  const db = new PGlite();
  for (const file of MIGRATIONS) {
    const sqlText = await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8");
    await db.exec(sqlText);
  }
  const sql = {
    query: async <T = Record<string, unknown>>(query: string, params: unknown[] = []) =>
      (await db.query<T>(query, params)).rows,
  } as unknown as Sql;

  await sql.query(
    "insert into wallets (user_id, display_name, gc_balance, solana_pubkey) values ($1, 'Rave Treasury', 0, 'treasury') on conflict (user_id) do nothing",
    [PROTOCOL_USER],
  );

  async function createAccount(id: string, displayName: string, username: string) {
    await sql.query(
      `insert into "user" (id, name, email, "emailVerified") values ($1, $2, $3, true)`,
      [id, displayName, `${id}@rave.test`],
    );
    const initial = await readPlayerAccount(sql, id);
    const updated = await changeUsername(sql, id, { username, expectedVersion: initial.version });
    await sql.query(
      "insert into wallets (user_id, display_name, gc_balance, lifetime_gc, solana_pubkey, token) values ($1, $2, 0, 0, $3, 'hat')",
      [id, displayName, `pda-${id}`],
    );
    await appendGamePointEntry(sql, {
      accountId: id,
      kind: "credit",
      delta: STARTER_GC,
      description: "Starting game point balance",
      source: "wallet_initialization",
      idempotencyKey: `wallet:init:${id}`,
      provenance: { classification: "promotional", gameId: "monopoly" },
    });
    return updated;
  }

  return { db, sql, createAccount };
}

function act(
  g: GameState,
  action: Action,
  actorId = g.players[g.currentPlayerIndex]!.id,
  now = g.lastUpdated,
  dice: [number, number] = [1, 2],
): GameState {
  const r = reduce(g, action, { actorId, now, diceOverride: dice });
  assert.equal(r.ok, true, r.error);
  return r.state;
}

function finishAutoTurn(g: GameState, dice: [number, number] = [1, 2]): GameState {
  let guard = 0;
  while (automaticTurnActor(g)) {
    assert.ok(++guard < 100, "automatic turn must terminate");
    const job = botAction(g)!;
    assert.equal(job.action.type, "shot_clock");
    g = act(g, job.action, job.actorId, g.lastUpdated + 1, dice);
  }
  return g;
}

function advanceOthersUntil(g: GameState, targetId: string): GameState {
  let guard = 0;
  while (g.players[g.currentPlayerIndex]!.id !== targetId && g.phase !== "game_over") {
    assert.ok(++guard < 25, "turn loop must reach target player");
    const cur = g.players[g.currentPlayerIndex]!.id;
    g = act(g, { type: g.phase === "jail_turn" ? "jail_roll" : "roll" }, cur, g.lastUpdated + 100, [1, 2]);
    if (g.phase === "awaiting_buy") g = act(g, { type: "decline_buy" }, cur, g.lastUpdated + 100);
    if (g.phase === "card_drawn") g = act(g, { type: "acknowledge_card" }, cur, g.lastUpdated + 100);
    if (g.phase === "post_move") g = act(g, { type: "end_turn" }, cur, g.lastUpdated + 100);
  }
  return g;
}

describe("player identity & internal account integration with Monopoly gameplay", () => {
  it("resolves every room seat to an active account ID, preserves 5-player gameplay/trading/auctions/sync, keeps GC ledger synchronized, and ties match history to account IDs across username changes", async () => {
    const { db, sql, createAccount } = await setupDb();
    try {
      const specs = [
        { id: "acct-1", name: "Ada", username: "ada_host", token: "hat" as TokenId },
        { id: "acct-2", name: "Ben", username: "ben_tycoon", token: "car" as TokenId },
        { id: "acct-3", name: "Cleo", username: "cleo_rails", token: "dog" as TokenId },
        { id: "acct-4", name: "Dan", username: "dan_deeds", token: "cat" as TokenId },
        { id: "acct-5", name: "Eva", username: "eva_vault", token: "shoe" as TokenId },
      ];
      for (const s of specs) await createAccount(s.id, s.name, s.username);
      await createAccount("acct-outsider", "Outsider", "outsider_one");

      // Suspended / unknown / bot / protocol accounts cannot resolve as room humans
      await sql.query("update player_accounts set status = 'suspended' where player_id = 'acct-outsider'");
      await assert.rejects(() => resolveRoomAccount(sql, "acct-outsider"), /unavailable/);
      await assert.rejects(() => resolveRoomAccount(sql, "ghost-user"), /Sign in/);
      await assert.rejects(() => resolveRoomAccount(sql, "bot-ROOM5-1"), /Sign in/);
      await assert.rejects(() => resolveRoomAccount(sql, PROTOCOL_USER), /Sign in/);

      // Resolve all 5 real players to their immutable account IDs and seat them in a 5-player Club room (50 GC entry)
      const roomId = "ROOM5P";
      const expiryAt = new Date(NOW + ROOM_TTL_MS);
      await sql.query(
        `insert into rooms (id, creator_id, stake_tier, player_limit, min_players, status, expiry_at, ruleset, visibility, entry_gc, vault_gc, pubkey)
         values ($1, $2, 'club', 5, 2, 'open', $3, 'classic', 'public', 50, 250, 'room-pda')`,
        [roomId, specs[0]!.id, expiryAt.toISOString()],
      );

      const resolvedPlayers = [];
      for (let i = 0; i < specs.length; i++) {
        const s = specs[i]!;
        const resolved = await resolveRoomAccount(sql, s.id);
        assert.equal(resolved.accountId, s.id);
        assert.equal(resolved.username, s.username);
        await sql.query(
          "insert into room_seats (room_id, user_id, is_bot, seat, token, name) values ($1, $2, false, $3, $4, $5)",
          [roomId, resolved.accountId, i, s.token, s.name],
        );
        await appendGamePointEntry(sql, {
          accountId: resolved.accountId,
          kind: "debit",
          delta: -50,
          description: `Entry lock for room ${roomId}`,
          source: "room_entry",
          idempotencyKey: `room:join:${roomId}:${resolved.accountId}`,
          roomId,
          provenance: { classification: "game_spend", gameId: "monopoly", originatingPlayerId: resolved.accountId },
        });
        resolvedPlayers.push({
          id: resolved.accountId,
          name: s.name,
          username: resolved.username,
          token: s.token,
          isBot: false,
          wallet: `pda-${resolved.accountId}`,
        });
      }

      // Start a 5-player match using the existing engine without rebuilding it
      const started = reduce(
        emptyLobby({ hostId: specs[0]!.id, roomCode: roomId, now: NOW }),
        {
          type: "start",
          players: resolvedPlayers,
          mode: "normal",
          houseRules: { auctions: true, freeParkingJackpot: false },
          hostId: specs[0]!.id,
          roomCode: roomId,
          seed: 19,
        },
        { actorId: specs[0]!.id, now: NOW },
      );
      assert.equal(started.ok, true, started.error);
      let state = started.state;
      assert.equal(state.players.length, 5);
      assert.deepEqual(
        state.players.map((p) => p.id),
        specs.map((s) => s.id),
      );
      assert.deepEqual(
        state.players.map((p) => p.username),
        specs.map((s) => s.username),
      );

      const matchId = `m-${roomId}`;
      await sql.query(
        "insert into matches (id, room_id, state, status, seq) values ($1, $2, $3::jsonb, 'live', $4)",
        [matchId, roomId, JSON.stringify(state), state.seq],
      );
      await sql.query("update rooms set status = 'live' where id = $1", [roomId]);

      // Property ownership + purchase (acct-1 buys space 1)
      state = act(state, { type: "roll" }, "acct-1", NOW + 1_000, [1, 0]);
      assert.equal(state.phase, "awaiting_buy");
      state = act(state, { type: "buy" }, "acct-1", NOW + 2_000);
      assert.equal(state.lots[1]!.ownerId, "acct-1");

      // Property trading (acct-1 trades space 1 to acct-2 for $80)
      state = act(
        state,
        { type: "propose_trade", toId: "acct-2", offerCash: 0, requestCash: 80, offerProps: [1], requestProps: [] },
        "acct-1",
        NOW + 3_000,
      );
      assert.equal(state.phase, "trading");
      state = act(state, { type: "respond_trade", accept: true }, "acct-2", NOW + 4_000);
      assert.equal(state.lots[1]!.ownerId, "acct-2");

      // Multiplayer sync revision protocol: stale revision rejected, valid turn handoff succeeds
      const receipts: PracticeReceipts = {};
      const stale = applyPracticeRequest(
        state,
        "acct-1",
        { actionId: "11111111-1111-4111-8111-111111111111", expectedRevision: 0, action: { type: "end_turn" } },
        receipts,
        NOW + 5_000,
      );
      assert.equal(stale.ok, false);
      const synced = applyPracticeRequest(
        state,
        "acct-1",
        { actionId: "22222222-2222-4222-8222-222222222222", expectedRevision: state.revision ?? 0, action: { type: "end_turn" } },
        receipts,
        NOW + 5_100,
      );
      assert.equal(synced.ok, true, synced.error);
      state = synced.state;
      assert.equal(state.players[state.currentPlayerIndex]!.id, "acct-2");

      // 5-player auction flow (acct-2 lands on space 3, declines -> acct-3 bids $20, others pass)
      state = act(state, { type: "roll" }, "acct-2", NOW + 6_000, [1, 2]);
      assert.equal(state.phase, "awaiting_buy");
      state = act(state, { type: "decline_buy" }, "acct-2", NOW + 7_000);
      assert.equal(state.phase, "auction");
      assert.equal(state.auction?.remaining.length, 5);
      const firstBidder = state.auction!.awaitingId;
      state = act(state, { type: "auction_bid", amount: 20 }, firstBidder, NOW + 8_000);
      while (state.phase === "auction") {
        state = act(state, { type: "auction_pass" }, state.auction!.awaitingId, state.lastUpdated + 100);
      }
      assert.equal(state.lots[3]!.ownerId, firstBidder);

      // Change acct-2's username mid-match: ownership stays bound to immutable account ID while views show new handle
      const acct2Before = await readPlayerAccount(sql, "acct-2");
      await changeUsername(sql, "acct-2", { username: "ben_renamed", expectedVersion: acct2Before.version });
      const hydrated = await hydrateStateUsernames(sql, state);
      assert.equal(hydrated.players.find((p) => p.id === "acct-2")?.username, "ben_renamed");
      assert.equal(hydrated.lots[1]!.ownerId, "acct-2");
      assert.equal(standings(hydrated).find((s) => s.id === "acct-2")?.username, "ben_renamed");

      // Settle the 5-player match and verify GC ledger + provenance reconciliation across all 5 accounts
      const finalState = structuredClone(state);
      finalState.phase = "game_over";
      finalState.winnerId = "acct-2";
      finalState.players[1]!.cash = 3000;
      const settled = applySettleMatch(finalState, "club", 1, roomId);
      if (!settled.ok) throw new Error(settled.error);
      for (const payout of settled.payouts) {
        if (payout.gc <= 0) continue;
        await appendGamePointEntry(sql, {
          accountId: payout.userId,
          kind: gamePointKindForDelta(payout.gc),
          delta: payout.gc,
          description: `Match payout · room ${roomId}`,
          source: "match_payout",
          idempotencyKey: `match:${matchId}:payout:${payout.userId}`,
          roomId,
          matchId,
          provenance: { classification: "match_settlement", gameId: "monopoly", originatingPlayerId: payout.userId },
        });
      }
      if (settled.house > 0) {
        await appendGamePointEntry(sql, {
          accountId: PROTOCOL_USER,
          kind: "credit",
          delta: settled.house,
          description: `House cut · room ${roomId}`,
          source: "house_fee",
          idempotencyKey: `match:${matchId}:house`,
          roomId,
          matchId,
          provenance: { classification: "game_spend", gameId: "monopoly", originatingPlayerId: specs[0]!.id },
        });
      }
      await sql.query(
        "update matches set state = $2::jsonb, status = 'settled', payouts = $3::jsonb, winner_id = $4, ended_at = now() where id = $1",
        [matchId, JSON.stringify(finalState), JSON.stringify(settled.payouts), finalState.winnerId],
      );
      await sql.query("update rooms set status = 'settled', vault_gc = 0 where id = $1", [roomId]);

      // Every player's balance and provenance must reconcile identically with wallets.gc_balance
      for (const s of specs) {
        const bal = await readGamePointBalance(sql, s.id);
        const audit = await auditGamePointAccount(sql, s.id);
        const prov = await auditPointProvenance(sql, s.id);
        assert.equal(bal.reconciled, true, `balance projection mismatch for ${s.id}`);
        assert.equal(audit.consistent, true, `ledger sum mismatch for ${s.id}`);
        assert.equal(audit.projected, true, `wallet projection mismatch for ${s.id}`);
        assert.equal(prov.consistent, true, `provenance mismatch for ${s.id}`);
      }

      // Match history is strictly associated with player accounts and reflects updated usernames
      const hist2 = await loadPlayerMatchHistory(sql, "acct-2");
      assert.equal(hist2.length, 1);
      assert.equal(hist2[0]!.matchId, matchId);
      assert.equal(hist2[0]!.won, true);
      assert.equal(hist2[0]!.winnerId, "acct-2");
      assert.equal(hist2[0]!.winnerUsername, "ben_renamed");
      assert.equal(hist2[0]!.players.length, 5);
      assert.ok(hist2[0]!.gcPayout > 0);

      const outsiderHistory = await loadPlayerMatchHistory(sql, "acct-outsider");
      assert.equal(outsiderHistory.length, 0);
    } finally {
      await db.close();
    }
  });

  it("preserves all critical waiting-room and per-turn timer invariants on account-backed 5-player games", async () => {
    const { db, sql, createAccount } = await setupDb();
    try {
      const ids = ["tmr-1", "tmr-2", "tmr-3", "tmr-4", "tmr-5"];
      const tokens: TokenId[] = ["hat", "car", "dog", "cat", "shoe"];
      for (let i = 0; i < ids.length; i++) {
        await createAccount(ids[i]!, `Player ${i + 1}`, `timer_user_${i + 1}`);
      }

      // 1. Waiting-room 5-minute creator inactivity timeout
      assert.equal(CREATOR_INACTIVITY_MS, 300_000);
      assert.equal(ROOM_TTL_MS, 300_000);
      const room = { id: "TMR5", status: "open", expiry_at: new Date(NOW + ROOM_TTL_MS), player_limit: 5 };
      await sql.query(
        `insert into rooms (id, creator_id, stake_tier, player_limit, min_players, status, expiry_at, ruleset, visibility, entry_gc, vault_gc, pubkey)
         values ($1, $2, 'street', 5, 2, 'open', $3, 'classic', 'public', 0, 0, 'pda-tmr5')`,
        [room.id, ids[0]!, room.expiry_at.toISOString()],
      );
      await sql.query("insert into room_seats (room_id, user_id, is_bot, seat, token, name) values ($1, $2, false, 0, 'hat', 'Player 1')", [room.id, ids[0]!]);

      assert.equal(await authenticatedRoomInactive(sql, room, NOW + 299_999), false);
      assert.equal(await authenticatedRoomInactive(sql, room, NOW + 300_000), true);

      // 2. Waiting-room timeout MUST NOT apply once the game begins (status = 'live')
      assert.equal(await authenticatedRoomInactive(sql, { ...room, status: "live" }, NOW + 3_600_000), false);

      // 3. Per-turn timer: no auto-play before 90s deadline, manual return resets streak, 3 auto-turns forfeit with original snapshot
      const started = reduce(
        emptyLobby({ hostId: ids[0]!, roomCode: room.id, now: NOW }),
        {
          type: "start",
          players: ids.map((id, i) => ({
            id,
            name: `Player ${i + 1}`,
            username: `timer_user_${i + 1}`,
            token: tokens[i]!,
            isBot: false,
            wallet: `pda-${id}`,
          })),
          mode: "normal",
          houseRules: { auctions: false, freeParkingJackpot: false },
          hostId: ids[0]!,
          roomCode: room.id,
          seed: 55,
        },
        { actorId: ids[0]!, now: NOW },
      );
      assert.equal(started.ok, true, started.error);
      let g = started.state;
      assert.equal(SHOT_CLOCK_MS, 90_000);
      assert.equal(g.turnDeadline, NOW + SHOT_CLOCK_MS);

      // Auto-play rejected 1ms before timer expires
      const tooEarly = reduce(g, { type: "shot_clock" }, { actorId: ids[1]!, now: g.turnDeadline! - 1 });
      assert.equal(tooEarly.ok, false);
      assert.equal(tooEarly.state, g);
      assert.equal("inactivity" in g.players[0]!, false);

      // Miss 1 turn -> counter = 1
      g = finishAutoTurn(act(g, { type: "shot_clock" }, ids[1]!, g.turnDeadline!));
      assert.equal(g.players[0]!.inactivity?.consecutiveAutoTurns, 1);

      // Return on next turn and complete manual gameplay -> resets inactivity counter
      g = advanceOthersUntil(g, ids[0]!);
      g = act(g, { type: "roll" }, ids[0]!, g.lastUpdated + 100, [1, 2]);
      if (g.phase === "awaiting_buy") g = act(g, { type: "decline_buy" }, ids[0]!, g.lastUpdated + 100);
      if (g.phase === "card_drawn") g = act(g, { type: "acknowledge_card" }, ids[0]!, g.lastUpdated + 100);
      g = act(g, { type: "end_turn" }, ids[0]!, g.lastUpdated + 100);
      assert.equal("inactivity" in g.players[0]!, false, "manual turn completion must reset inactivity counter");

      // Now miss 3 consecutive turns -> original holdings preserved and forfeited on turn 3
      g = advanceOthersUntil(g, ids[0]!);
      g.lots[1] = { ownerId: ids[0]!, houses: 1, mortgaged: false };
      const expectedHoldings = assetValue(g, g.players[0]!);

      // Auto-turn 1
      g = finishAutoTurn(act(g, { type: "shot_clock" }, ids[1]!, g.turnDeadline!));
      assert.equal(g.players[0]!.inactivity?.consecutiveAutoTurns, 1);
      assert.equal(g.players[0]!.inactivity?.holdings.total, expectedHoldings);
      assert.equal(g.players[0]!.bankrupt, false);

      // Auto-turn 2
      g = advanceOthersUntil(g, ids[0]!);
      g = finishAutoTurn(act(g, { type: "shot_clock" }, ids[1]!, g.turnDeadline!));
      assert.equal(g.players[0]!.inactivity?.consecutiveAutoTurns, 2);
      assert.equal(g.players[0]!.bankrupt, false);

      // Auto-turn 3 -> inactivity forfeit using original snapshot, remaining 4 accounts continue normally
      g = advanceOthersUntil(g, ids[0]!);
      g = finishAutoTurn(act(g, { type: "shot_clock" }, ids[1]!, g.turnDeadline!));
      assert.equal(g.players[0]!.inactivity?.consecutiveAutoTurns, 3);
      assert.equal(g.players[0]!.forfeited, true);
      assert.equal(g.players[0]!.bankrupt, true);
      assert.equal(g.players[0]!.inactivity?.forfeitedHoldings, expectedHoldings);
      assert.equal(g.lots[1]!.ownerId, null);
      assert.equal(g.players[g.currentPlayerIndex]!.id, ids[1]!);
      assert.equal(g.phase !== "game_over", true);
    } finally {
      await db.close();
    }
  });
});
