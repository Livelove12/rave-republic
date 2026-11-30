import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { isOwnable, SPACES } from "../game/board.ts";
import { emptyLobby, reduce } from "../game/engine.ts";
import type { Action, GameState } from "../game/types.ts";
import { pendingMigrations } from "../../../scripts/migration-plan.mjs";
import { settleFundedClearingMatch } from "../rave/clearing-settlement.server.ts";
import { SPL_TOKEN_PROGRAM, type WagerRpc } from "../solana/helius-wagers.server.ts";
import { applySettleMatch } from "../solana/runtime.ts";
import {
  readEconomyAccount,
  runEconomyAutomation,
  snapshotRewardEntitlements,
  type AutomationAdapters,
} from "./automation.server.ts";
import type { BasketPlan } from "./basket-settlement.ts";
import type { Card } from "./cards.ts";
import {
  computeBankNetting,
  initializeCentralBankVault,
  isActiveBoardQualified,
  reconcileCentralBankDripOutbox,
  recordMatchBankNetting,
} from "./central-bank-drip.server.ts";
import { escrowService } from "./escrow.server.ts";
import { initializeGameCurrency, recordGameCurrency } from "./game-currency.server.ts";
import { ECONOMY_POLICY } from "./policy.ts";
import { parseUsd } from "./wager-values.ts";
import {
  acceptWagerDeposit,
  configureRoomWager,
  issueWagerQuote,
  matchClearingReceipt,
  type WagerAdapters,
  type WagerQuote,
} from "./wagers.server.ts";

const NOW = 1_850_000_000_000;
const ENTRY_ATOMS = 15_000_000n; // 15 tokens @ 6 decimals == 1,500 MM (10,000 atoms per MM)
const MINT = "Mint111111111111111111111111111111111111111";

function startTwoPlayerState(roomCode = "BANK1"): GameState {
  return reduce(
    emptyLobby({ hostId: "alice", roomCode, now: NOW }),
    {
      type: "start",
      hostId: "alice",
      roomCode,
      mode: "normal",
      players: [
        { id: "alice", name: "Alice", token: "hat", isBot: false, wallet: "w-alice" },
        { id: "bob", name: "Bob", token: "car", isBot: false, wallet: "w-bob" },
      ],
    },
    { actorId: "alice", now: NOW },
  ).state;
}

test("isActiveBoardQualified rejects no-buy stalling and qualifies >=50% owned or all-human property ownership", () => {
  const ownableIds = SPACES.filter(isOwnable).map((s) => s.id);
  assert.equal(ownableIds.length, 28);

  const stalled = startTwoPlayerState();
  assert.equal(isActiveBoardQualified(stalled), false);

  // Only Alice owns 1 property, Bob owns 0 (<50% total and Bob owns 0) -> false
  const partial = structuredClone(stalled);
  partial.lots[ownableIds[0]!] = { ownerId: "alice", houses: 0, mortgaged: false };
  assert.equal(isActiveBoardQualified(partial), false);

  // Every surviving human owns >= 1 property -> true
  const bothOwn = structuredClone(partial);
  bothOwn.lots[ownableIds[1]!] = { ownerId: "bob", houses: 0, mortgaged: false };
  assert.equal(isActiveBoardQualified(bothOwn), true);

  // 14 of 28 (50%) owned even by one survivor -> true
  const halfBoard = structuredClone(stalled);
  for (let i = 0; i < 14; i++) {
    halfBoard.lots[ownableIds[i]!] = { ownerId: "alice", houses: 0, mortgaged: false };
  }
  assert.equal(isActiveBoardQualified(halfBoard), true);
});

test("computeBankNetting handles Case A uncapped, 50% solvency cap scaling, vault reserve cap, anti-stalling fallback, and Case B surplus", () => {
  const escrowedPotAtoms = 30_000_000n; // 2 players * 15,000,000 atoms

  // 1. Stalling fallback: players passed GO repeatedly without buying properties.
  const stalledState = startTwoPlayerState();
  stalledState.players[0]!.cash = 2_400; // 2400 MM -> 24,000,000 atoms
  stalledState.players[1]!.cash = 1_500; // 1500 MM -> 15,000,000 atoms
  // Total = 3900 MM -> 39,000,000 atoms (> 30,000,000 escrowed), but stalled!
  const stalledResult = computeBankNetting(
    stalledState,
    { entryAtomsPerSeat: ENTRY_ATOMS, availableReserveAtoms: 100_000_000n },
    escrowedPotAtoms,
  );
  assert.equal(stalledResult.activeBoardQualified, false);
  assert.equal(stalledResult.stallingFallbackApplied, true);
  assert.equal(stalledResult.rawTopupAtoms, "9000000");
  assert.equal(stalledResult.cappedTopupAtoms, "0");
  assert.equal(stalledResult.totalDistributableAtoms, "30000000");

  // 2. Qualified Case A (uncapped): both survive with >= 1 property, 20% gain (+6,000,000 <= 50% cap of 15,000,000).
  const uncappedState = structuredClone(stalledState);
  uncappedState.lots[1] = { ownerId: "alice", houses: 0, mortgaged: false }; // price 60
  uncappedState.lots[3] = { ownerId: "bob", houses: 0, mortgaged: false }; // price 60
  uncappedState.players[0]!.cash = 2_040; // worth 2,100
  uncappedState.players[1]!.cash = 1_440; // worth 1,500
  // Total = 3,600 MM -> 36,000,000 atoms -> topup = 6,000,000
  const uncappedResult = computeBankNetting(
    uncappedState,
    { entryAtomsPerSeat: ENTRY_ATOMS, availableReserveAtoms: 50_000_000n },
    escrowedPotAtoms,
  );
  assert.equal(uncappedResult.activeBoardQualified, true);
  assert.equal(uncappedResult.solvencyCapHit, false);
  assert.equal(uncappedResult.cappedTopupAtoms, "6000000");
  assert.equal(uncappedResult.totalDistributableAtoms, "36000000");
  assert.deepEqual(
    uncappedResult.payouts.map((p) => p.payoutAtoms),
    ["21000000", "15000000"],
  );

  // 3. Qualified Case A hitting 50% hard solvency cap (max topup = 50% of 30M = 15M -> total 45M) & proportional scaling.
  const hugeWinState = structuredClone(uncappedState);
  hugeWinState.players[0]!.cash = 3_940; // worth 4,000
  hugeWinState.players[1]!.cash = 1_940; // worth 2,000
  // Total = 6,000 MM -> 60,000,000 atoms; raw topup = 30,000,000, capped = 15,000,000 -> total 45,000,000 scaled 2:1 -> 30M & 15M.
  const cappedResult = computeBankNetting(
    hugeWinState,
    { entryAtomsPerSeat: ENTRY_ATOMS, maxMatchTopupBps: 5000, availableReserveAtoms: 100_000_000n },
    escrowedPotAtoms,
  );
  assert.equal(cappedResult.solvencyCapHit, true);
  assert.equal(cappedResult.rawTopupAtoms, "30000000");
  assert.equal(cappedResult.cappedTopupAtoms, "15000000");
  assert.equal(cappedResult.totalDistributableAtoms, "45000000");
  assert.deepEqual(
    cappedResult.payouts.map((p) => p.payoutAtoms),
    ["30000000", "15000000"],
  );

  // 4. Vault depletion cap: vault only has 4,000,000 available -> capped at 4,000,000.
  const lowVaultResult = computeBankNetting(
    hugeWinState,
    { entryAtomsPerSeat: ENTRY_ATOMS, maxMatchTopupBps: 5000, availableReserveAtoms: 4_000_000n },
    escrowedPotAtoms,
  );
  assert.equal(lowVaultResult.solvencyCapHit, true);
  assert.equal(lowVaultResult.cappedTopupAtoms, "4000000");
  assert.equal(lowVaultResult.totalDistributableAtoms, "34000000");

  // 5. Case B: Bank beats players (tax/bankruptcy drain leaves 2,100 MM = 21,000,000 atoms < 30,000,000 escrowed).
  const bankWinState = structuredClone(stalledState);
  bankWinState.players[0]!.cash = 2_100;
  bankWinState.players[1]!.bankrupt = true;
  bankWinState.players[1]!.cash = 0;
  bankWinState.phase = "game_over";
  bankWinState.winnerId = "alice";
  const surplusResult = computeBankNetting(
    bankWinState,
    { entryAtomsPerSeat: ENTRY_ATOMS, availableReserveAtoms: 50_000_000n },
    escrowedPotAtoms,
  );
  assert.equal(surplusResult.netDeltaAtoms, "-9000000");
  assert.equal(surplusResult.cappedTopupAtoms, "0");
  assert.equal(surplusResult.bankSurplusAtoms, "9000000");
  assert.equal(surplusResult.totalDistributableAtoms, "21000000");
  assert.deepEqual(surplusResult.payouts, [{ userId: "alice", boardUnits: "2100", payoutAtoms: "21000000" }]);
});

test("recordMatchBankNetting and reconcileCentralBankDripOutbox record PnL atomically and reconcile strictly outside transactions", async () => {
  const db = new PGlite();
  try {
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
    let inTx = 0;
    const tx = async <T>(work: (s: Sql) => Promise<T>) => {
      inTx += 1;
      try {
        return await db.transaction((conn) => work(sqlFor(conn)));
      } finally {
        inTx -= 1;
      }
    };

    await tx((s) =>
      initializeCentralBankVault(s, { mint: MINT, initialReserveAtoms: 300_000_000_000_000n, now: NOW }),
    );

    const expIso = new Date(NOW + 60_000).toISOString();
    await sql.query(
      "INSERT INTO rooms(id,creator_id,stake_tier,player_limit,status,expiry_at) VALUES ('RTOP','alice','street',2,'settled',$1),('RSUR','alice','street',2,'settled',$1)",
      [expIso],
    );
    await sql.query(
      "INSERT INTO room_wager_terms(room_id,network,escrow_program,entry_usd_micros,version,clearing_mode,clearing_fee_bps,created_at) VALUES ('RTOP','mainnet-beta','Escrow1',15000000,'usd-exact-v1','public_clearing',500,1),('RSUR','mainnet-beta','Escrow1',15000000,'usd-exact-v1','public_clearing',500,1)",
    );
    await sql.query(
      "INSERT INTO matches(id,room_id,state,status) VALUES ('MTOP','RTOP','{}'::jsonb,'settled'),('MSUR','RSUR','{}'::jsonb,'settled')",
    );

    // Match 1: top-up match (+6,000,000)
    const topupGame = startTwoPlayerState("RTOP");
    topupGame.lots[1] = { ownerId: "alice", houses: 0, mortgaged: false };
    topupGame.lots[3] = { ownerId: "bob", houses: 0, mortgaged: false };
    topupGame.players[0]!.cash = 2_040;
    topupGame.players[1]!.cash = 1_440;
    topupGame.phase = "game_over";
    topupGame.winnerId = "alice";

    const r1 = await tx((s) =>
      recordMatchBankNetting(s, {
        matchId: "MTOP",
        roomId: "RTOP",
        state: topupGame,
        escrowedPotAtoms: 30_000_000n,
        entryAtomsPerSeat: ENTRY_ATOMS,
        now: NOW + 10,
      }),
    );
    assert.equal(r1.recorded, true);
    assert.equal(r1.netting?.cappedTopupAtoms, "6000000");

    // Idempotent replay
    const replay = await tx((s) =>
      recordMatchBankNetting(s, {
        matchId: "MTOP",
        roomId: "RTOP",
        state: topupGame,
        escrowedPotAtoms: 30_000_000n,
        entryAtomsPerSeat: ENTRY_ATOMS,
        now: NOW + 11,
      }),
    );
    assert.equal(replay.recorded, false);

    // Match 2: surplus match (-9,000,000 absorbed)
    const surplusGame = startTwoPlayerState("RSUR");
    surplusGame.players[0]!.cash = 2_100;
    surplusGame.players[1]!.bankrupt = true;
    surplusGame.players[1]!.cash = 0;
    surplusGame.phase = "game_over";
    surplusGame.winnerId = "alice";

    await tx((s) =>
      recordMatchBankNetting(s, {
        matchId: "MSUR",
        roomId: "RSUR",
        state: surplusGame,
        escrowedPotAtoms: 30_000_000n,
        entryAtomsPerSeat: ENTRY_ATOMS,
        now: NOW + 20,
      }),
    );

    const [vaultMid] = await sql.query<{
      available_reserve_atoms: string;
      total_topups_atoms: string;
      total_surplus_absorbed_atoms: string;
    }>("SELECT available_reserve_atoms::text, total_topups_atoms::text, total_surplus_absorbed_atoms::text FROM central_bank_vault WHERE id=1");
    assert.equal(vaultMid?.total_topups_atoms, "6000000");
    assert.equal(vaultMid?.total_surplus_absorbed_atoms, "9000000");
    assert.equal(vaultMid?.available_reserve_atoms, "300000003000000");

    // Without executeDrip adapter, fail closed (stays queued).
    const noExec = await reconcileCentralBankDripOutbox(sql, { transaction: tx }, NOW + 30);
    assert.deepEqual(noExec, { settled: 0, failed: 0, pending: 2 });

    // Reconcile strictly OUTSIDE tx: fail MTOP (restores 6M reserve) & settle MSUR.
    const reconciled = await reconcileCentralBankDripOutbox(
      sql,
      {
        transaction: tx,
        executeDrip: async (entry) => {
          assert.equal(inTx, 0, "executeDrip must never run inside a DB transaction");
          return entry.entryType === "match_topup" ? "failed" : "settled";
        },
      },
      NOW + 40,
    );
    assert.deepEqual(reconciled, { settled: 1, failed: 1, pending: 0 });

    const [vaultAfter] = await sql.query<{
      available_reserve_atoms: string;
      total_topups_atoms: string;
      total_surplus_absorbed_atoms: string;
    }>("SELECT available_reserve_atoms::text, total_topups_atoms::text, total_surplus_absorbed_atoms::text FROM central_bank_vault WHERE id=1");
    assert.equal(vaultAfter?.total_topups_atoms, "0");
    assert.equal(vaultAfter?.total_surplus_absorbed_atoms, "9000000");
    assert.equal(vaultAfter?.available_reserve_atoms, "300000009000000");
  } finally {
    await db.close();
  }
});

test("end-to-end Postgres transactional netting: stalling protection, 50% cap, surplus to Rights holders, isolation, lock order, and zero deadlocks/RPC inside tx", async () => {
  const db = new PGlite();
  try {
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
    let inTx = 0;
    const trackedTx = async <T>(work: (tx: Sql) => Promise<T>) => {
      inTx += 1;
      try {
        return await db.transaction((conn) => work(sqlFor(conn)));
      } finally {
        inTx -= 1;
      }
    };
    const assertOutsideTx = (op: string) => {
      assert.equal(inTx, 0, `${op} must never run inside a PostgreSQL transaction`);
    };

    const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    const addr = (n: number) => "1".repeat(31) + alphabet[n]!;
    const sig = (n: number) => "1".repeat(63) + alphabet[n]!;
    const usdtMint = addr(1);
    const escrowProg = addr(25);
    const EPOCH = ECONOMY_POLICY.rewardEpochMs;
    const EPOCH_1 = (Math.floor(NOW / EPOCH) + 1) * EPOCH;
    const EPOCH_2 = EPOCH_1 + EPOCH;
    let clockNow = EPOCH_1 + 100;

    const receipts = new Map<string, WagerQuote>();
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
          mint: usdtMint,
          owner,
          uiTokenAmount: { amount, decimals: 6 },
        });
        return {
          slot: 100,
          blockTime: Math.floor(clockNow / 1000),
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
      escrowProgram: escrowProg,
      supportsMultiAssetEscrow: true,
      onchainIdempotency: true,
      now: () => clockNow,
      transaction: trackedTx,
      readPrice: async (token) => {
        assertOutsideTx("readPrice");
        return {
          source: "jupiter-v3",
          mint: token.mint,
          price: { numerator: "1", denominator: "1" },
          sourceSlot: 100,
          publishedAt: clockNow - 1_000,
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
          blockTime: Math.floor(clockNow / 1000) * 1000,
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

    // Seed players, verified wallets, approved USDT, vault (300M tokens), and asset config.
    const players = [
      { id: "alice", name: "Alice", token: "hat" as const, walletIdx: 10 },
      { id: "bob", name: "Bob", token: "car" as const, walletIdx: 11 },
      { id: "carol", name: "Carol", token: "dog" as const, walletIdx: 12 },
      { id: "dave", name: "Dave", token: "shoe" as const, walletIdx: 13 },
      { id: "erin", name: "Erin", token: "cat" as const, walletIdx: 14 },
      { id: "frank", name: "Frank", token: "rocket" as const, walletIdx: 15 },
      { id: "grace", name: "Grace", token: "diamond" as const, walletIdx: 16 },
      { id: "heidi", name: "Heidi", token: "skull" as const, walletIdx: 17 },
    ];
    for (const p of players) {
      await sql.query(
        `INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)`,
        [p.id, p.name, `${p.id}@rave.test`],
      );
      await sql.query(
        "INSERT INTO wallets(user_id, display_name, token, gc_balance) VALUES ($1, $2, $3, 5000)",
        [p.id, p.name, p.token],
      );
      await sql.query(
        "INSERT INTO verified_wallets(user_id, pubkey) VALUES ($1, $2)",
        [p.id, addr(p.walletIdx)],
      );
    }
    await sql.query(
      "INSERT INTO wager_supported_tokens(network,mint,version,symbol,decimals,token_program,approved) VALUES ('mainnet-beta',$1,'v1','USDT',6,$2,true)",
      [usdtMint, SPL_TOKEN_PROGRAM],
    );
    await trackedTx((tx) =>
      initializeCentralBankVault(tx, {
        mint: usdtMint,
        initialReserveAtoms: 300_000_000_000_000n,
        maxMatchTopupBps: 5000,
        now: EPOCH_1,
      }),
    );
    await sql`INSERT INTO economy_asset_config(id, network, mint, escrow_program) VALUES (1, 'mainnet-beta', ${usdtMint}, ${escrowProg})`;

    const act = (
      g: GameState,
      action: Action,
      actorId: string,
      now: number,
      dice: [number, number] = [1, 2],
    ): GameState => {
      const r = reduce(g, action, { actorId, now, diceOverride: dice });
      assert.equal(r.ok, true, r.error);
      return r.state;
    };

    const setupFundedMatch = async (
      roomId: string,
      matchId: string,
      p1: (typeof players)[number],
      p2: (typeof players)[number],
      entryUsd: string,
      sigBase: number,
      turnLimit: number,
      at: number,
    ): Promise<GameState> => {
      clockNow = at;
      const expIso = new Date(at + 600_000).toISOString();
      await sql.query(
        "INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit,stake_tier,ruleset,visibility,entry_gc,vault_gc,pubkey) VALUES ($1,$2,'open',$3,2,'street','classic','public',0,0,$4)",
        [roomId, p1.id, expIso, `pda-${roomId}`],
      );
      await trackedTx((tx) =>
        configureRoomWager(tx, wagerAdapters, roomId, parseUsd(entryUsd), at, "public_clearing"),
      );
      const q1 = await issueWagerQuote(sql, wagerAdapters, { roomId, userId: p1.id, mint: usdtMint, tokenVersion: "v1" }, at);
      const q2 = await issueWagerQuote(sql, wagerAdapters, { roomId, userId: p2.id, mint: usdtMint, tokenVersion: "v1" }, at);
      await acceptWagerDeposit(sql, wagerAdapters, { quoteId: q1.id, userId: p1.id, signature: sig(sigBase), name: p1.name, token: p1.token }, at + 1);
      await acceptWagerDeposit(sql, wagerAdapters, { quoteId: q2.id, userId: p2.id, signature: sig(sigBase + 1), name: p2.name, token: p2.token }, at + 1);

      const initial = reduce(
        emptyLobby({ hostId: p1.id, roomCode: roomId, now: at }),
        {
          type: "start",
          players: [
            { id: p1.id, name: p1.name, token: p1.token, isBot: false, wallet: addr(p1.walletIdx) },
            { id: p2.id, name: p2.name, token: p2.token, isBot: false, wallet: addr(p2.walletIdx) },
          ],
          mode: "normal",
          hostId: p1.id,
          roomCode: roomId,
          houseRules: { turnLimit },
        },
        { actorId: p1.id, now: at },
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
          now: at + 2,
        });
        assert.equal(locked.ok, true);
        await initializeGameCurrency(tx, matchId, at + 2);
      });
      return initial;
    };

    const runSteps = async (
      matchId: string,
      steps: Array<{ rev: number; actor: string; action: Action; before: GameState; after: GameState; at: number }>,
    ) => {
      await trackedTx(async (tx) => {
        for (const s of steps) {
          await recordGameCurrency(tx, {
            matchId,
            revision: s.rev,
            operationId: randomUUID(),
            actorId: s.actor,
            action: s.action,
            before: s.before,
            after: s.after,
            now: s.at,
          });
          await tx.query("UPDATE matches SET state=$2::jsonb, seq=$3, action_revision=$4 WHERE id=$1", [
            matchId,
            JSON.stringify(s.after),
            s.after.seq,
            s.rev,
          ]);
        }
      });
    };

    // 1. Stalling Protection: 30+ Pass GO laps with <50% properties owned -> active_board_qualified = false, capped_topup_atoms = 0.
    const stallInitial = await setupFundedMatch("STALL1", "m-STALL1", players[0]!, players[1]!, "10", 1, 30, EPOCH_1 + 100);
    const stallSteps: Array<{ rev: number; actor: string; action: Action; before: GameState; after: GameState; at: number }> = [];
    let sCur = stallInitial;
    let sRev = 0;
    let sTime = EPOCH_1 + 200;
    const pushStall = (actor: string, action: Action, dice?: [number, number], beforeState: GameState = sCur) => {
      sRev += 1;
      sTime += 1;
      const after = act(beforeState, action, actor, sTime, dice);
      stallSteps.push({ rev: sRev, actor, action, before: beforeState, after, at: sTime });
      sCur = after;
    };
    for (let lap = 0; lap < 30; lap++) {
      const p1Ready: GameState = { ...sCur, players: sCur.players.map((p, idx) => (idx === 0 ? { ...p, position: 39 } : p)) };
      pushStall("alice", { type: "roll" }, [5, 6], p1Ready); // pos 39 -> pos 10 Just Visiting (Pass GO +$200)
      pushStall("alice", { type: "end_turn" });

      const p2Ready: GameState = { ...sCur, players: sCur.players.map((p, idx) => (idx === 1 ? { ...p, position: 39 } : p)) };
      pushStall("bob", { type: "roll" }, [5, 6], p2Ready); // pos 39 -> pos 10 Just Visiting (Pass GO +$200)
      pushStall("bob", { type: "end_turn" });
    }
    assert.equal(sCur.phase, "game_over");
    assert.equal(sCur.turnsPlayed, 60);
    await runSteps("m-STALL1", stallSteps);

    await trackedTx(async (tx) => {
      const res = await settleFundedClearingMatch(tx, {
        roomId: "STALL1",
        matchId: "m-STALL1",
        state: sCur,
        now: EPOCH_1 + 500,
      });
      assert.equal(res.alreadySettled, false);
    });
    const [stallPnl] = await sql.query<{
      active_board_qualified: boolean;
      capped_topup_atoms: string;
      net_delta_atoms: string;
    }>("SELECT active_board_qualified, capped_topup_atoms::text, net_delta_atoms::text FROM match_bank_settlement_pnl WHERE match_id='m-STALL1'");
    assert.equal(stallPnl?.active_board_qualified, false);
    assert.equal(stallPnl?.capped_topup_atoms, "0");
    assert.ok(BigInt(stallPnl!.net_delta_atoms) > 0n);
    const [vaultPostStall] = await sql.query<{ available_reserve_atoms: string; total_topups_atoms: string }>(
      "SELECT available_reserve_atoms::text, total_topups_atoms::text FROM central_bank_vault WHERE id=1",
    );
    assert.equal(vaultPostStall?.available_reserve_atoms, "300000000000000");
    assert.equal(vaultPostStall?.total_topups_atoms, "0");
    assert.equal((await sql.query("SELECT * FROM central_bank_drip_ledger WHERE match_id='m-STALL1'")).length, 0);
    assert.equal((await sql.query("SELECT * FROM economy_bank_expenses WHERE id='bank-topup:m-STALL1'")).length, 0);
    const stallReceipt = await matchClearingReceipt(sql, "m-STALL1", "STALL1", "alice", sCur);
    assert.equal(stallReceipt?.centralBankStatement?.outcome, "stalling_fallback");
    assert.equal(stallReceipt?.centralBankStatement?.activeBoardQualified, false);

    // 2. 50% Top-Up Cap: 14/28 (50%) properties owned & 2.5x net worth (7,500 MM vs 3,000 MM pot) -> capped at 50% of 20M = 10M.
    const capInitial = await setupFundedMatch("CAP25X", "m-CAP25X", players[2]!, players[3]!, "10", 3, 18, EPOCH_1 + 10_000);
    const capSteps: Array<{ rev: number; actor: string; action: Action; before: GameState; after: GameState; at: number }> = [];
    let cCur = capInitial;
    let cRev = 0;
    let cTime = EPOCH_1 + 10_100;
    const pushCap = (actor: string, action: Action, dice?: [number, number], beforeState: GameState = cCur) => {
      cRev += 1;
      cTime += 1;
      const after = act(beforeState, action, actor, cTime, dice);
      capSteps.push({ rev: cRev, actor, action, before: beforeState, after, at: cTime });
      cCur = after;
    };
    const p1Deeds = [1, 5, 8, 11, 13, 15, 18];
    const p2Deeds = [3, 6, 9, 12, 14, 16, 19];
    for (let i = 0; i < 7; i++) {
      const target1 = p1Deeds[i]!;
      const start1 = (target1 - 3 + 40) % 40;
      const r1: GameState = { ...cCur, players: cCur.players.map((p, idx) => (idx === 0 ? { ...p, position: start1 } : p)) };
      pushCap("carol", { type: "roll" }, [1, 2], r1); // i=0: 38->1 (Pass GO +$200)
      pushCap("carol", { type: "buy" });
      pushCap("carol", { type: "end_turn" });

      const target2 = p2Deeds[i]!;
      const start2 = i === 0 ? 39 : target2 - 3;
      const dice2: [number, number] = i === 0 ? [1, 3] : [1, 2];
      const r2: GameState = { ...cCur, players: cCur.players.map((p, idx) => (idx === 1 ? { ...p, position: start2 } : p)) };
      pushCap("dave", { type: "roll" }, dice2, r2); // i=0: 39->3 (Pass GO +$200)
      pushCap("dave", { type: "buy" });
      pushCap("dave", { type: "end_turn" });
    }
    for (let i = 7; i < 17; i++) {
      const r1: GameState = { ...cCur, players: cCur.players.map((p, idx) => (idx === 0 ? { ...p, position: 39 } : p)) };
      pushCap("carol", { type: "roll" }, [5, 6], r1);
      pushCap("carol", { type: "end_turn" });
      const r2: GameState = { ...cCur, players: cCur.players.map((p, idx) => (idx === 1 ? { ...p, position: 39 } : p)) };
      pushCap("dave", { type: "roll" }, [5, 6], r2);
      pushCap("dave", { type: "end_turn" });
    }
    const r1Last: GameState = { ...cCur, players: cCur.players.map((p, idx) => (idx === 0 ? { ...p, position: 39 } : p)) };
    pushCap("carol", { type: "roll" }, [5, 6], r1Last); // 23rd total Pass GO (+200)
    pushCap("carol", { type: "end_turn" });
    const r2Last: GameState = { ...cCur, players: cCur.players.map((p, idx) => (idx === 1 ? { ...p, position: 35 } : p)) };
    pushCap("dave", { type: "roll" }, [1, 2], r2Last); // Luxury Tax (-100) -> exact 7,500 MM surviving net worth
    pushCap("dave", { type: "end_turn" });
    assert.equal(cCur.phase, "game_over");
    await runSteps("m-CAP25X", capSteps);

    const lockSequence: string[] = [];
    await trackedTx(async (tx) => {
      const spyTx = {
        query: async <T = Record<string, unknown>>(text: string, params?: unknown[]) => {
          if (/for\s+update/i.test(text)) lockSequence.push(text.replace(/\s+/g, " ").trim());
          return tx.query<T>(text, params);
        },
      } as unknown as Sql;
      const res = await settleFundedClearingMatch(spyTx, {
        roomId: "CAP25X",
        matchId: "m-CAP25X",
        state: cCur,
        now: EPOCH_1 + 12_000,
      });
      assert.equal(res.alreadySettled, false);
    });
    const [capPnl] = await sql.query<{
      escrowed_pot_atoms: string;
      final_board_value_atoms: string;
      net_delta_atoms: string;
      capped_topup_atoms: string;
      active_board_qualified: boolean;
    }>("SELECT escrowed_pot_atoms::text, final_board_value_atoms::text, net_delta_atoms::text, capped_topup_atoms::text, active_board_qualified FROM match_bank_settlement_pnl WHERE match_id='m-CAP25X'");
    assert.equal(capPnl?.active_board_qualified, true);
    assert.equal(capPnl?.escrowed_pot_atoms, "20000000");
    assert.equal(capPnl?.final_board_value_atoms, "50000000");
    assert.equal(capPnl?.net_delta_atoms, "30000000");
    assert.equal(capPnl?.capped_topup_atoms, "10000000"); // 50% cap enforced

    const [capExpense] = await sql.query<{ amount: string }>(
      "SELECT amount::text FROM economy_bank_expenses WHERE id='bank-topup:m-CAP25X'",
    );
    assert.equal(capExpense?.amount, "10000000");
    const [capPlan] = await sql.query<{ payload: BasketPlan }>(
      "SELECT payload FROM basket_settlement_plans WHERE match_id='m-CAP25X'",
    );
    assert.equal(capPlan?.payload.centralBankTopup?.cappedTopupAtoms, "10000000");
    const capReceipt = await matchClearingReceipt(sql, "m-CAP25X", "CAP25X", "carol", cCur);
    assert.equal(capReceipt?.centralBankStatement?.outcome, "players_beat_bank");
    assert.equal(capReceipt?.centralBankStatement?.solvencyCapApplied, true);
    assert.equal(capReceipt?.centralBankStatement?.deltaDisplay, "10 USDT");

    const matchLockIdx = lockSequence.findIndex((q) => /from matches/i.test(q));
    const roomLockIdx = lockSequence.findIndex((q) => /from rooms/i.test(q));
    const walletLockIdx = lockSequence.findIndex((q) => /from wallets/i.test(q) && /order by user_id collate "C"/i.test(q));
    const basketLockIdx = lockSequence.findIndex((q) => /from basket_settlement_plans/i.test(q));
    const vaultLockIdx = lockSequence.findIndex((q) => /from central_bank_vault/i.test(q));
    assert.ok(
      matchLockIdx >= 0 && roomLockIdx > matchLockIdx && walletLockIdx > roomLockIdx && basketLockIdx > walletLockIdx && vaultLockIdx > basketLockIdx,
      `Unexpected lock order: ${JSON.stringify(lockSequence)}`,
    );

    // 3. Bank Surplus -> Rights Holders: taxes burn 900 MM -> 30M Bank Surplus settles in EPOCH_2 (deducts 10M CAP25X expense, credits Rights holders).
    const cards: Card[] = [
      { id: "apex:1", kind: "apex", serial: 1, owner: "alice", tier: null, revision: 0, positionId: "pos-a", retired: false },
      { id: "executive:1", kind: "executive", serial: 1, owner: "bob", tier: null, revision: 0, positionId: "pos-b", retired: false },
      { id: "department:1", kind: "department", serial: 1, owner: "carol", tier: null, revision: 0, positionId: "pos-c", retired: false },
    ];
    await trackedTx((tx) =>
      snapshotRewardEntitlements(
        tx,
        { cards },
        { epochStart: EPOCH_2, configurationVersion: "v1", stakes: [{ cardId: "apex:1" }, { cardId: "executive:1" }, { cardId: "department:1" }] },
        EPOCH_2 - 1,
      ),
    );

    const surpInitial = await setupFundedMatch("SURP01", "m-SURP01", players[4]!, players[5]!, "50", 5, 10, EPOCH_2 + 100);
    const surpSteps: Array<{ rev: number; actor: string; action: Action; before: GameState; after: GameState; at: number }> = [];
    let fCur = surpInitial;
    let fRev = 0;
    let fTime = EPOCH_2 + 200;
    const pushSurp = (actor: string, action: Action, dice?: [number, number], beforeState: GameState = fCur) => {
      fRev += 1;
      fTime += 1;
      const after = act(beforeState, action, actor, fTime, dice);
      surpSteps.push({ rev: fRev, actor, action, before: beforeState, after, at: fTime });
      fCur = after;
    };
    for (let r = 0; r < 10; r++) {
      const p1Pos = r < 2 ? 1 : r === 2 ? 35 : 7; // 2x Income Tax (-400) + 1x Luxury Tax (-100) = -500
      pushSurp("erin", { type: "roll" }, [1, 2], { ...fCur, players: fCur.players.map((p, idx) => (idx === 0 ? { ...p, position: p1Pos } : p)) });
      pushSurp("erin", { type: "end_turn" });

      const p2Pos = r < 2 ? 1 : 7; // 2x Income Tax (-400) -> total match taxes = -900 MM
      pushSurp("frank", { type: "roll" }, [1, 2], { ...fCur, players: fCur.players.map((p, idx) => (idx === 1 ? { ...p, position: p2Pos } : p)) });
      pushSurp("frank", { type: "end_turn" });
    }
    assert.equal(fCur.phase, "game_over");
    await runSteps("m-SURP01", surpSteps);

    await trackedTx((tx) =>
      settleFundedClearingMatch(tx, {
        roomId: "SURP01",
        matchId: "m-SURP01",
        state: fCur,
        now: EPOCH_2 + 500,
      }),
    );
    const [surpPnl] = await sql.query<{ net_delta_atoms: string; capped_topup_atoms: string }>(
      "SELECT net_delta_atoms::text, capped_topup_atoms::text FROM match_bank_settlement_pnl WHERE match_id='m-SURP01'",
    );
    assert.equal(surpPnl?.net_delta_atoms, "-30000000");
    assert.equal(surpPnl?.capped_topup_atoms, "0");

    const surpReceipt = await matchClearingReceipt(sql, "m-SURP01", "SURP01", "erin", fCur);
    assert.equal(surpReceipt?.centralBankStatement?.outcome, "bank_collected");
    assert.equal(surpReceipt?.centralBankStatement?.deltaDisplay, "30 USDT");

    const econAdapters: AutomationAdapters = {
      enabled: true,
      asset: { network: "mainnet-beta", mint: usdtMint, escrowProgram: escrowProg },
      transaction: trackedTx,
      verifySettlement: async () => {
        assertOutsideTx("verifySettlement");
        throw new Error("unused");
      },
      submitWithdrawal: async () => {
        assertOutsideTx("submitWithdrawal");
        throw new Error("unused");
      },
      confirmWithdrawal: async () => {
        assertOutsideTx("confirmWithdrawal");
        throw new Error("unused");
      },
    };
    clockNow = EPOCH_2 + EPOCH + 10;
    const autoRes = await runEconomyAutomation(sql, econAdapters, EPOCH_2 + EPOCH + 10);
    assert.equal(autoRes.epochs, 1);

    const [closedEpoch] = await sql.query<{ revenue: string; bank_expenses: string; allocation: Record<string, string> }>(
      "SELECT revenue::text, bank_expenses::text, allocation FROM economy_epochs WHERE start_at=$1",
      [EPOCH_2],
    );
    assert.equal(closedEpoch?.revenue, "30000000");
    assert.equal(closedEpoch?.bank_expenses, "10000000");
    // 70% of 30M = 21M gross Bank Pool minus 10M approved expense from CAP25X = 11M net Bank Pool
    assert.equal(closedEpoch?.allocation.bank, "11000000");
    assert.equal(closedEpoch?.allocation.mayor, "3000000");
    assert.equal(closedEpoch?.allocation.community, "3000000");
    assert.equal(closedEpoch?.allocation.house, "3000000");
    assert.equal((await readEconomyAccount(sql, "alice")).available, "4400000"); // 40%
    assert.equal((await readEconomyAccount(sql, "bob")).available, "3300000"); // 30%
    assert.equal((await readEconomyAccount(sql, "carol")).available, "3300000"); // 30%

    // 4. Isolation (Practice/Bot & Early Forfeit never touch central_bank_vault) + Concurrent Replay Zero Deadlocks / Zero RPC inside TX.
    const [vaultSnapshot] = await sql.query<{
      available_reserve_atoms: string;
      total_topups_atoms: string;
      total_surplus_absorbed_atoms: string;
      updated_at: string;
    }>("SELECT available_reserve_atoms::text, total_topups_atoms::text, total_surplus_absorbed_atoms::text, updated_at::text FROM central_bank_vault WHERE id=1");

    // 4a. Practice/bot room settlement
    const pracLobby = emptyLobby({ hostId: "alice", roomCode: "PRACBT", now: EPOCH_2 + EPOCH + 20 });
    const pracLive = reduce(
      pracLobby,
      {
        type: "start",
        hostId: "alice",
        roomCode: "PRACBT",
        mode: "normal",
        players: [
          { id: "alice", name: "Alice", token: "hat", isBot: false, wallet: addr(10) },
          { id: "bot-PRACBT-1", name: "Robot", token: "car", isBot: true, wallet: "", skill: "rookie" },
        ],
      },
      { actorId: "alice", now: EPOCH_2 + EPOCH + 20 },
    ).state;
    const pracEnd = act(pracLive, { type: "forfeit" }, "alice", EPOCH_2 + EPOCH + 25);
    assert.equal(pracEnd.phase, "game_over");
    const pracPatch = applySettleMatch(pracEnd, "street", 10, "PRACBT");
    assert.equal(pracPatch.ok, true);

    // 4b. Early forfeit on Round 3 (< 10 rounds)
    const earlyInitial = await setupFundedMatch("EARLY3", "m-EARLY3", players[6]!, players[7]!, "10", 7, 0, EPOCH_2 + EPOCH + 30);
    const earlyPre = { ...earlyInitial, turnsPlayed: 6 };
    const earlyForfeit = act(earlyPre, { type: "forfeit" }, "heidi", EPOCH_2 + EPOCH + 40);
    await trackedTx(async (tx) => {
      const res = await settleFundedClearingMatch(tx, {
        roomId: "EARLY3",
        matchId: "m-EARLY3",
        state: earlyForfeit,
        now: EPOCH_2 + EPOCH + 45,
      });
      assert.equal(res.alreadySettled, false);
      if (!res.alreadySettled) assert.equal(res.outcome.status, "voided-early-forfeit");
    });

    assert.equal((await sql.query("SELECT * FROM match_bank_settlement_pnl WHERE match_id IN ('m-EARLY3','PRACBT')")).length, 0);
    assert.equal((await sql.query("SELECT * FROM central_bank_drip_ledger WHERE match_id IN ('m-EARLY3','PRACBT')")).length, 0);
    const [vaultUnchanged] = await sql.query<{
      available_reserve_atoms: string;
      total_topups_atoms: string;
      total_surplus_absorbed_atoms: string;
      updated_at: string;
    }>("SELECT available_reserve_atoms::text, total_topups_atoms::text, total_surplus_absorbed_atoms::text, updated_at::text FROM central_bank_vault WHERE id=1");
    assert.deepEqual(vaultUnchanged, vaultSnapshot);

    // 4c. Concurrent idempotent replay + outbox reconciliation outside DB transactions
    const [rCap, rSurp] = await Promise.all([
      trackedTx((tx) => settleFundedClearingMatch(tx, { roomId: "CAP25X", matchId: "m-CAP25X", state: cCur, now: EPOCH_2 + EPOCH + 60 })),
      trackedTx((tx) => settleFundedClearingMatch(tx, { roomId: "SURP01", matchId: "m-SURP01", state: fCur, now: EPOCH_2 + EPOCH + 60 })),
    ]);
    assert.equal(rCap.alreadySettled, true);
    assert.equal(rSurp.alreadySettled, true);

    const outboxRes = await reconcileCentralBankDripOutbox(
      sql,
      {
        transaction: trackedTx,
        executeDrip: async () => {
          assertOutsideTx("executeDrip");
          return "settled";
        },
      },
      EPOCH_2 + EPOCH + 70,
    );
    assert.deepEqual(outboxRes, { settled: 2, failed: 0, pending: 0 });
  } finally {
    await db.close();
  }
});
