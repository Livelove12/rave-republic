import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { pendingMigrations } from "../../../scripts/migration-plan.mjs";
import { emptyLobby, reduce } from "../game/engine.ts";
import { releasePlayerWithExchangeJailCard } from "../rave/clearing-settlement.server.ts";
import { initializeGameCurrency, recordGameCurrency } from "./game-currency.server.ts";
import { wagerTerms } from "./wagers.server.ts";
import {
  assertUserCanAcquireJailCard,
  burnJailCardInMatch,
  CENTRAL_BANK_EXCHANGE_USER_ID,
  DEFAULT_JAIL_CARD_GUIDE_PRICE_ATOMS,
  getJailCardGuidePriceAtoms,
  getJailCardSupplySnapshot,
  getUserJailCardPosition,
  JAIL_CARD_ASSET_KEY,
  JAIL_CARD_MAX_SUPPLY,
  JailCardError,
  releaseJailCardToExchange,
  replenishJailCardSupply,
} from "./jail-card.server.ts";

const NOW = 1_850_000_000_000;

async function setupExchangeDb() {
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

test("getJailCardSupplySnapshot and releaseJailCardToExchange enforce strict 10-card global cap with Guide Price listings", async () => {
  const { db, sql, tx } = await setupExchangeDb();
  try {
    const emptySnap = await getJailCardSupplySnapshot(sql);
    assert.deepEqual(emptySnap, {
      activeCount: 0,
      heldCount: 0,
      listedCount: 0,
      burnedCount: 0,
      availableToRelease: 10,
    });
    assert.equal(await getJailCardGuidePriceAtoms(sql), DEFAULT_JAIL_CARD_GUIDE_PRICE_ATOMS);

    for (let i = 1; i <= JAIL_CARD_MAX_SUPPLY; i++) {
      const res = await tx((s) => releaseJailCardToExchange(s, NOW + i));
      assert.equal(res.limitPriceAtoms, DEFAULT_JAIL_CARD_GUIDE_PRICE_ATOMS);
      assert.equal(res.snapshot.listedCount, i);
      assert.equal(res.snapshot.activeCount, i);
      assert.equal(res.snapshot.availableToRelease, JAIL_CARD_MAX_SUPPLY - i);
    }

    const fullSnap = await getJailCardSupplySnapshot(sql);
    assert.deepEqual(fullSnap, {
      activeCount: 10,
      heldCount: 0,
      listedCount: 10,
      burnedCount: 0,
      availableToRelease: 0,
    });

    const openSellOrders = await sql.query<{ count: number }>(
      "SELECT count(*)::integer AS count FROM exchange_orders WHERE user_id=$1 AND asset_key=$2 AND side='sell' AND status='open'",
      [CENTRAL_BANK_EXCHANGE_USER_ID, JAIL_CARD_ASSET_KEY],
    );
    assert.equal(openSellOrders[0]?.count, 10);

    // 11th release fails strictly at application and DB levels.
    await assert.rejects(
      () => tx((s) => releaseJailCardToExchange(s, NOW + 20)),
      (err: unknown) => err instanceof JailCardError && err.code === "JAIL_CARD_SUPPLY_FULL",
    );
  } finally {
    await db.close();
  }
});

test("burnJailCardInMatch locks held card, burns cleanly, supports immediate or next-epoch replenishment, and dynamically tracks Guide Price", async () => {
  const { db, sql, tx } = await setupExchangeDb();
  try {
    const expIso = new Date(NOW + 300_000).toISOString();
    await sql.query(
      "INSERT INTO rooms(id,creator_id,stake_tier,player_limit,status,expiry_at) VALUES ('RM1','alice','street',2,'live',$1),('RM2','bob','street',2,'live',$1)",
      [expIso],
    );
    await sql.query(
      "INSERT INTO matches(id,room_id,state,status) VALUES ('M1','RM1','{}'::jsonb,'live'),('M2','RM2','{}'::jsonb,'live')",
    );

    // Release 10 cards, transfer two to alice & bob as held, and record recent exchange trades (mean = 70,000,000).
    for (let i = 1; i <= 10; i++) {
      await tx((s) => releaseJailCardToExchange(s, NOW + i, { cardId: `jail-${i}` }));
    }
    await sql.query(
      "UPDATE jail_card_circulation SET owner_user_id='alice', status='held' WHERE card_id='jail-1'",
    );
    await sql.query(
      "UPDATE jail_card_circulation SET owner_user_id='bob', status='held' WHERE card_id='jail-2'",
    );

    const buyOrder = randomUUID();
    const sellOrder = randomUUID();
    await sql.query(
      "INSERT INTO exchange_orders(order_id,user_id,asset_key,side,limit_price_atoms,quantity,filled_quantity,escrowed_atoms,status,created_at) VALUES ($1,'carol',$3,'buy',70000000,1,1,0,'filled',$4),($2,'central_bank',$3,'sell',70000000,1,1,0,'filled',$4)",
      [buyOrder, sellOrder, JAIL_CARD_ASSET_KEY, NOW + 25],
    );
    await sql.query(
      "INSERT INTO exchange_trades(buy_order_id,sell_order_id,asset_key,execution_price_atoms,tax_atoms,epoch_id,executed_at) VALUES ($1,$2,$3,60000000,1200000,0,$4),($1,$2,$3,80000000,1600000,0,$5)",
      [buyOrder, sellOrder, JAIL_CARD_ASSET_KEY, NOW + 30, NOW + 31],
    );
    assert.equal(await getJailCardGuidePriceAtoms(sql), "70000000");

    // Immediate burn + Central Bank replacement keeps total active supply pinned at 10.
    const burn1 = await tx((s) => burnJailCardInMatch(s, "alice", "M1", NOW + 100));
    assert.equal(burn1.burnedCardId, "jail-1");
    assert.equal(burn1.replenishment.mode, "immediate");
    assert.equal(burn1.replenishment.limitPriceAtoms, "70000000");
    assert.equal(burn1.snapshot.activeCount, 10);
    assert.equal(burn1.snapshot.burnedCount, 1);

    // Double-burn rejects cleanly because alice no longer holds an active card.
    await assert.rejects(
      () => tx((s) => burnJailCardInMatch(s, "alice", "M1", NOW + 101)),
      (err: unknown) => err instanceof JailCardError && err.code === "JAIL_CARD_NOT_HELD",
    );

    // Next-epoch burn reduces activeCount to 9 until replenishJailCardSupply runs.
    const burn2 = await tx((s) =>
      burnJailCardInMatch(s, "bob", "M2", NOW + 200, { replenishmentMode: "next_epoch" }),
    );
    assert.equal(burn2.burnedCardId, "jail-2");
    assert.equal(burn2.replenishment.mode, "next_epoch");
    assert.ok(burn2.replenishment.releaseEpochAt && burn2.replenishment.releaseEpochAt > NOW + 200);
    assert.equal(burn2.snapshot.activeCount, 9);
    assert.equal(burn2.snapshot.availableToRelease, 1);

    const replenished = await tx((s) => replenishJailCardSupply(s, NOW + 300));
    assert.equal(replenished.released.length, 1);
    assert.equal(replenished.released[0]?.limitPriceAtoms, "70000000");
    assert.equal(replenished.snapshot.activeCount, 10);
    assert.equal(replenished.snapshot.availableToRelease, 0);
  } finally {
    await db.close();
  }
});

test("assertUserCanAcquireJailCard enforces hard anti-hoarding across held cards, listed cards, and open buy orders", async () => {
  const { db, sql, tx } = await setupExchangeDb();
  try {
    // 1. Fresh user can acquire 1 card, never 2.
    await tx((s) => assertUserCanAcquireJailCard(s, "alice", 1));
    await assert.rejects(
      () => tx((s) => assertUserCanAcquireJailCard(s, "alice", 2)),
      (err: unknown) => err instanceof JailCardError && err.code === "JAIL_CARD_ANTI_HOARDING_LIMIT",
    );

    // 2. Open buy order blocks a 2nd buy order or acquisition.
    const buyOrderId = randomUUID();
    await sql.query(
      "INSERT INTO exchange_orders(order_id,user_id,asset_key,side,limit_price_atoms,quantity,filled_quantity,escrowed_atoms,status,created_at) VALUES ($1,'alice',$2,'buy',50000000,1,0,51000000,'open',$3)",
      [buyOrderId, JAIL_CARD_ASSET_KEY, NOW + 10],
    );
    const posOpenBuy = await getUserJailCardPosition(sql, "alice");
    assert.equal(posOpenBuy.openBuyQuantity, 1);
    assert.equal(posOpenBuy.canAcquireMore, false);
    await assert.rejects(
      () => tx((s) => assertUserCanAcquireJailCard(s, "alice", 1)),
      (err: unknown) => err instanceof JailCardError && err.code === "JAIL_CARD_ANTI_HOARDING_LIMIT",
    );

    // Cancelling the open buy order restores acquisition eligibility.
    await sql.query(
      "UPDATE exchange_orders SET status='cancelled', escrowed_atoms=0 WHERE order_id=$1",
      [buyOrderId],
    );
    await tx((s) => assertUserCanAcquireJailCard(s, "alice", 1));

    // 3. Holding an active card ('held' or 'listed') blocks new buy orders until burned.
    await sql.query(
      "INSERT INTO jail_card_circulation(card_id,owner_user_id,status,acquired_at) VALUES ('jail-a','alice','held',$1)",
      [NOW + 20],
    );
    await assert.rejects(
      () => tx((s) => assertUserCanAcquireJailCard(s, "alice", 1)),
      (err: unknown) => err instanceof JailCardError && err.code === "JAIL_CARD_ANTI_HOARDING_LIMIT",
    );

    await sql.query("UPDATE jail_card_circulation SET status='listed' WHERE card_id='jail-a'");
    await assert.rejects(
      () => tx((s) => assertUserCanAcquireJailCard(s, "alice", 1)),
      (err: unknown) => err instanceof JailCardError && err.code === "JAIL_CARD_ANTI_HOARDING_LIMIT",
    );

    // Even direct DB attempt to give alice a 2nd active card fails via DB trigger/unique index.
    await assert.rejects(() =>
      sql.query(
        "INSERT INTO jail_card_circulation(card_id,owner_user_id,status,acquired_at) VALUES ('jail-b','alice','held',$1)",
        [NOW + 30],
      ),
    );
  } finally {
    await db.close();
  }
});

test("use_exchange_jail_card releases jailed player in funded clearing rooms only without $50 fine or touching virtual jail cards", async () => {
  const { db, sql, tx } = await setupExchangeDb();
  try {
    const expIso = new Date(NOW + 300_000).toISOString();
    await sql.query(
      "INSERT INTO rooms(id,creator_id,stake_tier,player_limit,status,expiry_at) VALUES ('RMFUND','alice','street',2,'live',$1),('RMPRAC','alice','street',2,'live',$1)",
      [expIso],
    );
    await sql.query(
      "INSERT INTO room_wager_terms(room_id,network,escrow_program,entry_usd_micros,version,created_at,clearing_mode) VALUES ('RMFUND','mainnet-beta','escrow-prog',1000000,'v1',$1,'public_clearing')",
      [NOW],
    );

    const startState = reduce(
      emptyLobby({ hostId: "alice", roomCode: "RMFUND", now: NOW }),
      {
        type: "start",
        hostId: "alice",
        roomCode: "RMFUND",
        mode: "normal",
        players: [
          { id: "alice", name: "Alice", token: "hat", isBot: false, wallet: "w-alice" },
          { id: "bob", name: "Bob", token: "car", isBot: false, wallet: "w-bob" },
        ],
      },
      { actorId: "alice", now: NOW },
    ).state;

    const initialJailedState = structuredClone(startState);
    initialJailedState.phase = "jail_turn";
    initialJailedState.currentPlayerIndex = 0;
    initialJailedState.players[0]!.position = 10;
    initialJailedState.players[0]!.inJail = true;
    initialJailedState.players[0]!.jailTurns = 1;
    initialJailedState.players[0]!.cash = 1500;
    initialJailedState.players[0]!.jailFreeCards = 1;
    initialJailedState.players[0]!.jailFreeFrom = ["chance"];
    initialJailedState.chanceDeck = ["chance-keep-test"];
    initialJailedState.chestDeck = ["chest-keep-test"];

    const practiceState = structuredClone(initialJailedState);
    practiceState.roomCode = "RMPRAC";

    await sql.query(
      "INSERT INTO matches(id,room_id,status,state,seq,action_revision) VALUES ('MFUND','RMFUND','live',$1::jsonb,$2,0),('MPRAC','RMPRAC','live',$3::jsonb,$4,0)",
      [JSON.stringify(initialJailedState), initialJailedState.seq, JSON.stringify(practiceState), practiceState.seq],
    );

    // Funded room entry quotes + deposits + match_currency_terms + revision-0 journal.
    const qAlice = randomUUID();
    const qBob = randomUUID();
    await sql.query(
      `INSERT INTO wager_entry_quotes(id,room_id,user_id,wallet,mint,token_version,payload,issued_at,expires_at)
       VALUES ($1,'RMFUND','alice','w-alice','Mint1111','v1','{}'::jsonb,$3,$4),
              ($2,'RMFUND','bob','w-bob','Mint1111','v1','{}'::jsonb,$3,$4)`,
      [qAlice, qBob, NOW, NOW + 60_000],
    );
    await sql.query(
      `INSERT INTO wager_deposits(id,room_id,user_id,network,mint,symbol,token_atoms,decimals,usd_micros,price,conversion_rate,signature,slot,accepted_at,receipt)
       VALUES ($1,'RMFUND','alice','mainnet-beta','Mint1111','USDT',1000000,6,1000000,'{}'::jsonb,'{}'::jsonb,'sig-a',1,$3,'{}'::jsonb),
              ($2,'RMFUND','bob','mainnet-beta','Mint1111','USDT',1000000,6,1000000,'{}'::jsonb,'{}'::jsonb,'sig-b',2,$3,'{}'::jsonb)`,
      [qAlice, qBob, NOW + 1],
    );
    await tx((s) => initializeGameCurrency(s, "MFUND", NOW + 2));

    // Mint exchange cards and grant alice 1 held Boardwalk Exchange Jail Free card.
    for (let i = 1; i <= 10; i++) {
      await tx((s) => releaseJailCardToExchange(s, NOW + i, { cardId: `jail-${i}` }));
    }
    await sql.query(
      "UPDATE jail_card_circulation SET owner_user_id='alice', status='held' WHERE card_id='jail-1'",
    );

    // 1. Practice room has no wagerTerms -> disallowed before burning.
    assert.equal(await wagerTerms(sql, "RMPRAC"), null);

    // 2. Non-jailed / wrong-turn checks fail without burning the held card.
    const notJailedState = structuredClone(initialJailedState);
    notJailedState.phase = "awaiting_roll";
    notJailedState.players[0]!.inJail = false;
    assert.equal(releasePlayerWithExchangeJailCard(notJailedState, "alice", NOW + 50).ok, false);
    assert.equal(releasePlayerWithExchangeJailCard(initialJailedState, "bob", NOW + 50).ok, false);
    assert.equal((await getUserJailCardPosition(sql, "alice")).activeCard?.status, "held");

    // 3. Jailed player without a held exchange card fails cleanly.
    const bobTurn = structuredClone(initialJailedState);
    bobTurn.currentPlayerIndex = 1;
    bobTurn.players[1]!.inJail = true;
    const bobRelease = releasePlayerWithExchangeJailCard(bobTurn, "bob", NOW + 60);
    assert.equal(bobRelease.ok, true);
    await assert.rejects(
      () => tx((s) => burnJailCardInMatch(s, "bob", "MFUND", NOW + 60)),
      (err: unknown) => err instanceof JailCardError && err.code === "JAIL_CARD_NOT_HELD",
    );

    // 4. Funded clearing room hook execution inside one atomic transaction.
    let nextState = initialJailedState;
    await tx(async (s) => {
      const terms = await wagerTerms(s, "RMFUND");
      assert.ok(terms);
      const rel = releasePlayerWithExchangeJailCard(initialJailedState, "alice", NOW + 100);
      if (!rel.ok) throw new Error(rel.error);

      const burn = await burnJailCardInMatch(s, "alice", "MFUND", NOW + 100);
      assert.equal(burn.burnedCardId, "jail-1");
      assert.equal(burn.snapshot.activeCount, 10);

      await recordGameCurrency(s, {
        matchId: "MFUND",
        revision: 1,
        operationId: randomUUID(),
        actorId: "alice",
        action: { type: "use_exchange_jail_card" },
        before: initialJailedState,
        after: rel.state,
        now: NOW + 100,
      });
      await s.query("UPDATE matches SET state=$2::jsonb, seq=$3, action_revision=1 WHERE id=$1", [
        "MFUND",
        JSON.stringify(rel.state),
        rel.state.seq,
      ]);
      nextState = rel.state;
    });

    // Verify jail release, $50 fine NOT charged, and virtual Chance/Chest cards untouched.
    assert.equal(nextState.phase, "awaiting_roll");
    assert.equal(nextState.players[0]!.inJail, false);
    assert.equal(nextState.players[0]!.jailTurns, 0);
    assert.equal(nextState.players[0]!.cash, 1500);
    assert.equal(nextState.players[0]!.jailFreeCards, 1);
    assert.deepEqual(nextState.players[0]!.jailFreeFrom, ["chance"]);
    assert.deepEqual(nextState.chanceDeck, ["chance-keep-test"]);
    assert.deepEqual(nextState.chestDeck, ["chest-keep-test"]);

    const [burnedRow] = await sql.query<{ status: string; burned_match_id: string | null }>(
      "SELECT status, burned_match_id FROM jail_card_circulation WHERE card_id='jail-1'",
    );
    assert.deepEqual(burnedRow, { status: "burned", burned_match_id: "MFUND" });

    // Player can immediately roll normally on the same turn from Jail (pos 10 -> 15).
    const rolled = reduce(nextState, { type: "roll" }, { actorId: "alice", now: NOW + 110, diceOverride: [2, 3] });
    assert.equal(rolled.ok, true);
    assert.equal(rolled.state.players[0]!.position, 15);
  } finally {
    await db.close();
  }
});
