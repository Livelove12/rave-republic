import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { Keypair } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { pendingMigrations } from "../../../scripts/migration-plan.mjs";
import { parseEconomyActionMemo } from "../solana/embedded-signer.server.ts";
import {
  deriveAssociatedTokenAddress,
  MAINNET_USDC_MINT,
  MEMO_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
} from "../solana/spl-transfer.ts";
import {
  readEconomyAccount,
  runEconomyAutomation,
  snapshotRewardEntitlements,
  type AutomationAdapters,
} from "./automation.server.ts";
import {
  BoardwalkExchangeError,
  exchangeEpochFor,
  getUserSellableBankRightCount,
  placeExchangeOrder,
} from "./boardwalk-exchange.server.ts";
import type { Card } from "./cards.ts";
import { initializeCentralBankVault } from "./central-bank-drip.server.ts";
import {
  applyFirstLienSweep,
  buildDirectForeclosureTransaction,
  buildModelBMortgageDisbursementTransaction,
  CREDIT_REPAYMENT_REPUTATION_BOOST,
  CreditBureauError,
  executeForeclosure,
  getCreditTermsForTier,
  getModelBTerms,
  listOpenForeclosureListings,
  MODEL_B_FORECLOSURE_REPUTATION_PENALTY,
  openCreditPosition,
  openModelBMortgage,
  readUserCreditBureauStatus,
  repayCreditPosition,
  resolveEffectiveBankerTier,
  sweepOverdueMortgages,
  type DirectTreasurySettlementAdapter,
  type ModelBMortgageDisbursementAdapter,
} from "./credit-bureau.server.ts";
import { EconomyFundsError } from "./feature-purchases.server.ts";
import { ECONOMY_POLICY } from "./policy.ts";
import { creditClearedInflow } from "./provenance-allowance.server.ts";

const NOW = 1_850_000_000_000;
const EPOCH = ECONOMY_POLICY.rewardEpochMs;
const sig = (n: number) =>
  "1".repeat(63) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[n % 58];

async function setupCreditDb() {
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

async function seedUser(
  sql: Sql,
  opts: {
    userId: string;
    tier: number;
    rep: number;
    embeddedPubkey?: string;
    clearedAllowanceAtoms?: bigint;
    clearedAccountAtoms?: bigint;
  },
) {
  await sql.query(
    `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, true)`,
    [opts.userId, `${opts.userId}@rave.test`],
  );
  await sql.query(
    "INSERT INTO wallets(user_id, display_name, token, gc_balance, banker_tier, reputation_score) VALUES ($1,$1,'hat',0,$2,$3)",
    [opts.userId, opts.tier, opts.rep],
  );
  if (opts.clearedAccountAtoms !== undefined) {
    await sql.query(
      "INSERT INTO economy_accounts(user_id, available, eligible_winnings, reserved) VALUES ($1, $2, $2, 0)",
      [opts.userId, opts.clearedAccountAtoms.toString()],
    );
  }
  const emb = opts.embeddedPubkey ?? Keypair.generate().publicKey.toBase58();
  await sql.query(
    `UPDATE player_embedded_wallets
        SET provider_app_id = 'privy-app',
            provider_user_id = $2,
            provider_wallet_id = $3,
            address = $4,
            status = 'ready'
      WHERE player_id = $1`,
    [opts.userId, `did:privy:${opts.userId}`, `wal-${opts.userId}`, emb],
  );
  if (opts.clearedAllowanceAtoms && opts.clearedAllowanceAtoms > 0n) {
    await creditClearedInflow(sql, {
      userId: opts.userId,
      embeddedPubkey: emb,
      mint: MAINNET_USDC_MINT,
      amountAtoms: opts.clearedAllowanceAtoms,
      now: NOW - 10,
    });
  }
  return emb;
}

test("getModelBTerms and resolveEffectiveBankerTier enforce exact 4-tier overcollateralized Model B terms (and remove Model A)", () => {
  const t1 = getModelBTerms(1);
  assert.deepEqual(t1, {
    tier: 1,
    name: "Street Hustler",
    maxLtvPct: 25,
    maxLtvBps: 2500,
    feeBpsPerEpoch: 600,
    graceEpochs: 1,
    foreclosureDiscountBps: 2000,
    maxModelBPct: 25,
    maxModelBBps: 2500,
    modelBFeeBpsPerEpoch: 600,
  });

  const t2 = getModelBTerms(2);
  assert.equal(t2.name, "Landlord");
  assert.equal(t2.maxLtvPct, 40);
  assert.equal(t2.maxLtvBps, 4000);
  assert.equal(t2.feeBpsPerEpoch, 400);
  assert.equal(t2.graceEpochs, 1);
  assert.equal(t2.foreclosureDiscountBps, 1800);

  const t3 = getModelBTerms(3);
  assert.equal(t3.name, "Mogul");
  assert.equal(t3.maxLtvPct, 50);
  assert.equal(t3.feeBpsPerEpoch, 250);
  assert.equal(t3.graceEpochs, 2);
  assert.equal(t3.foreclosureDiscountBps, 1500);

  const t4 = getCreditTermsForTier(4);
  assert.equal(t4.name, "Central Banker");
  assert.equal(t4.maxLtvPct, 60);
  assert.equal(t4.feeBpsPerEpoch, 150);
  assert.equal(t4.graceEpochs, 2);
  assert.equal(t4.foreclosureDiscountBps, 1200);

  assert.equal(resolveEffectiveBankerTier(0, 0), 1);
  assert.equal(resolveEffectiveBankerTier(1, 35), 2);
  assert.equal(resolveEffectiveBankerTier(3, 10), 3);
  assert.equal(resolveEffectiveBankerTier(2, 260), 4);
});

test("openModelBMortgage freezes Bank Right & Jail Card collateral, enforces Guide Price LTV, and funds SPL directly into Room Escrow", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupCreditDb();
  try {
    const vaultPubkey = Keypair.generate().publicKey.toBase58();
    const roomEscrowPubkey = Keypair.generate().publicKey.toBase58();
    const recentBlockhash = Keypair.generate().publicKey.toBase58();

    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: MAINNET_USDC_MINT,
        initialReserveAtoms: 1_000_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    const bobEmb = await seedUser(sql, {
      userId: "bob",
      tier: 4,
      rep: 260,
      clearedAccountAtoms: 500_000_000n,
      clearedAllowanceAtoms: 500_000_000n,
    });
    await seedUser(sql, { userId: "alice", tier: 1, rep: 0, clearedAccountAtoms: 1_000_000n });
    await seedUser(sql, { userId: "jai-owner", tier: 2, rep: 40 });

    const epochStart = exchangeEpochFor(NOW + EPOCH);
    const cards: Card[] = [
      { id: "apex:1", kind: "apex", serial: 1, owner: "alice", tier: null, revision: 0, positionId: "p1", retired: false },
      { id: "apex:2", kind: "apex", serial: 2, owner: "alice", tier: null, revision: 0, positionId: "p2", retired: false },
    ];
    await tx((s) =>
      snapshotRewardEntitlements(
        s,
        { cards },
        { epochStart, configurationVersion: "v1", stakes: [{ cardId: "apex:1" }, { cardId: "apex:2" }] },
        epochStart - 1,
      ),
    );
    await sql.query(
      "INSERT INTO jail_card_circulation(card_id, owner_user_id, status, acquired_at) VALUES ('jail-frozen-1', 'jai-owner', 'held', $1)",
      [NOW],
    );

    const disburseAdapter: ModelBMortgageDisbursementAdapter = {
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      centralBankVaultPubkey: vaultPubkey,
      transaction: tx,
      broadcastAndConfirmDisbursement: async (req) => {
        assertOutsideTx("broadcastAndConfirmDisbursement");
        const built = buildModelBMortgageDisbursementTransaction({
          centralBankVaultPubkey: req.centralBankVaultPubkey,
          targetRoomEscrowPubkey: req.targetRoomEscrowPubkey,
          mint: req.mint,
          decimals: req.decimals,
          principalAtoms: req.principalAtoms,
          idempotencyKey: req.idempotencyKey,
          recentBlockhash,
          targetRoomId: req.targetRoomId,
          collateralAssetId: req.collateralAssetId,
        });
        assert.equal(built.transfers[0]!.amountAtoms, req.principalAtoms);
        assert.equal(
          built.transfers[0]!.destinationAta,
          deriveAssociatedTokenAddress(roomEscrowPubkey, MAINNET_USDC_MINT),
        );
        const memoIx = built.transaction.instructions.find((ix) => ix.programId.toBase58() === MEMO_PROGRAM_ID);
        assert.equal(parseEconomyActionMemo(new TextDecoder().decode(memoIx!.data))?.actionType, "mortgage_disburse");
        return { txSignature: sig(40), slot: 960_040 };
      },
    };

    // Tier 1 Street Hustler against Apex (Guide Price 500,000,000): max 25% LTV = 125,000,000; 125,000,001 fails
    await assert.rejects(
      () =>
        openModelBMortgage(
          sql,
          {
            userId: "alice",
            collateralAssetId: "apex:1",
            requestedAtoms: 125_000_001n,
            targetRoomId: "ROOM-M1",
            targetRoomEscrowPubkey: roomEscrowPubkey,
          },
          disburseAdapter,
          epochStart + 10,
        ),
      (err: unknown) => err instanceof CreditBureauError && err.code === "CREDIT_LIMIT_EXCEEDED",
    );

    // Originate Tier 1 mortgage on apex:1 for 50,000,000 direct into Room Escrow
    const opened = await openModelBMortgage(
      sql,
      {
        userId: "alice",
        collateralAssetId: "apex:1",
        requestedAtoms: 50_000_000n,
        targetRoomId: "ROOM-M1",
        targetRoomEscrowPubkey: roomEscrowPubkey,
      },
      disburseAdapter,
      epochStart + 20,
    );
    assert.equal(opened.collateralType, "bank_right_apex");
    assert.equal(opened.collateralAssetId, "apex:1");
    assert.equal(opened.targetRoomId, "ROOM-M1");
    assert.equal(opened.targetRoomEscrowPubkey, roomEscrowPubkey);
    assert.equal(opened.disbursementTxSignature, sig(40));
    assert.equal(opened.collateralFrozen, true);

    const [disbReceipt] = await sql.query<{ action_type: string; amount_atoms: string }>(
      "SELECT action_type, amount_atoms::text FROM onchain_economy_receipts WHERE tx_signature = $1",
      [sig(40)],
    );
    assert.deepEqual(disbReceipt, { action_type: "mortgage_disburse", amount_atoms: "50000000" });

    // Only apex:2 remains sellable (sellableCount = 1, apex:1 frozen!)
    assert.equal(await getUserSellableBankRightCount(sql, "alice", "bank_right_apex"), 1);
    await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "alice", assetKey: "bank_right_apex", side: "sell", limitPriceAtoms: 100_000_000n, quantity: 1 },
        epochStart + 30,
      ),
    );
    await tx((s) =>
      placeExchangeOrder(
        s,
        { userId: "bob", assetKey: "bank_right_apex", side: "buy", limitPriceAtoms: 100_000_000n, quantity: 1 },
        epochStart + 31,
      ),
    );
    assert.equal(bobEmb.length > 0, true);
    await assert.rejects(
      () =>
        tx((s) =>
          placeExchangeOrder(
            s,
            { userId: "alice", assetKey: "bank_right_apex", side: "sell", limitPriceAtoms: 100_000_000n, quantity: 1 },
            epochStart + 40,
          ),
        ),
      (err: unknown) => err instanceof BoardwalkExchangeError && err.code === "EXCHANGE_COLLATERAL_LOCKED",
    );

    // Tier 2 Landlord against Get Out of Jail Free (Guide 50,000,000 -> 40% LTV = 20,000,000) freezes Jail Card!
    const jailMortgage = await openModelBMortgage(
      sql,
      {
        userId: "jai-owner",
        collateralAssetId: "jail-frozen-1",
        collateralType: "get_out_of_jail_free",
        requestedAtoms: 10_000_000n,
        targetRoomId: "ROOM-M2",
        targetRoomEscrowPubkey: roomEscrowPubkey,
      },
      {
        ...disburseAdapter,
        broadcastAndConfirmDisbursement: async () => ({ txSignature: sig(41), slot: 960_041 }),
      },
      epochStart + 50,
    );
    assert.equal(jailMortgage.collateralType, "get_out_of_jail_free");
    assert.equal(jailMortgage.collateralAssetId, "jail-frozen-1");
    assert.equal(jailMortgage.feeBpsPerEpoch, 400);
    assert.equal(jailMortgage.foreclosureDiscountBps, 1800);

    // Frozen Jail Card cannot be listed on Boardwalk Exchange
    await assert.rejects(
      () =>
        tx((s) =>
          placeExchangeOrder(
            s,
            { userId: "jai-owner", assetKey: "get_out_of_jail_free", side: "sell", limitPriceAtoms: 50_000_000n, quantity: 1 },
            epochStart + 60,
          ),
        ),
      (err: unknown) => err instanceof BoardwalkExchangeError && err.code === "EXCHANGE_COLLATERAL_LOCKED",
    );
  } finally {
    await db.close();
  }
});

test("applyFirstLienSweep and repayCreditPosition repay Model B mortgages, unfreeze collateral, and boost reputation", async () => {
  const { db, sql, tx } = await setupCreditDb();
  try {
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: MAINNET_USDC_MINT,
        initialReserveAtoms: 1_000_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );
    await seedUser(sql, { userId: "alice", tier: 1, rep: 20, clearedAccountAtoms: 1_000_000n });

    const epochStart = exchangeEpochFor(NOW + EPOCH);
    const cards: Card[] = [
      { id: "apex:1", kind: "apex", serial: 1, owner: "alice", tier: null, revision: 0, positionId: "p1", retired: false },
    ];
    await tx((s) =>
      snapshotRewardEntitlements(
        s,
        { cards },
        { epochStart, configurationVersion: "v1", stakes: [{ cardId: "apex:1" }] },
        epochStart - 1,
      ),
    );

    // Tier 1 borrows 200,000 against apex:1 (600 bps/epoch = 12,000 fee -> 212,000 total debt)
    await tx((s) => openCreditPosition(s, "alice", 200_000n, "apex:1", epochStart + 10));
    assert.equal(await getUserSellableBankRightCount(sql, "alice", "bank_right_apex"), 0);

    // First-lien sweep on 500,000 match winnings -> 212,000 swept to Bank, 288,000 net returned, +15 rep, apex:1 unfrozen
    const sweep = await tx((s) => applyFirstLienSweep(s, "alice", 500_000n, epochStart + 500));
    assert.equal(sweep.outcome, "repaid_in_full");
    assert.equal(sweep.sweptToVaultAtoms, "212000");
    assert.equal(sweep.netCreditedToClearedFundsAtoms, "288000");
    assert.equal(sweep.reputationDelta, CREDIT_REPAYMENT_REPUTATION_BOOST);
    assert.equal(sweep.unlockedRightId, "apex:1");
    assert.equal(await getUserSellableBankRightCount(sql, "alice", "bank_right_apex"), 1);

    // Test voluntary repayCreditPosition at Tier 2 (20+15 = 35 Rep -> Tier 2 Landlord: 400 bps fee)
    await tx((s) => openCreditPosition(s, "alice", 300_000n, "apex:1", epochStart + 600));
    const status = await readUserCreditBureauStatus(sql, "alice", epochStart + 650);
    assert.equal(status.bankerTier, 2);
    assert.equal(status.activePosition?.totalPayoffAtoms, "312000");

    const repaid = await tx((s) => repayCreditPosition(s, "alice", epochStart + 700));
    assert.equal(repaid.outcome, "loan_repaid");
    assert.equal(repaid.paidAtoms, "312000");
    assert.equal(repaid.unlockedRightId, "apex:1");
  } finally {
    await db.close();
  }
});

test("sweepOverdueMortgages + on-chain executeForeclosure seize Bank Rights and Jail Cards at 12%-20% discount with tx_signature receipts", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupCreditDb();
  try {
    const centralBankTreasury = Keypair.generate().publicKey.toBase58();
    const relayer = Keypair.generate();
    const escrow = Keypair.generate().publicKey.toBase58();
    const recentBlockhash = Keypair.generate().publicKey.toBase58();

    await sql.query(
      "INSERT INTO economy_asset_config(id, network, mint, escrow_program) VALUES (1, 'mainnet-beta', $1, $2)",
      [MAINNET_USDC_MINT, escrow],
    );
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: MAINNET_USDC_MINT,
        initialReserveAtoms: 1_000_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    await seedUser(sql, { userId: "alice", tier: 1, rep: 25, clearedAccountAtoms: 1_000_000n });
    await seedUser(sql, { userId: "jail-borr", tier: 3, rep: 120 });
    const liqEmb = await seedUser(sql, {
      userId: "liq",
      tier: 4,
      rep: 260,
      clearedAllowanceAtoms: 500_000_000n,
    });
    await seedUser(sql, { userId: "uncleared-whale", tier: 1, rep: 0 });

    const b1 = randomUUID();
    const s1 = randomUUID();
    const epochStart = exchangeEpochFor(NOW + EPOCH);
    await sql.query(
      `INSERT INTO exchange_orders(order_id,user_id,asset_key,side,limit_price_atoms,quantity,filled_quantity,escrowed_atoms,status,created_at)
       VALUES ($1,'liq','bank_right_apex','buy',500000000,1,1,0,'filled',$3),
              ($2,'alice','bank_right_apex','sell',500000000,1,1,0,'filled',$3)`,
      [b1, s1, epochStart + 1],
    );
    await sql.query(
      `INSERT INTO exchange_trades(buy_order_id,sell_order_id,asset_key,execution_price_atoms,tax_atoms,epoch_id,executed_at)
       VALUES ($1,$2,'bank_right_apex',500000000,10000000,$3,$4)`,
      [b1, s1, epochStart, epochStart + 2],
    );

    const cards: Card[] = [
      { id: "apex:1", kind: "apex", serial: 1, owner: "alice", tier: null, revision: 0, positionId: "p1", retired: false },
    ];
    await tx((s) =>
      snapshotRewardEntitlements(
        s,
        { cards },
        { epochStart, configurationVersion: "v1", stakes: [{ cardId: "apex:1" }] },
        epochStart - 1,
      ),
    );
    await sql.query(
      "INSERT INTO jail_card_circulation(card_id, owner_user_id, status, acquired_at) VALUES ('jail-fc-1', 'jail-borr', 'held', $1)",
      [NOW],
    );

    // Open Model B mortgages for both Alice (Tier 1, apex:1) and jail-borr (Tier 3, jail-fc-1)
    const mAlice = await tx((s) => openCreditPosition(s, "alice", 250_000n, "apex:1", epochStart + 10));
    assert.equal(mAlice.dueEpochId, epochStart + EPOCH);

    const mJail = await tx((s) =>
      openCreditPosition(s, "jail-borr", 500_000n, "jail-fc-1", epochStart + 15, {
        collateralType: "get_out_of_jail_free",
      }),
    );
    assert.equal(mJail.graceEpochs, 2);
    assert.equal(mJail.foreclosureDiscountBps, 1500);

    // Advance past Tier 3 grace (2 epochs) and sweep overdue mortgages
    const sweepTime = epochStart + 2 * EPOCH + 20;
    const swept = await tx((s) => sweepOverdueMortgages(s, sweepTime));
    assert.equal(swept.listedCount, 2);

    const apexListing = swept.listings.find((l) => l.collateralRightId === "apex:1")!;
    const jailListing = swept.listings.find((l) => l.collateralRightId === "jail-fc-1")!;
    assert.equal(apexListing.discountBps, 2000);
    assert.equal(jailListing.discountBps, 1500);

    const [aliceWallet] = await sql.query<{ reputation_score: number }>(
      "SELECT reputation_score FROM wallets WHERE user_id='alice'",
    );
    assert.equal(aliceWallet?.reputation_score, Math.max(0, 25 - MODEL_B_FORECLOSURE_REPUTATION_PENALTY));

    let txSeq = 70;
    const treasuryAdapter: DirectTreasurySettlementAdapter = {
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      centralBankTreasuryPubkey: centralBankTreasury,
      transaction: tx,
      readLiveSplBalance: async (pubkey) => (pubkey === liqEmb ? 500_000_000n : 100_000_000n),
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
          relayerKeypair: relayer,
          listingId: req.listingId!,
          assetKey: req.assetKey,
        });
        assert.equal(built.gasPolicy.sponsored, true);
        assert.equal(built.relayerCoSigned, true);
        assert.equal(
          built.transfers[0]!.destinationAta,
          deriveAssociatedTokenAddress(centralBankTreasury, MAINNET_USDC_MINT, SPL_TOKEN_PROGRAM_ID),
        );
        txSeq += 1;
        return { txSignature: sig(txSeq), slot: 970_000 + txSeq };
      },
    };

    // Self-liquidation & uncleared liquidator both fail closed
    await assert.rejects(
      () => executeForeclosure(sql, "alice", apexListing.listingId, treasuryAdapter, { now: sweepTime + 5 }),
      (err: unknown) => err instanceof CreditBureauError && err.code === "CREDIT_SELF_LIQUIDATION_FORBIDDEN",
    );
    await assert.rejects(
      () => executeForeclosure(sql, "uncleared-whale", apexListing.listingId, treasuryAdapter, { now: sweepTime + 6 }),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );

    // Liquidate apex:1 on-chain -> discounted 20% off 500M Guide Price, ownership & Solscan receipt logged
    const fcApex = await executeForeclosure(sql, "liq", apexListing.listingId, treasuryAdapter, {
      now: sweepTime + 10,
    });
    assert.equal(fcApex.discountBps, 2000);
    assert.equal(fcApex.guidePriceAtoms, "500000000");
    assert.equal(fcApex.discountedGuidePriceAtoms, "400000000");
    assert.equal(fcApex.transferredOpenEntitlements, 1);

    const [apexReceipt] = await sql.query<{ action_type: string; user_id: string }>(
      "SELECT action_type, user_id FROM onchain_economy_receipts WHERE tx_signature = $1",
      [fcApex.txSignature],
    );
    assert.deepEqual(apexReceipt, { action_type: "foreclosure", user_id: "liq" });

    // Liquidate jail-fc-1 on-chain -> discounted 15% off 50M Guide Price, Jail Card ownership transferred to 'liq'
    const fcJail = await executeForeclosure(sql, "liq", jailListing.listingId, treasuryAdapter, {
      now: sweepTime + 20,
    });
    assert.equal(fcJail.assetKey, "get_out_of_jail_free");
    assert.equal(fcJail.discountBps, 1500);
    assert.equal(fcJail.discountedGuidePriceAtoms, "42500000");
    assert.equal(fcJail.transferredOpenEntitlements, 1);

    const [jailOwned] = await sql.query<{ owner_user_id: string; status: string }>(
      "SELECT owner_user_id, status FROM jail_card_circulation WHERE card_id = 'jail-fc-1'",
    );
    assert.deepEqual(jailOwned, { owner_user_id: "liq", status: "held" });
    assert.deepEqual(await listOpenForeclosureListings(sql, "liq"), []);

    // Epoch close rewards go to 'liq' cleanly
    const adapters: AutomationAdapters = {
      enabled: true,
      asset: { network: "mainnet-beta", mint: MAINNET_USDC_MINT, escrowProgram: escrow },
      transaction: (fn) => tx(fn),
      verifySettlement: async () => {
        throw new Error("unused");
      },
      submitWithdrawal: async () => {
        throw new Error("unused");
      },
      confirmWithdrawal: async () => {
        throw new Error("unused");
      },
    };
    await sql.query("INSERT INTO economy_accounts(user_id, available, eligible_winnings, reserved) VALUES ('liq', 0, 0, 0)");
    const auto = await runEconomyAutomation(sql, adapters, epochStart + EPOCH + 50);
    assert.equal(auto.epochs, 1);
    const claims = await sql.query<{ card_id: string; user_id: string }>(
      "SELECT card_id, user_id FROM economy_reward_claims WHERE epoch_start=$1",
      [epochStart],
    );
    assert.deepEqual(claims, [{ card_id: "apex:1", user_id: "liq" }]);
    assert.equal(BigInt((await readEconomyAccount(sql, "liq")).available) > 0n, true);
  } finally {
    await db.close();
  }
});
