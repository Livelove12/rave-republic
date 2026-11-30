import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { Keypair, PublicKey } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { pendingMigrations } from "../../../scripts/migration-plan.mjs";
import { emptyLobby, reduce } from "../game/engine.ts";
import { TOKENS, type GameState } from "../game/types.ts";
import {
  EmbeddedSignerError,
  parseEconomyActionMemo,
  shouldSponsorGas,
} from "../solana/embedded-signer.server.ts";
import {
  deriveAssociatedTokenAddress,
  MAINNET_USDC_MINT,
  MEMO_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
} from "../solana/spl-transfer.ts";
import {
  buildDirectEpochClaimTransaction,
  claimEpochRentDirect,
  configureEconomyAsset,
  readEconomyLiveState,
  type DirectEpochClaimAdapter,
} from "./automation.server.ts";
import { exchangeEpochFor } from "./boardwalk-exchange.server.ts";
import { initializeCentralBankVault } from "./central-bank-drip.server.ts";
import {
  buildDirectBankRightBuyTransaction,
  buildDirectForeclosureTransaction,
  buyDirectBankRight,
  executeDirectForeclosure,
  openCreditPosition,
  sweepOverdueMortgages,
  type DirectTreasurySettlementAdapter,
} from "./credit-bureau.server.ts";
import { type DirectPayoutAdapter } from "./direct-payout-worker.server.ts";
import { EconomyFundsError } from "./feature-purchases.server.ts";
import { CENTRAL_BANK_EXCHANGE_USER_ID } from "./jail-card.server.ts";
import {
  BACKING_EPOCH_TREASURY_USER_ID,
  buildDirectBackingPayoutTransaction,
  buildDirectBackingStakeTransaction,
  lockBackingMarketsForMatch,
  placeDirectBackingBet,
  processBackingPayoutOutbox,
  settleBackingMarketsForMatch,
  type DirectBackingStakeAdapter,
} from "./player-backing.server.ts";
import { ECONOMY_POLICY } from "./policy.ts";
import { creditClearedInflow } from "./provenance-allowance.server.ts";

const NOW = 1_880_000_000_000;
const EPOCH = ECONOMY_POLICY.rewardEpochMs;
const ESCROW_PROGRAM = "EscrowProgram111111111111111111111111111111";

const addr = (n: number) => new PublicKey(new Uint8Array(32).fill(n)).toBase58();
const sig = (n: number) =>
  "1".repeat(63) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[n % 58];

function setPlayerCash(state: GameState, playerId: string, cash: number): GameState {
  const next = structuredClone(state);
  const p = next.players.find((pl) => pl.id === playerId);
  assert.ok(p, `Missing player ${playerId}`);
  p.cash = cash;
  return next;
}

async function setupDb() {
  const db = new PGlite();
  const entries = await readdir(new URL("../../../migrations", import.meta.url));
  for (const { name } of pendingMigrations(entries, [])) {
    await db.exec(await readFile(new URL(`../../../migrations/${name}`, import.meta.url), "utf8"));
  }

  let txDepth = 0;
  const assertOutsideTx = (label: string) => {
    assert.equal(txDepth, 0, `${label} must never execute inside a SQL transaction`);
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
    txDepth += 1;
    try {
      return await db.transaction((conn) => work(sqlFor(conn)));
    } finally {
      txDepth -= 1;
    }
  };

  return { db, sql, tx, assertOutsideTx };
}

async function seedEmbeddedUser(
  sql: Sql,
  opts: {
    userId: string;
    embeddedPubkey: string;
    externalPubkey: string;
    bankerTier?: number;
    reputationScore?: number;
    clearedAtoms?: bigint;
    now?: number;
  },
) {
  const now = opts.now ?? NOW;
  await sql.query(
    `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, true) ON CONFLICT DO NOTHING`,
    [opts.userId, `${opts.userId}@rave.test`],
  );
  await sql.query(
    `INSERT INTO wallets(user_id, display_name, gc_balance, solana_pubkey, reputation_score, banker_tier)
     VALUES ($1, $1, 5000, $2, $3, $4)
     ON CONFLICT (user_id) DO NOTHING`,
    [opts.userId, opts.externalPubkey, opts.reputationScore ?? 120, opts.bankerTier ?? 2],
  );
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
  if ((opts.clearedAtoms ?? 0n) > 0n) {
    await creditClearedInflow(sql, {
      userId: opts.userId,
      embeddedPubkey: opts.embeddedPubkey,
      mint: MAINNET_USDC_MINT,
      amountAtoms: opts.clearedAtoms!,
      now,
    });
  }
}

test("1. Direct Bank Rights purchase & Foreclosure settle on-chain from embedded wallet to Central Bank / Epoch Treasury", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    const treasuryOwner = Keypair.generate().publicKey.toBase58();
    const relayerKeypair = Keypair.generate();
    const recentBlockhash = Keypair.generate().publicKey.toBase58();

    const buyerEmb = Keypair.generate().publicKey.toBase58();
    const unclearedEmb = Keypair.generate().publicKey.toBase58();
    const borrowerEmb = Keypair.generate().publicKey.toBase58();
    const liqEmb = Keypair.generate().publicKey.toBase58();

    await seedEmbeddedUser(sql, {
      userId: "buyer-1",
      embeddedPubkey: buyerEmb,
      externalPubkey: addr(1),
      clearedAtoms: 150_000_000n,
    });
    await seedEmbeddedUser(sql, {
      userId: "uncleared-1",
      embeddedPubkey: unclearedEmb,
      externalPubkey: addr(2),
      clearedAtoms: 0n,
    });
    await seedEmbeddedUser(sql, {
      userId: "borrower-1",
      embeddedPubkey: borrowerEmb,
      externalPubkey: addr(3),
      bankerTier: 1,
      reputationScore: 100,
      clearedAtoms: 20_000_000n,
    });
    await seedEmbeddedUser(sql, {
      userId: "liq-1",
      embeddedPubkey: liqEmb,
      externalPubkey: addr(4),
      clearedAtoms: 100_000_000n,
    });

    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: MAINNET_USDC_MINT,
        initialReserveAtoms: 500_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    // Seed custodial-free accounts with zero custodial balance for direct buyer & liquidator.
    await sql.query("INSERT INTO economy_accounts(user_id, available, eligible_winnings) VALUES ('buyer-1', 0, 0), ('liq-1', 0, 0)");
    await sql.query("INSERT INTO economy_accounts(user_id, available, eligible_winnings) VALUES ('borrower-1', 20000000, 20000000)");

    const snapEpoch = exchangeEpochFor(NOW) + EPOCH;
    await sql.query(
      "INSERT INTO economy_reward_snapshots(epoch_start, configuration_version, snapshotted_at, reward_basis) VALUES ($1, 'v1', $2, 'active-equal-v1')",
      [snapEpoch, NOW],
    );
    await sql.query(
      `INSERT INTO economy_reward_entitlements(epoch_start, card_id, user_id, category, share_bps, configuration_version, snapshotted_at)
       VALUES
         ($1, 'department:1', $2, 'department', 0, 'v1', $3),
         ($1, 'executive:7', 'borrower-1', 'executive', 0, 'v1', $3)`,
      [snapEpoch, CENTRAL_BANK_EXCHANGE_USER_ID, NOW],
    );

    const onChainBalances = new Map<string, bigint>([
      [buyerEmb, 150_000_000n],
      [unclearedEmb, 150_000_000n], // Direct outside deposit without cleared allowance
      [liqEmb, 100_000_000n],
    ]);

    const seenTxs: Array<{ actionType: string; from: string; to: string; amount: bigint }> = [];
    let txSeq = 10;

    const treasuryAdapter: DirectTreasurySettlementAdapter = {
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
      centralBankTreasuryPubkey: treasuryOwner,
      transaction: tx,
      readLiveSplBalance: async (pubkey) => {
        assertOutsideTx("readLiveSplBalance");
        return onChainBalances.get(pubkey) ?? 0n;
      },
      broadcastAndConfirmTransfer: async (req) => {
        assertOutsideTx("broadcastAndConfirmTransfer");
        const built =
          req.actionType === "bank_right_buy" && req.assetKey !== "get_out_of_jail_free"
            ? buildDirectBankRightBuyTransaction({
                buyerEmbeddedPubkey: req.payerWallet.address,
                centralBankTreasuryPubkey: req.centralBankTreasuryPubkey,
                mint: req.mint,
                decimals: req.decimals,
                tokenProgram: req.tokenProgram,
                priceAtoms: req.amountAtoms,
                idempotencyKey: req.idempotencyKey,
                recentBlockhash,
                protocolRelayerPubkey: relayerKeypair.publicKey.toBase58(),
                relayerKeypair,
                assetKey: req.assetKey,
                cardId: req.cardId,
              })
            : buildDirectForeclosureTransaction({
                liquidatorEmbeddedPubkey: req.payerWallet.address,
                centralBankTreasuryPubkey: req.centralBankTreasuryPubkey,
                mint: req.mint,
                decimals: req.decimals,
                tokenProgram: req.tokenProgram,
                debtPayoffAtoms: req.amountAtoms,
                idempotencyKey: req.idempotencyKey,
                recentBlockhash,
                protocolRelayerPubkey: relayerKeypair.publicKey.toBase58(),
                relayerKeypair,
                listingId: req.listingId!,
                assetKey: req.assetKey,
              });

        assert.equal(built.gasPolicy.sponsored, true);
        assert.equal(built.totalTransferredAtoms, req.amountAtoms);
        assert.equal(
          built.transfers[0]!.destinationAta,
          deriveAssociatedTokenAddress(req.centralBankTreasuryPubkey, MAINNET_USDC_MINT, SPL_TOKEN_PROGRAM_ID),
        );
        const memoIx = built.transaction.instructions[built.transaction.instructions.length - 1]!;
        assert.equal(memoIx.programId.toBase58(), MEMO_PROGRAM_ID);
        const parsedMemo = parseEconomyActionMemo(memoIx.data.toString("utf8"));
        assert.equal(parsedMemo?.actionType, req.actionType);
        assert.equal(parsedMemo?.idempotencyKey, req.idempotencyKey);

        seenTxs.push({
          actionType: req.actionType,
          from: req.payerWallet.address,
          to: req.centralBankTreasuryPubkey,
          amount: req.amountAtoms,
        });
        txSeq += 1;
        return { txSignature: sig(txSeq), slot: 900_000 + txSeq };
      },
    };

    // Outside deposit in uncleared-1's wallet must be rejected by provenance gate before broadcasting.
    await assert.rejects(
      () =>
        buyDirectBankRight(
          sql,
          "uncleared-1",
          { assetKey: "bank_right_department" },
          treasuryAdapter,
          { now: NOW + 1 },
        ),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );
    assert.equal(seenTxs.length, 0);

    // Direct Bank Right purchase by buyer-1 (department:1 Guide Price = 100,000,000 atoms).
    const bought = await buyDirectBankRight(
      sql,
      "buyer-1",
      { assetKey: "bank_right_department" },
      treasuryAdapter,
      { now: NOW + 2 },
    );
    assert.equal(bought.cardId, "department:1");
    assert.equal(bought.priceAtoms, "100000000");
    assert.equal(bought.buyerEmbeddedPubkey, buyerEmb);
    assert.equal(bought.centralBankTreasuryPubkey, treasuryOwner);
    assert.equal(bought.transferredOpenEntitlements, 1);
    assert.equal(bought.custodialDeltaAtoms, "0");

    // Verify ownership transferred in Postgres + onchain_economy_receipts logged + allowance spent.
    const [deptOwner] = await sql.query<{ user_id: string }>(
      "SELECT user_id FROM economy_reward_entitlements WHERE card_id = 'department:1'",
    );
    assert.equal(deptOwner?.user_id, "buyer-1");

    const [buyReceipt] = await sql.query<{ action_type: string; amount_atoms: string }>(
      "SELECT action_type, amount_atoms::text FROM onchain_economy_receipts WHERE tx_signature = $1",
      [bought.txSignature],
    );
    assert.deepEqual(buyReceipt, { action_type: "bank_right_buy", amount_atoms: "100000000" });

    // Open a Model B mortgage on executive:7, fast-forward past grace period, list on Foreclosure Board, and seize directly.
    const mortgage = await tx((s) =>
      openCreditPosition(s, "borrower-1", 4_000_000n, "executive:7", NOW + 10),
    );
    const overdueAt = mortgage.dueEpochId + 500;
    const swept = await tx((s) => sweepOverdueMortgages(s, overdueAt));
    assert.equal(swept.listedCount, 1);
    const listing = swept.listings[0]!;

    const [vaultBefore] = await sql.query<{ available_reserve_atoms: string }>(
      "SELECT available_reserve_atoms::text FROM central_bank_vault WHERE id = 1",
    );

    const foreclosure = await executeDirectForeclosure(
      sql,
      "liq-1",
      listing.listingId,
      treasuryAdapter,
      { now: overdueAt + 10 },
    );
    assert.equal(foreclosure.liquidatorUserId, "liq-1");
    assert.equal(foreclosure.collateralRightId, "executive:7");
    assert.equal(foreclosure.transferredOpenEntitlements, 1);
    assert.equal(foreclosure.custodialDeltaAtoms, "0");
    assert.equal(foreclosure.centralBankTreasuryPubkey, treasuryOwner);

    const [execOwner] = await sql.query<{ user_id: string }>(
      "SELECT user_id FROM economy_reward_entitlements WHERE card_id = 'executive:7'",
    );
    assert.equal(execOwner?.user_id, "liq-1");

    const [vaultAfter] = await sql.query<{ available_reserve_atoms: string }>(
      "SELECT available_reserve_atoms::text FROM central_bank_vault WHERE id = 1",
    );
    assert.equal(
      BigInt(vaultAfter!.available_reserve_atoms) - BigInt(vaultBefore!.available_reserve_atoms),
      BigInt(listing.debtPayoffAtoms),
    );

    const [fcReceipt] = await sql.query<{ action_type: string; amount_atoms: string; user_id: string }>(
      "SELECT action_type, amount_atoms::text, user_id FROM onchain_economy_receipts WHERE tx_signature = $1",
      [foreclosure.txSignature],
    );
    assert.deepEqual(fcReceipt, {
      action_type: "foreclosure",
      amount_atoms: listing.debtPayoffAtoms,
      user_id: "liq-1",
    });

    const [liqAllowance] = await sql.query<{ total_spent_in_economy_atoms: string }>(
      "SELECT total_spent_in_economy_atoms::text FROM cleared_provenance_allowance WHERE user_id = 'liq-1' AND mint = $1",
      [MAINNET_USDC_MINT],
    );
    assert.equal(liqAllowance?.total_spent_in_economy_atoms, listing.debtPayoffAtoms);
  } finally {
    await db.close();
  }
});

test("2. Long/Short Player Backing sends stakes directly to Room Backing Escrow and settles payouts + 7.5% Captain's Cut + 5% Epoch rake via jobs worker", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    const roomBackingEscrow = Keypair.generate().publicKey.toBase58();
    const epochTreasury = Keypair.generate().publicKey.toBase58();
    const recentBlockhash = Keypair.generate().publicKey.toBase58();

    const captainEmb = Keypair.generate().publicKey.toBase58();
    const longEmb = Keypair.generate().publicKey.toBase58();
    const shortEmb = Keypair.generate().publicKey.toBase58();
    const unclearedEmb = Keypair.generate().publicKey.toBase58();
    const relayerKeypair = Keypair.generate();

    await seedEmbeddedUser(sql, {
      userId: "captain-1",
      embeddedPubkey: captainEmb,
      externalPubkey: addr(10),
      clearedAtoms: 500_000n,
    });
    await seedEmbeddedUser(sql, {
      userId: "long-1",
      embeddedPubkey: longEmb,
      externalPubkey: addr(11),
      clearedAtoms: 2_000_000n,
    });
    await seedEmbeddedUser(sql, {
      userId: "short-1",
      embeddedPubkey: shortEmb,
      externalPubkey: addr(12),
      clearedAtoms: 2_000_000n,
    });
    await seedEmbeddedUser(sql, {
      userId: "uncleared-backer",
      embeddedPubkey: unclearedEmb,
      externalPubkey: addr(13),
      clearedAtoms: 0n,
    });

    await sql.query(
      `INSERT INTO rooms (id, creator_id, stake_tier, player_limit, min_players, status, expiry_at)
       VALUES ('ROOMBK', 'captain-1', 'club', 2, 2, 'open', now() + interval '1 hour')`,
    );
    await sql.query(
      `INSERT INTO room_wager_terms (room_id, network, escrow_program, entry_usd_micros, version, created_at)
       VALUES ('ROOMBK', 'mainnet-beta', $1, 1000000, 'v1', $2)`,
      [ESCROW_PROGRAM, NOW],
    );
    await sql.query(
      `INSERT INTO room_seats (room_id, user_id, is_bot, seat, token, name)
       VALUES ('ROOMBK', 'captain-1', false, 0, $1, 'Captain'),
              ('ROOMBK', 'short-1', false, 1, $2, 'Opponent')`,
      [TOKENS[0]!, TOKENS[1]!],
    );

    const lobby = emptyLobby({ hostId: "captain-1", roomCode: "ROOMBK", now: NOW, rng: 9 });
    const started = reduce(
      lobby,
      {
        type: "start",
        players: [
          { id: "captain-1", name: "Captain", token: TOKENS[0]!, isBot: false, wallet: "captain-1" },
          { id: "short-1", name: "Opponent", token: TOKENS[1]!, isBot: false, wallet: "short-1" },
        ],
        mode: "normal",
        houseRules: { ...lobby.houseRules, initialCash: 1500 },
        hostId: "captain-1",
        roomCode: "ROOMBK",
        seed: 9,
      },
      { actorId: "captain-1", now: NOW },
    );
    assert.equal(started.ok, true);

    await sql.query(
      `INSERT INTO matches (id, room_id, state, status, seq, pot, house_cut)
       VALUES ('MATCHBK', 'ROOMBK', $1::jsonb, 'live', 1, 0, 0)`,
      [JSON.stringify(started.state)],
    );

    const onChainBalances = new Map<string, bigint>([
      [longEmb, 2_000_000n],
      [shortEmb, 2_000_000n],
      [unclearedEmb, 5_000_000n],
    ]);
    let stakeSeq = 30;

    const stakeAdapter: DirectBackingStakeAdapter = {
      enabled: true,
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
      roomBackingEscrowPubkey: roomBackingEscrow,
      transaction: tx,
      readLiveSplBalance: async (pubkey) => {
        assertOutsideTx("readLiveSplBalance");
        return onChainBalances.get(pubkey) ?? 0n;
      },
      broadcastAndConfirmStake: async (req) => {
        assertOutsideTx("broadcastAndConfirmStake");
        const built = buildDirectBackingStakeTransaction({
          backerEmbeddedPubkey: req.backerWallet.address,
          roomBackingEscrowPubkey: req.roomBackingEscrowPubkey,
          mint: req.mint,
          decimals: req.decimals,
          tokenProgram: req.tokenProgram,
          stakeAtoms: req.stakeAtoms,
          idempotencyKey: req.idempotencyKey,
          recentBlockhash,
          roomId: req.roomId,
          targetUserId: req.targetUserId,
          side: req.side,
        });
        assert.equal(built.gasPolicy.sponsored, false);
        assert.equal(built.feePayer, req.backerWallet.address);
        assert.equal(built.totalTransferredAtoms, req.stakeAtoms);
        stakeSeq += 1;
        return { txSignature: sig(stakeSeq), slot: 910_000 + stakeSeq };
      },
    };

    // Uncleared user holding outside tokens on-chain is rejected by provenance gate before broadcast.
    await assert.rejects(
      () =>
        placeDirectBackingBet(
          sql,
          "uncleared-backer",
          "ROOMBK",
          "captain-1",
          "grow_25",
          "long",
          1_000_000n,
          stakeAdapter,
          { now: NOW },
        ),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );
    assert.equal(stakeSeq, 30);

    const longBet = await placeDirectBackingBet(
      sql,
      "long-1",
      "ROOMBK",
      "captain-1",
      "grow_25",
      "long",
      1_000_000n,
      stakeAdapter,
      { now: NOW + 1 },
    );
    const shortBet = await placeDirectBackingBet(
      sql,
      "short-1",
      "ROOMBK",
      "captain-1",
      "grow_25",
      "short",
      1_000_000n,
      stakeAdapter,
      { now: NOW + 2 },
    );
    assert.equal(longBet.roomBackingEscrowPubkey, roomBackingEscrow);
    assert.equal(shortBet.roomBackingEscrowPubkey, roomBackingEscrow);
    assert.equal(longBet.custodialDeltaAtoms, "0");

    const betReceipts = await sql.query<{ action_type: string; user_id: string; amount_atoms: string }>(
      "SELECT action_type, user_id, amount_atoms::text FROM onchain_economy_receipts WHERE action_type = 'backing_bet' ORDER BY created_at",
    );
    assert.deepEqual(betReceipts, [
      { action_type: "backing_bet", user_id: "long-1", amount_atoms: "1000000" },
      { action_type: "backing_bet", user_id: "short-1", amount_atoms: "1000000" },
    ]);

    await tx((s) => lockBackingMarketsForMatch(s, "ROOMBK", "MATCHBK", NOW + 5));

    // Captain hits +33.33% net worth ($2000 >= grow_25 target +25%) => Long wins!
    // 5% Epoch Rake = 50,000; 7.5% Captain's Cut on 950,000 = 71,250; Long payout = 1,000,000 + 878,750 = 1,878,750.
    const endState = setPlayerCash(started.state, "captain-1", 2000);
    const settled = await tx((s) =>
      settleBackingMarketsForMatch(s, "MATCHBK", endState, NOW + 10, {
        outcomeStatus: "awaiting-verifier",
        directSettlement: {
          mint: MAINNET_USDC_MINT,
          epochTreasuryPubkey: epochTreasury,
          requireEmbeddedPayoutWallets: true,
        },
      }),
    );
    assert.equal(settled.settledCount, 1);
    assert.equal(settled.directPayoutsQueued, 3);
    assert.equal(settled.markets[0]!.houseRakeAtoms, "50000");
    assert.equal(settled.markets[0]!.captainsCutAtoms, "71250");

    const broadcasted: Array<{ userId: string; dest: string; amount: string; actionType: string }> = [];
    let outSeq = 40;
    const payoutAdapter: DirectPayoutAdapter = {
      enabled: true,
      network: "mainnet-beta",
      transaction: tx,
      broadcastDirectPayout: async (op) => {
        assertOutsideTx("broadcastDirectPayout");
        assert.equal(op.actionType, "backing_payout");
        assert.equal(shouldSponsorGas(op.actionType), true);
        const built = buildDirectBackingPayoutTransaction({
          roomBackingEscrowPubkey: roomBackingEscrow,
          recipientPubkey: op.destinationEmbeddedPubkey,
          mint: op.mint,
          decimals: op.decimals,
          tokenProgram: op.tokenProgram,
          amountAtoms: op.netPayoutAtoms,
          idempotencyKey: op.idempotencyKey,
          recentBlockhash,
          matchId: op.matchId,
          protocolRelayerPubkey: relayerKeypair.publicKey.toBase58(),
          relayerKeypair,
        });
        assert.equal(built.gasPolicy.sponsored, true);
        assert.equal(built.gasPolicy.mode, "protocol_sponsored");
        assert.equal(built.totalTransferredAtoms, BigInt(op.netPayoutAtoms));
        broadcasted.push({
          userId: op.userId,
          dest: op.destinationEmbeddedPubkey,
          amount: op.netPayoutAtoms,
          actionType: op.actionType,
        });
        outSeq += 1;
        return { signature: sig(outSeq) };
      },
      confirmDirectPayout: async (op) => {
        assertOutsideTx("confirmDirectPayout");
        return { status: "confirmed", signature: op.txSignature!, slot: 920_000 };
      },
    };

    const workerRes = await processBackingPayoutOutbox(sql, payoutAdapter, NOW + 20);
    assert.deepEqual(workerRes, { confirmed: 3, pending: 0, failed: 0 });
    assert.equal(broadcasted.length, 3);

    const byUser = new Map(broadcasted.map((b) => [b.userId, b]));
    assert.deepEqual(byUser.get("long-1"), {
      userId: "long-1",
      dest: longEmb,
      amount: "1878750",
      actionType: "backing_payout",
    });
    assert.deepEqual(byUser.get("captain-1"), {
      userId: "captain-1",
      dest: captainEmb,
      amount: "71250",
      actionType: "backing_payout",
    });
    assert.deepEqual(byUser.get(BACKING_EPOCH_TREASURY_USER_ID), {
      userId: BACKING_EPOCH_TREASURY_USER_ID,
      dest: epochTreasury,
      amount: "50000",
      actionType: "backing_payout",
    });

    // Backing payout receipts + provenance credit for human players (but NOT for system:epoch-treasury)
    const payoutReceipts = await sql.query<{ user_id: string; amount_atoms: string }>(
      "SELECT user_id, amount_atoms::text FROM onchain_economy_receipts WHERE action_type = 'backing_payout' ORDER BY user_id",
    );
    assert.equal(payoutReceipts.length, 3);

    const [capAllowance] = await sql.query<{ total_cleared_in_atoms: string }>(
      "SELECT total_cleared_in_atoms::text FROM cleared_provenance_allowance WHERE user_id = 'captain-1' AND mint = $1",
      [MAINNET_USDC_MINT],
    );
    assert.equal(capAllowance?.total_cleared_in_atoms, "571250"); // 500_000 + 71_250

    const [longAllowance] = await sql.query<{ total_cleared_in_atoms: string; total_spent_in_economy_atoms: string }>(
      "SELECT total_cleared_in_atoms::text, total_spent_in_economy_atoms::text FROM cleared_provenance_allowance WHERE user_id = 'long-1' AND mint = $1",
      [MAINNET_USDC_MINT],
    );
    assert.deepEqual(longAllowance, {
      total_cleared_in_atoms: "3878750", // 2_000_000 + 1_878_750
      total_spent_in_economy_atoms: "1000000",
    });

    const treasuryAllowance = await sql.query(
      "SELECT 1 FROM cleared_provenance_allowance WHERE user_id = $1",
      [BACKING_EPOCH_TREASURY_USER_ID],
    );
    assert.equal(treasuryAllowance.length, 0);

    // Sub-case: Short wins when Captain finishes below +25% target -> 5% Epoch Rake, 0% Captain's Cut, Short wins direct sponsored payout.
    await sql.query(
      `INSERT INTO rooms (id, creator_id, stake_tier, player_limit, min_players, status, expiry_at)
       VALUES ('ROOMSH', 'captain-1', 'club', 2, 2, 'open', now() + interval '1 hour')`,
    );
    await sql.query(
      `INSERT INTO room_wager_terms (room_id, network, escrow_program, entry_usd_micros, version, created_at)
       VALUES ('ROOMSH', 'mainnet-beta', $1, 1000000, 'v1', $2)`,
      [ESCROW_PROGRAM, NOW + 30],
    );
    await sql.query(
      `INSERT INTO room_seats (room_id, user_id, is_bot, seat, token, name)
       VALUES ('ROOMSH', 'captain-1', false, 0, $1, 'Captain'),
              ('ROOMSH', 'short-1', false, 1, $2, 'Opponent')`,
      [TOKENS[0]!, TOKENS[1]!],
    );
    await sql.query(
      `INSERT INTO matches (id, room_id, state, status, seq, pot, house_cut)
       VALUES ('MATCHSH', 'ROOMSH', $1::jsonb, 'live', 1, 0, 0)`,
      [JSON.stringify(started.state)],
    );

    await placeDirectBackingBet(
      sql,
      "long-1",
      "ROOMSH",
      "captain-1",
      "grow_25",
      "long",
      1_000_000n,
      stakeAdapter,
      { now: NOW + 31 },
    );
    await placeDirectBackingBet(
      sql,
      "short-1",
      "ROOMSH",
      "captain-1",
      "grow_25",
      "short",
      1_000_000n,
      stakeAdapter,
      { now: NOW + 32 },
    );
    await tx((s) => lockBackingMarketsForMatch(s, "ROOMSH", "MATCHSH", NOW + 35));

    const shortWinState = setPlayerCash(started.state, "captain-1", 1200);
    const shortSettled = await tx((s) =>
      settleBackingMarketsForMatch(s, "MATCHSH", shortWinState, NOW + 40, {
        outcomeStatus: "awaiting-verifier",
        directSettlement: {
          mint: MAINNET_USDC_MINT,
          epochTreasuryPubkey: epochTreasury,
          requireEmbeddedPayoutWallets: true,
        },
      }),
    );
    assert.equal(shortSettled.settledCount, 1);
    assert.equal(shortSettled.markets[0]!.winningSide, "short");
    assert.equal(shortSettled.markets[0]!.houseRakeAtoms, "50000");
    assert.equal(shortSettled.markets[0]!.captainsCutAtoms, "0");
    assert.equal(shortSettled.directPayoutsQueued, 2); // short-1 (1,950,000) + Epoch Treasury (50,000)

    broadcasted.length = 0;
    const shortWorkerRes = await processBackingPayoutOutbox(sql, payoutAdapter, NOW + 50);
    assert.deepEqual(shortWorkerRes, { confirmed: 2, pending: 0, failed: 0 });
    const shortByUser = new Map(broadcasted.map((b) => [b.userId, b]));
    assert.deepEqual(shortByUser.get("short-1"), {
      userId: "short-1",
      dest: shortEmb,
      amount: "1950000",
      actionType: "backing_payout",
    });
    assert.deepEqual(shortByUser.get(BACKING_EPOCH_TREASURY_USER_ID), {
      userId: BACKING_EPOCH_TREASURY_USER_ID,
      dest: epochTreasury,
      amount: "50000",
      actionType: "backing_payout",
    });

    const [shortAllowance] = await sql.query<{ total_cleared_in_atoms: string; total_spent_in_economy_atoms: string }>(
      "SELECT total_cleared_in_atoms::text, total_spent_in_economy_atoms::text FROM cleared_provenance_allowance WHERE user_id = 'short-1' AND mint = $1",
      [MAINNET_USDC_MINT],
    );
    assert.deepEqual(shortAllowance, {
      total_cleared_in_atoms: "3950000", // 2_000_000 + 1_950_000
      total_spent_in_economy_atoms: "2000000", // two 1_000_000 backing stakes
    });
  } finally {
    await db.close();
  }
});

test("3. Claim Epoch Rent broadcasts direct SPL transfer from Epoch Treasury to Rights holder's embedded wallet and increments cleared_provenance_allowance", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    const epochTreasury = Keypair.generate().publicKey.toBase58();
    const relayerKeypair = Keypair.generate();
    const recentBlockhash = Keypair.generate().publicKey.toBase58();
    const holderEmb = Keypair.generate().publicKey.toBase58();

    await seedEmbeddedUser(sql, {
      userId: "holder-1",
      embeddedPubkey: holderEmb,
      externalPubkey: addr(20),
      clearedAtoms: 0n,
    });
    await seedEmbeddedUser(sql, {
      userId: "pending-wallet-user",
      embeddedPubkey: Keypair.generate().publicKey.toBase58(),
      externalPubkey: addr(21),
    });
    await sql.query("UPDATE player_embedded_wallets SET status = 'pending' WHERE player_id = 'pending-wallet-user'");

    await configureEconomyAsset(sql, {
      network: "mainnet-beta",
      mint: MAINNET_USDC_MINT,
      escrowProgram: ESCROW_PROGRAM,
    });

    await sql.query(
      "INSERT INTO economy_epochs(start_at, end_at, revenue, bank_expenses, allocation) VALUES (0, $1, 1000000, 0, '{\"bank\":\"700000\",\"mayor\":\"100000\",\"community\":\"100000\",\"house\":\"100000\"}'::jsonb)",
      [EPOCH],
    );
    await sql.query("UPDATE economy_pools SET amount = 700000 WHERE pool = 'bank'");
    await sql.query(
      `INSERT INTO economy_reward_claims(id, epoch_start, card_id, user_id, pool, amount)
       VALUES ('0:apex:1', 0, 'apex:1', 'holder-1', 'bank', 420000),
              ('0:mayor:1', 0, 'mayor:1', 'holder-1', 'mayor', 80000)`,
    );

    const seenClaims: Array<{ amount: string; recipient: string; idempotencyKey: string }> = [];
    let claimSeq = 60;
    const claimAdapter: DirectEpochClaimAdapter = {
      enabled: true,
      mint: MAINNET_USDC_MINT,
      decimals: 6,
      tokenProgram: SPL_TOKEN_PROGRAM_ID,
      epochTreasuryPubkey: epochTreasury,
      transaction: tx,
      broadcastAndConfirmEpochClaim: async (req) => {
        assertOutsideTx("broadcastAndConfirmEpochClaim");
        const built = buildDirectEpochClaimTransaction({
          epochTreasuryPubkey: req.epochTreasuryPubkey,
          recipientEmbeddedPubkey: req.recipientEmbeddedPubkey,
          mint: req.mint,
          decimals: req.decimals,
          tokenProgram: req.tokenProgram,
          amountAtoms: req.amountAtoms,
          idempotencyKey: req.idempotencyKey,
          recentBlockhash,
          protocolRelayerPubkey: relayerKeypair.publicKey.toBase58(),
          relayerKeypair,
        });
        assert.equal(built.gasPolicy.sponsored, true);
        assert.equal(built.totalTransferredAtoms, BigInt(req.amountAtoms));
        assert.equal(
          built.transfers[0]!.destinationAta,
          deriveAssociatedTokenAddress(holderEmb, MAINNET_USDC_MINT, SPL_TOKEN_PROGRAM_ID),
        );
        const memoIx = built.transaction.instructions[built.transaction.instructions.length - 1]!;
        const parsedMemo = parseEconomyActionMemo(memoIx.data.toString("utf8"));
        assert.equal(parsedMemo?.actionType, "epoch_claim");
        assert.equal(parsedMemo?.idempotencyKey, req.idempotencyKey);

        seenClaims.push({
          amount: req.amountAtoms,
          recipient: req.recipientEmbeddedPubkey,
          idempotencyKey: req.idempotencyKey,
        });
        claimSeq += 1;
        return { txSignature: sig(claimSeq), slot: 930_000 + claimSeq };
      },
    };

    // Pending embedded wallet fails closed.
    await assert.rejects(
      () => claimEpochRentDirect(sql, "pending-wallet-user", EPOCH + 100, claimAdapter),
      (err: unknown) => err instanceof EmbeddedSignerError && err.code === "EMBEDDED_WALLET_NOT_READY",
    );

    // Filter claim for apex:1 first (Claim Epoch Rent on Apex Right).
    const apexClaim = await claimEpochRentDirect(sql, "holder-1", EPOCH + 200, claimAdapter, {
      cardPrefix: "apex",
    });
    assert.equal(apexClaim.claimedCount, 1);
    assert.equal(apexClaim.totalClaimed, "420000");
    assert.equal(apexClaim.embeddedPubkey, holderEmb);
    assert.equal(apexClaim.clearedAllowanceUsableAtoms, "420000");
    assert.equal(seenClaims.length, 1);

    // Replay is idempotent and performs 0 broadcasts.
    const replay = await claimEpochRentDirect(sql, "holder-1", EPOCH + 250, claimAdapter, {
      cardPrefix: "apex",
    });
    assert.equal(replay.claimedCount, 0);
    assert.equal(replay.txSignature, null);
    assert.equal(seenClaims.length, 1);

    // Claim remaining mayor:1 rent too.
    const mayorClaim = await claimEpochRentDirect(sql, "holder-1", EPOCH + 300, claimAdapter, {
      cardPrefix: "mayor",
    });
    assert.equal(mayorClaim.claimedCount, 1);
    assert.equal(mayorClaim.totalClaimed, "80000");
    assert.equal(mayorClaim.clearedAllowanceUsableAtoms, "500000");

    // Verify receipts & cleared_provenance_allowance & zero custodial credit.
    const receipts = await sql.query<{ action_type: string; amount_atoms: string }>(
      "SELECT action_type, amount_atoms::text FROM onchain_economy_receipts WHERE user_id = 'holder-1' ORDER BY created_at",
    );
    assert.deepEqual(receipts, [
      { action_type: "epoch_claim", amount_atoms: "420000" },
      { action_type: "epoch_claim", amount_atoms: "80000" },
    ]);

    const live = await readEconomyLiveState(sql, "holder-1", EPOCH + 400);
    assert.equal(live.unclaimedRewardTotal, "0");
    assert.equal(live.claimedRewardTotal, "500000");
    assert.equal(live.eligibility.availableEconomy, "0");
  } finally {
    await db.close();
  }
});
