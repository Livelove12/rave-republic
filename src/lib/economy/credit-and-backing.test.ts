import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { pendingMigrations } from "../../../scripts/migration-plan.mjs";
import { emptyLobby, reduce } from "../game/engine.ts";
import { TOKENS, type GameState } from "../game/types.ts";
import { settleFundedClearingMatch } from "../rave/clearing-settlement.server.ts";
import type { WagerRpc } from "../solana/helius-wagers.server.ts";
import {
  configureEconomyAsset,
  readEconomyAccount,
  runEconomyAutomation,
  snapshotRewardEntitlements,
  type AutomationAdapters,
} from "./automation.server.ts";
import {
  BoardwalkExchangeError,
  exchangeEpochFor,
  placeExchangeOrder,
} from "./boardwalk-exchange.server.ts";
import type { Card } from "./cards.ts";
import { initializeCentralBankVault } from "./central-bank-drip.server.ts";
import {
  applyFirstLienSweep,
  CreditBureauError,
  executeForeclosure,
  getModelBTerms,
  MODEL_B_FORECLOSURE_REPUTATION_PENALTY,
  openCreditPosition,
  repayCreditPosition,
  resolveEffectiveBankerTier,
  sweepOverdueMortgages,
  type DirectTreasurySettlementAdapter,
} from "./credit-bureau.server.ts";
import { creditClearedInflow } from "./provenance-allowance.server.ts";
import { escrowService } from "./escrow.server.ts";
import { initializeGameCurrency, recordGameCurrency } from "./game-currency.server.ts";
import {
  computeAchievedProgressBps,
  lockBackingMarketsForMatch,
  placeBackingBet,
  PlayerBackingError,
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

const NOW = 1_865_000_000_000;
const EPOCH = ECONOMY_POLICY.rewardEpochMs;
const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const NATIVE_MINT = "So11111111111111111111111111111111111111112";
const ESCROW_PROGRAM = "Escrow1111111111111111111111111111111111111";

const addr = (n: number) => new PublicKey(new Uint8Array(32).fill(n)).toBase58();
const sig = (n: number) =>
  "1".repeat(63) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[n % 58];

async function setupDb() {
  const db = new PGlite();
  const entries = await readdir(new URL("../../../migrations", import.meta.url));
  for (const { name } of pendingMigrations(entries, [])) {
    await db.exec(await readFile(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  }

  let inTransactionDepth = 0;
  const assertOutsideTx = (op: string) => {
    assert.equal(inTransactionDepth, 0, `${op} must never run inside a SQL transaction`);
  };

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
  const tx = async <T>(work: (s: Sql) => Promise<T>): Promise<T> => {
    inTransactionDepth += 1;
    try {
      return await db.transaction((conn) => work(sqlFor(conn)));
    } finally {
      inTransactionDepth -= 1;
    }
  };

  return { db, sql, tx, assertOutsideTx };
}

test("1. Reputation Tiers: Model B-only scales LTV 25%..60% against Guide Price and drops Tier 4 fee to 1.5%", async () => {
  const { db, sql, tx } = await setupDb();
  try {
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: NATIVE_MINT,
        initialReserveAtoms: 1_000_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    const cards: Card[] = [
      { id: "apex:1", kind: "apex", serial: 1, owner: "tier1-user", tier: null, revision: 0, positionId: "p1", retired: false },
      { id: "executive:1", kind: "executive", serial: 1, owner: "tier4-user", tier: null, revision: 0, positionId: "p2", retired: false },
    ];
    const snapEpoch = exchangeEpochFor(NOW + EPOCH);
    await tx((s) =>
      snapshotRewardEntitlements(
        s,
        { cards },
        { epochStart: snapEpoch, configurationVersion: "v1", stakes: [{ cardId: "apex:1" }, { cardId: "executive:1" }] },
        snapEpoch - 1,
      ),
    );

    await sql.query(
      `INSERT INTO wallets(user_id, display_name, gc_balance, reputation_score, banker_tier) VALUES
       ('tier1-user', 'Tier1', 1000, 15, 1),
       ('tier4-user', 'Tier4', 50000, 260, 4)`,
    );

    // Tier 1 Street Hustler: 25% of Apex Guide Price (500,000,000) = 125,000,000 max
    assert.equal(resolveEffectiveBankerTier(1, 15), 1);
    const t1 = getModelBTerms(1);
    assert.equal(t1.maxLtvPct, 25);
    assert.equal(t1.feeBpsPerEpoch, 600);
    assert.equal(t1.foreclosureDiscountBps, 2000);

    // Tier 4 Central Banker: 60% of Executive Guide Price (250,000,000) = 150,000,000 max at 1.5% (150 bps)
    assert.equal(resolveEffectiveBankerTier(4, 260), 4);
    const t4 = getModelBTerms(4);
    assert.equal(t4.maxLtvPct, 60);
    assert.equal(t4.feeBpsPerEpoch, 150);
    assert.equal(t4.graceEpochs, 2);
    assert.equal(t4.foreclosureDiscountBps, 1200);

    await assert.rejects(
      tx((s) => openCreditPosition(s, "tier4-user", 150_000_001n, "executive:1", NOW)),
      (err: unknown) => err instanceof CreditBureauError && err.code === "CREDIT_LIMIT_EXCEEDED",
    );
    const openedB = await tx((s) =>
      openCreditPosition(s, "tier4-user", 150_000_000n, "executive:1", NOW),
    );
    assert.equal(openedB.bankerTierAtOpen, 4);
    assert.equal(openedB.principalAtoms, "150000000");
    assert.equal(openedB.feeBpsPerEpoch, 150);
    assert.equal(openedB.graceEpochs, 2);
    assert.equal(openedB.foreclosureDiscountBps, 1200);
  } finally {
    await db.close();
  }
});

test("2. Model B Collateral Freeze & First-Lien Sweep: freezes Bank Right / Jail Card until repaid or swept from match winnings", async () => {
  const { db, sql, tx } = await setupDb();
  try {
    await sql.query(
      "INSERT INTO wager_supported_tokens(network,mint,version,symbol,decimals,token_program,approved) VALUES ('mainnet-beta',$1,'v1','USDT',6,$2,true) ON CONFLICT DO NOTHING",
      [USDT_MINT, SPL_TOKEN_PROGRAM],
    );
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: USDT_MINT,
        initialReserveAtoms: 100_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    const dest = addr(15);
    await sql.query(
      "INSERT INTO wallets(user_id, display_name, gc_balance, solana_pubkey, reputation_score, banker_tier) VALUES ('m-player', 'ModelBPlayer', 5000, $1, 120, 3)",
      [dest],
    );
    await sql.query("INSERT INTO verified_wallets(user_id, pubkey) VALUES ('m-player', $1)", [dest]);
    await sql.query(
      "INSERT INTO economy_accounts(user_id, available, eligible_winnings, reserved) VALUES ('m-player', 2000000, 2000000, 0)",
    );
    await sql.query(
      "INSERT INTO jail_card_circulation(card_id, owner_user_id, status, acquired_at) VALUES ('jail-freeze-1', 'm-player', 'held', $1)",
      [NOW - 10],
    );

    // Open Model B mortgage against held Jail Card (500,000 principal at Tier 3 = 12,500 fee)
    const opened = await tx((s) =>
      openCreditPosition(s, "m-player", 500_000n, "jail-freeze-1", NOW, {
        collateralType: "get_out_of_jail_free",
      }),
    );
    assert.equal(opened.collateralFrozen, true);

    // Frozen Jail Card cannot be sold on Boardwalk Exchange while mortgaged
    await assert.rejects(
      tx((s) =>
        placeExchangeOrder(
          s,
          {
            userId: "m-player",
            assetKey: "get_out_of_jail_free",
            side: "sell",
            limitPriceAtoms: "50000000",
            quantity: 1,
          },
          NOW + 10,
        ),
      ),
      (err: unknown) => err instanceof BoardwalkExchangeError && err.code === "EXCHANGE_COLLATERAL_LOCKED",
    );

    // Voluntary repayCreditPosition or match win sweep repays 512,500 & unfreezes collateral
    const sweep = await tx((s) => applyFirstLienSweep(s, "m-player", 700_000n, NOW + 20));
    assert.equal(sweep.outcome, "repaid_in_full");
    assert.equal(sweep.sweptToVaultAtoms, "512500");
    assert.equal(sweep.unlockedRightId, "jail-freeze-1");

    const sellAfter = await tx((s) =>
      placeExchangeOrder(
        s,
        {
          userId: "m-player",
          assetKey: "get_out_of_jail_free",
          side: "sell",
          limitPriceAtoms: "50000000",
          quantity: 1,
        },
        NOW + 30,
      ),
    );
    assert.equal(sellAfter.order.status, "open");

    const checkRepaid = await sql.query<{ status: string }>(
      "SELECT status FROM model_b_mortgages WHERE user_id = 'm-player'",
    );
    assert.equal(checkRepaid[0]?.status, "repaid");
    assert.equal(typeof repayCreditPosition, "function");
  } finally {
    await db.close();
  }
});

test("3. Model B On-Chain Foreclosure: overdue mortgage drops reputation, lists on foreclosure_listings, sends SPL to Central Bank, and transfers Deed at tier discount", async () => {
  const { db, sql, tx } = await setupDb();
  try {
    await configureEconomyAsset(sql, {
      network: "mainnet-beta",
      mint: NATIVE_MINT,
      escrowProgram: ESCROW_PROGRAM,
    });
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: NATIVE_MINT,
        initialReserveAtoms: 1_000_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    const cards: Card[] = [
      { id: "apex:1", kind: "apex", serial: 1, owner: "borrower", tier: null, revision: 0, positionId: "pos-1", retired: false },
    ];
    const epochStart = exchangeEpochFor(NOW + EPOCH);
    await tx((s) =>
      snapshotRewardEntitlements(
        s,
        { cards },
        { epochStart, configurationVersion: "v1", stakes: [{ cardId: "apex:1" }] },
        epochStart - 1,
      ),
    );

    const liqEmb = Keypair.generate().publicKey.toBase58();
    const treasuryPub = Keypair.generate().publicKey.toBase58();
    for (const [uid, rep, tier, emb] of [
      ["borrower", 25, 1, Keypair.generate().publicKey.toBase58()],
      ["liquidator", 120, 3, liqEmb],
    ] as const) {
      await sql.query(
        `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, true)`,
        [uid, `${uid}@rave.test`],
      );
      await sql.query(
        "INSERT INTO wallets(user_id, display_name, gc_balance, reputation_score, banker_tier) VALUES ($1, $1, 5000, $2, $3)",
        [uid, rep, tier],
      );
      await sql.query(
        `UPDATE player_embedded_wallets
            SET provider_app_id = 'privy-app',
                provider_user_id = $2,
                provider_wallet_id = $3,
                address = $4,
                status = 'ready'
          WHERE player_id = $1`,
        [uid, `did:privy:${uid}`, `wal-${uid}`, emb],
      );
    }
    await tx((s) =>
      creditClearedInflow(s, {
        userId: "liquidator",
        embeddedPubkey: liqEmb,
        mint: NATIVE_MINT,
        amountAtoms: 500_000_000n,
        now: NOW - 10,
      }),
    );

    // Tier 1 Street Hustler: 25% Model B (250,000), 600 bps/epoch fee, 1 epoch grace, 2000 bps (20%) foreclosure discount
    await tx((s) => openCreditPosition(s, "borrower", 250_000n, "apex:1", NOW));

    // Advance past due_epoch_id + sweepOverdueMortgages()
    const swept = await tx((s) => sweepOverdueMortgages(s, epochStart + EPOCH + 5));
    assert.equal(swept.listedCount, 1);
    const listing = swept.listings[0]!;
    assert.equal(listing.collateralRightId, "apex:1");
    assert.equal(listing.discountBps, 2000);
    assert.equal(listing.debtPayoffAtoms, "280000");

    // Reputation dropped by MODEL_B_FORECLOSURE_REPUTATION_PENALTY (-60 clamped at 0)
    const [walletAfter] = await sql.query<{ reputation_score: number }>(
      "SELECT reputation_score FROM wallets WHERE user_id = 'borrower'",
    );
    assert.equal(walletAfter?.reputation_score, Math.max(0, 25 - MODEL_B_FORECLOSURE_REPUTATION_PENALTY));

    const treasuryAdapter: DirectTreasurySettlementAdapter = {
      mint: NATIVE_MINT,
      decimals: 9,
      centralBankTreasuryPubkey: treasuryPub,
      transaction: tx,
      readLiveSplBalance: async () => 500_000_000n,
      broadcastAndConfirmTransfer: async () => ({ txSignature: sig(81), slot: 980_081 }),
    };

    // Liquidator executes on-chain foreclosure -> Bank receives 100% payoff (280,000), Deed transfers at 20% discount
    const settled = await executeForeclosure(sql, "liquidator", listing.listingId, treasuryAdapter, {
      now: epochStart + EPOCH + 10,
    });
    assert.equal(settled.debtPayoffAtoms, "280000");
    assert.equal(settled.discountBps, 2000);
    assert.equal(settled.guidePriceAtoms, "500000000");
    assert.equal(settled.discountedGuidePriceAtoms, "400000000"); // 20% discount off 500M Guide Price
    assert.equal(settled.vaultAvailableReserveAtoms, "1000030000"); // 1B - 250k + 280k = 100% principal + interest
    assert.equal(settled.transferredOpenEntitlements, 1);
    assert.equal(settled.txSignature, sig(81));

    const [flRow] = await sql.query<{ status: string }>(
      "SELECT status FROM foreclosure_listings WHERE listing_id = $1::uuid",
      [listing.listingId],
    );
    assert.equal(flRow?.status, "liquidated");
    const [entRow] = await sql.query<{ user_id: string }>(
      "SELECT user_id FROM economy_reward_entitlements WHERE card_id = 'apex:1' AND epoch_start = $1",
      [epochStart],
    );
    assert.equal(entRow?.user_id, "liquidator");
  } finally {
    await db.close();
  }
});

test("4. Long/Short Backing & Captain's Cut: +70% progress pays Longs on +25%/+60% (5% rake -> epochs, 7.5% Captain's Cut) and Shorts on +100% (0% Captain's Cut)", async () => {
  const { db, sql, tx } = await setupDb();
  try {
    await configureEconomyAsset(sql, {
      network: "mainnet-beta",
      mint: NATIVE_MINT,
      escrowProgram: ESCROW_PROGRAM,
    });

    await sql.query(
      `INSERT INTO economy_accounts(user_id, available, eligible_winnings, reserved) VALUES
       ('captain', 0, 0, 0),
       ('long-backer', 10000000, 10000000, 0),
       ('short-backer', 10000000, 10000000, 0)`,
    );

    const setups = [
      { roomId: "BACK25", matchId: "m-BACK25", tier: "grow_25" as const },
      { roomId: "BACK60", matchId: "m-BACK60", tier: "dominate_60" as const },
      { roomId: "BACK100", matchId: "m-BACK100", tier: "shark_100" as const },
    ];

    const endStates: Map<string, GameState> = new Map();

    for (let idx = 0; idx < setups.length; idx++) {
      const cfg = setups[idx]!;
      await sql.query(
        "INSERT INTO rooms(id,creator_id,stake_tier,player_limit,min_players,status,expiry_at) VALUES ($1,'captain','club',2,2,'open',$2)",
        [cfg.roomId, new Date(NOW + 3_600_000).toISOString()],
      );
      await sql.query(
        "INSERT INTO room_wager_terms(room_id,network,escrow_program,entry_usd_micros,version,created_at) VALUES ($1,'mainnet-beta',$2,1000000,'v1',$3)",
        [cfg.roomId, ESCROW_PROGRAM, NOW],
      );
      await sql.query(
        "INSERT INTO room_seats(room_id,user_id,is_bot,seat,token,name) VALUES ($1,'captain',false,0,$2,'Captain'),($1,'opponent',false,1,$3,'Opponent')",
        [cfg.roomId, TOKENS[0]!, TOKENS[1]!],
      );

      await tx(async (s) => {
        await placeBackingBet(s, "long-backer", cfg.roomId, "captain", cfg.tier, "long", 1_000_000n, { now: NOW + idx });
        await placeBackingBet(s, "short-backer", cfg.roomId, "captain", cfg.tier, "short", 1_000_000n, { now: NOW + idx });
      });

      const started = reduce(
        emptyLobby({ hostId: "captain", roomCode: cfg.roomId, now: NOW, rng: 10 + idx }),
        {
          type: "start",
          players: [
            { id: "captain", name: "Captain", token: TOKENS[0]!, isBot: false, wallet: "captain" },
            { id: "opponent", name: "Opponent", token: TOKENS[1]!, isBot: false, wallet: "opponent" },
          ],
          mode: "normal",
          hostId: "captain",
          roomCode: cfg.roomId,
        },
        { actorId: "captain", now: NOW },
      ).state;

      await sql.query(
        "INSERT INTO matches(id,room_id,state,status,seq,pot,house_cut) VALUES ($1,$2,$3::jsonb,'live',$4,0,0)",
        [cfg.matchId, cfg.roomId, JSON.stringify(started), started.seq],
      );

      await tx((s) => lockBackingMarketsForMatch(s, cfg.roomId, cfg.matchId, NOW + 10));

      // Final net worth $2,550 MM = +70% progress (7000 bps) from $1,500 MM
      const endState = structuredClone(started);
      endState.players[0]!.cash = 2550;
      endState.phase = "game_over";
      endState.winnerId = "captain";
      endStates.set(cfg.matchId, endState);
    }

    assert.equal(computeAchievedProgressBps(endStates.get("m-BACK25")!, "captain").achievedProgressBps, 7000);

    const settledEpochIds = new Set<number>();
    for (const cfg of setups) {
      const res = await tx((s) =>
        settleBackingMarketsForMatch(s, cfg.matchId, endStates.get(cfg.matchId)!, NOW + 20, {
          outcomeStatus: "awaiting-verifier",
        }),
      );
      const r = res.markets[0]!;
      settledEpochIds.add(r.epochId);
      assert.equal(r.achievedProgressBps, 7000);
      assert.equal(r.houseRakeAtoms, "50000"); // 5% of 1,000,000 losing pool on all 3 markets
      if (cfg.tier === "shark_100") {
        assert.equal(r.winningSide, "short");
        assert.equal(r.captainsCutAtoms, "0"); // 0% Captain's Cut on Short win
      } else {
        assert.equal(r.winningSide, "long");
        assert.equal(r.captainsCutAtoms, "71250"); // 7.5% of 950,000 net profit on +25% & +60%
      }
    }

    // Captain receives 2 * 71,250 = 142,500 cleared funds total
    assert.equal((await readEconomyAccount(sql, "captain")).available, "142500");
    // Long backer won 2 markets (2 * (1,000,000 + 878,750) = 3,757,500) + 7,000,000 remaining = 10,757,500
    assert.equal((await readEconomyAccount(sql, "long-backer")).available, "10757500");
    // Short backer won 1 market (+100%: 1,000,000 + 950,000 = 1,950,000) + 7,000,000 remaining = 8,950,000
    assert.equal((await readEconomyAccount(sql, "short-backer")).available, "8950000");

    // 5-hour epoch automation collects all 3 * 50,000 = 150,000 house rake into economy_epochs.revenue
    const adapters: AutomationAdapters = {
      enabled: true,
      asset: { network: "mainnet-beta", mint: NATIVE_MINT, escrowProgram: ESCROW_PROGRAM },
      transaction: (fn) => tx(fn),
      verifySettlement: async () => {
        throw new Error("unused");
      },
      submitWithdrawal: async () => {
        throw new Error("unused");
      },
      confirmWithdrawal: async () => "pending",
    };
    const [targetEpoch] = [...settledEpochIds];
    await runEconomyAutomation(sql, adapters, targetEpoch! + EPOCH + 500);
    const [epochRow] = await sql.query<{ revenue: string }>(
      "SELECT revenue::text FROM economy_epochs WHERE start_at = $1",
      [targetEpoch!],
    );
    assert.equal(epochRow?.revenue, "150000");
  } finally {
    await db.close();
  }
});

test("5. Anti-Throw, Early-Forfeit Void, Lock Order, Zero Deadlocks & Zero RPC inside transactions", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    await configureEconomyAsset(sql, {
      network: "mainnet-beta",
      mint: NATIVE_MINT,
      escrowProgram: ESCROW_PROGRAM,
    });
    await sql.query(
      "INSERT INTO wager_supported_tokens(network,mint,version,symbol,decimals,token_program,approved) VALUES ('mainnet-beta',$1,'v1','USDT',6,$2,true) ON CONFLICT DO NOTHING",
      [USDT_MINT, SPL_TOKEN_PROGRAM],
    );
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: USDT_MINT,
        initialReserveAtoms: 100_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );
    await sql.query("UPDATE economy_pools SET amount = 50000000 WHERE pool = 'house'");

    for (const [uid, pub] of [
      ["p1", addr(10)],
      ["p2", addr(11)],
      ["p3", addr(13)],
      ["p4", addr(14)],
      ["backer", addr(12)],
    ] as const) {
      await sql.query(
        `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, true)`,
        [uid, `${uid}@rave.test`],
      );
      await sql.query(
        "INSERT INTO wallets(user_id,display_name,gc_balance,solana_pubkey,reputation_score,banker_tier) VALUES ($1,$1,5000,$2,120,3)",
        [uid, pub],
      );
      await sql.query("INSERT INTO verified_wallets(user_id,pubkey) VALUES ($1,$2)", [uid, pub]);
      await sql.query(
        "INSERT INTO economy_accounts(user_id,available,eligible_winnings,reserved) VALUES ($1,10000000,10000000,0)",
        [uid],
      );
    }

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
          mint: USDT_MINT,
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
      escrowProgram: ESCROW_PROGRAM,
      supportsMultiAssetEscrow: true,
      onchainIdempotency: true,
      transaction: tx,
      readPrice: async (token) => {
        assertOutsideTx("readPrice");
        return {
          source: "jupiter-v3",
          mint: token.mint,
          price: { numerator: "1", denominator: "1" },
          sourceSlot: 100,
          publishedAt: NOW,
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
        return { signature: sig(9) };
      },
      confirmRefund: async () => {
        assertOutsideTx("confirmRefund");
        return "confirmed";
      },
      rpc,
    };

    async function seedMatch(
      roomId: string,
      matchId: string,
      sigBase: number,
      openCredit: boolean,
      p1Id = "p1",
      p2Id = "p2",
      p1Wallet = addr(10),
      p2Wallet = addr(11),
    ) {
      await sql.query(
        "INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit,stake_tier,ruleset,visibility,entry_gc,vault_gc,pubkey) VALUES ($1,$2,'open',$3,2,'street','classic','public',0,0,$4)",
        [roomId, p1Id, new Date(NOW + 3_600_000).toISOString(), `pda-${roomId}`],
      );
      await tx((s) => configureRoomWager(s, wagerAdapters, roomId, "10000000", NOW + 10, "public_clearing"));
      const q1 = await issueWagerQuote(sql, wagerAdapters, { roomId, userId: p1Id, mint: USDT_MINT, tokenVersion: "v1" }, NOW + 10);
      const q2 = await issueWagerQuote(sql, wagerAdapters, { roomId, userId: p2Id, mint: USDT_MINT, tokenVersion: "v1" }, NOW + 10);
      await acceptWagerDeposit(sql, wagerAdapters, { quoteId: q1.id, userId: p1Id, signature: sig(sigBase), name: p1Id.toUpperCase(), token: "hat" }, NOW + 11);
      await acceptWagerDeposit(sql, wagerAdapters, { quoteId: q2.id, userId: p2Id, signature: sig(sigBase + 1), name: p2Id.toUpperCase(), token: "car" }, NOW + 11);

      // Anti-throw: player cannot short themselves
      await assert.rejects(
        tx((s) => placeBackingBet(s, p1Id, roomId, p1Id, "grow_25", "short", 100_000n, { now: NOW + 12 })),
        (err: unknown) => err instanceof PlayerBackingError && err.code === "BACKING_SELF_SHORT_FORBIDDEN",
      );

      if (openCredit) {
        await sql.query(
          "INSERT INTO jail_card_circulation(card_id,owner_user_id,status,acquired_at) VALUES ($1,$2,'held',$3)",
          [`jail-${matchId}`, p2Id, NOW + 10],
        );
        await tx((s) => openCreditPosition(s, p2Id, 200_000n, `jail-${matchId}`, NOW + 12));
      }

      await tx((s) => placeBackingBet(s, "backer", roomId, p2Id, "grow_25", "long", 500_000n, { now: NOW + 13 }));

      const initial = reduce(
        emptyLobby({ hostId: p1Id, roomCode: roomId, now: NOW + 15 }),
        {
          type: "start",
          players: [
            { id: p1Id, name: p1Id.toUpperCase(), token: "hat", isBot: false, wallet: p1Wallet },
            { id: p2Id, name: p2Id.toUpperCase(), token: "car", isBot: false, wallet: p2Wallet },
          ],
          mode: "normal",
          hostId: p1Id,
          roomCode: roomId,
        },
        { actorId: p1Id, now: NOW + 15 },
      ).state;

      await tx(async (s) => {
        await s.query(
          "INSERT INTO matches(id,room_id,status,state,seq,action_revision) VALUES ($1,$2,'live',$3::jsonb,$4,0)",
          [matchId, roomId, JSON.stringify(initial), initial.seq],
        );
        const seats = await s.query<any>("SELECT * FROM room_seats WHERE room_id=$1 ORDER BY seat", [roomId]);
        await escrowService.lockMatchEscrow(s, {
          matchId,
          roomId,
          room: { entry_gc: 0, vault_gc: 0 },
          seats,
          now: NOW + 15,
        });
        await initializeGameCurrency(s, matchId, NOW + 15);
        await lockBackingMarketsForMatch(s, roomId, matchId, NOW + 15);
        await s.query("UPDATE rooms SET status = 'live' WHERE id = $1", [roomId]);
      });
      return initial;
    }

    // 5a. Early forfeit match (Round 3 < 10) voids & refunds backing pools + House Backstop cleanly
    const earlyInit = await seedMatch("VOIDR3", "m-VOIDR3", 1, false);
    const earlyPre = { ...structuredClone(earlyInit), turnsPlayed: 6 };
    const earlyEnd = reduce(earlyPre, { type: "forfeit" }, { actorId: "p1", now: NOW + 20 }).state;
    const voidRes = await tx((s) =>
      settleFundedClearingMatch(s, { roomId: "VOIDR3", matchId: "m-VOIDR3", state: earlyEnd, now: NOW + 25 }),
    );
    assert.equal(voidRes.alreadySettled, false);
    if (!voidRes.alreadySettled) assert.equal(voidRes.outcome.status, "voided-early-forfeit");
    const [voidMarket] = await sql.query<{ status: string }>(
      "SELECT status FROM backing_markets WHERE match_id = 'm-VOIDR3'",
    );
    assert.equal(voidMarket?.status, "voided");
    const [voidReceipt] = await sql.query<{ winning_side: string; house_rake_atoms: string; captains_cut_atoms: string }>(
      "SELECT winning_side, house_rake_atoms::text, captains_cut_atoms::text FROM backing_settlement_receipts r JOIN backing_markets m ON m.market_id = r.market_id WHERE m.match_id = 'm-VOIDR3'",
    );
    assert.deepEqual(voidReceipt, { winning_side: "void", house_rake_atoms: "0", captains_cut_atoms: "0" });

    // 5b. Valid match settlement verifies strict canonical PostgreSQL lock order + concurrent Promise.all zero deadlocks
    const validInit = await seedMatch("VALD10", "m-VALD10", 5, true, "p3", "p4", addr(13), addr(14));
    const validPre = { ...structuredClone(validInit), turnsPlayed: 20 };
    const validEnd = reduce(validPre, { type: "forfeit" }, { actorId: "p3", now: NOW + 30 }).state;
    await tx(async (s) => {
      await recordGameCurrency(s, {
        matchId: "m-VALD10",
        revision: 1,
        operationId: randomUUID(),
        actorId: "p3",
        action: { type: "forfeit" },
        before: validPre,
        after: validEnd,
        now: NOW + 30,
      });
      await s.query("UPDATE matches SET state=$1::jsonb, seq=$2, action_revision=1 WHERE id='m-VALD10'", [
        JSON.stringify(validEnd),
        validEnd.seq,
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
        roomId: "VALD10",
        matchId: "m-VALD10",
        state: validEnd,
        now: NOW + 35,
      });
    });
    assert.equal(settleRes.alreadySettled, false);

    const iMatch = lockSequence.findIndex((q) => /from matches/i.test(q));
    const iRoom = lockSequence.findIndex((q) => /from rooms/i.test(q));
    const iWallet = lockSequence.findIndex((q) => /from wallets/i.test(q) && /order by user_id collate "C"/i.test(q));
    const iAcct = lockSequence.findIndex((q) => /from economy_accounts/i.test(q) && /order by user_id collate "C"/i.test(q));
    const iCredit = lockSequence.findIndex((q) => /from credit_positions/i.test(q));
    const iBacking = lockSequence.findIndex((q) => /from backing_markets/i.test(q));
    const iBasket = lockSequence.findIndex((q) => /from basket_settlement_plans/i.test(q));
    const iVault = lockSequence.findIndex((q) => /from central_bank_vault/i.test(q));
    const iEpoch = lockSequence.findIndex((q) => /from economy_epochs/i.test(q));
    assert.ok(
      iMatch >= 0 &&
        iRoom > iMatch &&
        iWallet > iRoom &&
        iAcct > iWallet &&
        iCredit > iAcct &&
        iBacking > iCredit &&
        iBasket > iBacking &&
        iVault > iBasket &&
        iEpoch > iVault,
      `Unexpected lock order: ${JSON.stringify(lockSequence)}`,
    );

    // Concurrent idempotent replay runs with zero deadlocks
    const replays = await Promise.all([
      tx((s) => settleFundedClearingMatch(s, { roomId: "VALD10", matchId: "m-VALD10", state: validEnd, now: NOW + 40 })),
      tx((s) => settleFundedClearingMatch(s, { roomId: "VOIDR3", matchId: "m-VOIDR3", state: earlyEnd, now: NOW + 40 })),
    ]);
    assert.equal(replays[0]!.alreadySettled, true);
    assert.equal(replays[1]!.alreadySettled, true);
  } finally {
    await db.close();
  }
});
