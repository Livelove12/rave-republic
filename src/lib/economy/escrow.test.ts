import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { emptyLobby, reduce } from "../game/engine.ts";
import { STARTING_CASH } from "../game/types.ts";
import { SPL_TOKEN_PROGRAM, type WagerRpc } from "../solana/helius-wagers.server.ts";
import {
  assertZeroSumPayout,
  CLEARING_MODES,
  computeEscrowPotAccounting,
  EscrowService,
} from "./escrow.server.ts";
import { parseUsd } from "./wager-values.ts";
import {
  acceptWagerDeposit,
  cancelWagerRoom,
  configureRoomWager,
  issueWagerQuote,
  type ApprovedWagerToken,
  type ClearingMode,
  type VerifiedWagerDeposit,
  type WagerAdapters,
  type WagerQuote,
} from "./wagers.server.ts";

const NOW = 1_800_000_000_000;
const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const address = (n: number) => "1".repeat(31) + alphabet[n];
const signature = (n: number) => "1".repeat(63) + alphabet[n];
const tokens: ApprovedWagerToken[] = ["RR", "PP", "USDT"].map((symbol, i) => ({
  network: "mainnet-beta",
  mint: address(i + 1),
  version: "v1",
  symbol,
  decimals: 6,
  token_program: SPL_TOKEN_PROGRAM,
  house: false,
}));
const users = ["alice", "bob", "carol"];
const pawns = ["hat", "car", "dog"] as const;
const rates = [
  { numerator: "1", denominator: "5" },
  { numerator: "1", denominator: "20" },
  { numerator: "1", denominator: "1" },
];

function sqlFor(db: { query: PGlite["query"] }): Sql {
  const sql = (async (strings: TemplateStringsArray, ...params: unknown[]) => {
    let text = strings[0];
    for (let i = 0; i < params.length; i++) text += `$${i + 1}${strings[i + 1]}`;
    return (await db.query(text, params)).rows;
  }) as Sql;
  sql.query = async <T>(text: string, params: unknown[] = []) => (await db.query<T>(text, params)).rows;
  return sql;
}

function receipt(q: WagerQuote, sig: string): VerifiedWagerDeposit {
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
    signature: sig,
    slot: 100,
    blockTime: NOW,
    sourceTokenAccount: address(20),
    vaultTokenAccount: address(21),
    vaultOwner: address(22),
  };
}

function transactionEvidence(q: WagerQuote, sig: string) {
  const amount = q.tokenAtoms;
  const b = (index: number, owner: string, atoms: string) => ({
    accountIndex: index,
    mint: q.token.mint,
    owner,
    uiTokenAmount: { amount: atoms, decimals: q.token.decimals },
  });
  return {
    slot: 100,
    blockTime: NOW / 1000,
    transaction: {
      signatures: [sig],
      message: {
        accountKeys: [
          { pubkey: q.wallet, signer: true },
          { pubkey: address(20), signer: false },
          { pubkey: address(21), signer: false },
        ],
      },
    },
    meta: {
      err: null,
      preTokenBalances: [b(1, q.wallet, (BigInt(amount) * 2n).toString()), b(2, address(22), "0")],
      postTokenBalances: [b(1, q.wallet, amount), b(2, address(22), amount)],
    },
  };
}

async function setup() {
  const db = new PGlite();
  await db.exec(`CREATE TABLE rooms(id text PRIMARY KEY,creator_id text,status text,entry_gc integer DEFAULT 0,vault_gc integer DEFAULT 0,expiry_at timestamptz,player_limit integer);
    CREATE TABLE matches(id text PRIMARY KEY,room_id text,state jsonb,status text);
    CREATE TABLE room_seats(room_id text,user_id text,is_bot boolean,seat integer,token text,name text,extra_mm integer DEFAULT 0,advance_principal integer DEFAULT 0,advance_fee integer DEFAULT 0,PRIMARY KEY(room_id,user_id));
    CREATE TABLE verified_wallets(user_id text PRIMARY KEY,pubkey text UNIQUE);`);
  for (const file of [
    "0011_multi_token_wagers.sql",
    "0015_wager_token_display_order.sql",
    "0027_clearing_modes_and_caps.sql",
    "0028_escrow_pots.sql",
  ]) {
    const sqlText = await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8");
    await db.exec(sqlText);
    await db.exec(sqlText); // confirm idempotency
  }
  const sql = sqlFor(db);
  for (const token of tokens) {
    await sql.query(
      "INSERT INTO wager_supported_tokens(network,mint,version,symbol,decimals,token_program,approved) VALUES ($1,$2,$3,$4,$5,$6,true)",
      [token.network, token.mint, token.version, token.symbol, token.decimals, token.token_program],
    );
  }
  for (let i = 0; i < users.length; i++) {
    await sql.query("INSERT INTO verified_wallets VALUES ($1,$2)", [users[i], address(i + 10)]);
  }
  const transactions = new Map<string, WagerQuote>();
  const adapters: WagerAdapters = {
    enabled: true,
    network: "mainnet-beta",
    escrowProgram: address(25),
    supportsMultiAssetEscrow: true,
    now: () => NOW,
    onchainIdempotency: true,
    submitRefund: async () => ({ signature: signature(30) }),
    confirmRefund: async () => "pending",
    transaction: (work) => db.transaction((tx) => work(sqlFor(tx))),
    readPrice: async (token) => ({
      source: "jupiter-v3",
      mint: token.mint,
      price: rates[tokens.findIndex((t) => t.mint === token.mint)]!,
      sourceSlot: 100,
      publishedAt: NOW - 1000,
    }),
    verifyDeposit: async (q, sig) => {
      transactions.set(sig, q);
      return receipt(q, sig);
    },
    rpc: (async (method: string, params: unknown[]) => {
      if (method === "getGenesisHash") return "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
      if (method === "getAccountInfo") {
        return { value: { owner: SPL_TOKEN_PROGRAM, data: { parsed: { type: "mint", info: { decimals: 6, isInitialized: true } } } } };
      }
      if (method === "getTransaction") {
        return transactionEvidence(transactions.get(params[0] as string)!, params[0] as string);
      }
      throw new Error(`Unexpected RPC ${method}`);
    }) as WagerRpc,
  };

  async function createClearingRoom(roomId: string, mode: ClearingMode, usd = "10", limit = 3) {
    await sql.query(
      "INSERT INTO rooms(id,creator_id,status,entry_gc,vault_gc,expiry_at,player_limit) VALUES ($1,'alice','open',0,0,$2,$3)",
      [roomId, new Date(NOW + 300_000).toISOString(), limit],
    );
    await adapters.transaction((tx) => configureRoomWager(tx, adapters, roomId, parseUsd(usd), NOW, mode));
  }

  async function fundSeat(roomId: string, userIndex: number, sigOffset = 1) {
    const q = await issueWagerQuote(
      sql,
      adapters,
      { roomId, userId: users[userIndex]!, mint: tokens[userIndex]!.mint, tokenVersion: "v1" },
      NOW,
    );
    return acceptWagerDeposit(
      sql,
      adapters,
      {
        quoteId: q.id,
        userId: users[userIndex]!,
        signature: signature(userIndex + sigOffset),
        name: users[userIndex]!,
        token: pawns[userIndex]!,
      },
      NOW + 1,
    );
  }

  const service = new EscrowService();
  return { db, sql, adapters, service, createClearingRoom, fundSeat };
}

test("PUBLIC_CLEARING atomically deducts deposited_raw_chips and locks combined total in escrow_pots while preserving board $1,500 MM", async () => {
  const f = await setup();
  try {
    await f.createClearingRoom("PUB1", CLEARING_MODES.PUBLIC_CLEARING, "10", 3);
    await f.fundSeat("PUB1", 0, 1);
    await f.fundSeat("PUB1", 1, 1);

    assert.equal((await f.service.readClearingBalance(f.sql, "alice")).depositedRawChips, "10000000");
    assert.equal((await f.service.readClearingBalance(f.sql, "bob")).depositedRawChips, "10000000");

    const seats = await f.sql.query<any>("SELECT * FROM room_seats WHERE room_id='PUB1' ORDER BY seat");
    await f.sql.query("INSERT INTO matches(id,room_id,state,status) VALUES ('m-PUB1','PUB1','{}'::jsonb,'live')");

    const locked = await f.adapters.transaction((tx) =>
      f.service.lockMatchEscrow(tx, { matchId: "m-PUB1", roomId: "PUB1", room: { entry_gc: 0, vault_gc: 0 }, seats, now: NOW + 10 }),
    );
    assert.equal(locked.ok, true);
    if (!locked.ok) return;

    assert.equal(locked.pot.clearingMode, "public_clearing");
    assert.equal(locked.pot.clearingFeeBps, 500);
    assert.equal(locked.pot.seatCount, 2);
    assert.equal(locked.pot.entryStake, "10000000");
    assert.equal(locked.pot.totalStaked, "20000000");
    assert.equal(locked.pot.clearingFee, "1000000"); // 5% of $20 = $1
    assert.equal(locked.pot.maxPayout, "19000000");   // $20 - $1 = $19
    assert.equal(locked.pot.houseSubsidy, "0");
    assert.equal(locked.pot.bonusMinted, "0");

    for (const userId of ["alice", "bob"]) {
      const bal = await f.service.readClearingBalance(f.sql, userId);
      assert.equal(bal.depositedRawChips, "0");
      assert.equal(bal.lockedEscrowChips, "10000000");
    }

    const ledger = await f.sql.query<{ kind: string }>("SELECT kind FROM clearing_chip_ledger ORDER BY created_at, id");
    assert.equal(ledger.filter((l) => l.kind === "deposit_credit").length, 2);
    assert.equal(ledger.filter((l) => l.kind === "escrow_lock").length, 2);

    // Confirm normal in-game Monopoly cash/bank starting state remains unchanged ($1,500 MM per player).
    const game = reduce(
      emptyLobby({ hostId: "alice", roomCode: "PUB1", now: NOW }),
      {
        type: "start",
        players: seats.map((s: any) => ({ id: s.user_id, name: s.name, token: s.token, isBot: false, wallet: s.user_id, startingCash: STARTING_CASH })),
        mode: "normal",
        hostId: "alice",
        roomCode: "PUB1",
      },
      { actorId: "alice", now: NOW },
    );
    assert.equal(game.ok, true);
    assert.deepEqual(game.state.players.map((p) => p.cash), [1500, 1500]);
  } finally {
    await f.db.close();
  }
});

test("FRIEND_CLEARING enforces strict zero-sum max payout (Total Staked - Clearing Fee) with no subsidies, multipliers, or bonus minting", async () => {
  const f = await setup();
  try {
    const calc = computeEscrowPotAccounting("friend_clearing", "10000000", 3);
    assert.equal(calc.totalStaked, "30000000");
    assert.equal(calc.clearingFeeBps, 900);
    assert.equal(calc.clearingFee, "2700000"); // 9% of $30 = $2.70
    assert.equal(calc.maxPayout, "27300000");  // $30 - $2.70 = $27.30

    assertZeroSumPayout(calc, "27300000");
    assert.throws(() => assertZeroSumPayout(calc, "27300001"), /Zero-sum violation/);
    assert.throws(() => assertZeroSumPayout(calc, "20000000", { houseSubsidy: "1" }), /subsidies/i);
    assert.throws(() => assertZeroSumPayout(calc, "20000000", { streakMultiplier: 1.5 }), /multipliers/i);
    assert.throws(() => assertZeroSumPayout(calc, "20000000", { bonusMinted: "100" }), /Bonus chip minting/i);

    await f.createClearingRoom("FRD1", CLEARING_MODES.FRIEND_CLEARING, "10", 3);
    for (let i = 0; i < 3; i++) await f.fundSeat("FRD1", i, 10);
    const seats = await f.sql.query<any>("SELECT * FROM room_seats WHERE room_id='FRD1' ORDER BY seat");
    await f.sql.query("INSERT INTO matches(id,room_id,state,status) VALUES ('m-FRD1','FRD1','{}'::jsonb,'live')");

    const locked = await f.adapters.transaction((tx) =>
      f.service.lockMatchEscrow(tx, { matchId: "m-FRD1", roomId: "FRD1", room: { entry_gc: 0, vault_gc: 0 }, seats, now: NOW + 20 }),
    );
    assert.equal(locked.ok, true);
    if (!locked.ok) return;
    assert.equal(locked.pot.clearingFeeBps, 900);
    assert.equal(locked.pot.totalStaked, "30000000");
    assert.equal(locked.pot.clearingFee, "2700000");
    assert.equal(locked.pot.maxPayout, "27300000");

    // DB constraints & triggers block inflating max_payout, setting house_subsidy > 0, or deleting escrow ledger entries.
    await assert.rejects(f.sql.query("UPDATE escrow_pots SET max_payout=total_staked WHERE match_id='m-FRD1'"));
    await assert.rejects(f.sql.query("UPDATE escrow_pots SET house_subsidy=100 WHERE match_id='m-FRD1'"));
    await assert.rejects(f.sql.query("DELETE FROM escrow_pot_entries WHERE match_id='m-FRD1'"));
    await assert.rejects(f.sql.query("DELETE FROM clearing_chip_ledger WHERE match_id='m-FRD1'"));

    // Double locking same room/match fails closed without deducting twice.
    const relock = await f.service.prepareMatchEscrow(f.sql, { roomId: "FRD1", room: { entry_gc: 0, vault_gc: 0 }, seats });
    assert.equal(relock.ok, false);
    if (!relock.ok) assert.match(relock.error, /already locked/);
  } finally {
    await f.db.close();
  }
});

test("insufficient deposited_raw_chips or free/bonus chip attempts abort match start cleanly with zero deductions", async () => {
  const f = await setup();
  try {
    await f.createClearingRoom("FAIL1", CLEARING_MODES.FRIEND_CLEARING, "10", 2);
    await f.fundSeat("FAIL1", 0, 20);
    await f.fundSeat("FAIL1", 1, 20);

    // Simulate bob having insufficient deposited_raw_chips while alice has full $10 deposited_raw_chips.
    await f.sql.query("UPDATE clearing_chip_accounts SET deposited_raw_chips=9999999 WHERE user_id='bob'");

    const seats = await f.sql.query<any>("SELECT * FROM room_seats WHERE room_id='FAIL1' ORDER BY seat");
    await f.sql.query("INSERT INTO matches(id,room_id,state,status) VALUES ('m-FAIL1','FAIL1','{}'::jsonb,'live')");

    const res = await f.adapters.transaction((tx) =>
      f.service.lockMatchEscrow(tx, { matchId: "m-FAIL1", roomId: "FAIL1", room: { entry_gc: 0, vault_gc: 0 }, seats, now: NOW + 30 }),
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.match(res.error, /Insufficient deposited raw chips/i);
      assert.match(res.error, /free or bonus chips cannot fund/i);
    }

    // Confirm atomic abort: alice still has full 10000000 deposited_raw_chips, 0 locked, and no escrow_pots row exists.
    assert.equal((await f.service.readClearingBalance(f.sql, "alice")).depositedRawChips, "10000000");
    assert.equal((await f.service.readClearingBalance(f.sql, "alice")).lockedEscrowChips, "0");
    assert.equal((await f.service.readEscrowPot(f.sql, "m-FAIL1")), null);

    // Restore bob's balance and confirm free/bonus chips and bot seats are blocked cleanly too.
    await f.sql.query("UPDATE clearing_chip_accounts SET deposited_raw_chips=10000000 WHERE user_id='bob'");
    const freeEntry = await f.service.prepareMatchEscrow(f.sql, { roomId: "FAIL1", room: { entry_gc: 100, vault_gc: 0 }, seats });
    assert.equal(freeEntry.ok, false);
    if (!freeEntry.ok) assert.match(freeEntry.error, /Free and bonus chips/i);

    const bonusMm = await f.service.prepareMatchEscrow(f.sql, {
      roomId: "FAIL1",
      room: { entry_gc: 0, vault_gc: 0 },
      seats: seats.map((s: any, i: number) => ({ ...s, extra_mm: i === 0 ? 50 : 0 })),
    });
    assert.equal(bonusMm.ok, false);
    if (!bonusMm.ok) assert.match(bonusMm.error, /Free and bonus chips/i);

    const bonusAdvance = await f.service.prepareMatchEscrow(f.sql, {
      roomId: "FAIL1",
      room: { entry_gc: 0, vault_gc: 0 },
      seats: seats.map((s: any, i: number) => ({ ...s, advance_principal: i === 0 ? 50 : 0 })),
    });
    assert.equal(bonusAdvance.ok, false);
    if (!bonusAdvance.ok) assert.match(bonusAdvance.error, /Free and bonus chips/i);

    const withBot = await f.service.prepareMatchEscrow(f.sql, {
      roomId: "FAIL1",
      room: { entry_gc: 0, vault_gc: 0 },
      seats: seats.map((s: any, i: number) => ({ ...s, is_bot: i === 1 })),
    });
    assert.equal(withBot.ok, false);
    if (!withBot.ok) assert.match(withBot.error, /Bots are quarantined/i);
  } finally {
    await f.db.close();
  }
});

test("cancelling an open clearing room releases deposited_raw_chips via escrow_refund", async () => {
  const f = await setup();
  try {
    await f.createClearingRoom("CXL1", CLEARING_MODES.PUBLIC_CLEARING, "10", 2);
    await f.fundSeat("CXL1", 0, 30);
    assert.equal((await f.service.readClearingBalance(f.sql, "alice")).depositedRawChips, "10000000");

    await f.adapters.transaction((tx) => cancelWagerRoom(tx, "CXL1", NOW + 50));
    assert.equal((await f.service.readClearingBalance(f.sql, "alice")).depositedRawChips, "0");

    const refunds = await f.sql.query<{ kind: string }>("SELECT kind FROM clearing_chip_ledger WHERE kind='escrow_refund'");
    assert.equal(refunds.length, 1);

    // Practice room without wager terms rejects clearing preparation cleanly.
    const freeRoom = await f.service.prepareMatchEscrow(f.sql, {
      roomId: "FREE-ROOM",
      seats: [{ user_id: "alice", is_bot: false }, { user_id: "bob", is_bot: false }],
    });
    assert.equal(freeRoom.ok, false);
    if (!freeRoom.ok) assert.match(freeRoom.error, /not configured for clearing escrow/i);
  } finally {
    await f.db.close();
  }
});
