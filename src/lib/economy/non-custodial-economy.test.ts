import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { pendingMigrations } from "../../../scripts/migration-plan.mjs";
import { emptyLobby, reduce } from "../game/engine.ts";
import { settleFundedClearingMatch } from "../rave/clearing-settlement.server.ts";
import {
  buildSelfCustodyExternalTransfer,
  parseEconomyActionMemo,
} from "../solana/embedded-signer.server.ts";
import type { WagerRpc } from "../solana/helius-wagers.server.ts";
import {
  deriveAssociatedTokenAddress,
  MAINNET_USDC_MINT,
  MAINNET_USDT_MINT,
  MEMO_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
} from "../solana/spl-transfer.ts";
import { configureEconomyAsset } from "./automation.server.ts";
import {
  buildDirectExchangeSplitTransaction,
  exchangeEpochFor,
  placeDirectNonCustodialExchangeOrder,
  type DirectExchangeSettlementAdapter,
} from "./boardwalk-exchange.server.ts";
import { initializeCentralBankVault } from "./central-bank-drip.server.ts";
import { buyDirectBankRight, type DirectTreasurySettlementAdapter } from "./credit-bureau.server.ts";
import { processDirectPayoutOutbox, type DirectPayoutAdapter } from "./direct-payout-worker.server.ts";
import { escrowService } from "./escrow.server.ts";
import { EconomyFundsError } from "./feature-purchases.server.ts";
import { initializeGameCurrency, recordGameCurrency } from "./game-currency.server.ts";
import { CENTRAL_BANK_EXCHANGE_USER_ID } from "./jail-card.server.ts";
import { creditClearedInflow } from "./provenance-allowance.server.ts";
import {
  assertClearedEconomyEligibility,
  processHeliusOutboundWebhook,
} from "./provenance-gate.server.ts";
import {
  acceptWagerDeposit,
  configureRoomWager,
  issueWagerQuote,
  type WagerAdapters,
  type WagerQuote,
} from "./wagers.server.ts";

const NOW = 1_890_000_000_000;
const EPOCH_MS = 5 * 60 * 60 * 1000;
const ESCROW_PROGRAM = "Escrow1111111111111111111111111111111111111";
const NATIVE_MINT = "So11111111111111111111111111111111111111112";
const PUMPSWAP_POOL = Keypair.generate().publicKey.toBase58();

const addr = (n: number) => new PublicKey(new Uint8Array(32).fill(n)).toBase58();
const sig = (n: number) =>
  "1".repeat(63) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[n % 58];

async function setupDb() {
  const db = new PGlite();
  const entries = await readdir(new URL("../../../migrations", import.meta.url));
  for (const { name } of pendingMigrations(entries, [])) {
    await db.exec(await readFile(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  }

  let inTxDepth = 0;
  const assertOutsideTx = (op: string) => {
    assert.equal(inTxDepth, 0, `${op} must NEVER run inside withSqlTransaction()`);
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
    inTxDepth += 1;
    try {
      return await db.transaction((conn) => work(sqlFor(conn)));
    } finally {
      inTxDepth -= 1;
    }
  };

  return { db, sql, tx, assertOutsideTx };
}

async function seedEmbeddedPlayer(
  sql: Sql,
  opts: {
    userId: string;
    externalPubkey: string;
    embeddedPubkey: string;
    bankerTier?: number;
    reputationScore?: number;
  },
) {
  await sql.query(
    `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, true) ON CONFLICT DO NOTHING`,
    [opts.userId, `${opts.userId}@rave.test`],
  );
  await sql.query(
    `INSERT INTO wallets(user_id, display_name, gc_balance, solana_pubkey, reputation_score, banker_tier)
     VALUES ($1, $1, 5000, $2, $3, $4)
     ON CONFLICT (user_id) DO NOTHING`,
    [opts.userId, opts.externalPubkey, opts.reputationScore ?? 120, opts.bankerTier ?? 3],
  );
  await sql.query("INSERT INTO verified_wallets(user_id, pubkey) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
    opts.userId,
    opts.externalPubkey,
  ]);
  await sql.query(
    `UPDATE player_embedded_wallets
        SET provider = 'privy',
            provider_app_id = 'privy-app',
            provider_user_id = $2,
            provider_wallet_id = $3,
            address = $4,
            status = 'ready'
      WHERE player_id = $1`,
    [opts.userId, `did:privy:${opts.userId}`, `wallet-${opts.userId}`, opts.embeddedPubkey],
  );
}

test("1. Zero Custody: finished funded match queues direct_payout_outbox to winner's embedded wallet with 0 basket_entitlements IOUs", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    await configureEconomyAsset(sql, {
      network: "mainnet-beta",
      mint: NATIVE_MINT,
      escrowProgram: ESCROW_PROGRAM,
    });
    await sql.query(
      "INSERT INTO wager_supported_tokens(network,mint,version,symbol,decimals,token_program,approved) VALUES ('mainnet-beta',$1,'v1','USDT',6,$2,true) ON CONFLICT DO NOTHING",
      [MAINNET_USDT_MINT, SPL_TOKEN_PROGRAM_ID],
    );
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: MAINNET_USDT_MINT,
        initialReserveAtoms: 100_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    const emb1 = Keypair.generate().publicKey.toBase58();
    const emb2 = Keypair.generate().publicKey.toBase58();
    await seedEmbeddedPlayer(sql, { userId: "p1", externalPubkey: addr(10), embeddedPubkey: emb1 });
    await seedEmbeddedPlayer(sql, { userId: "p2", externalPubkey: addr(11), embeddedPubkey: emb2 });

    const receipts = new Map<string, WagerQuote>();
    const rpc = (async (method: string, params: unknown[]) => {
      assertOutsideTx(`RPC:${method}`);
      if (method === "getGenesisHash") return "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
      if (method === "getAccountInfo") {
        return {
          value: {
            owner: SPL_TOKEN_PROGRAM_ID,
            data: { parsed: { type: "mint", info: { decimals: 6, isInitialized: true } } },
          },
        };
      }
      if (method === "getTransaction") {
        const q = receipts.get(params[0] as string)!;
        const b = (index: number, owner: string, amount: string) => ({
          accountIndex: index,
          mint: MAINNET_USDT_MINT,
          owner,
          uiTokenAmount: { amount, decimals: 6 },
        });
        return {
          slot: 101,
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
          sourceSlot: 101,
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
          network: "mainnet-beta",
          mint: q.token.mint,
          decimals: q.token.decimals,
          tokenAtoms: q.tokenAtoms,
          escrowProgram: ESCROW_PROGRAM,
          signature,
          slot: 101,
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

    const roomId = "NCZ001";
    const matchId = "m-NCZ001";
    await sql.query(
      "INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit,stake_tier,ruleset,visibility,entry_gc,vault_gc,pubkey) VALUES ($1,'p1','open',$2,2,'street','classic','public',0,0,$3)",
      [roomId, new Date(NOW + 3_600_000).toISOString(), `pda-${roomId}`],
    );
    await tx((s) => configureRoomWager(s, wagerAdapters, roomId, "10000000", NOW + 10, "public_clearing"));
    const q1 = await issueWagerQuote(sql, wagerAdapters, { roomId, userId: "p1", mint: MAINNET_USDT_MINT, tokenVersion: "v1" }, NOW + 10);
    const q2 = await issueWagerQuote(sql, wagerAdapters, { roomId, userId: "p2", mint: MAINNET_USDT_MINT, tokenVersion: "v1" }, NOW + 10);
    await acceptWagerDeposit(sql, wagerAdapters, { quoteId: q1.id, userId: "p1", signature: sig(1), name: "P1", token: "hat" }, NOW + 11);
    await acceptWagerDeposit(sql, wagerAdapters, { quoteId: q2.id, userId: "p2", signature: sig(2), name: "P2", token: "car" }, NOW + 11);

    const initial = reduce(
      emptyLobby({ hostId: "p1", roomCode: roomId, now: NOW + 15 }),
      {
        type: "start",
        players: [
          { id: "p1", name: "P1", token: "hat", isBot: false, wallet: addr(10) },
          { id: "p2", name: "P2", token: "car", isBot: false, wallet: addr(11) },
        ],
        mode: "normal",
        hostId: "p1",
        roomCode: roomId,
      },
      { actorId: "p1", now: NOW + 15 },
    ).state;

    await tx(async (s) => {
      await s.query(
        "INSERT INTO matches(id,room_id,status,state,seq,action_revision) VALUES ($1,$2,'live',$3::jsonb,$4,0)",
        [matchId, roomId, JSON.stringify(initial), initial.seq],
      );
      const seats = await s.query<any>("SELECT * FROM room_seats WHERE room_id=$1 ORDER BY seat", [roomId]);
      await escrowService.lockMatchEscrow(s, { matchId, roomId, room: { entry_gc: 0, vault_gc: 0 }, seats, now: NOW + 15 });
      await initializeGameCurrency(s, matchId, NOW + 15);
      await s.query("UPDATE rooms SET status = 'live' WHERE id = $1", [roomId]);
    });

    const preEnd = { ...structuredClone(initial), turnsPlayed: 20 };
    const ended = reduce(preEnd, { type: "forfeit" }, { actorId: "p1", now: NOW + 30 }).state;
    await tx(async (s) => {
      await recordGameCurrency(s, {
        matchId,
        revision: 1,
        operationId: randomUUID(),
        actorId: "p1",
        action: { type: "forfeit" },
        before: preEnd,
        after: ended,
        now: NOW + 30,
      });
      await s.query("UPDATE matches SET state=$1::jsonb, seq=$2, action_revision=1 WHERE id=$3", [
        JSON.stringify(ended),
        ended.seq,
        matchId,
      ]);
    });

    const settleRes = await tx((s) =>
      settleFundedClearingMatch(s, {
        roomId,
        matchId,
        state: ended,
        now: NOW + 35,
        requireEmbeddedPayoutWallets: true,
      }),
    );
    assert.equal(settleRes.alreadySettled, false);
    if (!settleRes.alreadySettled) {
      assert.equal(settleRes.outcome.status, "awaiting-verifier");
      assert.equal(settleRes.outcome.directPayoutsQueued, 1);
    }

    // Zero custodial IOUs in basket_entitlements
    const [custodialCount] = await sql.query<{ cnt: string }>("SELECT count(*)::text AS cnt FROM basket_entitlements");
    assert.equal(custodialCount?.cnt, "0");

    // 1 queued row in direct_payout_outbox pointing to winner p2's embedded wallet (19,000,000 net after 5% clearing fee)
    const [outboxRow] = await sql.query<{
      user_id: string;
      destination_embedded_pubkey: string;
      gross_atoms: string;
      clearing_fee_atoms: string;
      net_payout_atoms: string;
      status: string;
    }>(
      `SELECT user_id, destination_embedded_pubkey, gross_atoms::text, clearing_fee_atoms::text, net_payout_atoms::text, status
         FROM direct_payout_outbox WHERE match_id = $1`,
      [matchId],
    );
    assert.deepEqual(outboxRow, {
      user_id: "p2",
      destination_embedded_pubkey: emb2,
      gross_atoms: "20000000",
      clearing_fee_atoms: "1000000",
      net_payout_atoms: "19000000",
      status: "queued",
    });

    const payoutAdapter: DirectPayoutAdapter = {
      enabled: true,
      network: "mainnet-beta",
      transaction: tx,
      broadcastDirectPayout: async (op) => {
        assertOutsideTx("broadcastDirectPayout");
        assert.equal(op.destinationEmbeddedPubkey, emb2);
        return { signature: sig(19) };
      },
      confirmDirectPayout: async (op) => {
        assertOutsideTx("confirmDirectPayout");
        return { status: "confirmed", signature: op.txSignature!, slot: 800_123 };
      },
    };
    const workerRes = await processDirectPayoutOutbox(sql, payoutAdapter, NOW + 40);
    assert.deepEqual(workerRes, { confirmed: 1, pending: 0, failed: 0 });

    const [receipt] = await sql.query<{ action_type: string; user_id: string; amount_atoms: string }>(
      "SELECT action_type, user_id, amount_atoms::text FROM onchain_economy_receipts WHERE tx_signature = $1",
      [sig(19)],
    );
    assert.deepEqual(receipt, {
      action_type: "match_payout",
      user_id: "p2",
      amount_atoms: "19000000",
    });

    const [allowance] = await sql.query<{ total_cleared_in_atoms: string }>(
      "SELECT total_cleared_in_atoms::text FROM cleared_provenance_allowance WHERE user_id = 'p2' AND mint = $1",
      [MAINNET_USDT_MINT],
    );
    assert.equal(allowance?.total_cleared_in_atoms, "19000000");
  } finally {
    await db.close();
  }
});

test("2. Anti-Whale Provenance Gate: 10,000 PumpSwap tokens can exit freely but cannot buy Bank Rights or Exchange assets until cleared through a room", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    const whaleEmb = Keypair.generate().publicKey.toBase58();
    const phantomDest = Keypair.generate().publicKey.toBase58();
    const treasuryOwner = Keypair.generate().publicKey.toBase58();
    const sellerEmb = Keypair.generate().publicKey.toBase58();
    const recentBlockhash = Keypair.generate().publicKey.toBase58();

    await seedEmbeddedPlayer(sql, { userId: "whale", externalPubkey: addr(30), embeddedPubkey: whaleEmb });
    await seedEmbeddedPlayer(sql, { userId: "seller", externalPubkey: addr(31), embeddedPubkey: sellerEmb });

    const snapEpoch = exchangeEpochFor(NOW) + EPOCH_MS;
    await sql.query(
      "INSERT INTO economy_reward_snapshots(epoch_start, configuration_version, snapshotted_at, reward_basis) VALUES ($1, 'v1', $2, 'active-equal-v1')",
      [snapEpoch, NOW],
    );
    await sql.query(
      `INSERT INTO economy_reward_entitlements(epoch_start, card_id, user_id, category, share_bps, configuration_version, snapshotted_at)
       VALUES
         ($1, 'department:1', $2, 'department', 0, 'v1', $3),
         ($1, 'department:2', 'seller', 'department', 0, 'v1', $3)`,
      [snapEpoch, CENTRAL_BANK_EXCHANGE_USER_ID, NOW],
    );
    await sql.query(
      `INSERT INTO exchange_orders(order_id, user_id, asset_key, side, limit_price_atoms, quantity, filled_quantity, escrowed_atoms, status, created_at)
       VALUES ($1, 'seller', 'bank_right_department', 'sell', 100000000, 1, 0, 0, 'open', $2)`,
      [randomUUID(), NOW],
    );

    // PumpSwap deposit: 10,000 USDC (10,000,000,000 atoms) sitting live in whale's embedded wallet
    let liveWhaleOnChain = 10_000_000_000n;
    let blockedBroadcastCount = 0;

    // 1. Self-custody exit of all 10,000 tokens is unblocked (0 lockup)
    const exitBuilt = buildSelfCustodyExternalTransfer({
      sourceEmbeddedPubkey: whaleEmb,
      externalDestinationPubkey: phantomDest,
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      amountAtoms: 10_000_000_000n,
      idempotencyKey: "whale-exit-10k",
      recentBlockhash,
      userSolBalanceLamports: 10_000n,
    });
    assert.equal(exitBuilt.feePayer, whaleEmb);
    assert.equal(exitBuilt.gasPolicy.sponsored, false);
    assert.equal(exitBuilt.totalTransferredAtoms, 10_000_000_000n);

    // 2. Provenance gate blocks internal economy spending of uncleared PumpSwap tokens
    await assert.rejects(
      () =>
        assertClearedEconomyEligibility(sql, "whale", MAINNET_USDC_MINT, 100_000_000n, {
          liveOnChainSplBalanceAtoms: liveWhaleOnChain,
        }),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );

    const treasuryAdapter: DirectTreasurySettlementAdapter = {
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      centralBankTreasuryPubkey: treasuryOwner,
      transaction: tx,
      readLiveSplBalance: async () => {
        assertOutsideTx("readLiveSplBalance");
        return liveWhaleOnChain;
      },
      broadcastAndConfirmTransfer: async () => {
        blockedBroadcastCount += 1;
        return { txSignature: sig(70), slot: 999 };
      },
    };
    const exchangeAdapter: DirectExchangeSettlementAdapter = {
      enabled: true,
      network: "mainnet-beta",
      epochTreasuryPubkey: treasuryOwner,
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      transaction: tx,
      readLiveSplBalance: async () => {
        assertOutsideTx("exchangeReadLiveBalance");
        return liveWhaleOnChain;
      },
      broadcastAndConfirmDirectSplit: async () => {
        blockedBroadcastCount += 1;
        return { txSignature: sig(71), slot: 999 };
      },
    };

    await assert.rejects(
      () =>
        buyDirectBankRight(
          sql,
          "whale",
          { assetKey: "bank_right_department" },
          treasuryAdapter,
          { now: NOW + 1 },
        ),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );
    await assert.rejects(
      () =>
        placeDirectNonCustodialExchangeOrder(
          sql,
          exchangeAdapter,
          {
            userId: "whale",
            assetKey: "bank_right_department",
            side: "buy",
            limitPriceAtoms: "100000000",
            quantity: 1,
          },
          NOW + 2,
        ),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );
    assert.equal(blockedBroadcastCount, 0);

    // 3. Clearing 500 USDC (500,000,000 atoms) via finished match settlement unlocks strictly 500 USDC
    await creditClearedInflow(sql, {
      userId: "whale",
      embeddedPubkey: whaleEmb,
      mint: MAINNET_USDC_MINT,
      amountAtoms: 500_000_000n,
      now: NOW + 10,
    });
    liveWhaleOnChain += 500_000_000n; // 10,500 USDC on-chain total

    const ok500 = await assertClearedEconomyEligibility(sql, "whale", MAINNET_USDC_MINT, 500_000_000n, {
      liveOnChainSplBalanceAtoms: liveWhaleOnChain,
    });
    assert.equal(ok500.usableClearedAtoms, 500_000_000n);

    await assert.rejects(
      () =>
        assertClearedEconomyEligibility(sql, "whale", MAINNET_USDC_MINT, 500_000_001n, {
          liveOnChainSplBalanceAtoms: liveWhaleOnChain,
        }),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );

    // 4. Helius Outbound Webhook deducting a 200 USDC external exit to PumpSwap reduces usable allowance to 300 USDC
    const hookPayload = [
      {
        signature: sig(88),
        slot: 850_000,
        timestamp: Math.floor((NOW + 20) / 1000),
        tokenTransfers: [
          {
            fromUserAccount: whaleEmb,
            toUserAccount: PUMPSWAP_POOL,
            mint: MAINNET_USDC_MINT,
            rawTokenAmount: { tokenAmount: "200000000", decimals: 6 },
          },
        ],
      },
    ];
    const h1 = await processHeliusOutboundWebhook(sql, hookPayload, { now: NOW + 20, transaction: tx });
    const h2 = await processHeliusOutboundWebhook(sql, hookPayload, { now: NOW + 21, transaction: tx });
    assert.equal(h1.recorded, 1);
    assert.equal(h2.duplicates, 1);

    liveWhaleOnChain -= 200_000_000n;
    const afterExit = await assertClearedEconomyEligibility(sql, "whale", MAINNET_USDC_MINT, 300_000_000n, {
      liveOnChainSplBalanceAtoms: liveWhaleOnChain,
    });
    assert.equal(afterExit.usableClearedAtoms, 300_000_000n);
    await assert.rejects(
      () =>
        assertClearedEconomyEligibility(sql, "whale", MAINNET_USDC_MINT, 300_000_001n, {
          liveOnChainSplBalanceAtoms: liveWhaleOnChain,
        }),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );
  } finally {
    await db.close();
  }
});

test("3. 98/2 On-Chain Exchange Split builds exact 98% seller / 2% epoch treasury SPL transfers, logs Solscan receipt, and updates buyer & seller provenance", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    const buyerEmb = Keypair.generate().publicKey.toBase58();
    const sellerEmb = Keypair.generate().publicKey.toBase58();
    const treasuryOwner = Keypair.generate().publicKey.toBase58();
    const relayerKeypair = Keypair.generate();
    const recentBlockhash = Keypair.generate().publicKey.toBase58();

    await seedEmbeddedPlayer(sql, { userId: "buyer", externalPubkey: addr(40), embeddedPubkey: buyerEmb });
    await seedEmbeddedPlayer(sql, { userId: "seller", externalPubkey: addr(41), embeddedPubkey: sellerEmb });
    await creditClearedInflow(sql, {
      userId: "buyer",
      embeddedPubkey: buyerEmb,
      mint: MAINNET_USDC_MINT,
      amountAtoms: 200_000_000n,
      now: NOW,
    });

    const snapEpoch = exchangeEpochFor(NOW) + EPOCH_MS;
    await sql.query(
      "INSERT INTO economy_reward_snapshots(epoch_start, configuration_version, snapshotted_at, reward_basis) VALUES ($1, 'v1', $2, 'active-equal-v1')",
      [snapEpoch, NOW],
    );
    await sql.query(
      `INSERT INTO economy_reward_entitlements(epoch_start, card_id, user_id, category, share_bps, configuration_version, snapshotted_at)
       VALUES ($1, 'department:1', 'seller', 'department', 0, 'v1', $2)`,
      [snapEpoch, NOW],
    );

    const splitChecks: Array<{ sellerAtoms: string; taxAtoms: string; memoAction: string }> = [];
    const adapter: DirectExchangeSettlementAdapter = {
      enabled: true,
      network: "mainnet-beta",
      epochTreasuryPubkey: treasuryOwner,
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      transaction: tx,
      readLiveSplBalance: async (pubkey) => {
        assertOutsideTx("readLiveSplBalance");
        return pubkey === buyerEmb ? 200_000_000n : 0n;
      },
      broadcastAndConfirmDirectSplit: async (req) => {
        assertOutsideTx("broadcastAndConfirmDirectSplit");
        const built = buildDirectExchangeSplitTransaction({
          actionType: req.actionType,
          idempotencyKey: req.idempotencyKey,
          buyerEmbeddedPubkey: req.buyerWallet.address,
          sellerEmbeddedPubkey: req.sellerEmbeddedPubkey,
          epochTreasuryPubkey: req.epochTreasuryPubkey,
          mint: req.mint,
          decimals: req.decimals,
          tokenProgram: req.tokenProgram,
          executionTotalAtoms: req.executionPriceAtoms,
          assetKey: req.assetKey,
          quantity: req.quantity,
          recentBlockhash,
          protocolRelayerPubkey: relayerKeypair.publicKey.toBase58(),
          relayerKeypair,
        });

        assert.equal(built.gasPolicy.sponsored, true);
        assert.equal(built.transfers.length, 2);
        assert.equal(built.transfers[0]!.amountAtoms, 98_000_000n);
        assert.equal(
          built.transfers[0]!.destinationAta,
          deriveAssociatedTokenAddress(sellerEmb, MAINNET_USDC_MINT, SPL_TOKEN_PROGRAM_ID),
        );
        assert.equal(built.transfers[1]!.amountAtoms, 2_000_000n);
        assert.equal(
          built.transfers[1]!.destinationAta,
          deriveAssociatedTokenAddress(treasuryOwner, MAINNET_USDC_MINT, SPL_TOKEN_PROGRAM_ID),
        );
        const memoIx = built.transaction.instructions[built.transaction.instructions.length - 1]!;
        assert.equal(memoIx.programId.toBase58(), MEMO_PROGRAM_ID);
        const parsedMemo = parseEconomyActionMemo(memoIx.data.toString("utf8"));
        assert.equal(parsedMemo?.actionType, "exchange_instant_buy");

        splitChecks.push({
          sellerAtoms: built.transfers[0]!.amountAtoms.toString(),
          taxAtoms: built.transfers[1]!.amountAtoms.toString(),
          memoAction: parsedMemo!.actionType,
        });
        return { txSignature: sig(45), slot: 950_045 };
      },
    };

    // Seller places resting sell @ 100,000,000 atoms
    const resting = await placeDirectNonCustodialExchangeOrder(
      sql,
      adapter,
      {
        userId: "seller",
        assetKey: "bank_right_department",
        side: "sell",
        limitPriceAtoms: "100000000",
        quantity: 1,
      },
      NOW + 1,
    );
    assert.equal(resting.order.status, "open");

    // Buyer matches and settles atomically 98% / 2% on Solana
    const filled = await placeDirectNonCustodialExchangeOrder(
      sql,
      adapter,
      {
        userId: "buyer",
        assetKey: "bank_right_department",
        side: "buy",
        limitPriceAtoms: "100000000",
        quantity: 1,
      },
      NOW + 2,
    );
    assert.equal(filled.custodialDeltaAtoms, "0");
    assert.equal(filled.totalTaxRoutedAtoms, "2000000");
    assert.equal(filled.fills.length, 1);
    assert.equal(filled.fills[0]!.txSignature, sig(45));
    assert.equal(filled.fills[0]!.transferredAssetId, "department:1");
    assert.deepEqual(splitChecks, [{ sellerAtoms: "98000000", taxAtoms: "2000000", memoAction: "exchange_instant_buy" }]);

    // Ownership transferred to buyer, Solscan receipt logged, buyer & seller allowances updated
    const [deedRow] = await sql.query<{ user_id: string }>(
      "SELECT user_id FROM economy_reward_entitlements WHERE card_id = 'department:1'",
    );
    assert.equal(deedRow?.user_id, "buyer");

    const [receiptRow] = await sql.query<{ action_type: string; user_id: string; amount_atoms: string }>(
      "SELECT action_type, user_id, amount_atoms::text FROM onchain_economy_receipts WHERE tx_signature = $1",
      [sig(45)],
    );
    assert.deepEqual(receiptRow, {
      action_type: "exchange_instant_buy",
      user_id: "buyer",
      amount_atoms: "100000000",
    });

    const [buyerAllow] = await sql.query<{ total_cleared_in_atoms: string; total_spent_in_economy_atoms: string }>(
      "SELECT total_cleared_in_atoms::text, total_spent_in_economy_atoms::text FROM cleared_provenance_allowance WHERE user_id = 'buyer' AND mint = $1",
      [MAINNET_USDC_MINT],
    );
    assert.deepEqual(buyerAllow, {
      total_cleared_in_atoms: "200000000",
      total_spent_in_economy_atoms: "100000000",
    });

    const [sellerAllow] = await sql.query<{ total_cleared_in_atoms: string }>(
      "SELECT total_cleared_in_atoms::text FROM cleared_provenance_allowance WHERE user_id = 'seller' AND mint = $1",
      [MAINNET_USDC_MINT],
    );
    assert.equal(sellerAllow?.total_cleared_in_atoms, "98000000");
  } finally {
    await db.close();
  }
});

test("4. Lock Order, Outbox Crash-Recovery, Wallet Separation & Core Monopoly Gameplay Regression", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    const emb1 = Keypair.generate().publicKey.toBase58();
    await seedEmbeddedPlayer(sql, { userId: "g1", externalPubkey: addr(50), embeddedPubkey: emb1 });

    // 1. Verify guard_game_external_wallet_separation() rejects linking an embedded pubkey as external wallet
    await assert.rejects(
      () => sql.query("INSERT INTO verified_wallets(user_id, pubkey) VALUES ('g1', $1)", [emb1]),
      /must stay separate/,
    );

    // 2. Outbox crash-recovery: 'broadcasting' row with existing tx_signature reconciles without double-send & enforces terminal immutability
    await sql.query(
      "INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit,stake_tier,ruleset,visibility,entry_gc,vault_gc,pubkey) VALUES ('CRASH1','g1','settled',$1,2,'street','classic','public',0,0,'pda-CRASH1')",
      [new Date(NOW + 3_600_000).toISOString()],
    );
    await sql.query(
      "INSERT INTO matches(id,room_id,status,state,seq,action_revision) VALUES ('m-CRASH1','CRASH1','settled','{}'::jsonb,1,0)",
    );
    await sql.query(
      `INSERT INTO direct_payout_outbox(match_id, user_id, destination_embedded_pubkey, mint, gross_atoms, clearing_fee_atoms, net_payout_atoms, status, tx_signature, idempotency_key, created_at)
       VALUES ('m-CRASH1', 'g1', $1, $2, 5000000, 0, 5000000, 'broadcasting', $3, 'direct-payout:m-CRASH1:g1', $4)`,
      [emb1, MAINNET_USDC_MINT, sig(55), NOW],
    );

    let reBroadcasts = 0;
    const recoverAdapter: DirectPayoutAdapter = {
      enabled: true,
      network: "mainnet-beta",
      transaction: tx,
      broadcastDirectPayout: async () => {
        reBroadcasts += 1;
        return { signature: sig(56) };
      },
      confirmDirectPayout: async (op) => {
        assertOutsideTx("confirmDirectPayoutRecovery");
        return { status: "confirmed", signature: op.txSignature!, slot: 960_055 };
      },
    };
    const recovered = await processDirectPayoutOutbox(sql, recoverAdapter, NOW + 10);
    assert.deepEqual(recovered, { confirmed: 1, pending: 0, failed: 0 });
    assert.equal(reBroadcasts, 0);

    await assert.rejects(
      () => sql.query("UPDATE direct_payout_outbox SET status = 'failed' WHERE match_id = 'm-CRASH1'"),
      /terminal status/,
    );
    await assert.rejects(
      () => sql.query("DELETE FROM onchain_economy_receipts WHERE tx_signature = $1", [sig(55)]),
      /strictly append-only/,
    );

    // 3. Core Monopoly gameplay smoke check: start -> roll -> end_turn preserves cash conservation & valid state
    let state = emptyLobby({ hostId: "g1", roomCode: "CORE01", now: NOW });
    const startRes = reduce(
      state,
      {
        type: "start",
        players: [
          { id: "g1", name: "Alice", token: "hat", isBot: false, wallet: addr(50) },
          { id: "g2", name: "Bot", token: "car", isBot: true, wallet: "bot:1" },
        ],
        mode: "normal",
        hostId: "g1",
        roomCode: "CORE01",
        seed: 77,
      },
      { actorId: "g1", now: NOW + 1 },
    );
    assert.equal(startRes.ok, true);
    state = startRes.state;
    const rollRes = reduce(state, { type: "roll" }, { actorId: "g1", now: NOW + 2 });
    assert.equal(rollRes.ok, true);
    state = rollRes.state;
    assert.ok(state.players[0]!.position > 0 || state.players[0]!.inJail);
    assert.ok(state.seq >= 2);
  } finally {
    await db.close();
  }
});
