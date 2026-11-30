import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PublicKey } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { pendingMigrations } from "../../../scripts/migration-plan.mjs";
import { emptyLobby, reduce } from "../game/engine.ts";
import { TOKENS, type GameState } from "../game/types.ts";
import { settleFundedClearingMatch } from "../rave/clearing-settlement.server.ts";
import type { WagerRpc } from "../solana/helius-wagers.server.ts";
import { configureEconomyAsset, readEconomyAccount, runEconomyAutomation, type AutomationAdapters } from "./automation.server.ts";
import { reserveBasketWithdrawal } from "./basket-settlement.server.ts";
import { BoardwalkExchangeError, exchangeEpochFor, placeExchangeOrder } from "./boardwalk-exchange.server.ts";
import { initializeCentralBankVault } from "./central-bank-drip.server.ts";
import { CreditBureauError, applyFirstLienSweep, openCreditPosition, repayCreditPosition } from "./credit-bureau.server.ts";
import { escrowService } from "./escrow.server.ts";
import { EconomyFundsError } from "./feature-purchases.server.ts";
import { initializeGameCurrency, recordGameCurrency } from "./game-currency.server.ts";
import {
  BACKING_CAPTAINS_CUT_BPS,
  BACKING_HOUSE_RAKE_BPS,
  BACKING_TIER_CONFIG,
  PlayerBackingError,
  computeAchievedProgressBps,
  lockBackingMarketsForMatch,
  placeBackingBet,
  readBackingSlipContext,
  readRoomBackingSnapshots,
  settleBackingMarketsForMatch,
} from "./player-backing.server.ts";
import { ECONOMY_POLICY } from "./policy.ts";
import {
  acceptWagerDeposit,
  configureRoomWager,
  issueWagerQuote,
  type WagerAdapters,
  type WagerQuote,
} from "./wagers.server.ts";

const NOW = 1_860_000_000_000;
const EPOCH = ECONOMY_POLICY.rewardEpochMs;

async function setupBackingDb() {
  const db = new PGlite();
  const entries = await readdir(new URL("../../../migrations", import.meta.url));
  for (const { name } of pendingMigrations(entries, [])) {
    await db.exec(await readFile(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  }

  const sqlFor = (conn: { query: PGlite["query"] }): Sql => {
    const fn = (async (strings: TemplateStringsArray, ...params: unknown[]) => {
      let q = strings[0]!;
      for (let i = 0; i < params.length; i++) q += `$${i + 1}${strings[i + 1]!}`;
      return (await conn.query(q, params)).rows;
    }) as Sql;
    fn.query = async <T>(q: string, params: unknown[] = []) => (await conn.query<T>(q, params)).rows;
    return fn;
  };

  const sql = sqlFor(db);
  const tx = async <T>(work: (s: Sql) => Promise<T>) => db.transaction((conn) => work(sqlFor(conn)));
  return { db, sql, tx };
}

async function seedFundedRoom(
  sql: Sql,
  opts: {
    roomId: string;
    matchId?: string;
    status?: "open" | "live" | "settled";
    entryUsdMicros?: string;
    seats: Array<{ userId: string; name: string; isBot?: boolean }>;
    createMatch?: boolean;
  },
): Promise<GameState> {
  const hostId = opts.seats[0]!.userId;
  const status = opts.status ?? "open";
  const entryUsdMicros = opts.entryUsdMicros ?? "1000000";
  await sql.query(
    `INSERT INTO rooms (id, creator_id, stake_tier, player_limit, min_players, status, expiry_at)
     VALUES ($1, $2, 'club', $3, 2, $4, now() + interval '1 hour')`,
    [opts.roomId, hostId, Math.max(2, opts.seats.length), status],
  );
  await sql.query(
    `INSERT INTO room_wager_terms (room_id, network, escrow_program, entry_usd_micros, version, created_at)
     VALUES ($1, 'devnet', 'EscrowProgram111111111111111111111111111111', $2::numeric, 'v1', $3)`,
    [opts.roomId, entryUsdMicros, NOW],
  );
  for (let i = 0; i < opts.seats.length; i++) {
    const s = opts.seats[i]!;
    await sql.query(
      `INSERT INTO room_seats (room_id, user_id, is_bot, seat, token, name)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [opts.roomId, s.userId, Boolean(s.isBot), i, TOKENS[i]!, s.name],
    );
  }

  const lobby = emptyLobby({ hostId, roomCode: opts.roomId, now: NOW, rng: 42 });
  const started = reduce(
    lobby,
    {
      type: "start",
      players: opts.seats.map((s, i) => ({
        id: s.userId,
        name: s.name,
        token: TOKENS[i]!,
        isBot: Boolean(s.isBot),
        wallet: s.userId,
      })),
      mode: "normal",
      houseRules: { ...lobby.houseRules, initialCash: 1500 },
      hostId,
      roomCode: opts.roomId,
      seed: 42,
    },
    { actorId: hostId, now: NOW },
  );
  assert.equal(started.ok, true, started.error);

  if (opts.createMatch && opts.matchId) {
    await sql.query(
      `INSERT INTO matches (id, room_id, state, status, seq, pot, house_cut)
       VALUES ($1, $2, $3::jsonb, 'live', $4, 0, 0)`,
      [opts.matchId, opts.roomId, JSON.stringify(started.state), started.state.seq],
    );
  }

  return started.state;
}

function setPlayerCash(state: GameState, userId: string, cash: number): GameState {
  const next = structuredClone(state);
  const p = next.players.find((x) => x.id === userId);
  assert.ok(p, `Expected player ${userId}`);
  p.cash = cash;
  p.bankrupt = false;
  return next;
}

test("placeBackingBet enforces cleared_funds, blocks self-short, enforces open room & tier lock, and flags leveraged entry", async () => {
  const { db, sql, tx } = await setupBackingDb();
  try {
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: "Mint111111111111111111111111111111111111111",
        initialReserveAtoms: 100_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    await seedFundedRoom(sql, {
      roomId: "room-gate",
      status: "open",
      seats: [
        { userId: "target-leveraged", name: "LevTarget" },
        { userId: "target-clean", name: "CleanTarget" },
      ],
    });

    // Fund practice wallets + cleared accounts
    await sql.query(
      "INSERT INTO wallets (user_id, gc_balance, reputation_score, banker_tier) VALUES ('practice-only', 99999, 10, 1), ('target-leveraged', 5000, 100, 3)",
    );
    await sql.query(
      "INSERT INTO economy_accounts (user_id, available, eligible_winnings, reserved) VALUES ('practice-only', 0, 0, 0), ('backer-1', 5000000, 5000000, 0), ('target-leveraged', 2000000, 2000000, 0)",
    );

    // 1. Cleared funds gate: explicit gc_balance fundingSource rejected.
    await assert.rejects(
      tx((s) =>
        placeBackingBet(s, "backer-1", "room-gate", "target-clean", "grow_25", "long", 100_000n, {
          now: NOW,
          fundingSource: "gc_balance",
        }),
      ),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );

    // 2. Cleared funds gate: backer with only gc_balance and 0 eligible_winnings rejected.
    await assert.rejects(
      tx((s) =>
        placeBackingBet(s, "practice-only", "room-gate", "target-clean", "grow_25", "long", 100_000n, {
          now: NOW,
        }),
      ),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );

    // 3. Self-short block vs self-long allowed.
    await assert.rejects(
      tx((s) =>
        placeBackingBet(s, "target-leveraged", "room-gate", "target-leveraged", "grow_25", "short", 100_000n, {
          now: NOW,
        }),
      ),
      (err: unknown) => err instanceof PlayerBackingError && err.code === "BACKING_SELF_SHORT_FORBIDDEN",
    );

    // Open Model B mortgage on target-leveraged -> must flag is_leveraged_entry = true.
    await sql.query(
      "INSERT INTO jail_card_circulation(card_id,owner_user_id,status,acquired_at) VALUES ('jail-lev-1','target-leveraged','held',$1)",
      [NOW],
    );
    await tx((s) =>
      openCreditPosition(s, "target-leveraged", 400_000n, "jail-lev-1", NOW + 1),
    );

    const selfLong = await tx((s) =>
      placeBackingBet(s, "target-leveraged", "room-gate", "target-leveraged", "grow_25", "long", 200_000n, {
        now: NOW + 2,
      }),
    );
    assert.equal(selfLong.isLeveragedEntry, true);
    assert.equal(selfLong.longPoolAtoms, "200000");

    // Clean target gets is_leveraged_entry = false.
    const cleanLong = await tx((s) =>
      placeBackingBet(s, "backer-1", "room-gate", "target-clean", "dominate_60", "long", 300_000n, {
        now: NOW + 3,
      }),
    );
    assert.equal(cleanLong.isLeveragedEntry, false);

    // Different tier on already-open target market rejects with BACKING_TIER_MISMATCH.
    await assert.rejects(
      tx((s) =>
        placeBackingBet(s, "backer-1", "room-gate", "target-clean", "shark_100", "short", 100_000n, {
          now: NOW + 4,
        }),
      ),
      (err: unknown) => err instanceof PlayerBackingError && err.code === "BACKING_TIER_MISMATCH",
    );

    // Flip room status to 'live' -> betting closed.
    await sql.query("UPDATE rooms SET status = 'live' WHERE id = 'room-gate'");
    await assert.rejects(
      tx((s) =>
        placeBackingBet(s, "backer-1", "room-gate", "target-clean", "dominate_60", "short", 100_000n, {
          now: NOW + 5,
        }),
      ),
      (err: unknown) => err instanceof PlayerBackingError && err.code === "BACKING_ROOM_NOT_OPEN",
    );
  } finally {
    await db.close();
  }
});

test("Backer vs. Backer Long win deducts 5% house rake to epoch revenue, pays 7.5% captain's cut, and splits profit proportionally", async () => {
  const { db, sql, tx } = await setupBackingDb();
  try {
    const baseState = await seedFundedRoom(sql, {
      roomId: "room-long",
      matchId: "m-room-long",
      status: "open",
      seats: [
        { userId: "captain", name: "Captain" },
        { userId: "opponent", name: "Opponent" },
      ],
      createMatch: true,
    });

    await sql.query(
      `INSERT INTO economy_accounts (user_id, available, eligible_winnings, reserved) VALUES
       ('captain', 0, 0, 0),
       ('long-a', 1000000, 1000000, 0),
       ('long-b', 1000000, 1000000, 0),
       ('short-a', 1000000, 1000000, 0)`,
    );

    await tx(async (s) => {
      await placeBackingBet(s, "long-a", "room-long", "captain", "grow_25", "long", 600_000n, { now: NOW });
      await placeBackingBet(s, "long-b", "room-long", "captain", "grow_25", "long", 400_000n, { now: NOW + 1 });
      await placeBackingBet(s, "short-a", "room-long", "captain", "grow_25", "short", 1_000_000n, { now: NOW + 2 });
    });

    const lockRes = await tx((s) => lockBackingMarketsForMatch(s, "room-long", "m-room-long", NOW + 3));
    assert.equal(lockRes.lockedCount, 1);
    assert.equal(lockRes.markets[0]!.houseBackstopAtoms, "0"); // Short pool non-zero -> Backer vs. Backer

    // +25% growth: $1500 -> $1875 => 2500 bps
    const endState = setPlayerCash(baseState, "captain", 1875);
    assert.deepEqual(computeAchievedProgressBps(endState, "captain"), {
      finalNetWorthMm: 1875,
      achievedProgressBps: 2500,
    });

    const settleRes = await tx((s) =>
      settleBackingMarketsForMatch(s, "m-room-long", endState, NOW + 10, {
        outcomeStatus: "awaiting-verifier",
      }),
    );
    assert.equal(settleRes.settledCount, 1);
    const receipt = settleRes.markets[0]!;
    assert.equal(receipt.winningSide, "long");
    // Losing Short pool = 1,000,000; 5% House rake = 50,000; Net profit = 950,000
    assert.equal(receipt.houseRakeAtoms, "50000");
    // 7.5% Captain's Cut of 950,000 = 71,250
    assert.equal(receipt.captainsCutAtoms, "71250");
    assert.equal(BACKING_HOUSE_RAKE_BPS, 500);
    assert.equal(BACKING_CAPTAINS_CUT_BPS, 750);

    // Verify cleared funds & zero reserved balances
    const captainAcct = await readEconomyAccount(sql, "captain");
    assert.equal(captainAcct.available, "71250");
    assert.equal(captainAcct.eligibleWinnings, "71250");

    // Distributable profit = 950,000 - 71,250 = 878,750
    // long-a (60%) => 600,000 + 527,250 = 1,127,250 (+ 400,000 remaining = 1,527,250)
    // long-b (40%) => 400,000 + 351,500 = 751,500 (+ 600,000 remaining = 1,351,500)
    const longAAcct = await readEconomyAccount(sql, "long-a");
    assert.equal(longAAcct.available, "1527250");
    assert.equal(longAAcct.eligibleWinnings, "1527250");
    assert.equal(longAAcct.reserved, "0");

    const longBAcct = await readEconomyAccount(sql, "long-b");
    assert.equal(longBAcct.available, "1351500");
    assert.equal(longBAcct.eligibleWinnings, "1351500");
    assert.equal(longBAcct.reserved, "0");

    const shortAAcct = await readEconomyAccount(sql, "short-a");
    assert.equal(shortAAcct.available, "0");
    assert.equal(shortAAcct.eligibleWinnings, "0");
    assert.equal(shortAAcct.reserved, "0");

    // Advance past epoch end & sweep via runEconomyAutomation -> 50,000 in economy_epochs.revenue
    const mint = "So11111111111111111111111111111111111111112";
    const escrowProgram = "Escrow1111111111111111111111111111111111111";
    await configureEconomyAsset(sql, { network: "mainnet-beta", mint, escrowProgram });
    const adapters: AutomationAdapters = {
      enabled: true,
      asset: { network: "mainnet-beta", mint, escrowProgram },
      transaction: (fn) => tx(fn),
      verifySettlement: async () => {
        throw new Error("unused");
      },
      submitWithdrawal: async () => {
        throw new Error("unused");
      },
      confirmWithdrawal: async () => "pending",
    };
    await runEconomyAutomation(sql, adapters, exchangeEpochFor(NOW + 10) + EPOCH + 1000);
    const [epochRow] = await sql.query<{ revenue: string }>(
      "SELECT revenue::text FROM economy_epochs WHERE start_at = $1",
      [receipt.epochId],
    );
    assert.equal(epochRow?.revenue, "50000");
  } finally {
    await db.close();
  }
});

test("Backer vs. Backer Short win pays target 0% and distributes Long pool minus 5% rake to Short backers", async () => {
  const { db, sql, tx } = await setupBackingDb();
  try {
    const baseState = await seedFundedRoom(sql, {
      roomId: "room-short",
      matchId: "m-room-short",
      status: "open",
      seats: [
        { userId: "target", name: "Target" },
        { userId: "other", name: "Other" },
      ],
      createMatch: true,
    });

    await sql.query(
      `INSERT INTO economy_accounts (user_id, available, eligible_winnings, reserved) VALUES
       ('target', 0, 0, 0),
       ('long-1', 1000000, 1000000, 0),
       ('short-1', 1000000, 1000000, 0),
       ('short-2', 1000000, 1000000, 0)`,
    );

    await tx(async (s) => {
      await placeBackingBet(s, "long-1", "room-short", "target", "dominate_60", "long", 1_000_000n, { now: NOW });
      await placeBackingBet(s, "short-1", "room-short", "target", "dominate_60", "short", 300_000n, { now: NOW + 1 });
      await placeBackingBet(s, "short-2", "room-short", "target", "dominate_60", "short", 700_000n, { now: NOW + 2 });
    });

    await tx((s) => lockBackingMarketsForMatch(s, "room-short", "m-room-short", NOW + 3));

    // +40% ($1500 -> $2100 = 4000 bps) misses +60% (6000 bps) -> Short wins!
    const endState = setPlayerCash(baseState, "target", 2100);
    const settleRes = await tx((s) =>
      settleBackingMarketsForMatch(s, "m-room-short", endState, NOW + 10, {
        outcomeStatus: "awaiting-verifier",
      }),
    );

    const receipt = settleRes.markets[0]!;
    assert.equal(receipt.achievedProgressBps, 4000);
    assert.equal(receipt.winningSide, "short");
    assert.equal(receipt.houseRakeAtoms, "50000");
    assert.equal(receipt.captainsCutAtoms, "0");

    assert.equal((await readEconomyAccount(sql, "target")).available, "0");
    assert.equal((await readEconomyAccount(sql, "long-1")).reserved, "0");
    assert.equal((await readEconomyAccount(sql, "long-1")).available, "0");

    // Short pool shares 950,000 profit (30% = 285,000; 70% = 665,000) + original 1,000,000 balance
    assert.equal((await readEconomyAccount(sql, "short-1")).available, "1285000");
    assert.equal((await readEconomyAccount(sql, "short-2")).available, "1665000");
  } finally {
    await db.close();
  }
});

test("Capped House Backstop applies 1.35x/1.9x/2.6x capped at 2x entry_usd_micros and settles Long & Short outcomes", async () => {
  const { db, sql, tx } = await setupBackingDb();
  try {
    await sql.query("UPDATE economy_pools SET amount = 50000000 WHERE pool = 'house'");

    // Uncapped 1.35x (+25%) and 1.9x (+60%), plus capped 2.6x (+100%)
    const state = await seedFundedRoom(sql, {
      roomId: "room-house",
      matchId: "m-room-house",
      status: "open",
      entryUsdMicros: "1000000", // cap = 2,000,000
      seats: [
        { userId: "p-grow", name: "Grow" },
        { userId: "p-dom", name: "Dom" },
        { userId: "p-shark", name: "Shark" },
      ],
      createMatch: true,
    });

    await sql.query(
      `INSERT INTO economy_accounts (user_id, available, eligible_winnings, reserved) VALUES
       ('backer', 10000000, 10000000, 0),
       ('p-grow', 0, 0, 0),
       ('p-dom', 0, 0, 0),
       ('p-shark', 0, 0, 0)`,
    );

    assert.equal(BACKING_TIER_CONFIG.grow_25.houseReturnBps, 13500);
    assert.equal(BACKING_TIER_CONFIG.dominate_60.houseReturnBps, 19000);
    assert.equal(BACKING_TIER_CONFIG.shark_100.houseReturnBps, 26000);

    await tx(async (s) => {
      // 1,000,000 * 0.35 = 350,000 (below 2,000,000 cap)
      await placeBackingBet(s, "backer", "room-house", "p-grow", "grow_25", "long", 1_000_000n, { now: NOW });
      // 1,000,000 * 0.90 = 900,000 (below 2,000,000 cap)
      await placeBackingBet(s, "backer", "room-house", "p-dom", "dominate_60", "long", 1_000_000n, { now: NOW + 1 });
      // 2,000,000 * 1.60 = 3,200,000 -> CAPPED at 2 * entry_usd_micros = 2,000,000
      await placeBackingBet(s, "backer", "room-house", "p-shark", "shark_100", "long", 2_000_000n, { now: NOW + 2 });
    });

    const locked = await tx((s) => lockBackingMarketsForMatch(s, "room-house", "m-room-house", NOW + 5));
    assert.equal(locked.lockedCount, 3);
    const byTarget = new Map(locked.markets.map((m) => [m.targetUserId, m]));
    assert.equal(byTarget.get("p-grow")!.houseBackstopAtoms, "350000");
    assert.equal(byTarget.get("p-dom")!.houseBackstopAtoms, "900000");
    assert.equal(byTarget.get("p-shark")!.houseBackstopAtoms, "2000000");

    // House pool reserved total backstop = 350k + 900k + 2M = 3,250,000 -> remaining 46,750,000
    const [houseAfterLock] = await sql.query<{ amount: string }>(
      "SELECT amount::text FROM economy_pools WHERE pool = 'house'",
    );
    assert.equal(houseAfterLock!.amount, "46750000");

    // p-grow hits +25% (1875 -> Long wins!), p-dom misses (1500 -> Short/House wins!), p-shark hits +100% (3000 -> Long wins!)
    let endState = setPlayerCash(state, "p-grow", 1875);
    endState = setPlayerCash(endState, "p-dom", 1500);
    endState = setPlayerCash(endState, "p-shark", 3000);

    const settled = await tx((s) =>
      settleBackingMarketsForMatch(s, "m-room-house", endState, NOW + 20, {
        outcomeStatus: "awaiting-verifier",
      }),
    );
    assert.equal(settled.settledCount, 3);

    // For p-dom (Short/House won): house recovers its 900,000 backstop + (1,000,000 - 50,000 rake) = 1,850,000
    // Final house pool = 46,750,000 + 1,850,000 = 48,600,000
    const [houseAfterSettle] = await sql.query<{ amount: string }>(
      "SELECT amount::text FROM economy_pools WHERE pool = 'house'",
    );
    assert.equal(houseAfterSettle!.amount, "48600000");

    // p-shark Long win uses capped 2,000,000 backstop -> rake = 100,000, profit = 1,900,000, captain = 142,500
    const sharkReceipt = settled.markets.find((m) => m.targetUserId === "p-shark")!;
    assert.equal(sharkReceipt.winningSide, "long");
    assert.equal(sharkReceipt.houseRakeAtoms, "100000");
    assert.equal(sharkReceipt.captainsCutAtoms, "142500");
  } finally {
    await db.close();
  }
});

test("voided-early-forfeit voids all markets, refunds all stakes cleanly, returns house backstop, and charges zero rake", async () => {
  const { db, sql, tx } = await setupBackingDb();
  try {
    await sql.query("UPDATE economy_pools SET amount = 10000000 WHERE pool = 'house'");

    const state = await seedFundedRoom(sql, {
      roomId: "room-void",
      matchId: "m-room-void",
      status: "open",
      entryUsdMicros: "1000000",
      seats: [
        { userId: "v-1", name: "V1" },
        { userId: "v-2", name: "V2" },
      ],
      createMatch: true,
    });

    await sql.query(
      `INSERT INTO economy_accounts (user_id, available, eligible_winnings, reserved) VALUES
       ('v-1', 0, 0, 0),
       ('v-2', 0, 0, 0),
       ('backer-void', 2000000, 2000000, 0)`,
    );

    await tx((s) =>
      placeBackingBet(s, "backer-void", "room-void", "v-1", "shark_100", "long", 500_000n, { now: NOW }),
    );
    await tx((s) => lockBackingMarketsForMatch(s, "room-void", "m-room-void", NOW + 1));

    const settleRes = await tx((s) =>
      settleBackingMarketsForMatch(s, "m-room-void", setPlayerCash(state, "v-1", 2500), NOW + 5, {
        outcomeStatus: "voided-early-forfeit",
      }),
    );

    assert.equal(settleRes.voidedCount, 1);
    assert.equal(settleRes.settledCount, 0);
    const receipt = settleRes.markets[0]!;
    assert.equal(receipt.winningSide, "void");
    assert.equal(receipt.houseRakeAtoms, "0");
    assert.equal(receipt.captainsCutAtoms, "0");

    // Backer gets 100% of stake back cleanly; Target gets 0%; House recovers full backstop.
    const backerAcct = await readEconomyAccount(sql, "backer-void");
    assert.equal(backerAcct.available, "2000000");
    assert.equal(backerAcct.eligibleWinnings, "2000000");
    assert.equal(backerAcct.reserved, "0");
    assert.equal((await readEconomyAccount(sql, "v-1")).available, "0");

    const [houseRow] = await sql.query<{ amount: string }>(
      "SELECT amount::text FROM economy_pools WHERE pool = 'house'",
    );
    assert.equal(houseRow!.amount, "10000000");

    // Idempotent second call changes nothing.
    const secondCall = await tx((s) =>
      settleBackingMarketsForMatch(s, "m-room-void", state, NOW + 6, {
        outcomeStatus: "voided-early-forfeit",
      }),
    );
    assert.equal(secondCall.voidedCount, 0);
    assert.equal(secondCall.settledCount, 0);
  } finally {
    await db.close();
  }
});

test("settleFundedClearingMatch obeys strict lock order, runs first-lien sweep/probation garnish, and settles backing pools", async () => {
  const { db, sql, tx } = await setupBackingDb();
  try {
    const mint = "So11111111111111111111111111111111111111112";
    const escrowProgram = "Escrow1111111111111111111111111111111111111";
    const usdt = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
    await configureEconomyAsset(sql, { network: "mainnet-beta", mint, escrowProgram });
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: usdt,
        initialReserveAtoms: 100_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    const addr = (n: number) => new PublicKey(new Uint8Array(32).fill(n)).toBase58();
    const sig = (n: number) => "1".repeat(63) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[n % 58];
    const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
    await sql.query(
      "INSERT INTO wager_supported_tokens(network,mint,version,symbol,decimals,token_program,approved) VALUES ('mainnet-beta',$1,'v1','USDT',6,$2,true) ON CONFLICT DO NOTHING",
      [usdt, SPL_TOKEN_PROGRAM],
    );
    for (const [uid, pub] of [
      ["alice", addr(10)],
      ["bob", addr(11)],
      ["carol-backer", addr(12)],
    ] as const) {
      await sql.query(
        `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, true)`,
        [uid, `${uid}@rave.test`],
      );
      await sql.query(
        "INSERT INTO wallets(user_id,display_name,gc_balance,solana_pubkey,reputation_score,banker_tier) VALUES ($1,$1,5000,$2,120,3)",
        [uid, pub],
      );
      await sql.query(
        "INSERT INTO verified_wallets(user_id,pubkey) VALUES ($1,$2)",
        [uid, pub],
      );
    }
    await sql.query(
      "INSERT INTO economy_accounts(user_id,available,eligible_winnings,reserved) VALUES ('alice',10000000,10000000,0),('bob',10000000,10000000,0),('carol-backer',10000000,10000000,0)",
    );

    // Bob opens a Model B mortgage on a held Jail Card (500,000 principal at Tier 3)
    await sql.query(
      "INSERT INTO jail_card_circulation(card_id,owner_user_id,status,acquired_at) VALUES ('jail-bob-1','bob','held',$1)",
      [NOW - 10],
    );
    const bobMortgage = await tx((s) => openCreditPosition(s, "bob", 500_000n, "jail-bob-1", NOW));
    assert.equal(bobMortgage.status, "active");

    // Seed a funded public_clearing room where Bob wins after Round 10+ and Alice + carol-backer bet backing pools
    const roomId = "CLEAR1";
    const matchId = `m-${roomId}`;
    await sql.query(
      "INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit,stake_tier,ruleset,visibility,entry_gc,vault_gc,pubkey) VALUES ($1,'alice','open',$2,2,'street','classic','public',0,0,'pda-clear1')",
      [roomId, new Date(NOW + 3_600_000).toISOString()],
    );

    const receipts = new Map<string, WagerQuote>();
    const rpc = (async (method: string, params: unknown[]) => {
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
          mint: usdt,
          owner,
          uiTokenAmount: { amount, decimals: 6 },
        });
        return {
          slot: 100,
          blockTime: Math.floor(NOW / 1000),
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

    const wagerAdapters: WagerAdapters = {
      enabled: true,
      network: "mainnet-beta",
      escrowProgram,
      supportsMultiAssetEscrow: true,
      onchainIdempotency: true,
      transaction: tx,
      readPrice: async (token) => ({
        source: "jupiter-v3",
        mint: token.mint,
        price: { numerator: "1", denominator: "1" },
        sourceSlot: 100,
        publishedAt: NOW,
      }),
      verifyDeposit: async (q, signature) => {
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
      submitRefund: async () => ({ signature: sig(9) }),
      confirmRefund: async () => "confirmed",
      rpc,
    };

    await tx((s) => configureRoomWager(s, wagerAdapters, roomId, "10000000", NOW + 10, "public_clearing"));
    const q1 = await issueWagerQuote(sql, wagerAdapters, { roomId, userId: "alice", mint: usdt, tokenVersion: "v1" }, NOW + 10);
    const q2 = await issueWagerQuote(sql, wagerAdapters, { roomId, userId: "bob", mint: usdt, tokenVersion: "v1" }, NOW + 10);
    await acceptWagerDeposit(sql, wagerAdapters, { quoteId: q1.id, userId: "alice", signature: sig(1), name: "Alice", token: "hat" }, NOW + 11);
    await acceptWagerDeposit(sql, wagerAdapters, { quoteId: q2.id, userId: "bob", signature: sig(2), name: "Bob", token: "car" }, NOW + 11);

    // Place backing bets while room is open (carol Long on Bob + alice Short on Bob)
    await tx(async (s) => {
      await placeBackingBet(s, "carol-backer", roomId, "bob", "grow_25", "long", 400_000n, { now: NOW + 12 });
      await placeBackingBet(s, "alice", roomId, "bob", "grow_25", "short", 400_000n, { now: NOW + 12 });
    });

    const initial = reduce(
      emptyLobby({ hostId: "alice", roomCode: roomId, now: NOW + 15 }),
      {
        type: "start",
        players: [
          { id: "alice", name: "Alice", token: "hat", isBot: false, wallet: addr(10) },
          { id: "bob", name: "Bob", token: "car", isBot: false, wallet: addr(11) },
        ],
        mode: "normal",
        hostId: "alice",
        roomCode: roomId,
      },
      { actorId: "alice", now: NOW + 15 },
    ).state;

    await tx(async (s) => {
      await s.query(
        "INSERT INTO matches(id,room_id,status,state,seq,action_revision) VALUES ($1,$2,'live',$3::jsonb,$4,0)",
        [matchId, roomId, JSON.stringify(initial), initial.seq],
      );
      const seats = await s.query<any>("SELECT * FROM room_seats WHERE room_id=$1 ORDER BY seat", [roomId]);
      const locked = await escrowService.lockMatchEscrow(s, {
        matchId,
        roomId,
        room: { entry_gc: 0, vault_gc: 0 },
        seats,
        now: NOW + 15,
      });
      assert.equal(locked.ok, true);
      await initializeGameCurrency(s, matchId, NOW + 15);
      await lockBackingMarketsForMatch(s, roomId, matchId, NOW + 15);
      await s.query("UPDATE rooms SET status = 'live' WHERE id = $1", [roomId]);
    });

    // Advance >= 10 rounds and forfeit Alice so Bob wins the clearing pot (19M atoms) cleanly
    const mid = { ...structuredClone(initial), turnsPlayed: 20 };
    const ended = reduce(mid, { type: "forfeit" }, { actorId: "alice", now: NOW + 50 }).state;
    assert.equal(ended.phase, "game_over");
    assert.equal(ended.winnerId, "bob");

    await tx(async (s) => {
      await recordGameCurrency(s, {
        matchId,
        revision: 1,
        operationId: randomUUID(),
        actorId: "alice",
        action: { type: "forfeit" },
        before: mid,
        after: ended,
        now: NOW + 50,
      });
      await s.query("UPDATE matches SET state=$2::jsonb, seq=$3, action_revision=1 WHERE id=$1", [
        matchId,
        JSON.stringify(ended),
        ended.seq,
      ]);
    });

    const lockSequence: string[] = [];
    const settleRes = await tx(async (s) => {
      const spyTx = {
        query: async <T = Record<string, unknown>>(text: string, params?: unknown[]) => {
          if (/for\s+update/i.test(text)) lockSequence.push(text.replace(/\s+/g, " ").trim());
          return s.query<T>(text, params);
        },
      } as unknown as Sql;
      return settleFundedClearingMatch(spyTx, {
        roomId,
        matchId,
        state: ended,
        now: NOW + 60,
      });
    });
    assert.equal(settleRes.alreadySettled, false);
    if (!settleRes.alreadySettled) assert.equal(settleRes.outcome.status, "awaiting-verifier");

    // Verify exact canonical Postgres lock sequence:
    // matches -> rooms -> wallets -> economy_accounts -> model_b_mortgages -> backing_markets -> basket_settlement_plans -> central_bank_vault -> economy_epochs
    const iMatch = lockSequence.findIndex((q) => /from matches/i.test(q));
    const iRoom = lockSequence.findIndex((q) => /from rooms/i.test(q));
    const iWallet = lockSequence.findIndex((q) => /from wallets/i.test(q) && /order by user_id collate "C"/i.test(q));
    const iAcct = lockSequence.findIndex((q) => /from economy_accounts/i.test(q) && /order by user_id collate "C"/i.test(q));
    const iMortgage = lockSequence.findIndex((q) => /from model_b_mortgages/i.test(q));
    const iBacking = lockSequence.findIndex((q) => /from backing_markets/i.test(q));
    const iBasket = lockSequence.findIndex((q) => /from basket_settlement_plans/i.test(q));
    const iVault = lockSequence.findIndex((q) => /from central_bank_vault/i.test(q));
    const iEpoch = lockSequence.findIndex((q) => /from economy_epochs/i.test(q));
    assert.ok(
      iMatch >= 0 &&
        iRoom > iMatch &&
        iWallet > iRoom &&
        iAcct > iWallet &&
        iMortgage > iAcct &&
        iBacking > iMortgage &&
        iBasket > iBacking &&
        iVault > iBasket &&
        iEpoch > iVault,
      `Unexpected canonical lock order: ${JSON.stringify(lockSequence)}`,
    );

    // Verify first-lien sweep on Bob's funded match winnings repaid his Model B mortgage cleanly!
    const [bobMortgageAfter] = await sql.query<{ status: string }>(
      "SELECT status FROM model_b_mortgages WHERE user_id = 'bob'",
    );
    assert.equal(bobMortgageAfter?.status, "repaid");

    // Verify Bob's Long backing market settled & paid Carol + Captain's Cut
    const [bmRow] = await sql.query<{ status: string }>("SELECT status FROM backing_markets WHERE match_id = $1", [matchId]);
    assert.equal(bmRow?.status, "settled");
  } finally {
    await db.close();
  }
});

test("Model B Collateral Freeze blocks listing mortgaged Jail Free card until repaid", async () => {
  const { db, sql, tx } = await setupBackingDb();
  try {
    const usdt = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
    await sql.query(
      "INSERT INTO wager_supported_tokens(network,mint,version,symbol,decimals,token_program,approved) VALUES ('mainnet-beta',$1,'v1','USDT',6,'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',true) ON CONFLICT DO NOTHING",
      [usdt],
    );
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: usdt,
        initialReserveAtoms: 100_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    const dest = "11111111111111111111111111111112";
    await sql.query(
      "INSERT INTO wallets(user_id,display_name,gc_balance,solana_pubkey,reputation_score,banker_tier) VALUES ('debtor','Debtor',5000,$1,120,3)",
      [dest],
    );
    await sql.query(
      "INSERT INTO verified_wallets(user_id,pubkey) VALUES ('debtor',$1)",
      [dest],
    );
    await sql.query(
      "INSERT INTO economy_accounts(user_id,available,eligible_winnings,reserved) VALUES ('debtor',5000000,5000000,0)",
    );
    await sql.query(
      "INSERT INTO jail_card_circulation(card_id,owner_user_id,status,acquired_at) VALUES ('jail-debtor','debtor','held',$1)",
      [NOW],
    );

    // Freeze 'jail-debtor' under Model B mortgage (500,000 principal at Tier 3)
    await tx((s) => openCreditPosition(s, "debtor", 500_000n, "jail-debtor", NOW));

    // Listing the frozen Jail Free card on Boardwalk Exchange rejects with EXCHANGE_COLLATERAL_LOCKED
    await assert.rejects(
      tx((s) =>
        placeExchangeOrder(
          s,
          {
            userId: "debtor",
            assetKey: "get_out_of_jail_free",
            side: "sell",
            limitPriceAtoms: "50000000",
            quantity: 1,
          },
          NOW + 3,
        ),
      ),
      (err: unknown) => err instanceof BoardwalkExchangeError && err.code === "EXCHANGE_COLLATERAL_LOCKED",
    );

    // Clearing the Model B mortgage unfreezes 'jail-debtor' for Exchange listing
    await tx((s) => repayCreditPosition(s, "debtor", NOW + 5));
    const sellOrder = await tx((s) =>
      placeExchangeOrder(
        s,
        {
          userId: "debtor",
          assetKey: "get_out_of_jail_free",
          side: "sell",
          limitPriceAtoms: "50000000",
          quantity: 1,
        },
        NOW + 6,
      ),
    );
    assert.equal(sellOrder.order.status, "open");
  } finally {
    await db.close();
  }
});

test("readRoomBackingSnapshots and readBackingSlipContext return tier, reputation, win rate, leveraged flag, and pool totals", async () => {
  const { db, sql, tx } = await setupBackingDb();
  try {
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: "Mint111111111111111111111111111111111111111",
        initialReserveAtoms: 100_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    await seedFundedRoom(sql, {
      roomId: "room-snap",
      status: "open",
      entryUsdMicros: "5000000",
      seats: [
        { userId: "lev-player", name: "LevPlayer" },
        { userId: "clean-player", name: "CleanPlayer" },
      ],
    });

    await sql.query(
      "INSERT INTO wallets(user_id, display_name, gc_balance, reputation_score, banker_tier, wins, total_games) VALUES ('lev-player', 'LevPlayer', 5000, 120, 3, 6, 10), ('clean-player', 'CleanPlayer', 1000, 10, 1, 1, 4)",
    );
    await sql.query(
      "INSERT INTO economy_accounts(user_id, available, eligible_winnings, reserved) VALUES ('lev-player', 2000000, 2000000, 0), ('viewer', 3000000, 3000000, 0)",
    );
    await sql.query(
      "INSERT INTO jail_card_circulation(card_id,owner_user_id,status,acquired_at) VALUES ('jail-snap-1','lev-player','held',$1)",
      [NOW],
    );
    await tx((s) => openCreditPosition(s, "lev-player", 300_000n, "jail-snap-1", NOW));
    await tx((s) =>
      placeBackingBet(s, "viewer", "room-snap", "lev-player", "dominate_60", "long", 250_000n, { now: NOW + 1 }),
    );

    const snapshots = await readRoomBackingSnapshots(sql, "room-snap", ["lev-player", "clean-player"]);
    const levSnap = snapshots.get("lev-player")!;
    assert.equal(levSnap.bankerTier, 3);
    assert.equal(levSnap.bankerTierName, "Mogul");
    assert.equal(levSnap.reputationScore, 120);
    assert.equal(levSnap.winRatePct, 60);
    assert.equal(levSnap.isLeveragedEntry, true);
    assert.equal(levSnap.backingMarket?.targetTier, "dominate_60");
    assert.equal(levSnap.backingMarket?.longPoolAtoms, "250000");

    const cleanSnap = snapshots.get("clean-player")!;
    assert.equal(cleanSnap.bankerTier, 1);
    assert.equal(cleanSnap.bankerTierName, "Street Hustler");
    assert.equal(cleanSnap.winRatePct, 25);
    assert.equal(cleanSnap.isLeveragedEntry, false);
    assert.equal(cleanSnap.backingMarket, null);

    const slip = await readBackingSlipContext(sql, "viewer", "room-snap", "lev-player");
    assert.equal(slip.entryUsdMicros, "5000000");
    assert.equal(slip.availableClearedAtoms, "2750000");
    assert.equal(slip.userLongStakeAtoms, "250000");
    assert.equal(slip.userShortStakeAtoms, "0");
    assert.equal(slip.isLeveragedEntry, true);
  } finally {
    await db.close();
  }
});
