import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after, before } from "node:test";
import { Keypair, Transaction } from "@solana/web3.js";
import { PGlite } from "@electric-sql/pglite";
import type { Sql } from "../db.ts";
import { deriveAssociatedTokenAddress, encodeBase58 } from "../solana/spl-transfer.ts";
import type { WagerRpc } from "../solana/helius-wagers.server.ts";
import type { EmbeddedWalletSignerAdapter } from "../solana/embedded-signer.server.ts";
import {
  FREE_PARKING_EXTEND_PER_TICKET_MS,
  FREE_PARKING_INITIAL_DURATION_MS,
  FREE_PARKING_MAX_REMAINING_MS,
  buyFreeParkingTickets,
  calculateTicketBatchCostAtoms,
  claimFreeParkingDividends,
  readFreeParkingOverview,
  settleExpiredFreeParkingRound,
} from "./free-parking.server.ts";
import {
  loadFreeParkingReceiptCandidates,
  verifyFreeParkingReceipt,
} from "./free-parking-receipts.server.ts";
import {
  executeVerifiedFreeParkingDividendClaim,
  executeVerifiedFreeParkingPurchase,
  executeVerifiedFreeParkingSettlement,
  getFreeParkingTransferStatus,
  type FreeParkingSettlementRuntime,
} from "./free-parking-settlement.server.ts";
import {
  ProvenanceAllowanceError,
  creditClearedInflow,
  getUsableClearedAllowance,
} from "./provenance-allowance.server.ts";

type Db = Pick<Sql, "query">;

const NOW = 1_865_000_000_000;
const MIGRATIONS = [
  "0001_auth.sql",
  "0002_rave.sql",
  "0009_wallet_proof.sql",
  "0021_player_identity.sql",
  "0022_embedded_wallets.sql",
  "0035_non_custodial_final_architecture.sql",
  "0036_free_parking_jackpot.sql",
];

const MINT_TIMER = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const MINT_GATE = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MINT_DIVIDENDS = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const MINT_SETTLE = "So11111111111111111111111111111111111111112";

const ADDRESS_TIMER = "BPFLoaderUpgradeab1e11111111111111111111111";
const ADDRESS_GATE_POOR = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ADDRESS_GATE_RICH = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const ADDRESS_DIVIDEND_A = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const ADDRESS_DIVIDEND_B = "SysvarRent111111111111111111111111111111111";
const ADDRESS_SETTLE_A = "Vote111111111111111111111111111111111111111";
const ADDRESS_SETTLE_B = "Stake11111111111111111111111111111111111111";

const db = new PGlite();

function sqlFor(conn: { query: PGlite["query"] }): Db {
  return {
    query: async <T>(query: string, params: unknown[] = []) =>
      (await conn.query<T>(query, params)).rows,
  };
}

function tx<T>(work: (connection: Db) => Promise<T>): Promise<T> {
  return db.transaction((connection) => work(sqlFor(connection)));
}

async function createPlayer(
  connection: Db,
  input: { id: string; username: string; address: string; name?: string },
): Promise<void> {
  await connection.query(
    `INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)`,
    [input.id, input.name ?? input.username, `${input.id}@free-parking.test`],
  );
  await connection.query(
    `INSERT INTO player_username_claims (username, player_id) VALUES ($1, $2)`,
    [input.username, input.id],
  );
  await connection.query(
    `UPDATE player_accounts
        SET username = $2, username_chosen = true, version = version + 1
      WHERE player_id = $1`,
    [input.id, input.username],
  );
  await connection.query(
    `UPDATE player_embedded_wallets
        SET provider_app_id = $2, provider_user_id = $3, provider_wallet_id = $4,
            address = $5, status = 'ready'
      WHERE player_id = $1`,
    [input.id, "test-app", `provider-user-${input.id}`, `provider-wallet-${input.id}`, input.address],
  );
}

async function creditPlayer(
  connection: Db,
  input: { userId: string; mint: string; address: string; amountAtoms: bigint; now?: number },
): Promise<void> {
  await creditClearedInflow(connection, {
    userId: input.userId,
    embeddedPubkey: input.address,
    mint: input.mint,
    amountAtoms: input.amountAtoms,
    now: input.now ?? NOW,
  });
}

before(async () => {
  for (const file of MIGRATIONS) {
    await db.exec(await readFile(new URL(`../../../migrations/${file}`, import.meta.url), "utf8"));
  }
});

after(async () => {
  await db.close();
});

test("escalating BigInt ticket pricing and the 15m -> 60m hard-capped timer extension", async () => {
  assert.equal(calculateTicketBatchCostAtoms(1_000_000n, 200, 0, 1), 1_000_000n);
  assert.equal(calculateTicketBatchCostAtoms(1_000_000n, 200, 0, 2), 2_020_000n);
  assert.equal(calculateTicketBatchCostAtoms(1_000_000n, 200, 2, 2), 2_100_000n);
  assert.ok(
    calculateTicketBatchCostAtoms(1_000_000n, 200, 4, 2) >
      calculateTicketBatchCostAtoms(1_000_000n, 200, 2, 2),
  );

  for (const quantity of [0, 26, 1.5, Number.NaN]) {
    assert.throws(() => calculateTicketBatchCostAtoms(1_000_000n, 200, 0, quantity), /quantity/i);
  }
  assert.throws(() => calculateTicketBatchCostAtoms(0n, 200, 0, 1), /base ticket price/i);
  assert.throws(() => calculateTicketBatchCostAtoms(1_000_000n, -1, 0, 1), /increment/i);
  assert.throws(() => calculateTicketBatchCostAtoms(1_000_000n, 10001, 0, 1), /increment/i);
  assert.throws(() => calculateTicketBatchCostAtoms(1_000_000n, 200, -1, 1), /ticket count/i);

  await tx(async (connection) => {
    await createPlayer(connection, {
      id: "timer-player",
      username: "timerplayer",
      address: ADDRESS_TIMER,
    });
    await creditPlayer(connection, {
      userId: "timer-player",
      mint: MINT_TIMER,
      address: ADDRESS_TIMER,
      amountAtoms: 1_000_000_000n,
    });
  });

  const initial = await tx((connection) =>
    readFreeParkingOverview(connection, "timer-player", MINT_TIMER, NOW),
  );
  assert.equal(initial.activeRound.endsAt, NOW + FREE_PARKING_INITIAL_DURATION_MS);
  assert.equal(initial.activeRound.nextTicketPriceAtoms, "1000000");
  assert.equal(initial.activeRound.totalTickets, 0);

  const first = await tx((connection) =>
    buyFreeParkingTickets(connection, {
      userId: "timer-player",
      mint: MINT_TIMER,
      quantity: 1,
      txSignature: "fp-buy:timer-1",
      now: NOW,
    }),
  );
  assert.equal(first.totalPaidAtoms, "1000000");
  assert.equal(
    first.endsAt,
    NOW + FREE_PARKING_INITIAL_DURATION_MS + FREE_PARKING_EXTEND_PER_TICKET_MS,
  );

  for (let batch = 2; batch <= 5; batch += 1) {
    await tx((connection) =>
      buyFreeParkingTickets(connection, {
        userId: "timer-player",
        mint: MINT_TIMER,
        quantity: 25,
        txSignature: `fp-buy:timer-${batch}`,
        now: NOW,
      }),
    );
  }

  const capped = await tx((connection) =>
    readFreeParkingOverview(connection, "timer-player", MINT_TIMER, NOW),
  );
  assert.equal(capped.activeRound.endsAt, NOW + FREE_PARKING_MAX_REMAINING_MS);
  assert.equal(capped.activeRound.totalTickets, 101);
  assert.ok(BigInt(capped.activeRound.nextTicketPriceAtoms) > 1_000_000n);
});

test("cleared Provenance Allowance gate rejects unfunded players and deducts the exact spend", async () => {
  await tx(async (connection) => {
    await createPlayer(connection, {
      id: "gate-poor",
      username: "gatepoor",
      address: ADDRESS_GATE_POOR,
    });
    await createPlayer(connection, {
      id: "gate-rich",
      username: "gaterich",
      address: ADDRESS_GATE_RICH,
    });
  });

  await tx((connection) => readFreeParkingOverview(connection, "gate-poor", MINT_GATE, NOW));

  await assert.rejects(
    tx((connection) =>
      buyFreeParkingTickets(connection, {
        userId: "gate-poor",
        mint: MINT_GATE,
        quantity: 1,
        txSignature: "fp-buy:gate-poor",
        now: NOW,
      }),
    ),
    (error: unknown) =>
      error instanceof ProvenanceAllowanceError &&
      error.code === "ALLOWANCE_RECORD_NOT_FOUND",
  );

  const afterFailure = await tx((connection) =>
    readFreeParkingOverview(connection, "gate-poor", MINT_GATE, NOW),
  );
  assert.equal(afterFailure.activeRound.totalTickets, 0);
  assert.equal(afterFailure.activeRound.potAtoms, "0");
  const purchases = await tx((connection) =>
    connection.query("SELECT * FROM free_parking_purchases WHERE round_id = $1", [
      afterFailure.activeRound.roundId,
    ]),
  );
  assert.equal(purchases.length, 0);

  await tx((connection) =>
    creditPlayer(connection, {
      userId: "gate-rich",
      mint: MINT_GATE,
      address: ADDRESS_GATE_RICH,
      amountAtoms: 10_000_000n,
    }),
  );

  const expectedCost = calculateTicketBatchCostAtoms(1_000_000n, 200, 0, 2);
  const receipt = await tx((connection) =>
    buyFreeParkingTickets(connection, {
      userId: "gate-rich",
      mint: MINT_GATE,
      quantity: 2,
      txSignature: "fp-buy:gate-rich",
      now: NOW,
    }),
  );
  assert.equal(receipt.totalPaidAtoms, expectedCost.toString());

  const allowance = await tx((connection) =>
    getUsableClearedAllowance(connection, "gate-rich", MINT_GATE),
  );
  assert.equal(allowance.totalSpentInEconomyAtoms, expectedCost);
  assert.equal(allowance.usableAllowanceAtoms, 10_000_000n - expectedCost);
});

test("two-player dividends accrue pro-rata without letting a new buyer steal the prior pool", async () => {
  await tx(async (connection) => {
    await createPlayer(connection, {
      id: "dividend-a",
      username: "dividenda",
      address: ADDRESS_DIVIDEND_A,
    });
    await createPlayer(connection, {
      id: "dividend-b",
      username: "dividendb",
      address: ADDRESS_DIVIDEND_B,
    });
    await creditPlayer(connection, {
      userId: "dividend-a",
      mint: MINT_DIVIDENDS,
      address: ADDRESS_DIVIDEND_A,
      amountAtoms: 100_000_000n,
    });
    await creditPlayer(connection, {
      userId: "dividend-b",
      mint: MINT_DIVIDENDS,
      address: ADDRESS_DIVIDEND_B,
      amountAtoms: 100_000_000n,
    });
  });

  const buyA = await tx((connection) =>
    buyFreeParkingTickets(connection, {
      userId: "dividend-a",
      mint: MINT_DIVIDENDS,
      quantity: 2,
      txSignature: "fp-buy:dividend-a",
      now: NOW,
    }),
  );
  assert.equal(buyA.totalPaidAtoms, "2020000");

  const aAlone = await tx((connection) =>
    readFreeParkingOverview(connection, "dividend-a", MINT_DIVIDENDS, NOW),
  );
  assert.equal(aAlone.userTickets, 2);
  assert.equal(aAlone.claimableDividendsAtoms, "0");

  const buyB = await tx((connection) =>
    buyFreeParkingTickets(connection, {
      userId: "dividend-b",
      mint: MINT_DIVIDENDS,
      quantity: 2,
      txSignature: "fp-buy:dividend-b",
      now: NOW,
    }),
  );
  assert.equal(buyB.totalPaidAtoms, "2100000");

  const [aAfter, bAfter] = await Promise.all([
    tx((connection) => readFreeParkingOverview(connection, "dividend-a", MINT_DIVIDENDS, NOW)),
    tx((connection) => readFreeParkingOverview(connection, "dividend-b", MINT_DIVIDENDS, NOW)),
  ]);
  assert.equal(aAfter.userTickets, 2);
  assert.equal(aAfter.claimableDividendsAtoms, "14000");
  assert.equal(bAfter.userTickets, 2);
  assert.equal(bAfter.claimableDividendsAtoms, "0");

  const allowanceBeforeClaim = await tx((connection) =>
    getUsableClearedAllowance(connection, "dividend-a", MINT_DIVIDENDS),
  );
  const claim = await tx((connection) =>
    claimFreeParkingDividends(connection, {
      userId: "dividend-a",
      roundId: buyA.roundId,
      now: NOW + 1,
    }),
  );
  assert.equal(claim.claimedAtoms, "14000");

  const allowanceAfterClaim = await tx((connection) =>
    getUsableClearedAllowance(connection, "dividend-a", MINT_DIVIDENDS),
  );
  assert.equal(
    allowanceAfterClaim.totalClearedInAtoms,
    allowanceBeforeClaim.totalClearedInAtoms + 14_000n,
  );
  assert.equal(
    allowanceAfterClaim.usableAllowanceAtoms,
    allowanceBeforeClaim.usableAllowanceAtoms + 14_000n,
  );

  const aSettled = await tx((connection) =>
    readFreeParkingOverview(connection, "dividend-a", MINT_DIVIDENDS, NOW + 1),
  );
  assert.equal(aSettled.claimableDividendsAtoms, "0");
  await assert.rejects(
    tx((connection) =>
      claimFreeParkingDividends(connection, {
        userId: "dividend-a",
        roundId: buyA.roundId,
        now: NOW + 2,
      }),
    ),
    /No claimable Free Parking dividends/,
  );
});

test("expired rounds settle to the final buyer, roll over, and never expose embedded wallet addresses", async () => {
  await tx(async (connection) => {
    await createPlayer(connection, {
      id: "settle-a",
      username: "settlea",
      address: ADDRESS_SETTLE_A,
    });
    await createPlayer(connection, {
      id: "settle-b",
      username: "settleb",
      address: ADDRESS_SETTLE_B,
    });
    await creditPlayer(connection, {
      userId: "settle-a",
      mint: MINT_SETTLE,
      address: ADDRESS_SETTLE_A,
      amountAtoms: 50_000_000n,
    });
    await creditPlayer(connection, {
      userId: "settle-b",
      mint: MINT_SETTLE,
      address: ADDRESS_SETTLE_B,
      amountAtoms: 50_000_000n,
    });
  });

  const buyA = await tx((connection) =>
    buyFreeParkingTickets(connection, {
      userId: "settle-a",
      mint: MINT_SETTLE,
      quantity: 1,
      txSignature: "fp-buy:settle-a",
      now: NOW,
    }),
  );
  const buyB = await tx((connection) =>
    buyFreeParkingTickets(connection, {
      userId: "settle-b",
      mint: MINT_SETTLE,
      quantity: 1,
      txSignature: "fp-buy:settle-b",
      now: NOW,
    }),
  );
  assert.equal(buyA.roundId, buyB.roundId);

  const allowanceBeforeSettlement = await tx((connection) =>
    getUsableClearedAllowance(connection, "settle-b", MINT_SETTLE),
  );

  await assert.rejects(
    tx((connection) =>
      settleExpiredFreeParkingRound(connection, {
        roundId: buyB.roundId,
        payoutTxSignature: "fp-settle:too-early",
        now: buyB.endsAt - 1,
      }),
    ),
    /has not ended yet/,
  );

  const settlement = await tx((connection) =>
    settleExpiredFreeParkingRound(connection, {
      roundId: buyB.roundId,
      payoutTxSignature: "fp-settle:settle-round",
      now: buyB.endsAt,
    }),
  );
  assert.equal(settlement.settledRoundId, buyB.roundId);
  assert.equal(settlement.winnerUserId, "settle-b");
  assert.equal(settlement.potPaidAtoms, "1212000");
  assert.notEqual(settlement.nextRoundId, buyB.roundId);

  const allowanceAfterSettlement = await tx((connection) =>
    getUsableClearedAllowance(connection, "settle-b", MINT_SETTLE),
  );
  assert.equal(
    allowanceAfterSettlement.usableAllowanceAtoms,
    allowanceBeforeSettlement.usableAllowanceAtoms + 1_212_000n,
  );

  const [settledRow] = await tx((connection) =>
    connection.query<{ status: string; payout_tx_signature: string | null }>(
      "SELECT status, payout_tx_signature FROM free_parking_rounds WHERE round_id = $1",
      [buyB.roundId],
    ),
  );
  assert.equal(settledRow?.status, "settled");
  assert.equal(settledRow?.payout_tx_signature, "fp-settle:settle-round");

  const [nextRound] = await tx((connection) =>
    connection.query<{ round_id: string; status: string; total_tickets: string }>(
      `SELECT round_id::text AS round_id, status, total_tickets::text AS total_tickets
         FROM free_parking_rounds WHERE round_id = $1`,
      [settlement.nextRoundId],
    ),
  );
  assert.equal(nextRound?.status, "active");
  assert.equal(nextRound?.total_tickets, "0");

  const overview = await tx((connection) =>
    readFreeParkingOverview(connection, "settle-a", MINT_SETTLE, buyB.endsAt),
  );
  assert.equal(overview.activeRound.roundId, settlement.nextRoundId);
  assert.equal(overview.activeRound.totalTickets, 0);
  const settledView = overview.recentRounds.find((round) => round.roundId === buyB.roundId);
  assert.equal(settledView?.status, "settled");
  assert.equal(settledView?.winnerLabel, "@settleb");
  assert.equal(settledView?.potAtoms, "1212000");

  const serialized = JSON.stringify(overview);
  for (const address of [
    ADDRESS_SETTLE_A,
    ADDRESS_SETTLE_B,
    ADDRESS_TIMER,
    ADDRESS_GATE_POOR,
    ADDRESS_GATE_RICH,
    ADDRESS_DIVIDEND_A,
    ADDRESS_DIVIDEND_B,
  ]) {
    assert.equal(serialized.includes(address), false);
  }
  assert.equal(serialized.includes("embedded_pubkey"), false);
  assert.equal(serialized.includes("last_buyer_embedded_pubkey"), false);
});

test("verified SPL Free Parking settlement executes and verifies purchase, dividend claim, jackpot payout, and on-chain receipts", async () => {
  // 1. Fail-closed transfer status check
  const disabledStatus = getFreeParkingTransferStatus({});
  assert.equal(disabledStatus.enabled, false);
  assert.ok(disabledStatus.reason);

  const vaultKeypair = Keypair.generate();
  const playerAKeypair = Keypair.generate();
  const playerBKeypair = Keypair.generate();
  const mintKeypair = Keypair.generate();
  const mint = mintKeypair.publicKey.toBase58();
  const vaultOwner = vaultKeypair.publicKey.toBase58();
  const addrA = playerAKeypair.publicKey.toBase58();
  const addrB = playerBKeypair.publicKey.toBase58();

  const enabledStatus = getFreeParkingTransferStatus({
    SOLANA_ECONOMY_MINT: mint,
    SOLANA_FREE_PARKING_TOKEN_DECIMALS: "6",
    SOLANA_FREE_PARKING_VAULT_SECRET_KEY: JSON.stringify(Array.from(vaultKeypair.secretKey)),
    SOLANA_FREE_PARKING_VAULT_ADDRESS: vaultOwner,
    EMBEDDED_WALLET_PROVIDER: "openfort",
    OPENFORT_SECRET_KEY: "sk_test_mock_key",
    OPENFORT_WALLET_SECRET: "ws_test_mock_secret",
  });
  assert.equal(enabledStatus.enabled, true);
  assert.equal(enabledStatus.reason, null);

  await tx(async (connection) => {
    await createPlayer(connection, { id: "spl-a", username: "splalpha", address: addrA });
    await createPlayer(connection, { id: "spl-b", username: "splbeta", address: addrB });
    await creditPlayer(connection, { userId: "spl-a", mint, address: addrA, amountAtoms: 10_000_000n });
    await creditPlayer(connection, { userId: "spl-b", mint, address: addrB, amountAtoms: 10_000_000n });
  });

  const blockhash = Keypair.generate().publicKey.toBase58();
  const sigFor = (n: number) =>
    encodeBase58(Uint8Array.from({ length: 64 }, (_, i) => ((n * 19 + i) % 250) + 1));
  const txsBySig = new Map<string, { sourceOwner: string; destOwner: string; atoms: string; blockTimeSec: number }>();
  let sendCount = 0;
  let forceUnfinalized = false;
  let mockNowMs = Date.now();

  const mockRpc: WagerRpc = async <T>(method: string, params: unknown[]): Promise<T> => {
    if (method === "getGenesisHash") {
      return "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" as T;
    }
    if (method === "getAccountInfo") {
      return {
        value: {
          owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          data: { parsed: { type: "mint", info: { decimals: 6, isInitialized: true } } },
        },
      } as T;
    }
    if (method === "getLatestBlockhash") {
      return { value: { blockhash } } as T;
    }
    if (method === "sendTransaction") {
      sendCount += 1;
      const sig = sigFor(sendCount);
      const raw = Buffer.from(params[0] as string, "base64");
      const parsedTx = Transaction.from(raw);
      const transferIx = parsedTx.instructions.find((ix) => ix.data.length === 10 && ix.data[0] === 12);
      assert.ok(transferIx, "Expected SPL TransferChecked instruction");
      const atoms = new DataView(transferIx.data.buffer, transferIx.data.byteOffset, transferIx.data.byteLength)
        .getBigUint64(1, true)
        .toString();
      const sourceOwner = transferIx.keys[3]!.pubkey.toBase58();
      const destAta = transferIx.keys[2]!.pubkey.toBase58();
      const destOwner =
        destAta === deriveAssociatedTokenAddress(vaultOwner, mint)
          ? vaultOwner
          : destAta === deriveAssociatedTokenAddress(addrA, mint)
            ? addrA
            : addrB;
      txsBySig.set(sig, {
        sourceOwner,
        destOwner,
        atoms,
        blockTimeSec: Math.floor(mockNowMs / 1000),
      });
      return sig as T;
    }
    if (method === "getTransaction") {
      if (forceUnfinalized) return null as T;
      const sig = params[0] as string;
      const rec = txsBySig.get(sig);
      if (!rec) return null as T;
      const srcAta = deriveAssociatedTokenAddress(rec.sourceOwner, mint);
      const dstAta = deriveAssociatedTokenAddress(rec.destOwner, mint);
      const preSrc = (BigInt(rec.atoms) * 3n).toString();
      const postSrc = (BigInt(rec.atoms) * 2n).toString();
      return {
        slot: 777,
        blockTime: rec.blockTimeSec,
        transaction: {
          signatures: [sig],
          message: {
            accountKeys: [
              { pubkey: rec.sourceOwner, signer: true },
              { pubkey: srcAta, signer: false },
              { pubkey: dstAta, signer: false },
            ],
          },
        },
        meta: {
          err: null,
          preTokenBalances: [
            { accountIndex: 1, mint, owner: rec.sourceOwner, uiTokenAmount: { amount: preSrc, decimals: 6 } },
            { accountIndex: 2, mint, owner: rec.destOwner, uiTokenAmount: { amount: "0", decimals: 6 } },
          ],
          postTokenBalances: [
            { accountIndex: 1, mint, owner: rec.sourceOwner, uiTokenAmount: { amount: postSrc, decimals: 6 } },
            { accountIndex: 2, mint, owner: rec.destOwner, uiTokenAmount: { amount: rec.atoms, decimals: 6 } },
          ],
        },
      } as T;
    }
    throw new Error(`Unexpected mock RPC method: ${method}`);
  };

  const embeddedKeypairs = new Map<string, Keypair>([
    [addrA, playerAKeypair],
    [addrB, playerBKeypair],
  ]);
  const mockEmbeddedAdapter: EmbeddedWalletSignerAdapter = {
    provider: "openfort",
    provisionWallet: async () => {
      throw new Error("not used in settlement test");
    },
    describeCustodyCapabilities: () => ({
      custody: "non_custodial_ed25519",
      keyExportable: true,
      externalTransferGate: "none",
      provider: "openfort",
    }),
    signTransaction: async ({ wallet, serializedTransactionBase64 }) => {
      const kp = embeddedKeypairs.get(wallet.address);
      assert.ok(kp, "Unknown test embedded wallet");
      const parsed = Transaction.from(Buffer.from(serializedTransactionBase64, "base64"));
      parsed.partialSign(kp);
      return { signedTransactionBase64: Buffer.from(parsed.serialize()).toString("base64") };
    },
  };

  const runtime: FreeParkingSettlementRuntime = {
    network: "devnet",
    mint,
    decimals: 6,
    vaultOwner,
    vaultKeypair,
    relayerKeypair: vaultKeypair,
    rpc: mockRpc,
    embeddedAdapter: mockEmbeddedAdapter,
    pollIntervalMs: 0,
    maxPollAttempts: 1,
  };

  const t0 = Date.now();

  // 2. Unfinalized RPC proof must reject and leave DB completely untouched
  forceUnfinalized = true;
  await assert.rejects(
    executeVerifiedFreeParkingPurchase(tx, runtime, {
      userId: "spl-a",
      quantity: 1,
      requestId: "11111111-1111-4111-8111-111111111111",
      now: t0,
    }),
    /has not reached finalized verification/,
  );
  const afterFailedOverview = await tx((connection) => readFreeParkingOverview(connection, "spl-a", mint, t0));
  assert.equal(afterFailedOverview.activeRound.totalTickets, 0);
  forceUnfinalized = false;

  // 3. Verified purchases by Player A then Player B
  const buyA = await executeVerifiedFreeParkingPurchase(tx, runtime, {
    userId: "spl-a",
    quantity: 1,
    requestId: "22222222-2222-4222-8222-222222222222",
    now: t0 + 1000,
  });
  assert.equal(buyA.receipt.totalPaidAtoms, "1000000");
  assert.equal(buyA.receipt.slot, 777);

  const buyB = await executeVerifiedFreeParkingPurchase(tx, runtime, {
    userId: "spl-b",
    quantity: 1,
    requestId: "33333333-3333-4333-8333-333333333333",
    now: t0 + 2000,
  });
  assert.equal(buyB.receipt.totalPaidAtoms, "1020000");
  assert.equal(buyB.overview.activeRound.lastBuyerLabel, "@splbeta");

  // 4. Player A claims verified SPL dividends (707_000 * 1 / 2 - 350_000 debt = 3_500)
  const claimed = await executeVerifiedFreeParkingDividendClaim(tx, runtime, {
    userId: "spl-a",
    roundId: buyA.receipt.roundId,
    requestId: "44444444-4444-4444-8444-444444444444",
    now: t0 + 3000,
  });
  assert.equal(claimed.claimedAtoms, "3500");
  assert.equal(claimed.slot, 777);

  // 5. Expire & settle round via verified vault -> winner SPL jackpot payout
  mockNowMs = buyB.receipt.endsAt + 1000;
  const settled = await executeVerifiedFreeParkingSettlement(tx, runtime, {
    roundId: buyA.receipt.roundId,
    requestId: "55555555-5555-4555-8555-555555555555",
    now: mockNowMs,
  });
  assert.equal(settled.settledRoundId, buyA.receipt.roundId);
  assert.equal(settled.winnerUserId, "spl-b");
  assert.equal(settled.potPaidAtoms, "1212000");
  assert.ok(settled.payoutTxSignature);

  // 6. On-chain receipt loader & verifier confirms both purchases and the jackpot payout
  const candidates = await tx((connection) =>
    loadFreeParkingReceiptCandidates(connection, mint, buyB.receipt.endsAt + 5000),
  );
  assert.equal(candidates.length, 3);
  const verifiedReceipts = await Promise.all(
    candidates.map((candidate) =>
      verifyFreeParkingReceipt(mockRpc, candidate, { network: "devnet", mint, decimals: 6, vaultOwner }),
    ),
  );
  assert.equal(verifiedReceipts.length, 3);
  assert.equal(verifiedReceipts.filter((r) => r.kind === "purchase").length, 2);
  assert.equal(verifiedReceipts.filter((r) => r.kind === "payout").length, 1);
});
