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
  buildAndSponsorSplTransfer,
  buildSelfCustodyExternalTransfer,
  EmbeddedSignerError,
  ESTIMATED_SOL_BASE_FEE_LAMPORTS,
  parseEconomyActionMemo,
  shouldSponsorGas,
} from "../solana/embedded-signer.server.ts";
import type { WagerRpc } from "../solana/helius-wagers.server.ts";
import {
  MAINNET_USDC_MINT,
  MAINNET_USDT_MINT,
  MEMO_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
} from "../solana/spl-transfer.ts";
import { configureEconomyAsset } from "./automation.server.ts";
import {
  acceptTopEscrowedBid,
  BoardwalkExchangeError,
  buildExchangeBidAcceptReleaseTransaction,
  buildExchangeBidCancelRefundTransaction,
  buildExchangeBidEscrowDepositTransaction,
  cancelEscrowedFloorBid,
  exchangeEpochFor,
  listAssetForInstantBuy,
  placeEscrowedFloorBid,
  type DirectExchangeSettlementAdapter,
  type ExchangeBidEscrowAdapter,
} from "./boardwalk-exchange.server.ts";
import { initializeCentralBankVault } from "./central-bank-drip.server.ts";
import {
  buildDirectForeclosureTransaction,
  CreditBureauError,
  executeForeclosure,
  openCreditPosition,
  sweepOverdueMortgages,
  type DirectTreasurySettlementAdapter,
} from "./credit-bureau.server.ts";
import { processDirectPayoutOutbox, type DirectPayoutAdapter } from "./direct-payout-worker.server.ts";
import { escrowService } from "./escrow.server.ts";
import { EconomyFundsError } from "./feature-purchases.server.ts";
import { initializeGameCurrency, recordGameCurrency } from "./game-currency.server.ts";
import { creditClearedInflow, getUsableClearedAllowance } from "./provenance-allowance.server.ts";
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

const NOW = 1_900_000_000_000;
const ESCROW_PROGRAM = Keypair.generate().publicKey.toBase58();
const NATIVE_MINT = "So11111111111111111111111111111111111111112";
const EPOCH_TREASURY = Keypair.generate().publicKey.toBase58();
const RELAYER = Keypair.generate();

const addr = (n: number) => new PublicKey(new Uint8Array(32).fill(n)).toBase58();
const sig = (n: number) =>
  "1".repeat(63) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[n % 58];

async function setupFinalDb() {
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
    clearedAtoms?: bigint;
    mint?: string;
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
  if (opts.clearedAtoms && opts.clearedAtoms > 0n) {
    await creditClearedInflow(sql, {
      userId: opts.userId,
      embeddedPubkey: opts.embeddedPubkey,
      mint: opts.mint ?? MAINNET_USDC_MINT,
      amountAtoms: opts.clearedAtoms,
      now: NOW - 10,
    });
  }
}

test("1. Zero Idle Custody: settled funded matches pay directly to player_embedded_wallets.pubkey via direct_payout_outbox with 0 basket_entitlements IOUs", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupFinalDb();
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
          slot: 201,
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
          sourceSlot: 201,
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
          slot: 201,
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

    const roomId = "FINAL1";
    const matchId = "m-FINAL1";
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

    const settled = await tx((s) =>
      settleFundedClearingMatch(s, {
        roomId,
        matchId,
        state: ended,
        now: NOW + 35,
        requireEmbeddedPayoutWallets: true,
      }),
    );
    assert.equal(settled.alreadySettled, false);
    if (!settled.alreadySettled) {
      assert.equal(settled.outcome.directPayoutsQueued, 1);
    }

    const [entitlementsCount] = await sql.query<{ cnt: string }>(
      "SELECT count(*)::text AS cnt FROM basket_entitlements",
    );
    assert.equal(entitlementsCount?.cnt, "0");

    const payoutAdapter: DirectPayoutAdapter = {
      enabled: true,
      network: "mainnet-beta",
      transaction: tx,
      broadcastDirectPayout: async (op) => {
        assertOutsideTx("broadcastDirectPayout");
        assert.equal(op.destinationEmbeddedPubkey, emb2);
        assert.equal(op.netPayoutAtoms, "19000000");
        return { signature: sig(30) };
      },
      confirmDirectPayout: async (op) => {
        assertOutsideTx("confirmDirectPayout");
        return { status: "confirmed", signature: op.txSignature!, slot: 880_001 };
      },
    };
    const processed = await processDirectPayoutOutbox(sql, payoutAdapter, NOW + 40);
    assert.deepEqual(processed, { confirmed: 1, pending: 0, failed: 0 });

    const [outbox] = await sql.query<{ status: string; destination_embedded_pubkey: string; tx_signature: string }>(
      "SELECT status, destination_embedded_pubkey, tx_signature FROM direct_payout_outbox WHERE match_id = $1",
      [matchId],
    );
    assert.deepEqual(outbox, {
      status: "confirmed",
      destination_embedded_pubkey: emb2,
      tx_signature: sig(30),
    });

    const usable = await getUsableClearedAllowance(sql, "p2", MAINNET_USDT_MINT);
    assert.equal(usable.usableAllowanceAtoms, 19_000_000n);
  } finally {
    await db.close();
  }
});

test("2. Strict Outbound Provenance: winning 1,000 grants 1,000 allowance; Helius outbound of 600 to Phantom drops allowance to 400 idempotently", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupFinalDb();
  try {
    const embWallet = Keypair.generate().publicKey.toBase58();
    const phantomWallet = Keypair.generate().publicKey.toBase58();
    const escrowProgram = Keypair.generate().publicKey.toBase58();

    await sql.query(
      "INSERT INTO economy_asset_config(id,network,mint,escrow_program) VALUES (1,'mainnet-beta',$1,$2)",
      [MAINNET_USDC_MINT, escrowProgram],
    );
    await seedEmbeddedPlayer(sql, {
      userId: "winner-1k",
      externalPubkey: addr(15),
      embeddedPubkey: embWallet,
      clearedAtoms: 1_000_000_000n, // 1,000.000000 tokens
      mint: MAINNET_USDC_MINT,
    });

    let liveOnChainBalance = 1_000_000_000n;
    const readLive = async () => {
      assertOutsideTx("readLiveSplBalance");
      return liveOnChainBalance;
    };

    const initialGate = await assertClearedEconomyEligibility(sql, "winner-1k", MAINNET_USDC_MINT, 1_000_000_000n, {
      readLiveSplBalance: readLive,
    });
    assert.equal(initialGate.usableAtoms, 1_000_000_000n);

    // Simulate Helius outbound webhook: user sends 600 tokens (600_000_000 atoms) to external Phantom wallet
    liveOnChainBalance = 400_000_000n;
    const outboundSig = sig(44);
    const webhookPayload = [
      {
        signature: outboundSig,
        slot: 990_010,
        timestamp: Math.floor(NOW / 1000),
        tokenTransfers: [
          {
            fromUserAccount: embWallet,
            toUserAccount: phantomWallet,
            mint: MAINNET_USDC_MINT,
            rawTokenAmount: { tokenAmount: "600000000", decimals: 6 },
          },
        ],
      },
    ];

    const firstDelivery = await tx((s) => processHeliusOutboundWebhook(s, webhookPayload, { now: NOW + 10 }));
    assert.deepEqual(firstDelivery, { processed: 1, recorded: 1, duplicates: 0, ignored: 0 });

    // Replaying identical webhook tx_signature must be strictly idempotent
    const replayDelivery = await tx((s) => processHeliusOutboundWebhook(s, webhookPayload, { now: NOW + 20 }));
    assert.deepEqual(replayDelivery, { processed: 1, recorded: 0, duplicates: 1, ignored: 0 });

    const usableAfter = await getUsableClearedAllowance(sql, "winner-1k", MAINNET_USDC_MINT);
    assert.equal(usableAfter.totalClearedInAtoms, 1_000_000_000n);
    assert.equal(usableAfter.totalExitedExternalAtoms, 600_000_000n);
    assert.equal(usableAfter.usableAllowanceAtoms, 400_000_000n);

    // Gate permits <= 400 tokens and blocks 400 + 1 atom
    const exactOk = await assertClearedEconomyEligibility(sql, "winner-1k", MAINNET_USDC_MINT, 400_000_000n, {
      readLiveSplBalance: readLive,
    });
    assert.equal(exactOk.usableAtoms, 400_000_000n);

    await assert.rejects(
      () =>
        assertClearedEconomyEligibility(sql, "winner-1k", MAINNET_USDC_MINT, 400_000_001n, {
          readLiveSplBalance: readLive,
        }),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );
  } finally {
    await db.close();
  }
});

test("3. Hybrid Exchange Escrowed Bids: place bid locks Escrow SPL, accept splits 98% seller / 2% epoch treasury, cancel refunds without gas sponsorship", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupFinalDb();
  try {
    const bidEscrowPubkey = Keypair.generate().publicKey.toBase58();
    const recentBlockhash = Keypair.generate().publicKey.toBase58();
    const sellerEmb = Keypair.generate().publicKey.toBase58();
    const buyerAEmb = Keypair.generate().publicKey.toBase58();
    const buyerBEmb = Keypair.generate().publicKey.toBase58();

    await seedEmbeddedPlayer(sql, { userId: "seller-x", externalPubkey: addr(21), embeddedPubkey: sellerEmb });
    await seedEmbeddedPlayer(sql, {
      userId: "bidder-a",
      externalPubkey: addr(22),
      embeddedPubkey: buyerAEmb,
      clearedAtoms: 300_000_000n,
    });
    await seedEmbeddedPlayer(sql, {
      userId: "bidder-b",
      externalPubkey: addr(23),
      embeddedPubkey: buyerBEmb,
      clearedAtoms: 300_000_000n,
    });

    const openEpoch = exchangeEpochFor(NOW);
    await sql.query(
      "INSERT INTO economy_reward_snapshots(epoch_start, configuration_version, snapshotted_at, reward_basis) VALUES ($1, 'v1', $2, 'active-equal-v1')",
      [openEpoch, openEpoch - 1],
    );
    await sql.query(
      "INSERT INTO economy_reward_entitlements(epoch_start, card_id, user_id, category, share_bps, configuration_version, snapshotted_at) VALUES ($1, 'executive:9', 'seller-x', 'executive', 0, 'v1', $2)",
      [openEpoch, openEpoch - 1],
    );

    let seqNo = 50;
    const bidAdapter: ExchangeBidEscrowAdapter = {
      enabled: true,
      network: "mainnet-beta",
      bidEscrowPubkey,
      epochTreasuryPubkey: EPOCH_TREASURY,
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      transaction: tx,
      readLiveSplBalance: async () => {
        assertOutsideTx("readLiveSplBalance");
        return 300_000_000n;
      },
      broadcastAndConfirmBidEscrowDeposit: async (req) => {
        assertOutsideTx("broadcastAndConfirmBidEscrowDeposit");
        const built = buildExchangeBidEscrowDepositTransaction({
          idempotencyKey: req.idempotencyKey,
          buyerEmbeddedPubkey: req.buyerWallet.address,
          bidEscrowPubkey: req.bidEscrowPubkey,
          mint: req.mint,
          decimals: req.decimals,
          bidPriceAtoms: req.bidPriceAtoms,
          assetKey: req.assetKey,
          recentBlockhash,
          userSolBalanceLamports: 25_000n,
        });
        assert.equal(built.gasPolicy.sponsored, false);
        assert.equal(built.transfers[0]!.recipientOwner, bidEscrowPubkey);
        seqNo += 1;
        return { txSignature: sig(seqNo), slot: 960_000 + seqNo };
      },
      releaseBidEscrowSplit: async (req) => {
        assertOutsideTx("releaseBidEscrowSplit");
        const built = buildExchangeBidAcceptReleaseTransaction({
          idempotencyKey: req.idempotencyKey,
          bidId: req.bidId,
          bidEscrowPubkey: req.bidEscrowPubkey,
          sellerEmbeddedPubkey: req.sellerEmbeddedPubkey,
          epochTreasuryPubkey: req.epochTreasuryPubkey,
          mint: req.mint,
          decimals: req.decimals,
          bidPriceAtoms: req.bidPriceAtoms,
          assetKey: req.assetKey,
          recentBlockhash,
          relayerKeypair: RELAYER,
        });
        assert.equal(built.gasPolicy.sponsored, true);
        assert.equal(built.transfers[0]!.amountAtoms, req.sellerNetAtoms);
        assert.equal(built.transfers[1]!.amountAtoms, req.epochTaxAtoms);
        const memoIx = built.transaction.instructions.find((ix) => ix.programId.toBase58() === MEMO_PROGRAM_ID)!;
        assert.equal(parseEconomyActionMemo(new TextDecoder().decode(memoIx.data))?.actionType, "exchange_bid_accept");
        seqNo += 1;
        return { txSignature: sig(seqNo), slot: 960_000 + seqNo };
      },
      refundCancelledBidEscrow: async (req) => {
        assertOutsideTx("refundCancelledBidEscrow");
        const built = buildExchangeBidCancelRefundTransaction({
          idempotencyKey: req.idempotencyKey,
          bidId: req.bidId,
          bidEscrowPubkey: req.bidEscrowPubkey,
          buyerEmbeddedPubkey: req.buyerEmbeddedPubkey,
          mint: req.mint,
          decimals: req.decimals,
          bidPriceAtoms: req.bidPriceAtoms,
          assetKey: req.assetKey,
          recentBlockhash,
          protocolRelayerPubkey: RELAYER.publicKey.toBase58(),
          userSolBalanceLamports: req.userSolBalanceLamports,
        });
        assert.equal(built.gasPolicy.sponsored, false);
        seqNo += 1;
        return { txSignature: sig(seqNo), slot: 960_000 + seqNo, gasSponsored: false };
      },
    };

    const bidA = await placeEscrowedFloorBid(
      sql,
      bidAdapter,
      { buyerUserId: "bidder-a", assetKey: "bank_right_executive", bidPriceAtoms: "150000000" },
      NOW,
    );
    const bidB = await placeEscrowedFloorBid(
      sql,
      bidAdapter,
      { buyerUserId: "bidder-b", assetKey: "bank_right_executive", bidPriceAtoms: "200000000" },
      NOW + 5,
    );

    const accepted = await acceptTopEscrowedBid(
      sql,
      bidAdapter,
      { sellerUserId: "seller-x", assetKey: "bank_right_executive" },
      NOW + 10,
    );
    assert.equal(accepted.bid.bidId, bidB.bid.bidId);
    assert.equal(accepted.sellerNetAtoms, "196000000");
    assert.equal(accepted.taxAtoms, "4000000");
    assert.equal(accepted.transferredAssetId, "executive:9");

    const [acceptReceipt] = await sql.query<{ action_type: string; amount_atoms: string }>(
      "SELECT action_type, amount_atoms::text FROM onchain_economy_receipts WHERE tx_signature = $1",
      [accepted.txSignature],
    );
    assert.deepEqual(acceptReceipt, { action_type: "exchange_bid_accept", amount_atoms: "200000000" });

    const cancelled = await cancelEscrowedFloorBid(
      sql,
      bidAdapter,
      { buyerUserId: "bidder-a", bidId: bidA.bid.bidId, userSolBalanceLamports: 25_000n },
      NOW + 15,
    );
    assert.equal(cancelled.bid.status, "cancelled");
    assert.equal(cancelled.refundedAtoms, "150000000");
    assert.equal(cancelled.gasSponsored, false);
  } finally {
    await db.close();
  }
});

test("4. Model B-Only Enforcement: unsecured loans rejected, collateral frozen, overdue lists on foreclosure_listings & liquidation restores Vault 100%", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupFinalDb();
  try {
    const treasuryOwner = Keypair.generate().publicKey.toBase58();
    const recentBlockhash = Keypair.generate().publicKey.toBase58();
    const borrowerEmb = Keypair.generate().publicKey.toBase58();
    const liqEmb = Keypair.generate().publicKey.toBase58();
    const noDeedEmb = Keypair.generate().publicKey.toBase58();

    await configureEconomyAsset(sql, {
      network: "mainnet-beta",
      mint: MAINNET_USDC_MINT,
      escrowProgram: ESCROW_PROGRAM,
    });
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: MAINNET_USDC_MINT,
        initialReserveAtoms: 300_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    await seedEmbeddedPlayer(sql, {
      userId: "no-deed-user",
      externalPubkey: addr(30),
      embeddedPubkey: noDeedEmb,
      bankerTier: 3,
      reputationScore: 150,
    });
    await seedEmbeddedPlayer(sql, {
      userId: "borrower",
      externalPubkey: addr(31),
      embeddedPubkey: borrowerEmb,
      bankerTier: 3,
      reputationScore: 150,
    });
    await seedEmbeddedPlayer(sql, {
      userId: "liquidator",
      externalPubkey: addr(32),
      embeddedPubkey: liqEmb,
      bankerTier: 3,
      reputationScore: 150,
      clearedAtoms: 200_000_000n,
    });

    const openEpoch = exchangeEpochFor(NOW);
    await sql.query(
      "INSERT INTO economy_reward_snapshots(epoch_start, configuration_version, snapshotted_at, reward_basis) VALUES ($1, 'v1', $2, 'active-equal-v1')",
      [openEpoch, openEpoch - 1],
    );
    await sql.query(
      "INSERT INTO economy_reward_entitlements(epoch_start, card_id, user_id, category, share_bps, configuration_version, snapshotted_at) VALUES ($1, 'executive:12', 'borrower', 'executive', 0, 'v1', $2)",
      [openEpoch, openEpoch - 1],
    );

    // Reject unsecured loan without locked Bank Right or Jail Card
    await assert.rejects(
      () => tx((s) => openCreditPosition(s, "no-deed-user", 1_000_000n, "", NOW)),
      (err: unknown) => err instanceof CreditBureauError && err.code === "CREDIT_INVALID_COLLATERAL",
    );
    await assert.rejects(
      () => tx((s) => openCreditPosition(s, "no-deed-user", 1_000_000n, "executive:12", NOW)),
      (err: unknown) => err instanceof CreditBureauError && err.code === "CREDIT_COLLATERAL_UNAVAILABLE",
    );

    // Open Model B mortgage against executive:12
    const mortgage = await tx((s) =>
      openCreditPosition(s, "borrower", 25_000_000n, "executive:12", NOW),
    );
    assert.equal(mortgage.status, "active");

    const [vaultAfterOpen] = await sql.query<{ available_reserve_atoms: string }>(
      "SELECT available_reserve_atoms::text FROM central_bank_vault WHERE id = 1",
    );
    assert.equal(vaultAfterOpen?.available_reserve_atoms, "275000000");

    // Frozen collateral cannot be listed on Boardwalk Exchange while mortgaged
    const dummyExchangeAdapter: DirectExchangeSettlementAdapter = {
      enabled: true,
      network: "mainnet-beta",
      epochTreasuryPubkey: EPOCH_TREASURY,
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      transaction: tx,
      readLiveSplBalance: async () => 0n,
      broadcastAndConfirmDirectSplit: async () => ({ txSignature: sig(1), slot: 1 }),
    };
    await assert.rejects(
      () =>
        listAssetForInstantBuy(
          sql,
          dummyExchangeAdapter,
          { userId: "borrower", assetKey: "bank_right_executive", priceAtoms: "200000000" },
          NOW + 10,
        ),
      (err: unknown) => err instanceof BoardwalkExchangeError && err.code === "EXCHANGE_COLLATERAL_LOCKED",
    );

    // Default past grace_epochs -> rep penalty + listed on foreclosure_listings
    const overdueAt = mortgage.dueEpochId + 1000;
    const swept = await tx((s) => sweepOverdueMortgages(s, overdueAt));
    assert.equal(swept.listedCount, 1);
    const listing = swept.listings[0]!;

    const [repAfter] = await sql.query<{ reputation_score: number }>(
      "SELECT reputation_score FROM wallets WHERE user_id = 'borrower'",
    );
    assert.equal(repAfter!.reputation_score, 90); // 150 - 60

    const treasuryAdapter: DirectTreasurySettlementAdapter = {
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
      centralBankTreasuryPubkey: treasuryOwner,
      transaction: tx,
      readLiveSplBalance: async () => {
        assertOutsideTx("readLiveSplBalance");
        return 200_000_000n;
      },
      broadcastAndConfirmTransfer: async (req) => {
        assertOutsideTx("broadcastAndConfirmTransfer");
        const built = buildDirectForeclosureTransaction({
          liquidatorEmbeddedPubkey: req.payerWallet.address,
          centralBankTreasuryPubkey: req.centralBankTreasuryPubkey,
          mint: req.mint,
          decimals: req.decimals,
          debtPayoffAtoms: req.amountAtoms,
          idempotencyKey: req.idempotencyKey,
          recentBlockhash,
          protocolRelayerPubkey: RELAYER.publicKey.toBase58(),
          relayerKeypair: RELAYER,
          listingId: req.listingId!,
          assetKey: req.assetKey,
        });
        assert.equal(built.gasPolicy.sponsored, true);
        assert.equal(built.totalTransferredAtoms, req.amountAtoms);
        return { txSignature: sig(77), slot: 970_001 };
      },
    };

    const settled = await executeForeclosure(sql, "liquidator", listing.listingId, treasuryAdapter, {
      now: overdueAt + 10,
    });
    assert.equal(settled.collateralRightId, "executive:12");
    assert.equal(settled.transferredOpenEntitlements, 1);

    // Central Bank Vault is restored 100% whole (initial 300M - 25M principal + principal + accrued fees >= 300M)
    const [vaultAfterLiquidation] = await sql.query<{ available_reserve_atoms: string }>(
      "SELECT available_reserve_atoms::text FROM central_bank_vault WHERE id = 1",
    );
    assert.ok(BigInt(vaultAfterLiquidation!.available_reserve_atoms) >= 300_000_000n);
  } finally {
    await db.close();
  }
});

test("5. Gas Guardrails & Lock Order: external sends and bid cancels forbid relayer gas sponsorship", () => {
  const userWallet = Keypair.generate().publicKey.toBase58();
  const externalPhantom = Keypair.generate().publicKey.toBase58();
  const bidEscrow = Keypair.generate().publicKey.toBase58();
  const blockhash = Keypair.generate().publicKey.toBase58();

  for (const sponsored of [
    "match_payout",
    "backing_payout",
    "exchange_instant_buy",
    "exchange_bid_accept",
    "bank_right_buy",
    "foreclosure",
    "epoch_claim",
  ]) {
    assert.equal(shouldSponsorGas(sponsored), true, `${sponsored} must be sponsored`);
  }

  for (const userPaid of ["send_to_external_wallet", "external_wallet_withdrawal", "exchange_bid_cancel"]) {
    assert.equal(shouldSponsorGas(userPaid), false, `${userPaid} must NEVER be sponsored`);
  }

  assert.throws(
    () =>
      buildAndSponsorSplTransfer({
        actionType: "send_to_external_wallet",
        idempotencyKey: "guard-ext-1",
        sourceOwner: userWallet,
        destinationOwner: externalPhantom,
        amountAtoms: 1_000_000n,
        label: "external_exit",
        mint: MAINNET_USDC_MINT,
        decimals: 6,
        recentBlockhash: blockhash,
        sponsorGas: true,
        protocolRelayerPubkey: RELAYER.publicKey.toBase58(),
        relayerKeypair: RELAYER,
      }),
    (err: unknown) => err instanceof EmbeddedSignerError && err.code === "GAS_SPONSORSHIP_FORBIDDEN",
  );

  const validExit = buildSelfCustodyExternalTransfer({
    sourceEmbeddedPubkey: userWallet,
    externalDestinationPubkey: externalPhantom,
    mint: MAINNET_USDC_MINT,
    decimals: 6,
    amountAtoms: 1_000_000n,
    idempotencyKey: "guard-ext-2",
    recentBlockhash: blockhash,
    userSolBalanceLamports: ESTIMATED_SOL_BASE_FEE_LAMPORTS + 10_000n,
  });
  assert.equal(validExit.gasPolicy.sponsored, false);
  assert.equal(validExit.gasPolicy.mode, "user_sol");
  assert.equal(validExit.feePayer, userWallet);

  assert.throws(
    () =>
      buildExchangeBidCancelRefundTransaction({
        idempotencyKey: "guard-cancel-1",
        bidId: "bid-1",
        bidEscrowPubkey: bidEscrow,
        buyerEmbeddedPubkey: userWallet,
        mint: MAINNET_USDC_MINT,
        decimals: 6,
        bidPriceAtoms: 10_000_000n,
        assetKey: "bank_right_department",
        recentBlockhash: blockhash,
        protocolRelayerPubkey: RELAYER.publicKey.toBase58(),
        requestedFeePayer: RELAYER.publicKey.toBase58(),
      }),
    (err: unknown) => err instanceof EmbeddedSignerError && err.code === "GAS_SPONSORSHIP_FORBIDDEN",
  );
});
