import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { emptyLobby, reduce } from "../game/engine.ts";
import type { GameState } from "../game/types.ts";
import { SPL_TOKEN_PROGRAM, type WagerRpc } from "../solana/helius-wagers.server.ts";
import { basketFeeCustody, verifyBasketWithdrawalMovement } from "../solana/helius-baskets.server.ts";
import { acceptWagerDeposit, configureRoomWager, issueWagerQuote, matchClearingReceipt, settleFundedMatchOutcome, type WagerAdapters, type WagerQuote } from "./wagers.server.ts";
import { initializeGameCurrency, readGameWallet, recordGameCurrency } from "./game-currency.server.ts";
import { planBasketSettlement, type BasketPlan } from "./basket-settlement.ts";
import { basketHash, queueBasketSettlement, reserveBasketWithdrawal, runBasketAutomation, verifyAndCreditBasket, withdrawalOperationHash,
  type BasketAdapters } from "./basket-settlement.server.ts";
import { readBasketAccount, readBasketMarketValues, reconcileBasketGame, reserveBasketMarketRefresh } from "./basket-account.server.ts";
import { addUsd, exactUsd, parseBasketAmount } from "./basket-values.ts";
import { runEconomyAutomation } from "./automation.server.ts";

const NOW = 1_800_000_000_000;
const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const address = (n: number) => "1".repeat(31) + alphabet[n];
const signature = (n: number) => "1".repeat(63) + alphabet[n];
const users = ["alice", "bob", "carol"], pawns = ["hat", "car", "dog"] as const;
const tokens = ["RR", "PP", "USDT"].map((symbol, i) => ({ network: "mainnet-beta" as const, mint: address(i + 1), version: "v1", symbol, decimals: 6, token_program: SPL_TOKEN_PROGRAM }));
const quantities = ["50000000", "200000000", "10000000"];

test("withdrawal evidence must prove fee retention, not just a gross/net difference", async () => {
  const program = address(28), mint = tokens[0]!.mint, feeCustody = basketFeeCustody(program, mint);
  const balance = (accountIndex: number, owner: string, amount: string) => ({ accountIndex, mint, owner, uiTokenAmount: { amount, decimals: 6 } });
  const original = { slot: 201, transaction: { signatures: [signature(30)], message: { accountKeys: [program, address(20), address(50), feeCustody.account].map(pubkey => ({ pubkey })) } },
    meta: { err: null, preTokenBalances: [balance(1, address(27), "10000"), balance(3, feeCustody.owner, "100")],
      postTokenBalances: [balance(1, address(27), "0"), balance(2, address(10), "9970"), balance(3, feeCustody.owner, "130")] } };
  let tx = structuredClone(original);
  const rpc = (async (method: string) => {
    if (method === "getGenesisHash") return "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    if (method === "getTransaction") return tx;
    if (method === "getAccountInfo") return { value: { owner: SPL_TOKEN_PROGRAM, data: { parsed: { type: "mint", info: { decimals: 6, isInitialized: true } } } } };
    throw new Error(`Unexpected RPC ${method}`);
  }) as WagerRpc;
  const request = { network: "mainnet-beta" as const, signature: signature(30), slot: 201, program, mint, decimals: 6,
    amount: "10000", feeAtoms: "30", destination: address(10), vaults: [{ account: address(20), owner: address(27), atoms: "10000" }] };
  await verifyBasketWithdrawalMovement(rpc, request);
  for (const tamper of [
    () => { tx.meta.postTokenBalances[2]!.owner = address(40); },
    () => { tx.meta.postTokenBalances[2]!.uiTokenAmount.amount = "129"; },
    () => { tx.meta.postTokenBalances[2]!.mint = address(40); },
    () => { tx.transaction.message.accountKeys[3]!.pubkey = address(40); },
    () => { tx.meta.postTokenBalances.pop(); },
    () => { tx.meta.postTokenBalances.push(tx.meta.postTokenBalances[2]!); },
  ]) {
    tx = structuredClone(original); tamper();
    await assert.rejects(verifyBasketWithdrawalMovement(rpc, request), /fee|source|Ambiguous/);
  }
});

function sqlFor(db: { query: PGlite["query"] }): Sql {
  const sql = (async (strings: TemplateStringsArray, ...params: unknown[]) => {
    let text = strings[0];
    for (let i = 0; i < params.length; i++) text += `$${i + 1}${strings[i + 1]}`;
    return (await db.query(text, params)).rows;
  }) as Sql;
  sql.query = async <T>(text: string, params: unknown[] = []) => (await db.query<T>(text, params)).rows;
  return sql;
}
function initialGame(): GameState {
  return reduce(emptyLobby({ hostId: "alice", roomCode: "ROOM", now: NOW }), {
    type: "start", hostId: "alice", roomCode: "ROOM", mode: "timed", timedMinutes: 1,
    players: users.map((id, i) => ({ id, name: id, token: pawns[i]!, isBot: false, wallet: address(i + 10) })),
  }, { actorId: "alice", now: NOW }).state;
}
function depositTransaction(q: WagerQuote, sig: string, index: number) {
  const balance = (accountIndex: number, owner: string, amount: string) => ({ accountIndex, mint: q.token.mint, owner, uiTokenAmount: { amount, decimals: 6 } });
  return { slot: 100, blockTime: NOW / 1000, transaction: { signatures: [sig], message: { accountKeys: [{ pubkey: q.wallet, signer: true }, { pubkey: address(15 + index) }, { pubkey: address(20 + index) }] } },
    meta: { err: null, preTokenBalances: [balance(1, q.wallet, (BigInt(q.tokenAtoms) * 2n).toString()), balance(2, address(27), "0")], postTokenBalances: [balance(1, q.wallet, q.tokenAtoms), balance(2, address(27), q.tokenAtoms)] } };
}

/** Every market, program authorization and RPC response below is synthetic.
 * Production paymentAdapters remains disabled and has no signer/decoder. */
async function setup(changeFinal?: (state: GameState) => void) {
  const db = new PGlite();
  await db.exec(`CREATE TABLE rooms(id text PRIMARY KEY,creator_id text,status text,entry_gc integer DEFAULT 0,vault_gc integer DEFAULT 0,expiry_at timestamptz,player_limit integer);
    CREATE TABLE matches(id text PRIMARY KEY,room_id text,state jsonb,status text);
    CREATE TABLE room_seats(room_id text,user_id text,is_bot boolean,seat integer,token text,name text,PRIMARY KEY(room_id,user_id));
    CREATE TABLE verified_wallets(user_id text PRIMARY KEY,pubkey text UNIQUE);`);
  for (const file of ["0007_match_integrity.sql", "0011_multi_token_wagers.sql", "0012_game_currency_ledger.sql", "0013_basket_settlement.sql", "0013_basket_settlement.sql", "0015_wager_token_display_order.sql", "0019_payout_withdrawal_fee.sql", "0027_clearing_modes_and_caps.sql", "0028_escrow_pots.sql", "0031_clearing_fee_pool_lots.sql", "0031_clearing_fee_pool_lots.sql"]) await db.exec(await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  const sql = sqlFor(db), tx = <T>(work: (s: Sql) => Promise<T>) => db.transaction(connection => work(sqlFor(connection)));
  await sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('ROOM','alice','open',$1,3)", [new Date(NOW + 300_000).toISOString()]);
  for (const [i, token] of tokens.entries()) {
    await sql.query("INSERT INTO wager_supported_tokens(network,mint,version,symbol,decimals,token_program,approved) VALUES ($1,$2,$3,$4,$5,$6,true)", [token.network, token.mint, token.version, token.symbol, token.decimals, token.token_program]);
    await sql.query("INSERT INTO verified_wallets VALUES ($1,$2)", [users[i], address(10 + i)]);
  }
  const transactions = new Map<string, any>(), quotes: WagerQuote[] = [];
  const balances = new Map(tokens.map((t, i) => [address(20 + i), BigInt(quantities[i]!)]));
  const rpc = (async (method: string, params: unknown[]) => {
    if (method === "getGenesisHash") return "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
    if (method === "getTransaction") return structuredClone(transactions.get(params[0] as string) ?? null);
    if (method === "getAccountInfo") {
      const token = tokens.find(t => t.mint === params[0]);
      if (token) return { value: { owner: SPL_TOKEN_PROGRAM, data: { parsed: { type: "mint", info: { decimals: 6, isInitialized: true } } } } };
      const i = [0, 1, 2].find(index => address(20 + index) === params[0]);
      return { context: { slot: 201 }, value: i === undefined ? null : { owner: SPL_TOKEN_PROGRAM, data: { parsed: { type: "account", info: {
        mint: tokens[i]!.mint, owner: address(27), state: "initialized", tokenAmount: { amount: balances.get(address(20 + i))!.toString(), decimals: 6 },
      } } } } };
    }
    throw new Error(`Unexpected RPC ${method}`);
  }) as WagerRpc;
  const wagering: WagerAdapters = {
    enabled: true, network: "mainnet-beta", escrowProgram: address(28), supportsMultiAssetEscrow: true, onchainIdempotency: true,
    now: () => NOW, rpc, transaction: work => tx(s => work(s)), submitRefund: async () => { throw new Error("Not used"); }, confirmRefund: async () => "pending",
    readPrice: async token => ({ source: "jupiter-v3", mint: token.mint, price: { numerator: "1", denominator: token.symbol === "RR" ? "5" : token.symbol === "PP" ? "20" : "1" }, sourceSlot: 100, publishedAt: NOW }),
    verifyDeposit: async (quote, sig) => ({ source: "helius-finalized-escrow", finalized: true, custody: "retained-in-escrow", operationId: quote.id, roomId: quote.roomId, userId: quote.userId,
      wallet: quote.wallet, network: quote.token.network, mint: quote.token.mint, decimals: 6, tokenAtoms: quote.tokenAtoms, escrowProgram: address(28), signature: sig, slot: 100, blockTime: NOW,
      sourceTokenAccount: address(15 + users.indexOf(quote.userId)), vaultTokenAccount: address(20 + users.indexOf(quote.userId)), vaultOwner: address(27) }),
  };
  await tx(s => configureRoomWager(s, wagering, "ROOM", "10000000", NOW));
  for (const [i, token] of tokens.entries()) {
    const quote = await issueWagerQuote(sql, wagering, { roomId: "ROOM", userId: users[i]!, mint: token.mint, tokenVersion: "v1" }, NOW);
    transactions.set(signature(i + 1), depositTransaction(quote, signature(i + 1), i)); quotes.push(quote);
    await acceptWagerDeposit(sql, wagering, { quoteId: quote.id, userId: users[i]!, signature: signature(i + 1), name: users[i]!, token: pawns[i]! }, NOW + 1);
  }
  const before = initialGame(), final = structuredClone(before);
  final.phase = "game_over"; final.winnerId = "alice"; final.lastUpdated = NOW + 60_000; final.turnDeadline = null;
  final.players[0]!.cash = 3000; changeFinal?.(final);
  await sql.query("INSERT INTO matches(id,room_id,state,status) VALUES ('match','ROOM',$1::jsonb,'live')", [JSON.stringify(before)]);
  await tx(s => initializeGameCurrency(s, "match", NOW + 1));
  await tx(async s => {
    const actionId = randomUUID();
    await recordGameCurrency(s, { matchId: "match", revision: 1, operationId: actionId, actorId: "alice", action: { type: "shot_clock" }, before, after: final, now: NOW + 60_000 });
    await s.query("UPDATE matches SET state=$1::jsonb,status='settled',action_revision=1 WHERE id='match'", [JSON.stringify(final)]);
    await s.query("UPDATE rooms SET status='settled' WHERE id='ROOM'");
    await s.query("INSERT INTO match_events VALUES ('match',1,$1,'alice','alice',now(),'{}',$2,$3,$4,$5)", [actionId, basketHash(before), basketHash(final), "0".repeat(64), "a".repeat(64)]);
    await s.query("INSERT INTO wager_settlement_intents VALUES ('match','ROOM','awaiting-verifier',$1)", [NOW + 60_000]);
    await queueBasketSettlement(s, "match", NOW + 60_000);
  });
  transactions.set(signature(40), { slot: 200, transaction: { signatures: [signature(40)], message: { accountKeys: [{ pubkey: address(28) }] } }, meta: { err: null, preTokenBalances: [], postTokenBalances: [] } });
  let sends = 0;
  const adapter: BasketAdapters = {
    enabled: true, network: "mainnet-beta", escrowProgram: address(28), onchainIdempotency: true, transaction: tx, rpc,
    verifySettlement: async request => ({ source: "solana-basket-escrow", finalized: true, disposition: "retained-in-escrow", exclusiveAllocations: true,
      matchId: request.plan.matchId, roomId: request.plan.roomId, planHash: request.planHash, stateHash: request.plan.stateHash, eventHash: request.eventHash, revision: request.plan.revision,
      network: "mainnet-beta", escrowProgram: address(28), signature: signature(40), slot: 200, lots: request.plan.pools.map(p => ({ depositId: p.lot.id, retainedAtoms: p.lot.tokenAtoms })) }),
    submitWithdrawal: async op => {
      sends++; const sig = signature(30 + sends);
      const accounts = [{ pubkey: address(28) }, ...op.items.map(i => ({ pubkey: i.vaultTokenAccount })), { pubkey: address(50) }];
      const balance = (index: number, owner: string, amount: string) => ({ accountIndex: index, mint: op.mint, owner, uiTokenAmount: { amount, decimals: op.decimals } });
      const pre = op.items.map((item, i) => balance(i + 1, item.vaultOwner, balances.get(item.vaultTokenAccount)!.toString()));
      const post = op.items.map((item, i) => {
        const remaining = balances.get(item.vaultTokenAccount)! - BigInt(item.atoms); balances.set(item.vaultTokenAccount, remaining);
        return balance(i + 1, item.vaultOwner, remaining.toString());
      });
      post.push(balance(accounts.length - 1, op.destination, (BigInt(op.amount) - BigInt(op.feeAtoms)).toString()));
      const feeCustody = basketFeeCustody(op.escrowProgram, op.mint);
      accounts.push({ pubkey: feeCustody.account });
      pre.push(balance(accounts.length - 1, feeCustody.owner, "0"));
      post.push(balance(accounts.length - 1, feeCustody.owner, op.feeAtoms));
      transactions.set(sig, { slot: 201, transaction: { signatures: [sig], message: { accountKeys: accounts } }, meta: { err: null, preTokenBalances: pre, postTokenBalances: post } });
      return { signature: sig };
    },
    confirmWithdrawal: async () => ({ status: "pending" }),
    readPrice: async token => ({ source: "jupiter-v3", mint: token.mint, price: { numerator: "2", denominator: "1" }, sourceSlot: 200, publishedAt: NOW + 60_000 }),
  };
  const plan = (await sql.query<{ payload: BasketPlan }>("SELECT payload FROM basket_settlement_plans"))[0]!.payload;
  const credit = () => verifyAndCreditBasket(sql, adapter, "match", NOW + 60_001);
  const request = (amount = "10000000", userId = "alice", mint = tokens[1]!.mint, requestId = randomUUID()) => tx(s => reserveBasketWithdrawal(s, userId, { requestId, network: "mainnet-beta", mint, amount, destination: address(10 + users.indexOf(userId)) }, NOW + 60_002));
  return { db, sql, tx, plan, adapter, credit, request, final, balances, transactions, quotes, sends: () => sends };
}

test("mixed RR/PP/USDT pool credits proportional final eligible holdings, never the original mint only", async () => {
  const f = await setup();
  try {
    assert.equal(f.plan.acceptedUsd.display, "$30.00");
    assert.equal(f.plan.totalEligibleUnits, "6000");
    assert.deepEqual(f.plan.feePolicy, { version: "payout-fee-v1", settlementBps: 500, withdrawalBps: 30, splitBps: { bank: 2000, buyback: 2000, team: 6000 } });
    const deposits = await f.sql.query("SELECT * FROM wager_deposits ORDER BY id");
    assert.equal((await readBasketAccount(f.sql, "alice")).assets.length, 0);
    const pendingReceipt = await matchClearingReceipt(f.sql, "match", "ROOM", "alice", f.final);
    assert.equal(pendingReceipt?.outcomeStatus, "awaiting-verifier");
    assert.equal(pendingReceipt?.clearingMode, "public_clearing");
    assert.equal(pendingReceipt?.clearingFeePercent, 5);
    assert.equal(pendingReceipt?.totalEscrowedPotUsd, "$30.00");
    assert.equal(pendingReceipt?.clearingFeeUsd, "$1.50");
    assert.equal(pendingReceipt?.netDistributableUsd, "$28.50");
    assert.equal(pendingReceipt?.userEntitlements.length, 3);
    assert.equal(await f.credit(), true);
    const creditedReceipt = await matchClearingReceipt(f.sql, "match", "ROOM", "alice", f.final);
    assert.equal(creditedReceipt?.outcomeStatus, "credited");
    assert.equal(creditedReceipt?.userEntitlements.length, 3);
    const account = await readBasketAccount(f.sql, "alice");
    assert.deepEqual(account.assets.map(a => a.availableAtoms), ["23750000", "95000000", "4750000"]);
    assert.equal(account.availableReferenceUsd.display, "$14.25");
    assert.equal((await readBasketAccount(f.sql, "bob")).availableReferenceUsd.display, "≈$7.13");
    assert.deepEqual(await f.sql.query("SELECT * FROM wager_deposits ORDER BY id"), deposits);
    assert.deepEqual((await reconcileBasketGame(f.sql, "match")).lots.map(l => l.feeAtoms).sort((a, b) => Number(BigInt(b) - BigInt(a))), ["10000000", "2500000", "500000"]);
    assert.ok((await reconcileBasketGame(f.sql, "match")).lots.every(l => BigInt(l.acceptedAtoms) === BigInt(l.allocatedAtoms) + BigInt(l.feeAtoms) + BigInt(l.remainingAtoms)));
    const gameWallet = await readGameWallet(f.sql, "match", "alice", f.final, 1);
    assert.equal(gameWallet!.entitlement.status, "verified");
    assert.equal(gameWallet!.entitlement.eligibleUsd!.display, "$14.25");
  } finally { await f.db.close(); }
});

test("normal last-player winner receives a basket of all actual assets without token swaps", async () => {
  const f = await setup(state => { state.mode = "normal"; state.players.slice(1).forEach(p => { p.bankrupt = true; p.cash = 0; }); });
  try {
    await f.credit();
    assert.deepEqual((await readBasketAccount(f.sql, "alice")).assets.map(a => a.availableAtoms), ["47500000", "190000000", "9500000"]);
    assert.equal((await readBasketAccount(f.sql, "bob")).assets.length, 0);
    assert.equal(f.sends(), 0);
  } finally { await f.db.close(); }
});

test("forfeiture uses original snapshot for audit, excludes its share, and retains indivisible dust explicitly", async () => {
  const f = await setup(state => {
    const player = state.players[2]!; player.bankrupt = true; player.forfeited = true; player.cash = 0;
    player.inactivity = { consecutiveAutoTurns: 3, forfeitedAt: NOW + 60_000, forfeitedHoldings: 1500,
      holdings: { capturedAt: NOW, cash: 1500, total: 1500, jailFreeCards: 0, deeds: [] } };
  });
  try {
    assert.equal(f.plan.holdings[2]!.eligibleUnits, "0");
    assert.equal(f.plan.holdings[2]!.forfeitedUnits, "1500");
    assert.deepEqual(f.plan.pools.map(p => p.remainingAtoms), ["1", "1", "1"]);
    await f.credit();
    assert.equal((await readBasketAccount(f.sql, "carol")).availableReferenceUsd.display, "$0.00");
    const lots = (await reconcileBasketGame(f.sql, "match")).lots;
    assert.deepEqual(lots.map(l => l.remainingAtoms), ["1", "1", "1"]);
    assert.deepEqual(lots.map(l => l.feeAtoms).sort((a, b) => Number(BigInt(b) - BigInt(a))), ["10000000", "2500000", "500000"]);
  } finally { await f.db.close(); }
});

test("changed price marks do not reprice acceptance or change entitled tokens; missing/stale quotes are unknown", async () => {
  const f = await setup();
  try {
    await f.credit();
    const old = await readBasketAccount(f.sql, "alice");
    const marks = await readBasketMarketValues(f.sql, f.adapter, "alice", NOW + 60_000);
    assert.deepEqual(marks.map(m => m.currentUsd!.display), ["$47.50", "$190.00", "$9.50"]);
    assert.equal(old.availableReferenceUsd.display, "$14.25");
    f.adapter.readPrice = async () => { throw new Error("No live price"); };
    assert.ok((await readBasketMarketValues(f.sql, f.adapter, "alice", NOW + 60_000)).every(m => m.currentUsd === null));
    assert.deepEqual(await readBasketAccount(f.sql, "alice"), old);
    await f.tx(s => reserveBasketMarketRefresh(s, "alice", NOW + 60_000));
    await assert.rejects(f.tx(s => reserveBasketMarketRefresh(s, "alice", NOW + 60_001)), /15 seconds/);
    await f.tx(s => reserveBasketMarketRefresh(s, "alice", NOW + 75_000));
  } finally { await f.db.close(); }
});

test("duplicate and concurrent verified settlement cannot double-credit or consume the same pool twice", async () => {
  const f = await setup();
  try {
    assert.deepEqual((await Promise.all([f.credit(), f.credit()])).sort(), [false, true]);
    assert.equal((await f.sql.query("SELECT * FROM basket_entitlements")).length, 9);
    assert.equal((await f.sql.query("SELECT * FROM basket_settlement_receipts")).length, 1);
    f.adapter.verifySettlement = async () => { throw new Error("Historical replay must not require new market/chain evidence"); };
    assert.equal(await f.credit(), false);
    assert.equal((await readBasketAccount(f.sql, "alice")).availableReferenceUsd.display, "$14.25");
  } finally { await f.db.close(); }
});

test("wrong outcome, asset, custody, exclusivity, finality, event, network and retained quantities fail closed", async () => {
  const f = await setup();
  try {
    const valid = f.adapter.verifySettlement;
    for (const change of [{ finalized: false }, { disposition: "already-paid" }, { exclusiveAllocations: false }, { planHash: "changed" }, { stateHash: "changed" }, { eventHash: "changed" }, { matchId: "other" }, { network: "devnet" }, { escrowProgram: address(29) }, { revision: 0 }, { slot: 0 }, { lots: [] }]) {
      f.adapter.verifySettlement = async request => ({ ...await valid(request), ...change }) as any;
      await assert.rejects(f.credit(), /proof mismatch/);
    }
    f.adapter.verifySettlement = valid;
    const authorization = f.transactions.get(signature(40));
    f.transactions.set(signature(40), { ...authorization, meta: { ...authorization.meta, err: { InstructionError: [0, "failed"] } } });
    await assert.rejects(f.credit(), /Successful finalized/);
    f.transactions.set(signature(40), authorization);
    f.balances.set(address(20), 1n);
    await assert.rejects(f.credit(), /backing/);
    assert.equal((await readBasketAccount(f.sql, "alice")).assets.length, 0);
    f.adapter.enabled = false;
    await assert.rejects(f.credit(), /disabled/);
  } finally { await f.db.close(); }
});

test("refund reservations, cancelled rooms and changed authoritative state cannot also settle", async () => {
  const f = await setup();
  try {
    await f.sql.query("INSERT INTO wager_refund_intents(deposit_id,room_id,created_at) SELECT id,room_id,$1 FROM wager_deposits LIMIT 1", [NOW]);
    await assert.rejects(f.credit(), /Refunded or refund-reserved/);
    await f.sql.query("UPDATE rooms SET status='cancelled'");
    await assert.rejects(f.credit(), /Cancelled/);
    assert.equal((await f.sql.query("SELECT * FROM basket_entitlements")).length, 0);
  } finally { await f.db.close(); }
});

test("secure asset withdrawal reserves once, rejects overspend, stolen wallets and changed idempotency payloads", async () => {
  const f = await setup();
  try {
    await f.credit();
    const id = randomUUID();
    const a = await f.request("10000000", "alice", tokens[1]!.mint, id);
    assert.deepEqual(await f.request("10000000", "alice", tokens[1]!.mint, id), a);
    await assert.rejects(f.request("10000001", "alice", tokens[1]!.mint, id), /conflict/);
    await assert.rejects(f.request("95000001"), /Insufficient/);
    await assert.rejects(f.tx(s => reserveBasketWithdrawal(s, "alice", { requestId: randomUUID(), network: "mainnet-beta", mint: tokens[1]!.mint, amount: "1", destination: address(11) }, NOW)), /Verified linked/);
    const pp = (await readBasketAccount(f.sql, "alice")).assets[1]!;
    assert.equal(pp.availableAtoms, "85000000"); assert.equal(pp.reservedAtoms, "10000000");
    assert.equal((await f.sql.query("SELECT * FROM basket_withdrawals")).length, 1);
  } finally { await f.db.close(); }
});

test("concurrent withdrawal requests cannot reserve the same entitlement twice", async () => {
  const f = await setup();
  try {
    await f.credit();
    const results = await Promise.allSettled([f.request("60000000"), f.request("60000000")]);
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.equal((await readBasketAccount(f.sql, "alice")).assets[1]!.reservedAtoms, "60000000");
  } finally { await f.db.close(); }
});

test("withdrawal worker delivers the net asset after the 0.3% payout fee and conserves each lot", async () => {
  const f = await setup();
  try {
    await f.credit(); await f.request("10000000");
    f.adapter.confirmWithdrawal = async op => ({ status: "confirmed", source: "solana-basket-escrow", finalized: true, operationId: op.operationId, operationHash: withdrawalOperationHash(op), signature: op.signature!, slot: 201 });
    const workers = await Promise.all([runBasketAutomation(f.sql, f.adapter, NOW + 60_003), runBasketAutomation(f.sql, f.adapter, NOW + 60_003)]);
    assert.equal(workers.reduce((sum, worker) => sum + worker.confirmed, 0), 1);
    const account = await readBasketAccount(f.sql, "alice"), pp = account.assets[1]!;
    assert.equal(pp.withdrawnAtoms, "10000000"); assert.equal(pp.availableAtoms, "85000000"); assert.equal(pp.reservedAtoms, "0");
    assert.equal(account.platformWithdrawalFeeBps, 30);
    assert.equal(account.withdrawals[0]!.amount, "10000000");
    assert.equal(account.withdrawals[0]!.feeAtoms, "30000");
    assert.equal(account.withdrawals[0]!.netAtoms, "9970000");
    assert.equal((await runBasketAutomation(f.sql, f.adapter, NOW + 60_004)).confirmed, 0);
    assert.equal(f.sends(), 1);
    const audit = await reconcileBasketGame(f.sql, "match");
    assert.equal(audit.lots.find(l => l.mint === tokens[1]!.mint)!.expectedRetainedAtoms, "190000000");
    const gameWallet = await readGameWallet(f.sql, "match", "alice", f.final, 1);
    assert.equal(gameWallet!.poolUsd, "$29.50");
    assert.equal(gameWallet!.entitlement.eligibleUsd!.display, "$13.75");
  } finally { await f.db.close(); }
});

test("payout fee is fixed on the request, rounds down, and cannot be edited later", async () => {
  const f = await setup();
  try {
    await f.credit();
    await f.request("10000000");
    await f.request("33333");
    const rows = await f.sql.query<{ fee_bps: number; fee_atoms: string }>("SELECT fee_bps,fee_atoms::text FROM basket_withdrawals ORDER BY amount DESC");
    assert.deepEqual(rows.map(r => [r.fee_bps, r.fee_atoms]), [[30, "30000"], [30, "99"]]);
    await assert.rejects(f.sql.query("UPDATE basket_withdrawals SET fee_atoms=0"), /immutable/);
    await assert.rejects(f.sql.query("UPDATE basket_withdrawals SET fee_bps=0"), /immutable/);
  } finally { await f.db.close(); }
});

test("lost broadcast response stays reserved and reconciles by stable operation ID, never blindly resending", async () => {
  const f = await setup();
  try {
    await f.credit(); await f.request();
    const submit = f.adapter.submitWithdrawal; let recovered: { signature: string } | null = null;
    f.adapter.submitWithdrawal = async op => { recovered = await submit(op); throw new Error("Response lost after broadcast"); };
    await runBasketAutomation(f.sql, f.adapter, NOW + 60_003);
    await runBasketAutomation(f.sql, f.adapter, NOW + 60_004);
    assert.equal(f.sends(), 1);
    assert.equal((await readBasketAccount(f.sql, "alice")).assets[1]!.reservedAtoms, "10000000");
    f.adapter.confirmWithdrawal = async op => ({ status: "confirmed", source: "solana-basket-escrow", finalized: true, operationId: op.operationId, operationHash: withdrawalOperationHash(op), signature: recovered!.signature, slot: 201 });
    assert.equal((await runBasketAutomation(f.sql, f.adapter, NOW + 60_005)).confirmed, 1);
    assert.equal(f.sends(), 1);
  } finally { await f.db.close(); }
});

test("wrong withdrawal authorization or net movement remains reserved; verified retries never resubmit", async () => {
  const f = await setup();
  try {
    await f.credit(); await f.request();
    f.adapter.confirmWithdrawal = async op => ({ status: "confirmed", source: "solana-basket-escrow", finalized: true, operationId: op.operationId, operationHash: "forged", signature: op.signature!, slot: 201 });
    await runBasketAutomation(f.sql, f.adapter, NOW + 60_003);
    assert.equal((await readBasketAccount(f.sql, "alice")).assets[1]!.reservedAtoms, "10000000");
    f.adapter.confirmWithdrawal = async op => ({ status: "confirmed", source: "solana-basket-escrow", finalized: true, operationId: op.operationId, operationHash: withdrawalOperationHash(op), signature: op.signature!, slot: 201 });
    const sig = (await readBasketAccount(f.sql, "alice")).withdrawals[0]!.signature!;
    const valid = structuredClone(f.transactions.get(sig));
    for (const mutate of [
      (tx: any) => { tx.meta.err = { InstructionError: [0, "failed"] }; },
      (tx: any) => { tx.meta.postTokenBalances.at(-1).uiTokenAmount.amount = "9999999"; },
      (tx: any) => { tx.meta.postTokenBalances.at(-1).owner = address(11); },
      (tx: any) => { tx.meta.postTokenBalances.at(-1).mint = tokens[0]!.mint; },
      (tx: any) => { tx.meta.postTokenBalances[0].uiTokenAmount.amount = "199999999"; },
    ]) {
      const bad = structuredClone(valid); mutate(bad); f.transactions.set(sig, bad);
      await runBasketAutomation(f.sql, f.adapter, NOW + 60_004);
      assert.equal((await readBasketAccount(f.sql, "alice")).assets[1]!.reservedAtoms, "10000000");
    }
    f.transactions.set(sig, valid);
    assert.equal((await runBasketAutomation(f.sql, f.adapter, NOW + 60_005)).confirmed, 1);
    assert.equal(f.sends(), 1);
  } finally { await f.db.close(); }
});

test("only proven terminal non-executable failure restores the original reserved claims", async () => {
  const f = await setup();
  try {
    await f.credit(); await f.request();
    f.adapter.submitWithdrawal = async () => { throw new Error("Submission could not be established"); };
    await runBasketAutomation(f.sql, f.adapter, NOW + 60_003);
    assert.equal((await readBasketAccount(f.sql, "alice")).assets[1]!.reservedAtoms, "10000000");
    // No successful chain transaction occurred. A reviewed decoder subsequently
    // proves this operation definitively failed and cannot execute later.
    f.adapter.confirmWithdrawal = async op => ({ status: "failed", terminal: true, operationId: op.operationId });
    await runBasketAutomation(f.sql, f.adapter, NOW + 60_004);
    assert.equal((await readBasketAccount(f.sql, "alice")).assets[1]!.availableAtoms, "95000000");
    assert.equal(f.sends(), 0);
    await assert.rejects(f.sql.query("UPDATE basket_withdrawals SET status='queued'"), /terminal/);
  } finally { await f.db.close(); }
});

test("settlement receipts, entitlements and allocation items are immutable; failed credit rolls back atomically", async () => {
  const f = await setup();
  try {
    await f.db.exec("CREATE FUNCTION fail_basket_claim() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Simulated credit failure'; END; $$; CREATE TRIGGER fail_claim BEFORE INSERT ON basket_entitlements FOR EACH ROW EXECUTE FUNCTION fail_basket_claim();");
    await assert.rejects(f.credit(), /credit failure/);
    assert.equal((await f.sql.query("SELECT * FROM basket_settlement_receipts")).length, 0);
    assert.equal((await f.sql.query("SELECT * FROM basket_pool_lots")).length, 0);
    await f.db.exec("DROP TRIGGER fail_claim ON basket_entitlements");
    await f.credit();
    await f.db.exec("CREATE TRIGGER fail_item BEFORE INSERT ON basket_withdrawal_items FOR EACH ROW EXECUTE FUNCTION fail_basket_claim();");
    await assert.rejects(f.request(), /credit failure/);
    assert.equal((await f.sql.query("SELECT * FROM basket_withdrawals")).length, 0);
    await f.db.exec("DROP TRIGGER fail_item ON basket_withdrawal_items");
    await f.request();
    for (const table of ["basket_settlement_plans", "basket_settlement_receipts", "basket_pool_lots", "basket_entitlements", "basket_withdrawal_items"]) await assert.rejects(f.sql.query(`DELETE FROM ${table}`), /append-only/);
    await assert.rejects(f.sql.query("UPDATE basket_withdrawals SET amount=1"), /immutable/);
  } finally { await f.db.close(); }
});

test("basket-only integration uses the existing worker without requiring a fake single-mint economy asset", async () => {
  const f = await setup();
  try {
    const result = await runEconomyAutomation(f.sql, { enabled: true, asset: null, baskets: f.adapter,
      verifySettlement: async () => { throw new Error("Wrong single-mint path"); }, submitWithdrawal: async () => { throw new Error("Wrong single-mint path"); }, confirmWithdrawal: async () => "pending" }, NOW + 60_001);
    assert.equal(result.confirmed, 1);
    assert.equal(result.epochs, 0);
  } finally { await f.db.close(); }
});

test("invalid winners, live games, empty eligible holdings and altered deposit rates never produce a payout", async () => {
  const f = await setup();
  try {
    const input = { matchId: "match", roomId: "ROOM", revision: 1, stateHash: basketHash(f.final), state: f.final, lots: f.plan.pools.map(p => p.lot) };
    const live = structuredClone(f.final); live.phase = "awaiting_roll";
    assert.throws(() => planBasketSettlement({ ...input, state: live }), /Completed/);
    const wrong = structuredClone(f.final); wrong.winnerId = "bob";
    assert.throws(() => planBasketSettlement({ ...input, state: wrong }), /Winner/);
    const zero = structuredClone(f.final); zero.players.forEach(p => { p.cash = 0; });
    assert.throws(() => planBasketSettlement({ ...input, state: zero }), /No eligible/);
    const altered = structuredClone(input.lots); altered[0]!.tokenAtoms = "1";
    assert.throws(() => planBasketSettlement({ ...input, lots: altered }), /equal/);
    assert.equal(parseBasketAmount("1.000001", 6), "1000001");
    for (const amount of ["0", "-1", "1e3", "0.0000001"]) assert.throws(() => parseBasketAmount(amount, 6));
    assert.equal(addUsd(exactUsd(1n, 3n), exactUsd(2n, 3n)).numeratorMicros, "1");
    const deeds = structuredClone(f.final); deeds.lots[1]!.ownerId = "bob"; deeds.lots[1]!.houses = 1;
    const deedPlan = planBasketSettlement({ ...input, state: deeds });
    assert.equal(deedPlan.holdings[1]!.eligibleUnits, "1610");
    const sameMint = structuredClone(input.lots);
    sameMint[2]!.mint = sameMint[0]!.mint; sameMint[2]!.price.mint = sameMint[0]!.mint;
    const sharedMintPlan = planBasketSettlement({ ...input, lots: sameMint });
    assert.equal(sharedMintPlan.pools.filter(p => p.lot.mint === sameMint[0]!.mint).length, 2);
    assert.equal(sharedMintPlan.acceptedUsd.display, "$30.00");
  } finally { await f.db.close(); }
});

test("interrupted verifier and lost post-commit settlement response recover without partial or duplicate credits", async () => {
  const f = await setup();
  try {
    const verify = f.adapter.verifySettlement;
    f.adapter.verifySettlement = async () => { throw new Error("Verifier connection interrupted"); };
    await assert.rejects(f.credit(), /interrupted/);
    assert.equal((await f.sql.query("SELECT * FROM basket_entitlements")).length, 0);
    assert.equal((await f.sql.query("SELECT * FROM basket_settlement_receipts")).length, 0);
    f.adapter.verifySettlement = verify;
    // Credit commits, but its caller never receives the result.
    await assert.rejects((async () => { await f.credit(); throw new Error("Lost response after commit"); })(), /Lost response/);
    const committed = await f.sql.query("SELECT * FROM basket_entitlements ORDER BY deposit_id, user_id");
    await Promise.all([f.credit(), f.credit(), f.credit(), f.credit(), f.credit()]);
    assert.deepEqual(await f.sql.query("SELECT * FROM basket_entitlements ORDER BY deposit_id, user_id"), committed);
    assert.equal((await f.sql.query("SELECT * FROM basket_settlement_receipts")).length, 1);
    assert.ok((await reconcileBasketGame(f.sql, "match")).lots.every(l => BigInt(l.acceptedAtoms) === BigInt(l.allocatedAtoms) + BigInt(l.feeAtoms) + BigInt(l.remainingAtoms)));
  } finally { await f.db.close(); }
});

test("five simultaneous withdrawal requests cannot overspend the same entitlement", async () => {
  const f = await setup();
  try {
    await f.credit();
    // Alice owns exactly 95m PP atoms. Five requests each demand 60m.
    const results = await Promise.allSettled(Array.from({ length: 5 }, () => f.request("60000000")));
    assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
    assert.equal(results.filter(r => r.status === "rejected").length, 4);
    assert.equal((await f.sql.query("SELECT * FROM basket_withdrawals")).length, 1);
    const account = await readBasketAccount(f.sql, "alice");
    assert.equal(account.assets.find(a => a.mint === tokens[1]!.mint)!.availableAtoms, "35000000");
  } finally { await f.db.close(); }
});

test("basket settlement accepts bankruptcy-limit endings and voluntary forfeits while rejecting tampered forfeit records", async () => {
  const f = await setup();
  try {
    const started = reduce(
      emptyLobby({ hostId: "alice", roomCode: "END2", now: NOW }),
      {
        type: "start",
        players: users.map((id, i) => ({ id, name: id, token: pawns[i]!, isBot: false, wallet: address(i + 10) })),
        mode: "normal",
        seed: 9,
        houseRules: { bankruptcyLimit: 1 },
        hostId: "alice",
        roomCode: "END2",
      },
      { actorId: "alice", now: NOW },
    );
    assert.equal(started.ok, true, started.error);
    const live = structuredClone(started.state);
    live.players[0]!.cash = 2100;
    live.players[1]!.cash = 1300;
    live.players[2]!.cash = 900;
    live.lots[1] = { ownerId: "carol", houses: 0, mortgaged: false }; // mortgage value 30 -> total 930
    const finished = reduce(live, { type: "forfeit" }, { actorId: "carol", now: NOW + 1000 });
    assert.equal(finished.ok, true, finished.error);
    assert.equal(finished.state.phase, "game_over");
    assert.equal(finished.state.winnerId, "alice");

    const lots = f.plan.pools.map((p) => p.lot);
    const plan = planBasketSettlement({
      matchId: "match-end",
      roomId: "END2",
      revision: finished.state.revision ?? 1,
      stateHash: basketHash(finished.state),
      state: finished.state,
      lots,
    });
    const carol = plan.holdings.find((h) => h.userId === "carol")!;
    assert.equal(carol.reason, "forfeited");
    assert.equal(carol.eligibleUnits, "0");
    assert.equal(carol.forfeitedUnits, "930");
    assert.ok(BigInt(plan.holdings.find((h) => h.userId === "alice")!.eligibleUnits) > 0n);

    const tampered = structuredClone(finished.state);
    tampered.players[2]!.voluntaryForfeit!.share += 1;
    assert.throws(
      () =>
        planBasketSettlement({
          matchId: "match-end",
          roomId: "END2",
          revision: tampered.revision ?? 1,
          stateHash: basketHash(tampered),
          state: tampered,
          lots,
        }),
      /inconsistent/,
    );
  } finally {
    await f.db.close();
  }
});

test("runBasketAutomation ignores voided-early-forfeit intents and mints zero basket plans or entitlements", async () => {
  const f = await setup();
  try {
    // Credit the valid settled match first so we can isolate any new rows for match-early.
    assert.equal(await f.credit(), true);
    const baselinePlans = await f.sql.query("SELECT * FROM basket_settlement_plans");
    const baselineEntitlements = await f.sql.query("SELECT * FROM basket_entitlements");

    await f.sql.query("INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit) VALUES ('EARLY','alice','open',$1,3)", [new Date(NOW + 300_000).toISOString()]);
    await f.sql.query("INSERT INTO room_wager_terms(room_id,network,escrow_program,entry_usd_micros,version,clearing_mode,clearing_fee_bps,created_at) VALUES ('EARLY','mainnet-beta',$1,'10000000','usd-exact-v1','public_clearing',500,$2)", [address(28), NOW]);
    for (let i = 0; i < 3; i++) {
      const qid = randomUUID();
      await f.sql.query("INSERT INTO wager_entry_quotes VALUES ($1,'EARLY',$2,$3,$4,'v1','{}',$5,$6)", [qid, users[i], address(10 + i), tokens[i]!.mint, NOW, NOW + 30_000]);
      await f.sql.query(
        "INSERT INTO wager_deposits VALUES ($1,'EARLY',$2,'mainnet-beta',$3,$4,10000000,6,10000000,$5::jsonb,$6::jsonb,$7,100,$8,$9::jsonb)",
        [qid, users[i], tokens[i]!.mint, tokens[i]!.symbol, JSON.stringify({ numerator: "1", denominator: "1" }), JSON.stringify({ numerator: "1", denominator: "1" }), `early-sig-${i}`, NOW + 1, JSON.stringify({ wallet: address(10 + i) })],
      );
    }

    const earlyState = structuredClone(f.final);
    earlyState.turnsPlayed = 15; // 5 full rounds across 3 players (< 10 minimum for public_clearing)
    await f.sql.query("INSERT INTO matches(id,room_id,state,status) VALUES ('match-early','EARLY',$1::jsonb,'settled')", [JSON.stringify(earlyState)]);
    const outcome = await f.tx(tx => settleFundedMatchOutcome(tx, { matchId: "match-early", roomId: "EARLY", state: earlyState, now: NOW + 70_000 }));
    assert.equal(outcome.status, "voided-early-forfeit");

    await runBasketAutomation(f.sql, f.adapter, NOW + 70_005);

    assert.equal((await f.sql.query("SELECT * FROM basket_settlement_plans WHERE match_id='match-early'")).length, 0);
    assert.equal((await f.sql.query("SELECT * FROM wager_refund_intents WHERE room_id='EARLY'")).length, 3);
    assert.equal((await f.sql.query("SELECT * FROM basket_settlement_plans")).length, baselinePlans.length);
    assert.equal((await f.sql.query("SELECT * FROM basket_entitlements")).length, baselineEntitlements.length);
  } finally {
    await f.db.close();
  }
});

test("friend_clearing rooms record 900 bps clearing_fee_bps in basket_pool_lots.fee_atoms", async () => {
  const f = await setup();
  try {
    const baseLots = f.plan.pools.map(p => p.lot);
    const friendPlan = planBasketSettlement({
      matchId: "match-frd",
      roomId: "FRDFEE",
      revision: 1,
      stateHash: basketHash(f.final),
      state: f.final,
      lots: baseLots,
      clearingFeeBps: 900,
    });
    assert.equal(friendPlan.feePolicy.settlementBps, 900);
    assert.deepEqual(friendPlan.pools.map(p => p.feeAtoms).sort((a, b) => Number(BigInt(b) - BigInt(a))), ["18000000", "4500000", "900000"]);
    assert.ok(
      friendPlan.pools.every(
        p => BigInt(p.lot.tokenAtoms) === BigInt(p.allocatedAtoms) + BigInt(p.feeAtoms) + BigInt(p.remainingAtoms),
      ),
    );
  } finally {
    await f.db.close();
  }
});
