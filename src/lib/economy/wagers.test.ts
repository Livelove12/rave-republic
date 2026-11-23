import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { emptyLobby, reduce } from "../game/engine.ts";
import { SPL_TOKEN_PROGRAM, TOKEN_2022_PROGRAM, isSupportedTokenProgram, verifyFinalizedSplMovement, verifyWagerMint, type WagerRpc } from "../solana/helius-wagers.server.ts";
import { readWagerPrice, validateWagerPrice } from "../solana/wager-prices.server.ts";
import { exactTokenAtoms, parseUsd, displayUsd } from "./wager-values.ts";
import { acceptWagerDeposit, assertWagerRoomFunded, cancelWagerRoom, configureRoomWager, issueWagerQuote, processWagerRefunds, supportedWagerTokens, wagerStartingPlayers,
  type ApprovedWagerToken, type VerifiedWagerDeposit, type WagerAdapters, type WagerQuote } from "./wagers.server.ts";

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
  await db.exec(migration); await db.exec(migration); await db.exec(ordering); await db.exec(ordering);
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
