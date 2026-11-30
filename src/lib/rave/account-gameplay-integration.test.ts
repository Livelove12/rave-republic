import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { initializeGameCurrency, recordGameCurrency } from "../economy/game-currency.server.ts";
import { escrowService } from "../economy/escrow.server.ts";
import { initializeCentralBankVault } from "../economy/central-bank-drip.server.ts";
import { type BasketPlan } from "../economy/basket-settlement.ts";
import { reputationDelta } from "../economy/unlocks.ts";
import { parseUsd } from "../economy/wager-values.ts";
import {
  acceptWagerDeposit,
  ClearingGuardError,
  configureRoomWager,
  issueWagerQuote,
  matchClearingReceipt,
  type WagerAdapters,
  type WagerQuote,
} from "../economy/wagers.server.ts";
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
import { activeBoardProgress, assetValue } from "../game/rules.ts";
import { SHOT_CLOCK_MS, type Action, type GameState, type TokenId } from "../game/types.ts";
import { applyPracticeRequest, type PracticeReceipts } from "../multiplayer/match-protocol.ts";
import { authenticatedRoomInactive, CREATOR_INACTIVITY_MS } from "../multiplayer/room-lifecycle.server.ts";
import { SPL_TOKEN_PROGRAM, type WagerRpc } from "../solana/helius-wagers.server.ts";
import { applySettleMatch } from "../solana/runtime.ts";
import {
  assertBotsAllowedInRoom,
  enforceClearingTradeFairness,
  settleFundedClearingMatch,
} from "./clearing-settlement.server.ts";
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
  "0008_economy_automation.sql",
  "0009_wallet_proof.sql",
  "0010_room_inactivity.sql",
  "0011_multi_token_wagers.sql",
  "0012_game_currency_ledger.sql",
  "0013_basket_settlement.sql",
  "0015_wager_token_display_order.sql",
  "0017_active_card_rewards.sql",
  "0019_payout_withdrawal_fee.sql",
  "0020_economy_withdrawal_fee.sql",
  "0027_clearing_modes_and_caps.sql",
  "0028_escrow_pots.sql",
  "0029_fee_epoch_bridge.sql",
  "0030_central_bank_two_way_netting.sql",
  "0031_clearing_fee_pool_lots.sql",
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
  const makeSql = (conn: { query: PGlite["query"] }) =>
    ({
      query: async <T = Record<string, unknown>>(query: string, params: unknown[] = []) =>
        (await conn.query<T>(query, params)).rows,
    }) as unknown as Sql;
  const sql = makeSql(db);
  const transaction = <T>(work: (tx: Sql) => Promise<T>) => db.transaction((conn) => work(makeSql(conn)));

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

  return { db, sql, transaction, createAccount };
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

describe("Clearinghouse end-to-end verification", () => {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const addr = (n: number) => "1".repeat(31) + alphabet[n]!;
  const sig = (n: number) => "1".repeat(63) + alphabet[n]!;

  function makeAdapters(transaction: <T>(work: (tx: Sql) => Promise<T>) => Promise<T>) {
    const mint = addr(1);
    const receipts = new Map<string, WagerQuote>();
    let inTransactionDepth = 0;

    const trackedTx = async <T>(work: (tx: Sql) => Promise<T>) => {
      inTransactionDepth += 1;
      try {
        return await transaction(work);
      } finally {
        inTransactionDepth -= 1;
      }
    };

    const assertOutsideTx = (op: string) => {
      assert.equal(inTransactionDepth, 0, `${op} must never execute inside a DB transaction`);
    };

    const rpc = (async (method: string, params: unknown[]) => {
      assertOutsideTx(`RPC:${method}`);
      if (method === "getGenesisHash") return "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
      if (method === "getAccountInfo") {
        return {
          value: {
            owner: SPL_TOKEN_PROGRAM,
            data: { parsed: { type: "mint", info: { decimals: 6, isInitialized: true } } },
          },
        };
      }
      if (method === "getTransaction") {
        const q = receipts.get(params[0] as string)!;
        const b = (index: number, owner: string, amount: string) => ({
          accountIndex: index,
          mint,
          owner,
          uiTokenAmount: { amount, decimals: 6 },
        });
        return {
          slot: 100,
          blockTime: NOW / 1000,
          transaction: {
            signatures: [params[0]],
            message: {
              accountKeys: [
                { pubkey: q.wallet, signer: true },
                { pubkey: addr(20), signer: false },
                { pubkey: addr(21), signer: false },
              ],
            },
          },
          meta: {
            err: null,
            preTokenBalances: [b(1, q.wallet, (BigInt(q.tokenAtoms) * 2n).toString()), b(2, addr(22), "0")],
            postTokenBalances: [b(1, q.wallet, q.tokenAtoms), b(2, addr(22), q.tokenAtoms)],
          },
        };
      }
      throw new Error(`Unexpected RPC ${method}`);
    }) as WagerRpc;

    const adapters: WagerAdapters = {
      enabled: true,
      network: "mainnet-beta",
      escrowProgram: addr(25),
      supportsMultiAssetEscrow: true,
      onchainIdempotency: true,
      now: () => NOW,
      transaction: trackedTx,
      readPrice: async (token) => {
        assertOutsideTx("readPrice");
        return {
          source: "jupiter-v3",
          mint: token.mint,
          price: { numerator: "1", denominator: "1" },
          sourceSlot: 100,
          publishedAt: NOW - 1_000,
        };
      },
      verifyDeposit: async (q, signature) => {
        assertOutsideTx("verifyDeposit");
        receipts.set(signature, q);
        return {
          source: "helius-finalized-escrow",
          finalized: true,
          custody: "retained-in-escrow",
          operationId: q.id,
          roomId: q.roomId,
          userId: q.userId,
          wallet: q.wallet,
          network: q.token.network,
          mint: q.token.mint,
          decimals: q.token.decimals,
          tokenAtoms: q.tokenAtoms,
          escrowProgram: q.terms.escrow_program,
          signature,
          slot: 100,
          blockTime: NOW,
          sourceTokenAccount: addr(20),
          vaultTokenAccount: addr(21),
          vaultOwner: addr(22),
        };
      },
      submitRefund: async () => {
        assertOutsideTx("submitRefund");
        return { signature: sig(40) };
      },
      confirmRefund: async () => {
        assertOutsideTx("confirmRefund");
        return "pending";
      },
      rpc,
    };

    return { mint, adapters, trackedTx };
  }

  it("verifies bot quarantine, 24h friend_clearing cap, ±25% trade guardrail, round floor, atomic settlement, and lock order without RPC inside transactions", async () => {
    const { db, sql, transaction, createAccount } = await setupDb();
    try {
      const { mint, adapters, trackedTx } = makeAdapters(transaction);
      await sql.query(
        "INSERT INTO wager_supported_tokens(network,mint,version,symbol,decimals,token_program,approved) VALUES ('mainnet-beta',$1,'v1','USDT',6,$2,true)",
        [mint, SPL_TOKEN_PROGRAM],
      );

      await createAccount("acct-1", "Alice", "alice_c");
      await createAccount("acct-2", "Bob", "bob_c");
      await createAccount("acct-3", "Carol", "carol_c");
      await sql.query("INSERT INTO verified_wallets(user_id, pubkey) VALUES ('acct-1', $1), ('acct-2', $2), ('acct-3', $3)", [
        addr(10),
        addr(11),
        addr(12),
      ]);
      await trackedTx((tx) =>
        initializeCentralBankVault(tx, { mint, initialReserveAtoms: 300_000_000_000_000n, now: NOW }),
      );

      const expIso = new Date(NOW + 300_000).toISOString();

      // 1. Bot Quarantine: doFillBots guard fails on BOTH public_clearing and friend_clearing, succeeds on practice.
      await sql.query(
        "INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit,stake_tier,ruleset,visibility,entry_gc,vault_gc,pubkey) VALUES ('PUBBOT','acct-1','open',$1,4,'street','classic','public',0,0,'pda-pub'),('FRDBOT','acct-1','open',$1,4,'street','classic','public',0,0,'pda-frd'),('PRACBOT','acct-1','open',$1,4,'street','classic','public',0,0,'pda-prac')",
        [expIso],
      );
      await trackedTx((tx) => configureRoomWager(tx, adapters, "PUBBOT", parseUsd("10"), NOW, "public_clearing"));
      await trackedTx((tx) => configureRoomWager(tx, adapters, "FRDBOT", parseUsd("10"), NOW, "friend_clearing"));

      const pubBotCheck = await assertBotsAllowedInRoom(sql, "PUBBOT");
      const frdBotCheck = await assertBotsAllowedInRoom(sql, "FRDBOT");
      const pracBotCheck = await assertBotsAllowedInRoom(sql, "PRACBOT");
      assert.equal(pubBotCheck.ok, false);
      assert.equal(frdBotCheck.ok, false);
      assert.equal(pracBotCheck.ok, true);
      assert.equal((await sql.query("SELECT * FROM room_seats WHERE room_id IN ('PUBBOT','FRDBOT') AND is_bot=true")).length, 0);

      // 2. Friend Clearing Cap: 6th friend_clearing attempt within 24h fails with FRIEND_CLEARING_CAP_REACHED.
      for (let i = 0; i < 5; i++) {
        const rid = `CAP${i}`;
        const mid = `m-${rid}`;
        await sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit,stake_tier,pubkey) VALUES ($1,'acct-3','open',$2,2,'street',$3)", [rid, expIso, `pda-${rid}`]);
        await trackedTx((tx) => configureRoomWager(tx, adapters, rid, parseUsd("10"), NOW, "friend_clearing"));
        await sql.query("UPDATE rooms SET status='settled' WHERE id=$1", [rid]);
        await sql.query("INSERT INTO matches(id,room_id,status,state) VALUES ($1,$2,'settled','{}'::jsonb)", [mid, rid]);
        await sql.query("INSERT INTO friend_clearing_tracker(user_id,match_id,room_id,cleared_at) VALUES ('acct-3',$1,$2,$3)", [
          mid,
          rid,
          NOW - (i + 1) * 60_000,
        ]);
      }
      await assert.rejects(
        issueWagerQuote(sql, adapters, { roomId: "FRDBOT", userId: "acct-3", mint, tokenVersion: "v1" }, NOW),
        (err: unknown) => err instanceof ClearingGuardError && err.code === "FRIEND_CLEARING_CAP_REACHED",
      );
      const pubAllowedQuote = await issueWagerQuote(sql, adapters, { roomId: "PUBBOT", userId: "acct-3", mint, tokenVersion: "v1" }, NOW);
      assert.equal(pubAllowedQuote.roomId, "PUBBOT");

      // 3. Trade Guardrail: ±25%+ lopsided trade fails in clearing room and succeeds in practice.
      let tradeState = reduce(
        emptyLobby({ hostId: "acct-1", roomCode: "PUBBOT", now: NOW }),
        {
          type: "start",
          players: [
            { id: "acct-1", name: "Alice", token: "hat", isBot: false, wallet: addr(10) },
            { id: "acct-2", name: "Bob", token: "car", isBot: false, wallet: addr(11) },
          ],
          mode: "normal",
          hostId: "acct-1",
          roomCode: "PUBBOT",
        },
        { actorId: "acct-1", now: NOW },
      ).state;
      tradeState.lots[1] = { ownerId: "acct-1", houses: 0, mortgaged: false };
      tradeState = act(tradeState, { type: "roll" }, "acct-1", NOW + 1, [4, 6]); // Space 10 (Just Visiting) -> post_move directly
      assert.equal(tradeState.phase, "post_move");
      const lopsidedPropose: Action = {
        type: "propose_trade",
        toId: "acct-2",
        offerCash: 40, // $40 cash + $60 lot = $100
        offerProps: [1],
        requestCash: 500, // $500 cash -> 80% deviation
        requestProps: [],
      };
      const clearingProposeGuard = await enforceClearingTradeFairness(sql, "PUBBOT", tradeState, lopsidedPropose);
      assert.equal(clearingProposeGuard.ok, false);
      if (!clearingProposeGuard.ok) {
        assert.equal(clearingProposeGuard.code, "TRADE_VALUE_IMBALANCE");
        assert.equal(clearingProposeGuard.offerValue, 100);
        assert.equal(clearingProposeGuard.requestValue, 500);
        assert.equal(clearingProposeGuard.deviationPercent, 80);
      }

      // Same trade succeeds in practice room and via engine reducer.
      const practiceProposeGuard = await enforceClearingTradeFairness(sql, "PRACBOT", tradeState, lopsidedPropose);
      assert.equal(practiceProposeGuard.ok, true);
      const tradingState = act(tradeState, lopsidedPropose, "acct-1", NOW + 3);
      assert.equal(tradingState.phase, "trading");

      const acceptAction: Action = { type: "respond_trade", accept: true };
      const clearingAcceptGuard = await enforceClearingTradeFairness(sql, "PUBBOT", tradingState, acceptAction);
      assert.equal(clearingAcceptGuard.ok, false);
      if (!clearingAcceptGuard.ok) assert.equal(clearingAcceptGuard.code, "TRADE_VALUE_IMBALANCE");

      const practiceAcceptGuard = await enforceClearingTradeFairness(sql, "PRACBOT", tradingState, acceptAction);
      assert.equal(practiceAcceptGuard.ok, true);
      const acceptedState = act(tradingState, acceptAction, "acct-2", NOW + 4);
      assert.equal(acceptedState.lots[1]?.ownerId, "acct-2");

      // Helper to seed & start a 2-player funded clearing room cleanly.
      async function setupFundedMatch(roomId: string, matchId: string, mode: "public_clearing" | "friend_clearing") {
        await sql.query(
          "INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit,stake_tier,ruleset,visibility,entry_gc,vault_gc,pubkey) VALUES ($1,'acct-1','open',$2,2,'street','classic','public',0,0,$3)",
          [roomId, expIso, `pda-${roomId}`],
        );
        await trackedTx((tx) => configureRoomWager(tx, adapters, roomId, parseUsd("10"), NOW, mode));
        const q1 = await issueWagerQuote(sql, adapters, { roomId, userId: "acct-1", mint, tokenVersion: "v1" }, NOW);
        const q2 = await issueWagerQuote(sql, adapters, { roomId, userId: "acct-2", mint, tokenVersion: "v1" }, NOW);
        const s1 = sig(mode === "public_clearing" ? 5 : 15);
        const s2 = sig(mode === "public_clearing" ? 6 : 16);
        await acceptWagerDeposit(sql, adapters, { quoteId: q1.id, userId: "acct-1", signature: s1, name: "Alice", token: "hat" }, NOW + 1);
        await acceptWagerDeposit(sql, adapters, { quoteId: q2.id, userId: "acct-2", signature: s2, name: "Bob", token: "car" }, NOW + 1);

        const initial = reduce(
          emptyLobby({ hostId: "acct-1", roomCode: roomId, now: NOW }),
          {
            type: "start",
            players: [
              { id: "acct-1", name: "Alice", token: "hat", isBot: false, wallet: addr(10) },
              { id: "acct-2", name: "Bob", token: "car", isBot: false, wallet: addr(11) },
            ],
            mode: "normal",
            hostId: "acct-1",
            roomCode: roomId,
          },
          { actorId: "acct-1", now: NOW },
        ).state;
        await sql.query(
          "INSERT INTO matches(id,room_id,status,state,seq,action_revision) VALUES ($1,$2,'live',$3::jsonb,$4,0)",
          [matchId, roomId, JSON.stringify(initial), initial.seq],
        );
        const seats = await sql.query<any>("SELECT * FROM room_seats WHERE room_id=$1 ORDER BY seat", [roomId]);
        await trackedTx(async (tx) => {
          const locked = await escrowService.lockMatchEscrow(tx, {
            matchId,
            roomId,
            room: { entry_gc: 0, vault_gc: 0 },
            seats,
            now: NOW + 10,
          });
          assert.equal(locked.ok, true);
          await initializeGameCurrency(tx, matchId, NOW + 10);
        });
        return initial;
      }

      // 4. Minimum Round Floor: forfeiting on Round 3 sets voided-early-forfeit & queues refunds with 0 basket_entitlements.
      const earlyInitial = await setupFundedMatch("FLOOR3", "m-FLOOR3", "public_clearing");
      const preForfeitEarly = { ...earlyInitial, turnsPlayed: 6 }; // 3 full rounds (< 10 required)
      const forfeitedEarly = act(preForfeitEarly, { type: "forfeit" }, "acct-2", NOW + 50);
      assert.equal(forfeitedEarly.phase, "game_over");

      await trackedTx(async (tx) => {
        const res = await settleFundedClearingMatch(tx, {
          roomId: "FLOOR3",
          matchId: "m-FLOOR3",
          state: forfeitedEarly,
          now: NOW + 100,
        });
        assert.equal(res.alreadySettled, false);
        if (!res.alreadySettled) assert.equal(res.outcome.status, "voided-early-forfeit");
      });

      const [floorIntent] = await sql.query<{ status: string }>("SELECT status FROM wager_settlement_intents WHERE match_id='m-FLOOR3'");
      assert.equal(floorIntent?.status, "voided-early-forfeit");
      assert.equal((await sql.query("SELECT * FROM wager_refund_intents WHERE room_id='FLOOR3' AND status='queued'")).length, 2);
      assert.equal((await sql.query("SELECT * FROM basket_settlement_plans WHERE match_id='m-FLOOR3'")).length, 0);
      assert.equal((await sql.query("SELECT * FROM basket_entitlements e JOIN wager_deposits d ON d.id=e.deposit_id WHERE d.room_id='FLOOR3'")).length, 0);
      assert.equal((await sql.query<{ status: string }>("SELECT status FROM matches WHERE id='m-FLOOR3'"))[0]?.status, "settled");
      assert.equal((await sql.query<{ status: string }>("SELECT status FROM rooms WHERE id='FLOOR3'"))[0]?.status, "settled");
      assert.equal((await escrowService.readEscrowPot(sql, "m-FLOOR3"))?.status, "voided");
      assert.equal((await sql.query("SELECT * FROM match_bank_settlement_pnl WHERE match_id='m-FLOOR3'")).length, 0);
      assert.equal((await sql.query("SELECT * FROM central_bank_drip_ledger WHERE match_id='m-FLOOR3'")).length, 0);
      assert.equal((await sql.query("SELECT * FROM economy_bank_expenses WHERE id='bank-topup:m-FLOOR3'")).length, 0);

      // 5 & 6. Atomic Settlement (12+ round friend_clearing win with active-board Bank Top-Up) + strict Lock Ordering check.
      const friendInitial = await setupFundedMatch("WINFRD", "m-WINFRD", "friend_clearing");
      const steps: Array<{ rev: number; actor: string; action: Action; before: GameState; after: GameState; at: number }> = [];
      let cur = friendInitial;
      let rev = 0;
      let t = NOW + 150;
      const pushStep = (actor: string, action: Action, dice?: [number, number], beforeState: GameState = cur) => {
        rev += 1;
        t += 1;
        const after = act(beforeState, action, actor, t, dice);
        steps.push({ rev, actor, action, before: beforeState, after, at: t });
        cur = after;
      };
      for (let i = 0; i < 5; i++) {
        const readyP1: GameState = {
          ...cur,
          players: cur.players.map((p, idx) => (idx === 0 ? { ...p, position: 38 } : p)),
        };
        pushStep("acct-1", { type: "roll" }, [1, 2], readyP1); // pos 38 -> pos 1 (Pass GO +$200 -> 2500 MM total after 5 cycles)
        if (i === 0) pushStep("acct-1", { type: "buy" }); // buy Mediterranean ($60), converts cash -> property
        if (i === 4) {
          const beforeEndTurn: GameState = { ...cur, turnsPlayed: 23 };
          pushStep("acct-1", { type: "end_turn" }, undefined, beforeEndTurn); // turnsPlayed = 24 (12 full rounds)
          break;
        }
        pushStep("acct-1", { type: "end_turn" });

        const readyP2: GameState = {
          ...cur,
          players: cur.players.map((p, idx) => (idx === 1 ? { ...p, position: i === 0 ? 35 : 7 } : p)),
        };
        pushStep("acct-2", { type: "roll" }, [1, 2], readyP2); // i=0: Luxury Tax (-$100 -> $1400 cash); i>0: Just Visiting
        pushStep("acct-2", { type: "end_turn" });
      }
      pushStep("acct-2", { type: "forfeit" }); // 50% of $1400 (+$700) to acct-1 -> 2500 + 700 = 3200 MM total worth
      const forfeitedFriend = cur;
      assert.equal(forfeitedFriend.phase, "game_over");
      assert.equal(forfeitedFriend.winnerId, "acct-1");

      const [aliceBefore] = await sql.query<{ reputation_score: number; wins: number; total_games: number }>(
        "SELECT reputation_score, wins, total_games FROM wallets WHERE user_id='acct-1'",
      );

      const lockSequence: string[] = [];
      await trackedTx(async (tx) => {
        for (const s of steps) {
          await recordGameCurrency(tx, {
            matchId: "m-WINFRD",
            revision: s.rev,
            operationId: randomUUID(),
            actorId: s.actor,
            action: s.action,
            before: s.before,
            after: s.after,
            now: s.at,
          });
          await tx.query("UPDATE matches SET state=$2::jsonb, seq=$3, action_revision=$4 WHERE id=$1", [
            "m-WINFRD",
            JSON.stringify(s.after),
            s.after.seq,
            s.rev,
          ]);
        }

        const spyTx = {
          query: async <T = Record<string, unknown>>(text: string, params?: unknown[]) => {
            if (/for\s+update/i.test(text)) lockSequence.push(text.replace(/\s+/g, " ").trim());
            return tx.query<T>(text, params);
          },
        } as unknown as Sql;

        const res = await settleFundedClearingMatch(spyTx, {
          roomId: "WINFRD",
          matchId: "m-WINFRD",
          state: forfeitedFriend,
          now: NOW + 300,
        });
        assert.equal(res.alreadySettled, false);
        if (!res.alreadySettled) assert.equal(res.outcome.status, "awaiting-verifier");
      });

      const [aliceAfter] = await sql.query<{ reputation_score: number; wins: number; total_games: number }>(
        "SELECT reputation_score, wins, total_games FROM wallets WHERE user_id='acct-1'",
      );
      assert.equal(Number(aliceAfter!.reputation_score), Number(aliceBefore!.reputation_score) + reputationDelta(1, true));
      assert.equal(Number(aliceAfter!.wins), Number(aliceBefore!.wins) + 1);
      assert.equal(Number(aliceAfter!.total_games), Number(aliceBefore!.total_games) + 1);

      const [pnlRow] = await sql.query<{
        capped_topup_atoms: string;
        active_board_qualified: boolean;
      }>("SELECT capped_topup_atoms::text, active_board_qualified FROM match_bank_settlement_pnl WHERE match_id='m-WINFRD'");
      assert.equal(pnlRow?.active_board_qualified, true);
      assert.equal(pnlRow?.capped_topup_atoms, "1333333");

      const [vaultRow] = await sql.query<{ available_reserve_atoms: string; total_topups_atoms: string }>(
        "SELECT available_reserve_atoms::text, total_topups_atoms::text FROM central_bank_vault WHERE id=1",
      );
      assert.equal(vaultRow?.total_topups_atoms, "1333333");
      assert.equal(vaultRow?.available_reserve_atoms, (300_000_000_000_000n - 1_333_333n).toString());

      const [dripRow] = await sql.query<{ entry_type: string; amount_atoms: string; status: string }>(
        "SELECT entry_type, amount_atoms::text, status FROM central_bank_drip_ledger WHERE match_id='m-WINFRD'",
      );
      assert.equal(dripRow?.entry_type, "match_topup");
      assert.equal(dripRow?.amount_atoms, "1333333");
      assert.equal(dripRow?.status, "queued");

      const [expenseRow] = await sql.query<{ amount: string }>(
        "SELECT amount::text FROM economy_bank_expenses WHERE id='bank-topup:m-WINFRD'",
      );
      assert.equal(expenseRow?.amount, "1333333");

      const [frozenPlan] = await sql.query<{ plan_hash: string; payload: BasketPlan }>(
        "SELECT plan_hash, payload FROM basket_settlement_plans WHERE match_id='m-WINFRD'",
      );
      assert.ok(frozenPlan?.plan_hash && frozenPlan.plan_hash.length === 64);
      assert.equal(frozenPlan.payload.feePolicy.settlementBps, 900);
      assert.ok(frozenPlan.payload.pools.every((p) => BigInt(p.feeAtoms) === (BigInt(p.lot.tokenAtoms) * 900n + 9_999n) / 10_000n));
      assert.equal(frozenPlan.payload.centralBankTopup?.cappedTopupAtoms, "1333333");
      assert.deepEqual(frozenPlan.payload.centralBankTopup?.payouts, [{ userId: "acct-1", atoms: "1333333" }]);

      const trackerRows = await sql.query<{ user_id: string }>(
        "SELECT user_id FROM friend_clearing_tracker WHERE match_id='m-WINFRD' AND room_id='WINFRD'",
      );
      assert.deepEqual(trackerRows.map((r) => r.user_id), ["acct-1"]);

      // Verify Postgres FOR UPDATE lock order: matches -> rooms -> wallets (COLLATE "C") -> basket_settlement_plans -> central_bank_vault
      const matchLockIdx = lockSequence.findIndex((q) => /from matches/i.test(q));
      const roomLockIdx = lockSequence.findIndex((q) => /from rooms/i.test(q));
      const walletLockIdx = lockSequence.findIndex((q) => /from wallets/i.test(q) && /order by user_id collate "C"/i.test(q));
      const basketLockIdx = lockSequence.findIndex((q) => /from basket_settlement_plans/i.test(q));
      const vaultLockIdx = lockSequence.findIndex((q) => /from central_bank_vault/i.test(q));
      assert.ok(
        matchLockIdx >= 0 &&
          roomLockIdx > matchLockIdx &&
          walletLockIdx > roomLockIdx &&
          basketLockIdx > walletLockIdx &&
          vaultLockIdx > basketLockIdx,
        `Unexpected lock order: ${JSON.stringify(lockSequence)}`,
      );

      // Verify HUD active-board progress + Game-Over Central Bank Statement receipt
      const startProgress = activeBoardProgress(friendInitial);
      assert.equal(startProgress.qualified, false);
      assert.equal(startProgress.ownedCount, 0);
      assert.equal(startProgress.thresholdCount, 14);
      const endProgress = activeBoardProgress(forfeitedFriend);
      assert.equal(endProgress.qualified, true);

      const receipt = await matchClearingReceipt(sql, "m-WINFRD", "WINFRD", "acct-1", forfeitedFriend);
      assert.equal(receipt?.centralBankStatement?.startingUnits, 1500);
      assert.equal(receipt?.centralBankStatement?.exchangeRateTokens, "10 USDT");
      assert.equal(receipt?.centralBankStatement?.escrowedPotDisplay, "20 USDT");
      assert.equal(receipt?.centralBankStatement?.finalBoardNetWorthDisplay, "21.333333 USDT");
      assert.equal(receipt?.centralBankStatement?.finalBoardUnits, 3200);
      assert.equal(receipt?.centralBankStatement?.outcome, "players_beat_bank");
      assert.equal(receipt?.centralBankStatement?.deltaDisplay, "1.333333 USDT");
      assert.equal(receipt?.centralBankStatement?.solvencyCapApplied, false);
    } finally {
      await db.close();
    }
  });
});
