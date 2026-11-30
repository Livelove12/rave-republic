import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { emptyLobby, reduce } from "../game/engine.ts";
import { SPL_TOKEN_PROGRAM, TOKEN_2022_PROGRAM, isSupportedTokenProgram, verifyFinalizedSplMovement, verifyWagerMint, type WagerRpc } from "../solana/helius-wagers.server.ts";
import { readWagerPrice, validateWagerPrice } from "../solana/wager-prices.server.ts";
import { exactTokenAtoms, parseUsd, displayUsd } from "./wager-values.ts";
import { acceptWagerDeposit, assertWagerRoomFunded, cancelWagerRoom, ClearingGuardError, commitWagerDeposit, completedFullRounds, configureRoomWager, FRIEND_CLEARING_WINDOW_MS, issueWagerQuote, matchClearingReceipt, meetsMinimumClearingFloor, processWagerRefunds, PUBLIC_ANTI_SNIPE_FRIEND_WINDOW_MS, PUBLIC_ANTI_SNIPE_PUBLIC_WINDOW_MS, readFriendClearingDailyStatus, roomWagerView, settleFundedMatchOutcome, supportedWagerTokens, wagerStartingPlayers, wagerTerms,
  type ApprovedWagerToken, type ClearingMode, type VerifiedWagerDeposit, type WagerAdapters, type WagerQuote } from "./wagers.server.ts";
import { escrowService } from "./escrow.server.ts";

const NOW = 1_800_000_000_000;
const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const address = (n: number) => "1".repeat(31) + alphabet[n];
const signature = (n: number) => "1".repeat(63) + alphabet[n];
const tokens: ApprovedWagerToken[] = ["RR", "PP", "USDT"].map((symbol, i) => ({ network: "mainnet-beta", mint: address(i + 1), version: "v1", symbol, decimals: 6, token_program: SPL_TOKEN_PROGRAM, house: false }));
const users = ["alice", "bob", "carol"];
const pawns = ["hat", "car", "dog"] as const;
const rates = [{ numerator: "1", denominator: "5" }, { numerator: "1", denominator: "20" }, { numerator: "1", denominator: "1" }];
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
  return { source: "helius-finalized-escrow", finalized: true, custody: "retained-in-escrow", operationId: q.id,
    roomId: q.roomId, userId: q.userId, wallet: q.wallet, network: q.token.network, mint: q.token.mint,
    decimals: q.token.decimals, tokenAtoms: q.tokenAtoms, escrowProgram: q.terms.escrow_program,
    signature: sig, slot: 100, blockTime: NOW, sourceTokenAccount: address(20), vaultTokenAccount: address(21), vaultOwner: address(22) };
}
function transactionEvidence(q: WagerQuote, sig: string) {
  const amount = q.tokenAtoms;
  const b = (index: number, owner: string, atoms: string) => ({ accountIndex: index, mint: q.token.mint, owner, uiTokenAmount: { amount: atoms, decimals: q.token.decimals } });
  return { slot: 100, blockTime: NOW / 1000,
    transaction: { signatures: [sig], message: { accountKeys: [{ pubkey: q.wallet, signer: true }, { pubkey: address(20), signer: false }, { pubkey: address(21), signer: false }] } },
    meta: { err: null, preTokenBalances: [b(1, q.wallet, (BigInt(amount) * 2n).toString()), b(2, address(22), "0")],
      postTokenBalances: [b(1, q.wallet, amount), b(2, address(22), amount)] } };
}
async function setup(limit = 3) {
  const db = new PGlite();
  await db.exec(`CREATE TABLE rooms(id text PRIMARY KEY,creator_id text,status text,entry_gc integer DEFAULT 0,vault_gc integer DEFAULT 0,expiry_at timestamptz,player_limit integer);
    CREATE TABLE matches(id text PRIMARY KEY,room_id text);
    CREATE TABLE room_seats(room_id text,user_id text,is_bot boolean,seat integer,token text,name text,extra_mm integer DEFAULT 0,advance_principal integer DEFAULT 0,PRIMARY KEY(room_id,user_id));
    CREATE TABLE verified_wallets(user_id text PRIMARY KEY,pubkey text UNIQUE);`);
  const migration = await readFile(new URL("../../../migrations/0011_multi_token_wagers.sql", import.meta.url), "utf8");
  const ordering = await readFile(new URL("../../../migrations/0015_wager_token_display_order.sql", import.meta.url), "utf8");
  const clearingModes = await readFile(new URL("../../../migrations/0027_clearing_modes_and_caps.sql", import.meta.url), "utf8");
  const escrowPots = await readFile(new URL("../../../migrations/0028_escrow_pots.sql", import.meta.url), "utf8");
  await db.exec(migration); await db.exec(migration); await db.exec(ordering); await db.exec(ordering); await db.exec(clearingModes); await db.exec(clearingModes); await db.exec(escrowPots); await db.exec(escrowPots);
  const sql = sqlFor(db);
  await sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('ROOM','alice','open',$1,$2),('OTHER','alice','open',$1,$2)", [new Date(NOW + 300_000).toISOString(), limit]);
  for (const token of tokens) await sql.query("INSERT INTO wager_supported_tokens(network,mint,version,symbol,decimals,token_program,approved) VALUES ($1,$2,$3,$4,$5,$6,true)", [token.network, token.mint, token.version, token.symbol, token.decimals, token.token_program]);
  for (let i = 0; i < users.length; i++) await sql.query("INSERT INTO verified_wallets VALUES ($1,$2)", [users[i], address(i + 10)]);
  const transactions = new Map<string, WagerQuote>();
  let reads = 0;
  const adapters: WagerAdapters = {
    enabled: true, network: "mainnet-beta", escrowProgram: address(25), supportsMultiAssetEscrow: true, now: () => NOW,
    onchainIdempotency: true, submitRefund: async () => ({ signature: signature(30) }), confirmRefund: async () => "pending",
    transaction: work => db.transaction(tx => work(sqlFor(tx))),
    readPrice: async token => { reads++; return { source: "jupiter-v3", mint: token.mint, price: rates[tokens.findIndex(t => t.mint === token.mint)]!, sourceSlot: 100, publishedAt: NOW - 1000 }; },
    verifyDeposit: async (q, sig) => { transactions.set(sig, q); return receipt(q, sig); },
    rpc: (async (method: string, params: unknown[]) => {
      if (method === "getGenesisHash") return "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
      if (method === "getAccountInfo") return { value: { owner: SPL_TOKEN_PROGRAM, data: { parsed: { type: "mint", info: { decimals: 6, isInitialized: true } } } } };
      if (method === "getTransaction") return transactionEvidence(transactions.get(params[0] as string)!, params[0] as string);
      throw new Error(`Unexpected RPC ${method}`);
    }) as WagerRpc,
  };
  await adapters.transaction(tx => configureRoomWager(tx, adapters, "ROOM", parseUsd("10"), NOW));
  await adapters.transaction(tx => configureRoomWager(tx, adapters, "OTHER", parseUsd("10"), NOW));
  const quote = (i = 0, roomId = "ROOM") => issueWagerQuote(sql, adapters, { roomId, userId: users[i]!, mint: tokens[i]!.mint, tokenVersion: "v1" }, NOW);
  const commit = (q: WagerQuote, i = 0, sig = signature(i + 1)) => acceptWagerDeposit(sql, adapters, { quoteId: q.id, userId: users[i]!, signature: sig, name: users[i]!, token: pawns[i]! }, NOW + 1);
  return { db, sql, adapters, quote, commit, reads: () => reads };
}

test("USD and SPL conversion uses exact rational arithmetic and refuses silent tolerance", () => {
  assert.equal(parseUsd("10"), "10000000");
  assert.equal(displayUsd("10000000"), "$10.00");
  assert.deepEqual(rates.map(price => exactTokenAtoms(parseUsd("10"), price, 6)), ["50000000", "200000000", "10000000"]);
  assert.throws(() => exactTokenAtoms(parseUsd("10"), { numerator: "3", denominator: "1" }, 6), /cannot be represented/);
  for (const value of ["NaN", "-1", "0", "1e2", "10.0000001"]) assert.throws(() => parseUsd(value));
});

test("RR, PP and USDT enter one existing room with equal USD and identical standard engine balances", async () => {
  const f = await setup();
  try {
    for (let i = 0; i < users.length; i++) await f.commit(await f.quote(i), i);
    const deposits = await f.sql.query<{ token_atoms: string; usd_micros: string }>("SELECT token_atoms::text,usd_micros::text FROM wager_deposits ORDER BY user_id");
    assert.deepEqual(deposits.map(d => d.token_atoms), ["50000000", "200000000", "10000000"]);
    assert.ok(deposits.every(d => d.usd_micros === "10000000"));
    const seats = await f.sql.query<any>("SELECT * FROM room_seats WHERE room_id='ROOM' ORDER BY seat");
    const players = await wagerStartingPlayers(f.sql, "ROOM", seats);
    assert.deepEqual(players.map(p => p.startingCash), [1500, 1500, 1500]);
    const game = reduce(emptyLobby({ hostId: "alice", roomCode: "ROOM", now: NOW }), { type: "start", players, mode: "normal", hostId: "alice", roomCode: "ROOM" }, { actorId: "alice", now: NOW });
    assert.equal(game.ok, true);
    assert.deepEqual(game.state.players.map(p => p.cash), [1500, 1500, 1500]);
    await assert.rejects(assertWagerRoomFunded(f.sql, "ROOM", seats.map((s: any, i: number) => ({ ...s, is_bot: i === 0 }))), /Every player/);
    await assert.rejects(assertWagerRoomFunded(f.sql, "ROOM", seats.map((s: any, i: number) => ({ ...s, extra_mm: i === 0 ? 200 : 0 }))), /Every player/);
    assert.equal(f.reads(), 3);
  } finally { await f.db.close(); }
});

test("accepted rates and full deposit metadata are permanent and retries do not reprice or credit twice", async () => {
  const f = await setup();
  try {
    const q = await f.quote();
    await f.commit(q);
    f.adapters.readPrice = async () => { throw new Error("Prices changed or source offline"); };
    const retry = await f.commit(q);
    assert.equal(retry.accepted, false);
    const [row] = await f.sql.query<any>("SELECT *,token_atoms::text AS amount FROM wager_deposits");
    assert.equal(row.mint, tokens[0]!.mint); assert.equal(row.symbol, "RR");
    assert.equal(row.amount, "50000000"); assert.equal(row.decimals, 6);
    assert.equal(row.price.price.numerator, "1"); assert.equal(row.price.price.denominator, "5");
    assert.deepEqual(row.conversion_rate, { numerator: "5", denominator: "1" });
    assert.equal(row.signature, signature(1)); assert.equal(Number(row.accepted_at), NOW + 1);
    assert.equal(row.receipt.finalized, true); assert.equal(row.receipt.custody, "retained-in-escrow");
    await assert.rejects(f.sql.query("UPDATE wager_deposits SET usd_micros=1"), /immutable/);
    await assert.rejects(f.sql.query("DELETE FROM wager_deposits"), /immutable/);
    await assert.rejects(f.sql.query("UPDATE wager_entry_quotes SET payload='{}'"), /immutable/);
    await assert.rejects(f.sql.query("UPDATE room_wager_terms SET entry_usd_micros=1"), /immutable/);
    assert.equal((await f.sql.query("SELECT * FROM room_seats")).length, 1);
  } finally { await f.db.close(); }
});

test("prices published during a quote request use completion time without extending expiry", async () => {
  const f = await setup();
  try {
    let clock = NOW;
    f.adapters.now = () => clock;
    const original = f.adapters.readPrice;
    f.adapters.readPrice = async (token, now) => {
      const price = await original(token, now);
      clock = NOW + 4000;
      return { ...price, publishedAt: NOW + 2000 };
    };
    const quote = await f.quote();
    assert.equal(quote.issuedAt, NOW + 4000);
    assert.equal(quote.expiresAt, NOW + 30_000);
    const [stored] = await f.sql.query<{ payload: WagerQuote }>("SELECT payload FROM wager_entry_quotes WHERE id=$1", [quote.id]);
    assert.deepEqual(stored!.payload, quote);
    f.adapters.readPrice = async token => ({ ...await original(token, NOW), publishedAt: clock + 1 });
    await assert.rejects(f.quote(), /future/);
    f.adapters.readPrice = async token => ({ ...await original(token, NOW), publishedAt: clock - 30_001 });
    await assert.rejects(f.quote(), /Stale/);
    assert.equal((await f.sql.query("SELECT id FROM wager_entry_quotes")).length, 1);
  } finally { await f.db.close(); }
});

test("unfunded, unapproved, wrong-version and shared-account entries fail closed", async () => {
  const f = await setup();
  try {
    await assert.rejects(assertWagerRoomFunded(f.sql, "ROOM", [{ user_id: "alice", is_bot: false }, { user_id: "bob", is_bot: false }]), /Every player/);
    await assert.rejects(issueWagerQuote(f.sql, f.adapters, { roomId: "ROOM", userId: "alice", mint: address(30), tokenVersion: "v1" }, NOW), /Unsupported/);
    await assert.rejects(issueWagerQuote(f.sql, f.adapters, { roomId: "ROOM", userId: "alice", mint: tokens[0]!.mint, tokenVersion: "v0" }, NOW), /Unsupported/);
    await assert.rejects(issueWagerQuote(f.sql, f.adapters, { roomId: "ROOM", userId: "dev-user", mint: tokens[0]!.mint, tokenVersion: "v1" }, NOW), /real authenticated/);
    await assert.rejects(issueWagerQuote(f.sql, { ...f.adapters, enabled: false }, { roomId: "ROOM", userId: "alice", mint: tokens[0]!.mint, tokenVersion: "v1" }, NOW), /reviewed escrow/);
    const q = await f.quote();
    await f.sql.query("UPDATE wager_supported_tokens SET approved=false WHERE mint=$1", [q.token.mint]);
    await assert.rejects(f.commit(q), /not approved/);
    assert.equal((await f.sql.query("SELECT * FROM room_seats")).length, 0);
  } finally { await f.db.close(); }
});

test("wrong token, wallet, amount, network, reference, finality and custody never claim a seat", async () => {
  const f = await setup();
  try {
    const q = await f.quote();
    for (const change of [{ mint: tokens[1]!.mint }, { wallet: address(15) }, { tokenAtoms: "49999999" }, { tokenAtoms: "50000001" }, { decimals: 9 }, { network: "devnet" }, { escrowProgram: address(26) }, { operationId: "other" }, { roomId: "OTHER" }, { finalized: false }, { source: "practice-gc" }, { custody: "paid-to-wallet" }, { slot: 0 }]) {
      f.adapters.verifyDeposit = async (quote, sig) => ({ ...receipt(quote, sig), ...change }) as VerifiedWagerDeposit;
      await assert.rejects(f.commit(q), /does not match/);
    }
    assert.equal((await f.sql.query("SELECT * FROM wager_deposits")).length, 0);
    assert.equal((await f.sql.query("SELECT * FROM room_seats")).length, 0);
  } finally { await f.db.close(); }
});

test("stale quotes, slow finality, wallet relinking and cross-user quote theft are rejected", async () => {
  const f = await setup();
  try {
    const q = await f.quote();
    await assert.rejects(acceptWagerDeposit(f.sql, f.adapters, { quoteId: q.id, userId: "bob", signature: signature(1), name: "bob", token: "car" }, NOW), /not found/);
    await assert.rejects(acceptWagerDeposit(f.sql, f.adapters, { quoteId: q.id, userId: "alice", signature: signature(1), name: "alice", token: "hat" }, q.expiresAt), /expired/);
    f.adapters.now = () => q.expiresAt;
    await assert.rejects(f.commit(q), /expired during/);
    let clockReads = 0;
    f.adapters.now = () => ++clockReads === 1 ? NOW : q.expiresAt;
    await assert.rejects(f.commit(q), /deposit locks/);
    f.adapters.now = () => NOW;
    await f.sql.query("UPDATE verified_wallets SET pubkey=$2 WHERE user_id=$1", ["alice", address(15)]);
    await assert.rejects(f.commit(q), /wallet changed/);
  } finally { await f.db.close(); }
});

test("transaction replay across quotes/rooms and concurrent acceptance cannot double-seat or credit", async () => {
  const f = await setup();
  try {
    const q = await f.quote();
    const result = await Promise.all([f.commit(q), f.commit(q)]);
    assert.equal(result.filter(r => r.accepted).length, 1);
    const other = await f.quote(0, "OTHER");
    await assert.rejects(f.commit(other), /unique|duplicate/i);
    await assert.rejects(f.commit(q, 0, signature(9)), /replay conflict/);
    assert.equal((await f.sql.query("SELECT * FROM wager_deposits")).length, 1);
    assert.equal((await f.sql.query("SELECT * FROM room_seats")).length, 1);
  } finally { await f.db.close(); }
});

test("room capacity and cancellation are atomic; original token refunds remain reserved separately from GC", async () => {
  const f = await setup(2);
  try {
    const quotes = [await f.quote(0), await f.quote(1), await f.quote(2)];
    await f.commit(quotes[0]!, 0); await f.commit(quotes[1]!, 1);
    await assert.rejects(f.commit(quotes[2]!, 2), /full/);
    await f.adapters.transaction(tx => cancelWagerRoom(tx, "ROOM", NOW + 100));
    await f.adapters.transaction(tx => cancelWagerRoom(tx, "ROOM", NOW + 101));
    assert.equal((await f.sql.query("SELECT * FROM wager_refund_intents")).length, 2);
    assert.equal((await f.sql.query("SELECT * FROM wager_deposits")).length, 2);
    assert.equal((await f.sql.query<{ status: string }>("SELECT status FROM rooms WHERE id='ROOM'"))[0]!.status, "cancelled");
    assert.equal((await f.sql.query<{ status: string }>("SELECT status FROM wager_refund_intents"))[0]!.status, "queued");
  } finally { await f.db.close(); }
});

test("existing worker refund flow is exact-mint, idempotent and never resends an uncertain broadcast", async () => {
  const f = await setup();
  try {
    const q = await f.quote(); await f.commit(q);
    await f.adapters.transaction(tx => cancelWagerRoom(tx, "ROOM", NOW + 10));
    let sent = 0;
    f.adapters.submitRefund = async operation => {
      sent++;
      assert.equal(operation.mint, tokens[0]!.mint);
      assert.equal(operation.amount, "50000000");
      assert.equal(operation.destination, q.wallet);
      throw new Error("Broadcast outcome unknown");
    };
    await processWagerRefunds(f.sql, f.adapters, NOW + 11);
    await processWagerRefunds(f.sql, f.adapters, NOW + 12);
    assert.equal(sent, 1);
    assert.equal((await f.sql.query<{ status: string }>("SELECT status FROM wager_refund_intents"))[0]!.status, "dispatching");
    f.adapters.confirmRefund = async operation => { assert.equal(operation.operationId, q.id); return "confirmed"; };
    assert.equal((await processWagerRefunds(f.sql, f.adapters, NOW + 13)).confirmed, 1);
    assert.equal((await processWagerRefunds(f.sql, f.adapters, NOW + 14)).confirmed, 0);
    assert.equal(sent, 1);
  } finally { await f.db.close(); }
});

test("Helius evidence must show successful finalized signer-authorized exact net token movement", async () => {
  const f = await setup();
  try {
    const q = await f.quote();
    const expectation = { ...receipt(q, signature(1)), atoms: q.tokenAtoms, issuedAt: q.issuedAt, expiresAt: q.expiresAt };
    const valid = transactionEvidence(q, signature(1));
    const rpc = (async (method: string, params: unknown[]) => {
      if (method === "getTransaction") { assert.equal((params[1] as any).commitment, "finalized"); return valid; }
      return f.adapters.rpc(method, params);
    }) as WagerRpc;
    assert.deepEqual(await verifyFinalizedSplMovement(rpc, expectation), { slot: 100, blockTime: NOW });
    for (const mutate of [
      (tx: any) => { tx.meta.err = { InstructionError: [0, "failure"] }; },
      (tx: any) => { tx.meta = null; },
      (tx: any) => { tx.transaction.signatures[0] = signature(2); },
      (tx: any) => { tx.transaction.message.accountKeys[0].signer = false; },
      (tx: any) => { tx.meta.postTokenBalances[1].uiTokenAmount.amount = "49999999"; },
      (tx: any) => { tx.meta.postTokenBalances[1].owner = address(30); },
      (tx: any) => { tx.meta.postTokenBalances[1].mint = tokens[1]!.mint; },
      (tx: any) => { tx.meta.postTokenBalances[1].uiTokenAmount.decimals = 9; },
      (tx: any) => { tx.blockTime = (NOW - 60_000) / 1000; },
    ]) {
      const bad = structuredClone(valid); mutate(bad);
      await assert.rejects(verifyFinalizedSplMovement((async (method: string) => method === "getTransaction" ? bad : rpc(method, [])) as WagerRpc, expectation));
    }
  } finally { await f.db.close(); }
});

test("Jupiter pricing preserves exact decimal bytes and Helius corroborates mint, network and source-slot age", async () => {
  const token = tokens[0]!;
  const rpc = (async (method: string) => {
    if (method === "getGenesisHash") return "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    if (method === "getAccountInfo") return { value: { owner: SPL_TOKEN_PROGRAM, data: { parsed: { type: "mint", info: { decimals: 6, isInitialized: true } } } } };
    if (method === "getSlot") return 101;
    if (method === "getBlockTime") return (NOW - 1000) / 1000;
    throw new Error(method);
  }) as WagerRpc;
  const response = (price = "0.20000000000000001") => new Response(`{"${token.mint}":{"usdPrice":${price},"blockId":100,"decimals":6}}`);
  const value = await readWagerPrice(token, rpc, NOW, { apiKey: "test-only", fetcher: (async () => response()) as typeof fetch });
  assert.deepEqual(value.price, { numerator: "20000000000000001", denominator: "100000000000000000" });
  assert.equal(value.source, "jupiter-v3");
  // A fresh block can be published after the request starts. Read the injected
  // clock after I/O, while still rejecting genuinely future and stale prices.
  let clock = NOW;
  const freshRpc = (async (method: string, params: unknown[]) => method === "getBlockTime" ? (NOW + 2000) / 1000 : rpc(method, params)) as WagerRpc;
  const delayedFetch = (async () => { clock = NOW + 4000; return response(); }) as typeof fetch;
  const fresh = await readWagerPrice(token, freshRpc, () => clock, { apiKey: "test-only", fetcher: delayedFetch });
  assert.equal(fresh.publishedAt, NOW + 2000);
  await assert.rejects(readWagerPrice(token, freshRpc, () => NOW + 1000, { apiKey: "test-only", fetcher: delayedFetch }), /future/);
  await assert.rejects(readWagerPrice(token, freshRpc, () => NOW + 32_001, { apiKey: "test-only", fetcher: delayedFetch }), /Stale/);
  await assert.rejects(readWagerPrice(token, rpc, NOW, { apiKey: "test-only", fetcher: (async () => new Response("{}")) as typeof fetch }), /no reliable/);
  await assert.rejects(readWagerPrice(token, (async (method: string, params: unknown[]) => method === "getBlockTime" ? (NOW - 31_000) / 1000 : rpc(method, params)) as WagerRpc, NOW,
    { apiKey: "test-only", fetcher: (async () => response()) as typeof fetch }), /Stale/);
  await assert.rejects(readWagerPrice({ ...token, network: "devnet" }, rpc, NOW, { apiKey: "test-only" }), /mainnet/);
  assert.throws(() => validateWagerPrice({ ...value, publishedAt: NOW + 1 }, token.mint, NOW), /future/);
  await assert.rejects(readWagerPrice(token, rpc, NOW, { apiKey: "test-only", fetcher: (async () => new Response("Unavailable", { status: 503 })) as typeof fetch }), /unavailable/);
  await assert.rejects(readWagerPrice(token, (async (method: string, params: unknown[]) => method === "getGenesisHash" ? "wrong-chain" : rpc(method, params)) as WagerRpc, NOW, { apiKey: "test-only" }), /network mismatch/);
  await assert.rejects(readWagerPrice(token, rpc, NOW, { apiKey: "test-only", fetcher: (async () => new Response(`{"${token.mint}":{"usdPrice":0.2,"blockId":100,"decimals":9}}`)) as typeof fetch }), /no reliable/);
});

test("accepted-token dropdown is house first, then USDT, then USDC", async () => {
  const db = new PGlite();
  try {
    const sql = sqlFor(db);
    await db.exec(`CREATE TABLE rooms(id text PRIMARY KEY,creator_id text,status text,entry_gc integer DEFAULT 0,vault_gc integer DEFAULT 0,expiry_at timestamptz,player_limit integer);
      CREATE TABLE matches(id text PRIMARY KEY,room_id text);`);
    await db.exec(await readFile(new URL("../../../migrations/0011_multi_token_wagers.sql", import.meta.url), "utf8"));
    await db.exec(await readFile(new URL("../../../migrations/0015_wager_token_display_order.sql", import.meta.url), "utf8"));
    await db.exec(await readFile(new URL("../../../migrations/0027_clearing_modes_and_caps.sql", import.meta.url), "utf8"));
    await db.exec(await readFile(new URL("../../../migrations/0028_escrow_pots.sql", import.meta.url), "utf8"));
    const insert = (mint: string, symbol: string, house: boolean, sort: number) =>
      sql.query("INSERT INTO wager_supported_tokens(network,mint,version,symbol,decimals,token_program,approved,house,sort_order) VALUES ($1,$2,$3,$4,$5,$6,true,$7,$8)", ["mainnet-beta", mint, "v1", symbol, 6, SPL_TOKEN_PROGRAM, house, sort]);
    // Deliberately inserted out of display order.
    await insert(address(1), "USDC", false, 20);
    await insert(address(2), "USDT", false, 10);
    await insert(address(3), "HOUSE", true, 0);
    assert.deepEqual((await supportedWagerTokens(sql, "mainnet-beta")).map(t => t.symbol), ["HOUSE", "USDT", "USDC"]);
    assert.equal((await supportedWagerTokens(sql, "mainnet-beta"))[0]!.house, true);
  } finally { await db.close(); }
});

test("Token-2022 mints verify against their recorded program and never drift", async () => {
  const owner = (program: string, decimals = 6, type = "mint", initialized = true) => (async () => ({
    value: { owner: program, data: { parsed: { type, info: { decimals, isInitialized: initialized } } } },
  })) as WagerRpc;
  const token2022 = owner(TOKEN_2022_PROGRAM);
  assert.equal(await verifyWagerMint(token2022, address(1), 6), TOKEN_2022_PROGRAM);
  assert.equal(await verifyWagerMint(token2022, address(1), 6, TOKEN_2022_PROGRAM), TOKEN_2022_PROGRAM);
  assert.equal(await verifyWagerMint(owner(SPL_TOKEN_PROGRAM), address(1), 6, SPL_TOKEN_PROGRAM), SPL_TOKEN_PROGRAM);
  // The recorded program is binding: a classic row may not resolve to a Token-2022 mint.
  await assert.rejects(verifyWagerMint(token2022, address(1), 6, SPL_TOKEN_PROGRAM), /mint\/program\/decimals mismatch/);
  await assert.rejects(verifyWagerMint(token2022, address(1), 9, TOKEN_2022_PROGRAM), /mint\/program\/decimals mismatch/);
  await assert.rejects(verifyWagerMint(owner(TOKEN_2022_PROGRAM, 6, "account"), address(1), 6), /mint\/program\/decimals mismatch/);
  await assert.rejects(verifyWagerMint(owner(TOKEN_2022_PROGRAM, 6, "mint", false), address(1), 6), /mint\/program\/decimals mismatch/);
  await assert.rejects(verifyWagerMint(owner("11111111111111111111111111111111"), address(1), 6), /mint\/program\/decimals mismatch/);
  await assert.rejects(verifyWagerMint(token2022, address(1), 6, "11111111111111111111111111111111"), /Unsupported token program/);
  assert.equal(isSupportedTokenProgram(SPL_TOKEN_PROGRAM) && isSupportedTokenProgram(TOKEN_2022_PROGRAM), true);
  assert.equal(isSupportedTokenProgram("11111111111111111111111111111111"), false);
});

test("entering a wager charges no platform fee; the deposit is the exact USD equivalent", async () => {
  const f = await setup();
  try {
    const q = await f.quote();
    assert.equal(q.tokenAtoms, exactTokenAtoms(q.terms.entry_usd_micros, q.price.price, q.token.decimals));
    for (const field of ["fee", "feeAtoms", "entryFee", "platformFee"]) {
      assert.equal(field in (q as unknown as Record<string, unknown>), false, `quote must not carry ${field}`);
    }
  } finally { await f.db.close(); }
});

test("configureRoomWager persists clearing_mode and clearing_fee_bps and exposes them cleanly", async () => {
  const f = await setup();
  try {
    const publicTerms = await wagerTerms(f.sql, "ROOM");
    assert.equal(publicTerms?.clearing_mode, "public_clearing");
    assert.equal(publicTerms?.clearing_fee_bps, 500);
    const publicView = await roomWagerView(f.sql, "ROOM", "alice");
    assert.equal(publicView?.clearingMode, "public_clearing");
    assert.equal(publicView?.clearingFeeBps, 500);

    await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('FRIEND','alice','open',$1,3)", [new Date(NOW + 300_000).toISOString()]);
    await f.adapters.transaction(tx => configureRoomWager(tx, f.adapters, "FRIEND", parseUsd("10"), NOW, "friend_clearing"));

    const friendTerms = await wagerTerms(f.sql, "FRIEND");
    assert.equal(friendTerms?.clearing_mode, "friend_clearing");
    assert.equal(friendTerms?.clearing_fee_bps, 900);
    const friendView = await roomWagerView(f.sql, "FRIEND", "alice");
    assert.equal(friendView?.clearingMode, "friend_clearing");
    assert.equal(friendView?.clearingFeeBps, 900);

    await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('BAD','alice','open',$1,3)", [new Date(NOW + 300_000).toISOString()]);
    await assert.rejects(
      f.adapters.transaction(tx => configureRoomWager(tx, f.adapters, "BAD", parseUsd("10"), NOW, "vip_clearing" as ClearingMode)),
      /Unsupported clearing mode/,
    );
  } finally { await f.db.close(); }
});

test("friend_clearing rooms enforce finalized deposits per seat and quarantine bots, GC, and bonus credits", async () => {
  const f = await setup();
  try {
    await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('FRIEND','alice','open',$1,3)", [new Date(NOW + 300_000).toISOString()]);
    await f.adapters.transaction(tx => configureRoomWager(tx, f.adapters, "FRIEND", parseUsd("10"), NOW, "friend_clearing"));

    for (let i = 0; i < 2; i++) {
      await f.commit(await f.quote(i, "FRIEND"), i, signature(i + 40));
    }
    const seats = await f.sql.query<any>("SELECT * FROM room_seats WHERE room_id='FRIEND' ORDER BY seat");
    const verified = await assertWagerRoomFunded(f.sql, "FRIEND", seats);
    assert.equal(verified?.clearing_mode, "friend_clearing");
    assert.equal(verified?.clearing_fee_bps, 900);

    await assert.rejects(assertWagerRoomFunded(f.sql, "FRIEND", seats.map((s: any, i: number) => ({ ...s, is_bot: i === 1 }))), /Every player/);
    await assert.rejects(assertWagerRoomFunded(f.sql, "FRIEND", seats.map((s: any, i: number) => ({ ...s, extra_mm: i === 0 ? 100 : 0 }))), /Every player/);
    await assert.rejects(assertWagerRoomFunded(f.sql, "FRIEND", seats.map((s: any, i: number) => ({ ...s, advance_principal: i === 0 ? 50 : 0 }))), /Every player/);
    await assert.rejects(assertWagerRoomFunded(f.sql, "FRIEND", seats.map((s: any, i: number) => ({ ...s, advance_fee: i === 0 ? 5 : 0 }))), /Every player/);
    await assert.rejects(assertWagerRoomFunded(f.sql, "FRIEND", [...seats, { user_id: "carol", is_bot: false }]), /Every player/);

    await f.sql.query("UPDATE rooms SET entry_gc=100 WHERE id='FRIEND'");
    await assert.rejects(assertWagerRoomFunded(f.sql, "FRIEND", seats), /Every player/);
    await f.sql.query("UPDATE rooms SET entry_gc=0, vault_gc=100 WHERE id='FRIEND'");
    await assert.rejects(assertWagerRoomFunded(f.sql, "FRIEND", seats), /Every player/);

    // Synthetic unfinalized deposit must also be rejected before match start.
    await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('UNFIN','alice','open',$1,2)", [new Date(NOW + 300_000).toISOString()]);
    await f.adapters.transaction(tx => configureRoomWager(tx, f.adapters, "UNFIN", parseUsd("10"), NOW, "friend_clearing"));
    for (let i = 0; i < 2; i++) {
      const qid = randomUUID();
      await f.sql.query("INSERT INTO wager_entry_quotes VALUES ($1,'UNFIN',$2,$3,$4,'v1','{}',$5,$6)", [qid, users[i], address(i + 10), tokens[i]!.mint, NOW, NOW + 30_000]);
      await f.sql.query(
        `INSERT INTO wager_deposits(id,room_id,user_id,network,mint,symbol,token_atoms,decimals,usd_micros,price,conversion_rate,signature,slot,accepted_at,receipt)
         VALUES ($1,'UNFIN',$2,'mainnet-beta',$3,$4,50000000,6,$5,$6::jsonb,$7::jsonb,$8,100,$9,$10::jsonb)`,
        [qid, users[i], tokens[i]!.mint, tokens[i]!.symbol, parseUsd("10"), JSON.stringify({ numerator: "1", denominator: "5" }), JSON.stringify({ numerator: "5", denominator: "1" }), signature(i + 50), NOW,
          JSON.stringify({ source: "helius-finalized-escrow", finalized: i === 0, custody: "retained-in-escrow", roomId: "UNFIN", userId: users[i], escrowProgram: f.adapters.escrowProgram, signature: signature(i + 50) })],
      );
    }
    await assert.rejects(
      assertWagerRoomFunded(f.sql, "UNFIN", [{ user_id: "alice", is_bot: false }, { user_id: "bob", is_bot: false }]),
      /Every player/,
    );

    // Free/practice rooms have no wager terms and return null so bots can only enter non-wager rooms.
    await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('PRACTICE','alice','open',$1,2)", [new Date(NOW + 300_000).toISOString()]);
    assert.equal(await wagerTerms(f.sql, "PRACTICE"), null);
    assert.equal(await assertWagerRoomFunded(f.sql, "PRACTICE", [{ user_id: "alice", is_bot: false }, { user_id: "bot-PRACTICE-1", is_bot: true }]), null);
  } finally { await f.db.close(); }
});

test("daily friend_clearing cap rejects >= 5 cleared wins in 24h on quotes and deposits with FRIEND_CLEARING_CAP_REACHED", async () => {
  const f = await setup();
  try {
    await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('FCAP','alice','open',$1,3)", [new Date(NOW + 300_000).toISOString()]);
    await f.adapters.transaction(tx => configureRoomWager(tx, f.adapters, "FCAP", parseUsd("10"), NOW, "friend_clearing"));

    const addTrackedFriendWin = async (idx: number, clearedAt: number, user = "alice") => {
      const roomId = `FW${idx}`;
      const matchId = `m-FW${idx}`;
      await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ($1,$2,'settled',$3,2)", [roomId, user, new Date(NOW + 300_000).toISOString()]);
      await f.sql.query("INSERT INTO room_wager_terms(room_id,network,escrow_program,entry_usd_micros,version,clearing_mode,clearing_fee_bps,created_at) VALUES ($1,'mainnet-beta',$2,$3,'usd-exact-v1','friend_clearing',900,$4)", [roomId, f.adapters.escrowProgram, parseUsd("10"), clearedAt - 60_000]);
      await f.sql.query("INSERT INTO matches(id,room_id) VALUES ($1,$2)", [matchId, roomId]);
      await f.sql.query("INSERT INTO friend_clearing_tracker(user_id,match_id,room_id,cleared_at) VALUES ($1,$2,$3,$4)", [user, matchId, roomId, clearedAt]);
    };

    // 2 wins older than 24h + 4 wins within 24h must still permit entering a friend_clearing room.
    await addTrackedFriendWin(1, NOW - FRIEND_CLEARING_WINDOW_MS - 10_000);
    await addTrackedFriendWin(2, NOW - FRIEND_CLEARING_WINDOW_MS - 1);
    for (let i = 3; i <= 6; i++) {
      await addTrackedFriendWin(i, NOW - (i * 1_000));
    }

    const preCapQuote = await f.quote(0, "FCAP");
    assert.equal(preCapQuote.terms.clearing_mode, "friend_clearing");

    // 5th win within 24h arrives before deposit commit (and before any new quote).
    await addTrackedFriendWin(7, NOW - 500);

    const readsBeforeBlockedQuote = f.reads();
    await assert.rejects(
      f.quote(0, "FCAP"),
      (err: unknown) =>
        err instanceof ClearingGuardError
        && err.code === "FRIEND_CLEARING_CAP_REACHED"
        && /public_clearing/i.test(err.message)
        && /practice/i.test(err.message),
    );
    assert.equal(f.reads(), readsBeforeBlockedQuote, "cap guard must fail before calling readPrice RPC");

    // Pre-existing quote must still fail atomically on commitWagerDeposit inside transaction.
    await assert.rejects(
      commitWagerDeposit(f.sql, f.adapters, { quoteId: preCapQuote.id, userId: "alice", signature: signature(55), name: "alice", token: "hat" }, NOW + 1),
      (err: unknown) => err instanceof ClearingGuardError && err.code === "FRIEND_CLEARING_CAP_REACHED",
    );
    assert.equal((await f.sql.query("SELECT * FROM wager_deposits WHERE room_id='FCAP'")).length, 0);
    assert.equal((await f.sql.query("SELECT * FROM room_seats WHERE room_id='FCAP'")).length, 0);

    // Same capped user is still allowed into public_clearing rooms.
    const pubRes = await f.commit(await f.quote(0, "ROOM"), 0, signature(56));
    assert.equal(pubRes.accepted, true);
  } finally { await f.db.close(); }
});

test("public_clearing anti-sniping blocks 7d friend_clearing and 24h public_clearing opponents atomically", async () => {
  const f = await setup();
  try {
    const seedPlayedPairRoom = async (
      roomId: string,
      clearingMode: ClearingMode,
      status: "settled" | "cancelled",
      eventAt: number,
      userA: number,
      userB: number,
    ) => {
      await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ($1,$2,$3,$4,2)", [roomId, users[userA], status, new Date(eventAt + 300_000).toISOString()]);
      await f.sql.query(
        "INSERT INTO room_wager_terms(room_id,network,escrow_program,entry_usd_micros,version,clearing_mode,clearing_fee_bps,created_at) VALUES ($1,'mainnet-beta',$2,$3,'usd-exact-v1',$4,$5,$6)",
        [roomId, f.adapters.escrowProgram, parseUsd("10"), clearingMode, clearingMode === "friend_clearing" ? 900 : 500, eventAt - 10_000],
      );
      if (status !== "cancelled") {
        await f.sql.query("INSERT INTO matches(id,room_id) VALUES ($1,$2)", [`m-${roomId}`, roomId]);
      }
      for (const [seatIdx, uIdx] of [userA, userB].entries()) {
        const qid = randomUUID();
        await f.sql.query("INSERT INTO wager_entry_quotes VALUES ($1,$2,$3,$4,$5,'v1','{}',$6,$7)", [qid, roomId, users[uIdx], address(uIdx + 10), tokens[uIdx]!.mint, eventAt - 10_000, eventAt + 20_000]);
        await f.sql.query(
          `INSERT INTO wager_deposits(id,room_id,user_id,network,mint,symbol,token_atoms,decimals,usd_micros,price,conversion_rate,signature,slot,accepted_at,receipt)
           VALUES ($1,$2,$3,'mainnet-beta',$4,$5,50000000,6,$6,$7::jsonb,$8::jsonb,$9,100,$10,$11::jsonb)`,
          [qid, roomId, users[uIdx], tokens[uIdx]!.mint, tokens[uIdx]!.symbol, parseUsd("10"), JSON.stringify({ numerator: "1", denominator: "5" }), JSON.stringify({ numerator: "5", denominator: "1" }), `sig-${roomId}-${uIdx}`, eventAt,
            JSON.stringify({ source: "helius-finalized-escrow", finalized: true, custody: "retained-in-escrow", roomId, userId: users[uIdx], escrowProgram: f.adapters.escrowProgram, signature: `sig-${roomId}-${uIdx}` })],
        );
        await f.sql.query("INSERT INTO room_seats(room_id,user_id,is_bot,seat,token,name) VALUES ($1,$2,false,$3,$4,$5)", [roomId, users[uIdx], seatIdx, pawns[uIdx], users[uIdx]]);
      }
    };

    // Cancelled friend room does NOT trigger anti-sniping.
    await seedPlayedPairRoom("CXLFR", "friend_clearing", "cancelled", NOW - 10_000, 0, 1);
    await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('PUB0','alice','open',$1,3)", [new Date(NOW + 300_000).toISOString()]);
    await f.adapters.transaction(tx => configureRoomWager(tx, f.adapters, "PUB0", parseUsd("10"), NOW, "public_clearing"));
    await f.commit(await f.quote(0, "PUB0"), 0, signature(1));
    const bobEarlyQuote = await f.quote(1, "PUB0");
    assert.equal(bobEarlyQuote.roomId, "PUB0");

    // 7-day friend_clearing cooldown: alice & bob played friend match 3 days ago -> bob blocked from PUB_F, including stale quote commit.
    await seedPlayedPairRoom("PRFR3D", "friend_clearing", "settled", NOW - 3 * 24 * 60 * 60 * 1000, 0, 1);
    await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('PUBF','alice','open',$1,3)", [new Date(NOW + 300_000).toISOString()]);
    await f.adapters.transaction(tx => configureRoomWager(tx, f.adapters, "PUBF", parseUsd("10"), NOW, "public_clearing"));
    const bobPreSeatQuote = await f.quote(1, "PUBF"); // Alice hasn't seated in PUBF yet
    await f.commit(await f.quote(0, "PUBF"), 0, signature(2)); // Alice seats first

    await assert.rejects(
      f.quote(1, "PUBF"),
      (err: unknown) => err instanceof ClearingGuardError && err.code === "PUBLIC_ANTI_SNIPE_FRIEND_COOLDOWN",
    );
    await assert.rejects(
      commitWagerDeposit(f.sql, f.adapters, { quoteId: bobPreSeatQuote.id, userId: "bob", signature: signature(3), name: "bob", token: "car" }, NOW + 1),
      (err: unknown) => err instanceof ClearingGuardError && err.code === "PUBLIC_ANTI_SNIPE_FRIEND_COOLDOWN",
    );
    assert.equal((await f.sql.query("SELECT * FROM room_seats WHERE room_id='PUBF'")).length, 1);

    // 24-hour public_clearing cooldown: alice & carol faced 12h ago in public room -> carol blocked from PUBF.
    await seedPlayedPairRoom("PRPUB12H", "public_clearing", "settled", NOW - 12 * 60 * 60 * 1000, 0, 2);
    await assert.rejects(
      f.quote(2, "PUBF"),
      (err: unknown) => err instanceof ClearingGuardError && err.code === "PUBLIC_ANTI_SNIPE_PUBLIC_COOLDOWN",
    );

    // Expired windows (> 7d friend and > 24h public) allow rematching in a new public_clearing room at NOW + 8d.
    const futureNow = NOW + PUBLIC_ANTI_SNIPE_FRIEND_WINDOW_MS + PUBLIC_ANTI_SNIPE_PUBLIC_WINDOW_MS + 60_000;
    const oldReadPrice = f.adapters.readPrice;
    f.adapters.now = () => futureNow;
    f.adapters.verifyDeposit = async (q, sig) => ({ ...receipt(q, sig), blockTime: futureNow });
    f.adapters.readPrice = async token => {
      const p = await oldReadPrice(token, futureNow);
      return { ...p, publishedAt: futureNow - 1000 };
    };
    const oldRpc = f.adapters.rpc;
    const localTxMap = new Map<string, WagerQuote>();
    const oldVerify = f.adapters.verifyDeposit;
    f.adapters.verifyDeposit = async (q, sig) => { localTxMap.set(sig, q); return oldVerify(q, sig); };
    f.adapters.rpc = (async (method: string, params: unknown[]) => {
      if (method === "getTransaction") {
        const sig = params[0] as string;
        const ev = transactionEvidence(localTxMap.get(sig)!, sig);
        return { ...ev, blockTime: futureNow / 1000 };
      }
      return oldRpc(method, params);
    }) as WagerRpc;

    await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('PUBOK','alice','open',$1,3)", [new Date(futureNow + 300_000).toISOString()]);
    await f.adapters.transaction(tx => configureRoomWager(tx, f.adapters, "PUBOK", parseUsd("10"), futureNow, "public_clearing"));
    for (let i = 0; i < 3; i++) {
      const q = await issueWagerQuote(f.sql, f.adapters, { roomId: "PUBOK", userId: users[i]!, mint: tokens[i]!.mint, tokenVersion: "v1" }, futureNow);
      const res = await commitWagerDeposit(f.sql, f.adapters, { quoteId: q.id, userId: users[i]!, signature: signature(i + 10), name: users[i]!, token: pawns[i]! }, futureNow + 1);
      assert.equal(res.accepted, true);
    }
    assert.equal((await f.sql.query("SELECT * FROM room_seats WHERE room_id='PUBOK'")).length, 3);
  } finally { await f.db.close(); }
});

test("minimum clearing floor voids early-forfeit matches and queues refunds instead of settlement plans", async () => {
  const f = await setup();
  try {
    const startPlayers = (count: number) =>
      users.slice(0, count).map((id, i) => ({
        id,
        name: id,
        token: pawns[i]!,
        isBot: false,
        wallet: address(i + 10),
      }));

    // Verify round calculation boundaries: public >= 10, friend >= 12.
    assert.equal(completedFullRounds({ turnsPlayed: 19, players: startPlayers(2) as any }), 9);
    assert.equal(meetsMinimumClearingFloor("public_clearing", { turnsPlayed: 19, players: startPlayers(2) as any }).met, false);
    assert.equal(meetsMinimumClearingFloor("public_clearing", { turnsPlayed: 20, players: startPlayers(2) as any }).met, true);
    assert.equal(completedFullRounds({ turnsPlayed: 35, players: startPlayers(3) as any }), 11);
    assert.equal(meetsMinimumClearingFloor("friend_clearing", { turnsPlayed: 35, players: startPlayers(3) as any }).met, false);
    assert.equal(meetsMinimumClearingFloor("friend_clearing", { turnsPlayed: 36, players: startPlayers(3) as any }).met, true);

    // Case 1: public_clearing ends at 9 full rounds -> voided-early-forfeit + refund intents queued + pot voided.
    await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('EARLYPUB','alice','open',$1,2)", [new Date(NOW + 300_000).toISOString()]);
    await f.adapters.transaction(tx => configureRoomWager(tx, f.adapters, "EARLYPUB", parseUsd("10"), NOW, "public_clearing"));
    await f.commit(await f.quote(0, "EARLYPUB"), 0, signature(21));
    await f.commit(await f.quote(1, "EARLYPUB"), 1, signature(22));
    const earlySeats = await f.sql.query<any>("SELECT * FROM room_seats WHERE room_id='EARLYPUB' ORDER BY seat");
    const earlyGame = reduce(emptyLobby({ hostId: "alice", roomCode: "EARLYPUB", now: NOW }), { type: "start", players: startPlayers(2), mode: "normal", hostId: "alice", roomCode: "EARLYPUB" }, { actorId: "alice", now: NOW }).state;
    earlyGame.turnsPlayed = 19; // 9 full rounds (< 10 required)
    earlyGame.phase = "game_over";
    earlyGame.winnerId = "alice";
    await f.sql.query("INSERT INTO matches(id,room_id) VALUES ('m-EARLYPUB','EARLYPUB')");
    const locked = await f.adapters.transaction(tx =>
      escrowService.lockMatchEscrow(tx, { matchId: "m-EARLYPUB", roomId: "EARLYPUB", room: { entry_gc: 0, vault_gc: 0 }, seats: earlySeats, now: NOW + 10 }),
    );
    assert.equal(locked.ok, true);

    const earlyOutcome = await f.adapters.transaction(tx =>
      settleFundedMatchOutcome(tx, { matchId: "m-EARLYPUB", roomId: "EARLYPUB", state: earlyGame, now: NOW + 100 }),
    );
    assert.equal(earlyOutcome.status, "voided-early-forfeit");
    assert.equal(earlyOutcome.completedRounds, 9);
    assert.equal(earlyOutcome.requiredRounds, 10);

    const [earlyIntent] = await f.sql.query<{ status: string }>("SELECT status FROM wager_settlement_intents WHERE match_id='m-EARLYPUB'");
    assert.equal(earlyIntent?.status, "voided-early-forfeit");
    const refunds = await f.sql.query<{ status: string }>("SELECT status FROM wager_refund_intents WHERE room_id='EARLYPUB'");
    assert.equal(refunds.length, 2);
    assert.ok(refunds.every(r => r.status === "queued"));
    assert.equal((await escrowService.readEscrowPot(f.sql, "m-EARLYPUB"))?.status, "voided");
    assert.equal((await escrowService.readClearingBalance(f.sql, "alice")).lockedEscrowChips, "0");

    const earlyReceipt = await matchClearingReceipt(f.sql, "m-EARLYPUB", "EARLYPUB", "alice", earlyGame);
    assert.equal(earlyReceipt?.clearingMode, "public_clearing");
    assert.equal(earlyReceipt?.clearingFeePercent, 5);
    assert.equal(earlyReceipt?.totalEscrowedPotUsd, "$20.00");
    assert.equal(earlyReceipt?.clearingFeeUsd, "$1.00");
    assert.equal(earlyReceipt?.netDistributableUsd, "$19.00");
    assert.equal(earlyReceipt?.outcomeStatus, "voided-early-forfeit");
    assert.equal(earlyReceipt?.completedRounds, 9);
    assert.equal(earlyReceipt?.requiredRounds, 10);
    assert.equal(earlyReceipt?.refundQueuedCount, 2);
    assert.deepEqual(earlyReceipt?.entitlements, []);

    // Case 2: friend_clearing ends at 11 full rounds (< 12) -> voided-early-forfeit + refund intents queued + 0 tracker rows.
    await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('EARLYFRD','alice','open',$1,3)", [new Date(NOW + 300_000).toISOString()]);
    await f.adapters.transaction(tx => configureRoomWager(tx, f.adapters, "EARLYFRD", parseUsd("10"), NOW, "friend_clearing"));
    for (let i = 0; i < 3; i++) await f.commit(await f.quote(i, "EARLYFRD"), i, signature(31 + i));
    const friendGame = reduce(emptyLobby({ hostId: "alice", roomCode: "EARLYFRD", now: NOW }), { type: "start", players: startPlayers(3), mode: "normal", hostId: "alice", roomCode: "EARLYFRD" }, { actorId: "alice", now: NOW }).state;
    friendGame.turnsPlayed = 35; // 11 full rounds (< 12 required)
    friendGame.phase = "game_over";
    friendGame.winnerId = "alice";
    await f.sql.query("INSERT INTO matches(id,room_id) VALUES ('m-EARLYFRD','EARLYFRD')");

    const earlyFriendOutcome = await f.adapters.transaction(tx =>
      settleFundedMatchOutcome(tx, { matchId: "m-EARLYFRD", roomId: "EARLYFRD", state: friendGame, now: NOW + 100 }),
    );
    assert.equal(earlyFriendOutcome.status, "voided-early-forfeit");
    assert.equal(earlyFriendOutcome.completedRounds, 11);
    assert.equal(earlyFriendOutcome.requiredRounds, 12);
    assert.equal((await f.sql.query("SELECT * FROM wager_refund_intents WHERE room_id='EARLYFRD'")).length, 3);
    assert.equal((await f.sql.query("SELECT * FROM friend_clearing_tracker WHERE match_id='m-EARLYFRD'")).length, 0);

    // Case 3: friend_clearing reaches 12 full rounds (>= 12) -> awaiting-verifier, zero refund intents, and tracker row inserted for winnerId.
    await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('GOODFRD','alice','open',$1,3)", [new Date(NOW + 300_000).toISOString()]);
    await f.adapters.transaction(tx => configureRoomWager(tx, f.adapters, "GOODFRD", parseUsd("10"), NOW, "friend_clearing"));
    for (let i = 0; i < 3; i++) await f.commit(await f.quote(i, "GOODFRD"), i, signature(41 + i));
    const goodFriendGame = structuredClone(friendGame);
    goodFriendGame.turnsPlayed = 36; // 12 full rounds
    await f.sql.query("INSERT INTO matches(id,room_id) VALUES ('m-GOODFRD','GOODFRD')");

    const goodOutcome = await f.adapters.transaction(tx =>
      settleFundedMatchOutcome(tx, { matchId: "m-GOODFRD", roomId: "GOODFRD", state: goodFriendGame, now: NOW + 100 }),
    );
    assert.equal(goodOutcome.status, "awaiting-verifier");
    const [goodIntent] = await f.sql.query<{ status: string }>("SELECT status FROM wager_settlement_intents WHERE match_id='m-GOODFRD'");
    assert.equal(goodIntent?.status, "awaiting-verifier");
    assert.equal((await f.sql.query("SELECT * FROM wager_refund_intents WHERE room_id='GOODFRD'")).length, 0);
    const [tracked] = await f.sql.query<{ user_id: string; room_id: string }>("SELECT user_id,room_id FROM friend_clearing_tracker WHERE match_id='m-GOODFRD'");
    assert.equal(tracked?.user_id, "alice");
    assert.equal(tracked?.room_id, "GOODFRD");

    const dailyStatus = await readFriendClearingDailyStatus(f.sql, "alice", NOW + 100);
    assert.deepEqual(dailyStatus, { used: 1, remaining: 4, cap: 5, windowMs: FRIEND_CLEARING_WINDOW_MS });

    const wagerView = await roomWagerView(f.sql, "GOODFRD", "alice");
    assert.equal(wagerView?.clearingMode, "friend_clearing");
    assert.equal(wagerView?.clearingFeeBps, 900);
    assert.equal(wagerView?.fundedSeats, 3);
    assert.equal(wagerView?.lockedEscrowPotUsd, "$30.00");
    assert.equal(wagerView?.escrowStatus, "funding");

    const pendingReceipt = await matchClearingReceipt(f.sql, "m-GOODFRD", "GOODFRD", "alice", goodFriendGame);
    assert.equal(pendingReceipt?.clearingMode, "friend_clearing");
    assert.equal(pendingReceipt?.clearingFeePercent, 9);
    assert.equal(pendingReceipt?.totalEscrowedPotUsd, "$30.00");
    assert.equal(pendingReceipt?.clearingFeeUsd, "$2.70");
    assert.equal(pendingReceipt?.netDistributableUsd, "$27.30");
    assert.equal(pendingReceipt?.outcomeStatus, "awaiting-verifier");
  } finally { await f.db.close(); }
});

test("zero RPC or external calls ever execute inside adapters.transaction during clearing quotes, deposits, and refunds", async () => {
  const f = await setup();
  try {
    let inTx = 0;
    const assertOutside = (op: string) => {
      assert.equal(inTx, 0, `${op} executed inside transaction`);
    };
    const strictAdapters: WagerAdapters = {
      ...f.adapters,
      transaction: async (work) => {
        inTx += 1;
        try {
          return await f.adapters.transaction(work);
        } finally {
          inTx -= 1;
        }
      },
      readPrice: async (token, now) => {
        assertOutside("readPrice");
        return f.adapters.readPrice(token, now);
      },
      verifyDeposit: async (q, sig) => {
        assertOutside("verifyDeposit");
        return f.adapters.verifyDeposit(q, sig);
      },
      submitRefund: async (op) => {
        assertOutside("submitRefund");
        return f.adapters.submitRefund(op);
      },
      confirmRefund: async (op) => {
        assertOutside("confirmRefund");
        return f.adapters.confirmRefund(op);
      },
      rpc: (async (method: string, params: unknown[]) => {
        assertOutside(`rpc:${method}`);
        return f.adapters.rpc(method, params);
      }) as WagerRpc,
    };

    const q = await issueWagerQuote(f.sql, strictAdapters, { roomId: "ROOM", userId: "alice", mint: tokens[0]!.mint, tokenVersion: "v1" }, NOW);
    const accepted = await acceptWagerDeposit(f.sql, strictAdapters, { quoteId: q.id, userId: "alice", signature: signature(50), name: "alice", token: "hat" }, NOW + 1);
    assert.equal(accepted.accepted, true);
    await cancelWagerRoom(f.sql, "ROOM", NOW + 2);
    await processWagerRefunds(f.sql, strictAdapters, NOW + 3);
  } finally {
    await f.db.close();
  }
});
