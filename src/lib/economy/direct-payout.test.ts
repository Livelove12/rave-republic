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
  buildSplSplitTransaction,
  parseEconomyActionMemo,
} from "../solana/embedded-signer.server.ts";
import type { WagerRpc } from "../solana/helius-wagers.server.ts";
import {
  deriveAssociatedTokenAddress,
  MEMO_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
} from "../solana/spl-transfer.ts";
import { configureEconomyAsset } from "./automation.server.ts";
import { runBasketAutomation, type BasketAdapters } from "./basket-settlement.server.ts";
import { initializeCentralBankVault } from "./central-bank-drip.server.ts";
import { openCreditPosition } from "./credit-bureau.server.ts";
import {
  processDirectPayoutOutbox,
  type DirectPayoutAdapter,
} from "./direct-payout-worker.server.ts";
import { escrowService } from "./escrow.server.ts";
import { initializeGameCurrency, recordGameCurrency } from "./game-currency.server.ts";
import {
  acceptWagerDeposit,
  configureRoomWager,
  issueWagerQuote,
  type WagerAdapters,
  type WagerQuote,
} from "./wagers.server.ts";

const NOW = 1_875_000_000_000;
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

test("1. settleFundedClearingMatch sweeps model_b_mortgages first-lien, queues direct_payout_outbox to ready embedded wallets, leaves 0 basket_entitlements, and confirms on-chain payouts", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    await configureEconomyAsset(sql, {
      network: "mainnet-beta",
      mint: NATIVE_MINT,
      escrowProgram: ESCROW_PROGRAM,
    });
    await sql.query(
      "INSERT INTO wager_supported_tokens(network,mint,version,symbol,decimals,token_program,approved) VALUES ('mainnet-beta',$1,'v1','USDT',6,$2,true) ON CONFLICT DO NOTHING",
      [USDT_MINT, SPL_TOKEN_PROGRAM_ID],
    );
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: USDT_MINT,
        initialReserveAtoms: 100_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    const emb1 = Keypair.generate().publicKey.toBase58();
    const emb2 = Keypair.generate().publicKey.toBase58();
    const vaultOwner = Keypair.generate().publicKey.toBase58();
    const relayer = Keypair.generate().publicKey.toBase58();

    for (const [uid, extPub, embPub] of [
      ["p1", addr(10), emb1],
      ["p2", addr(11), emb2],
    ] as const) {
      await sql.query(
        `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, true)`,
        [uid, `${uid}@rave.test`],
      );
      await sql.query(
        "INSERT INTO wallets(user_id,display_name,gc_balance,solana_pubkey,reputation_score,banker_tier) VALUES ($1,$1,5000,$2,120,3)",
        [uid, extPub],
      );
      await sql.query("INSERT INTO verified_wallets(user_id,pubkey) VALUES ($1,$2)", [uid, extPub]);
      await sql.query(
        `UPDATE player_embedded_wallets
            SET provider_app_id = 'privy-app',
                provider_user_id = $2,
                provider_wallet_id = $3,
                address = $4,
                status = 'ready'
          WHERE player_id = $1`,
        [uid, `did:privy:${uid}`, `wallet-${uid}`, embPub],
      );
    }

    // Active overcollateralized Model B mortgage for winner p2 (1,000,000 principal + 50,000 fee = 1,050,000)
    await sql.query(
      `INSERT INTO model_b_mortgages (
         user_id, banker_tier_at_open, collateral_type, collateral_asset_id,
         principal_atoms, accrued_fee_atoms, fee_bps_per_epoch, grace_epochs,
         foreclosure_discount_bps, due_epoch_id, status, created_at
       )
       VALUES ('p2', 3, 'bank_right_apex', 'apex:1', 1000000, 50000, 250, 2, 1500, 1, 'active', $1)`,
      [NOW - 1000],
    );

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
          network: "mainnet-beta",
          mint: q.token.mint,
          decimals: q.token.decimals,
          tokenAtoms: q.tokenAtoms,
          escrowProgram: ESCROW_PROGRAM,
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

    const roomId = "DIR001";
    const matchId = "m-DIR001";
    await sql.query(
      "INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit,stake_tier,ruleset,visibility,entry_gc,vault_gc,pubkey) VALUES ($1,'p1','open',$2,2,'street','classic','public',0,0,$3)",
      [roomId, new Date(NOW + 3_600_000).toISOString(), `pda-${roomId}`],
    );
    await tx((s) => configureRoomWager(s, wagerAdapters, roomId, "10000000", NOW + 10, "public_clearing"));
    const q1 = await issueWagerQuote(sql, wagerAdapters, { roomId, userId: "p1", mint: USDT_MINT, tokenVersion: "v1" }, NOW + 10);
    const q2 = await issueWagerQuote(sql, wagerAdapters, { roomId, userId: "p2", mint: USDT_MINT, tokenVersion: "v1" }, NOW + 10);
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
      await escrowService.lockMatchEscrow(s, {
        matchId,
        roomId,
        room: { entry_gc: 0, vault_gc: 0 },
        seats,
        now: NOW + 15,
      });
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

    const lockSequence: string[] = [];
    const settleRes = await tx(async (s) => {
      const spyTx = {
        query: async <T = Record<string, unknown>>(text: string, params?: unknown[]) => {
          if (/for\s+update/i.test(text)) lockSequence.push(text.replace(/\s+/g, " ").trim());
          return s.query<T>(text, params);
        },
      } as unknown as Sql;
      return settleFundedClearingMatch(spyTx, {
        roomId,
        matchId,
        state: ended,
        now: NOW + 35,
        requireEmbeddedPayoutWallets: true,
      });
    });

    assert.equal(settleRes.alreadySettled, false);
    if (!settleRes.alreadySettled) {
      assert.equal(settleRes.outcome.status, "awaiting-verifier");
      assert.equal(settleRes.outcome.directPayoutsQueued, 1);
    }

    // Verify canonical lock order includes model_b_mortgages strictly between wallets/accounts and plans/vault/epochs
    const iMatch = lockSequence.findIndex((q) => /from matches/i.test(q));
    const iRoom = lockSequence.findIndex((q) => /from rooms/i.test(q));
    const iWallet = lockSequence.findIndex((q) => /from wallets/i.test(q) && /order by user_id collate "C"/i.test(q));
    const iAcct = lockSequence.findIndex((q) => /from economy_accounts/i.test(q));
    const iMortgage = lockSequence.findIndex((q) => /from model_b_mortgages/i.test(q));
    const iPlan = lockSequence.findIndex((q) => /from basket_settlement_plans/i.test(q));
    const iVault = lockSequence.findIndex((q) => /from central_bank_vault/i.test(q));
    const iEpoch = lockSequence.findIndex((q) => /from economy_epochs/i.test(q));
    assert.ok(
      iMatch >= 0 &&
        iRoom > iMatch &&
        iWallet > iRoom &&
        iAcct > iWallet &&
        iMortgage > iAcct &&
        iPlan > iMortgage &&
        iVault > iPlan &&
        iEpoch > iVault,
      `Unexpected lock sequence: ${JSON.stringify(lockSequence)}`,
    );

    // Anti-stalling check prevents capped topup on 0-property board
    const [pnl] = await sql.query<{ active_board_qualified: boolean; capped_topup_atoms: string }>(
      "SELECT active_board_qualified, capped_topup_atoms::text FROM match_bank_settlement_pnl WHERE match_id = $1",
      [matchId],
    );
    assert.equal(pnl?.active_board_qualified, false);
    assert.equal(pnl?.capped_topup_atoms, "0");

    // Model B mortgage repaid + reputation boosted by +5 on top of rank-1 win (+12) -> 120 + 12 + 5 = 137
    const [mortgageRow] = await sql.query<{ status: string }>(
      "SELECT status FROM model_b_mortgages WHERE user_id = 'p2'",
    );
    assert.equal(mortgageRow?.status, "repaid");
    const [p2Wallet] = await sql.query<{ reputation_score: number }>(
      "SELECT reputation_score FROM wallets WHERE user_id = 'p2'",
    );
    assert.equal(Number(p2Wallet?.reputation_score), 137);

    // 20,000,000 total pot - 5% clearing fee (1,000,000) - first-lien mortgage debt (1,050,000) = 17,950,000 net payout
    const outboxRows = await sql.query<{
      payout_id: string;
      user_id: string;
      destination_embedded_pubkey: string;
      mint: string;
      gross_atoms: string;
      clearing_fee_atoms: string;
      net_payout_atoms: string;
      status: string;
      idempotency_key: string;
    }>(
      `SELECT payout_id::text, user_id, destination_embedded_pubkey, mint,
              gross_atoms::text, clearing_fee_atoms::text, net_payout_atoms::text,
              status, idempotency_key
         FROM direct_payout_outbox
        WHERE match_id = $1`,
      [matchId],
    );
    assert.equal(outboxRows.length, 1);
    assert.deepEqual(outboxRows[0], {
      payout_id: outboxRows[0]!.payout_id,
      user_id: "p2",
      destination_embedded_pubkey: emb2,
      mint: USDT_MINT,
      gross_atoms: "18950000",
      clearing_fee_atoms: "1000000",
      net_payout_atoms: "17950000",
      status: "queued",
      idempotency_key: `direct-payout:${matchId}:p2:${USDT_MINT}`,
    });

    // Zero custodial IOUs in basket_entitlements, even after runBasketAutomation executes
    const mockBasketAdapter: BasketAdapters = {
      enabled: true,
      network: "mainnet-beta",
      escrowProgram: ESCROW_PROGRAM,
      onchainIdempotency: true,
      transaction: tx,
      rpc,
      verifySettlement: async () => {
        throw new Error("Should not run legacy basket custody verification for direct-payout matches");
      },
      submitWithdrawal: async () => ({ signature: sig(9) }),
      confirmWithdrawal: async () => ({ status: "pending" }),
    };
    const legacyAuto = await runBasketAutomation(sql, mockBasketAdapter, NOW + 36);
    assert.deepEqual(legacyAuto, { confirmed: 0, pending: 0 });
    assert.equal((await sql.query("SELECT * FROM basket_entitlements")).length, 0);

    // Outbox worker broadcasts sponsored SPL TransferChecked directly to emb2 outside DB tx
    let broadcastCalls = 0;
    const payoutAdapter: DirectPayoutAdapter = {
      enabled: true,
      network: "mainnet-beta",
      transaction: tx,
      broadcastDirectPayout: async (op) => {
        assertOutsideTx("broadcastDirectPayout");
        broadcastCalls++;
        const built = buildSplSplitTransaction({
          actionType: "match_payout",
          idempotencyKey: op.idempotencyKey,
          sourceOwner: vaultOwner,
          mint: op.mint,
          decimals: op.decimals,
          tokenProgram: op.tokenProgram,
          splits: [
            {
              recipientOwner: op.destinationEmbeddedPubkey,
              amountAtoms: op.netPayoutAtoms,
              label: "match_payout",
            },
          ],
          recentBlockhash: Keypair.generate().publicKey.toBase58(),
          protocolRelayerPubkey: relayer,
        });
        assert.equal(built.gasPolicy.sponsored, true);
        assert.equal(built.feePayer, relayer);
        assert.equal(built.transfers[0]!.amountAtoms, 17_950_000n);
        assert.equal(
          built.transfers[0]!.destinationAta,
          deriveAssociatedTokenAddress(emb2, USDT_MINT, SPL_TOKEN_PROGRAM_ID),
        );
        const memoIx = built.transaction.instructions.find(
          (ix) => ix.programId.toBase58() === MEMO_PROGRAM_ID,
        );
        assert.ok(memoIx);
        const parsed = parseEconomyActionMemo(new TextDecoder().decode(memoIx.data));
        assert.equal(parsed?.actionType, "match_payout");
        assert.equal(parsed?.idempotencyKey, op.idempotencyKey);
        return { signature: sig(20) };
      },
      confirmDirectPayout: async (op) => {
        assertOutsideTx("confirmDirectPayout");
        assert.equal(op.txSignature, sig(20));
        return { status: "confirmed", signature: sig(20), slot: 777001 };
      },
    };

    const workerRes = await processDirectPayoutOutbox(sql, payoutAdapter, NOW + 40);
    assert.deepEqual(workerRes, { confirmed: 1, pending: 0, failed: 0 });
    assert.equal(broadcastCalls, 1);

    // Repeat worker poll is idempotent (0 new broadcasts, allowance unchanged)
    const workerReplay = await processDirectPayoutOutbox(sql, payoutAdapter, NOW + 41);
    assert.deepEqual(workerReplay, { confirmed: 0, pending: 0, failed: 0 });
    assert.equal(broadcastCalls, 1);

    const [confirmedOutbox] = await sql.query<{ status: string; tx_signature: string; slot: string; confirmed_at: string }>(
      "SELECT status, tx_signature, slot::text, confirmed_at::text FROM direct_payout_outbox WHERE match_id = $1",
      [matchId],
    );
    assert.deepEqual(confirmedOutbox, {
      status: "confirmed",
      tx_signature: sig(20),
      slot: "777001",
      confirmed_at: String(NOW + 40),
    });

    const receiptsRows = await sql.query<{ action_type: string; user_id: string; mint: string; amount_atoms: string; tx_signature: string; slot: string }>(
      "SELECT action_type, user_id, mint, amount_atoms::text, tx_signature, slot::text FROM onchain_economy_receipts",
    );
    assert.deepEqual(receiptsRows, [
      {
        action_type: "match_payout",
        user_id: "p2",
        mint: USDT_MINT,
        amount_atoms: "17950000",
        tx_signature: sig(20),
        slot: "777001",
      },
    ]);

    const [allowance] = await sql.query<{
      embedded_pubkey: string;
      total_cleared_in_atoms: string;
      usable: string;
    }>(
      `SELECT embedded_pubkey,
              total_cleared_in_atoms::text,
              usable_cleared_allowance_atoms(total_cleared_in_atoms, total_spent_in_economy_atoms, total_exited_external_atoms)::text AS usable
         FROM cleared_provenance_allowance
        WHERE user_id = 'p2' AND mint = $1`,
      [USDT_MINT],
    );
    assert.deepEqual(allowance, {
      embedded_pubkey: emb2,
      total_cleared_in_atoms: "17950000",
      usable: "17950000",
    });
  } finally {
    await db.close();
  }
});

test("2. processDirectPayoutOutbox reconciles pending broadcasts without double-sending and marks terminal failures cleanly", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    await sql.query(
      `INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit,stake_tier,ruleset,visibility,entry_gc,vault_gc,pubkey)
       VALUES ('RECON1','u1','settled',$1,2,'street','classic','public',0,0,'pda-RECON1'),
              ('FAIL01','u2','settled',$1,2,'street','classic','public',0,0,'pda-FAIL01')`,
      [new Date(NOW + 3_600_000).toISOString()],
    );
    await sql.query(
      `INSERT INTO matches(id,room_id,status,state,seq,action_revision)
       VALUES ('m-RECON1','RECON1','settled','{}'::jsonb,1,0),
              ('m-FAIL01','FAIL01','settled','{}'::jsonb,1,0)`,
    );

    const emb1 = Keypair.generate().publicKey.toBase58();
    const emb2 = Keypair.generate().publicKey.toBase58();

    await sql.query(
      `INSERT INTO direct_payout_outbox (
         match_id, user_id, destination_embedded_pubkey, mint,
         gross_atoms, clearing_fee_atoms, net_payout_atoms,
         status, idempotency_key, created_at
       )
       VALUES
         ('m-RECON1', 'u1', $1, $2, 5250000, 250000, 5000000, 'queued', 'idem-recon-1', $3),
         ('m-FAIL01', 'u2', $4, $2, 2100000, 100000, 2000000, 'queued', 'idem-fail-1', $5)`,
      [emb1, USDT_MINT, NOW, emb2, NOW + 1],
    );

    let pass = 0;
    const broadcasts: string[] = [];
    const adapter: DirectPayoutAdapter = {
      enabled: true,
      network: "mainnet-beta",
      transaction: tx,
      broadcastDirectPayout: async (op) => {
        assertOutsideTx("broadcastDirectPayout");
        broadcasts.push(op.idempotencyKey);
        return { signature: op.idempotencyKey === "idem-recon-1" ? sig(31) : sig(32) };
      },
      confirmDirectPayout: async (op) => {
        assertOutsideTx("confirmDirectPayout");
        if (op.idempotencyKey === "idem-recon-1") {
          return pass === 1
            ? { status: "pending" }
            : { status: "confirmed", signature: sig(31), slot: 888001 };
        }
        return { status: "failed", terminal: true };
      },
    };

    // Pass 1: m-RECON1 broadcasts -> pending; m-FAIL01 broadcasts -> terminal failure
    pass = 1;
    const res1 = await processDirectPayoutOutbox(sql, adapter, NOW + 10);
    assert.deepEqual(res1, { confirmed: 0, pending: 1, failed: 1 });
    assert.deepEqual(broadcasts, ["idem-recon-1", "idem-fail-1"]);

    // Pass 2: m-RECON1 reconciles existing tx_signature without calling broadcastDirectPayout again
    pass = 2;
    const res2 = await processDirectPayoutOutbox(sql, adapter, NOW + 20);
    assert.deepEqual(res2, { confirmed: 1, pending: 0, failed: 0 });
    assert.deepEqual(broadcasts, ["idem-recon-1", "idem-fail-1"]);

    const rows = await sql.query<{ match_id: string; status: string; tx_signature: string | null }>(
      "SELECT match_id, status, tx_signature FROM direct_payout_outbox ORDER BY created_at",
    );
    assert.deepEqual(rows, [
      { match_id: "m-RECON1", status: "confirmed", tx_signature: sig(31) },
      { match_id: "m-FAIL01", status: "failed", tx_signature: sig(32) },
    ]);

    const receipts = await sql.query<{ user_id: string; amount_atoms: string }>(
      "SELECT user_id, amount_atoms::text FROM onchain_economy_receipts",
    );
    assert.deepEqual(receipts, [{ user_id: "u1", amount_atoms: "5000000" }]);

    const allowances = await sql.query<{ user_id: string; total_cleared_in_atoms: string }>(
      "SELECT user_id, total_cleared_in_atoms::text FROM cleared_provenance_allowance",
    );
    assert.deepEqual(allowances, [{ user_id: "u1", total_cleared_in_atoms: "5000000" }]);
  } finally {
    await db.close();
  }
});

test("3. settleFundedClearingMatch deducts legacy credit_positions First-Lien sweep before queueing direct_payout_outbox", async () => {
  const { db, sql, tx, assertOutsideTx } = await setupDb();
  try {
    await configureEconomyAsset(sql, {
      network: "mainnet-beta",
      mint: NATIVE_MINT,
      escrowProgram: ESCROW_PROGRAM,
    });
    await sql.query(
      "INSERT INTO wager_supported_tokens(network,mint,version,symbol,decimals,token_program,approved) VALUES ('mainnet-beta',$1,'v1','USDT',6,$2,true) ON CONFLICT DO NOTHING",
      [USDT_MINT, SPL_TOKEN_PROGRAM_ID],
    );
    await tx((s) =>
      initializeCentralBankVault(s, {
        mint: USDT_MINT,
        initialReserveAtoms: 100_000_000n,
        maxMatchTopupBps: 5000,
        now: NOW,
      }),
    );

    const emb1 = Keypair.generate().publicKey.toBase58();
    const emb2 = Keypair.generate().publicKey.toBase58();

    for (const [uid, extPub, embPub] of [
      ["p1", addr(10), emb1],
      ["p2", addr(11), emb2],
    ] as const) {
      await sql.query(
        `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, true)`,
        [uid, `${uid}@rave.test`],
      );
      await sql.query(
        "INSERT INTO wallets(user_id,display_name,gc_balance,solana_pubkey,reputation_score,banker_tier) VALUES ($1,$1,5000,$2,120,3)",
        [uid, extPub],
      );
      await sql.query("INSERT INTO verified_wallets(user_id,pubkey) VALUES ($1,$2)", [uid, extPub]);
      await sql.query(
        "INSERT INTO economy_accounts(user_id,available,eligible_winnings,reserved) VALUES ($1,20000000,20000000,0)",
        [uid],
      );
      await sql.query(
        `UPDATE player_embedded_wallets
            SET provider_app_id = 'privy-app',
                provider_user_id = $2,
                provider_wallet_id = $3,
                address = $4,
                status = 'ready'
          WHERE player_id = $1`,
        [uid, `did:privy:${uid}`, `wallet-${uid}`, embPub],
      );
    }

    const openEpoch = Math.floor(NOW / 18_000_000) * 18_000_000;
    await sql.query(
      "INSERT INTO economy_reward_snapshots(epoch_start, configuration_version, snapshotted_at, reward_basis) VALUES ($1, 'v1', $2, 'active-equal-v1')",
      [openEpoch, openEpoch - 1],
    );
    await sql.query(
      `INSERT INTO economy_reward_entitlements(epoch_start, card_id, user_id, category, share_bps, configuration_version, snapshotted_at)
       VALUES ($1, 'executive:3', 'p2', 'executive', 0, 'v1', $2)`,
      [openEpoch, openEpoch - 1],
    );

    // Open active Model B mortgage for p2 (2,000,000 principal at Tier 3 against executive:3)
    const openedPos = await tx((s) =>
      openCreditPosition(s, "p2", 2_000_000n, "executive:3", NOW),
    );
    assert.equal(openedPos.status, "active");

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
      readPrice: async (token) => ({
        source: "jupiter-v3",
        mint: token.mint,
        price: { numerator: "1", denominator: "1" },
        sourceSlot: 100,
        publishedAt: NOW,
      }),
      verifyDeposit: async (q, signature) => {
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
          slot: 100,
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

    const roomId = "LIEN01";
    const matchId = "m-LIEN01";
    await sql.query(
      "INSERT INTO rooms(id,creator_id,status,expiry_at,player_limit,stake_tier,ruleset,visibility,entry_gc,vault_gc,pubkey) VALUES ($1,'p1','open',$2,2,'street','classic','public',0,0,$3)",
      [roomId, new Date(NOW + 3_600_000).toISOString(), `pda-${roomId}`],
    );
    await tx((s) => configureRoomWager(s, wagerAdapters, roomId, "10000000", NOW + 10, "public_clearing"));
    const q1 = await issueWagerQuote(sql, wagerAdapters, { roomId, userId: "p1", mint: USDT_MINT, tokenVersion: "v1" }, NOW + 10);
    const q2 = await issueWagerQuote(sql, wagerAdapters, { roomId, userId: "p2", mint: USDT_MINT, tokenVersion: "v1" }, NOW + 10);
    await acceptWagerDeposit(sql, wagerAdapters, { quoteId: q1.id, userId: "p1", signature: sig(51), name: "P1", token: "hat" }, NOW + 11);
    await acceptWagerDeposit(sql, wagerAdapters, { quoteId: q2.id, userId: "p2", signature: sig(52), name: "P2", token: "car" }, NOW + 11);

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
      await escrowService.lockMatchEscrow(s, {
        matchId,
        roomId,
        room: { entry_gc: 0, vault_gc: 0 },
        seats,
        now: NOW + 15,
      });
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

    // Loan repaid in model_b_mortgages
    const [posAfter] = await sql.query<{ status: string; principal_atoms: string; accrued_fee_atoms: string }>(
      "SELECT status, principal_atoms::text, accrued_fee_atoms::text FROM model_b_mortgages WHERE mortgage_id = $1::uuid",
      [openedPos.positionId],
    );
    assert.equal(posAfter?.status, "repaid");
    const debtSwept = BigInt(posAfter!.principal_atoms) + BigInt(posAfter!.accrued_fee_atoms);
    assert.ok(debtSwept >= 2_000_000n);

    // direct_payout_outbox net payout is reduced by exact debtSwept (19,000,000 - debtSwept)
    const [outbox] = await sql.query<{
      destination_embedded_pubkey: string;
      clearing_fee_atoms: string;
      net_payout_atoms: string;
      gross_atoms: string;
    }>(
      "SELECT destination_embedded_pubkey, clearing_fee_atoms::text, net_payout_atoms::text, gross_atoms::text FROM direct_payout_outbox WHERE match_id = $1",
      [matchId],
    );
    assert.equal(outbox?.destination_embedded_pubkey, emb2);
    assert.equal(outbox?.clearing_fee_atoms, "1000000");
    assert.equal(outbox?.net_payout_atoms, (19_000_000n - debtSwept).toString());
    assert.equal(outbox?.gross_atoms, (20_000_000n - debtSwept).toString());
    assert.equal((await sql.query("SELECT * FROM basket_entitlements")).length, 0);
  } finally {
    await db.close();
  }
});
