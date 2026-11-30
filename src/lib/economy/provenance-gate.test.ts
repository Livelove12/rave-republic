import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { Keypair } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { pendingMigrations } from "../../../scripts/migration-plan.mjs";
import { EconomyFundsError } from "./feature-purchases.server.ts";
import { MAINNET_USDC_MINT } from "../solana/spl-transfer.ts";
import {
  assertClearedEconomyEligibility,
  consumeProvenanceAllowance,
  handleHeliusOutboundWebhook,
  parseHeliusTransferAtoms,
  processHeliusOutboundWebhook,
  verifyHeliusWebhookAuth,
} from "./provenance-gate.server.ts";
import { creditClearedInflow, consumeClearedEconomySpend } from "./provenance-allowance.server.ts";

const NOW = 1_880_000_000_000;
const WEBHOOK_SECRET = "helius-webhook-secret-key-0123456789abcdef";

const sig = (n: number) =>
  "1".repeat(63) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"[n % 58];

async function setupDb() {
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
  const tx = <T>(work: (s: Sql) => Promise<T>) => db.transaction((conn) => work(sqlFor(conn)));
  return { db, sql, tx };
}

test("1. verifyHeliusWebhookAuth and HTTP endpoint enforce secret, Bearer/raw headers, method, and payload shape", async () => {
  assert.equal(verifyHeliusWebhookAuth(null, WEBHOOK_SECRET), false);
  assert.equal(verifyHeliusWebhookAuth(WEBHOOK_SECRET, "short"), false);
  assert.equal(verifyHeliusWebhookAuth("wrong-secret", WEBHOOK_SECRET), false);
  assert.equal(verifyHeliusWebhookAuth(WEBHOOK_SECRET, WEBHOOK_SECRET), true);
  assert.equal(verifyHeliusWebhookAuth(`Bearer ${WEBHOOK_SECRET}`, WEBHOOK_SECRET), true);

  const methodRes = await handleHeliusOutboundWebhook(
    new Request("https://example.com/api/webhooks/helius-outbound", { method: "GET" }),
    { secret: WEBHOOK_SECRET },
  );
  assert.equal(methodRes.status, 405);

  const unconfiguredRes = await handleHeliusOutboundWebhook(
    new Request("https://example.com/api/webhooks/helius-outbound", { method: "POST", body: "[]" }),
    { secret: "" },
  );
  assert.equal(unconfiguredRes.status, 503);

  const unauthRes = await handleHeliusOutboundWebhook(
    new Request("https://example.com/api/webhooks/helius-outbound", {
      method: "POST",
      headers: { authorization: "Bearer wrong" },
      body: "[]",
    }),
    { secret: WEBHOOK_SECRET },
  );
  assert.equal(unauthRes.status, 401);

  const badJsonRes = await handleHeliusOutboundWebhook(
    new Request("https://example.com/api/webhooks/helius-outbound", {
      method: "POST",
      headers: { authorization: WEBHOOK_SECRET },
      body: "{not-json",
    }),
    { secret: WEBHOOK_SECRET },
  );
  assert.equal(badJsonRes.status, 400);

  assert.equal(
    parseHeliusTransferAtoms({ tokenAmount: 3.5, rawTokenAmount: { tokenAmount: "3500000", decimals: 6 } }, 6),
    3_500_000n,
  );
  assert.equal(parseHeliusTransferAtoms({ tokenAmount: 1.25, decimals: 6 }, 6), 1_250_000n);
  assert.equal(parseHeliusTransferAtoms({ tokenAmount: "1e-6", decimals: 6 }, 6), 1n);
});

test("2. Helius Outbound Webhook records external exits once, preserves protocol transfers, and enforces assertClearedEconomyEligibility", async () => {
  const { db, sql, tx } = await setupDb();
  try {
    const embAlice = Keypair.generate().publicKey.toBase58();
    const embBob = Keypair.generate().publicKey.toBase58();
    const extPhantom = Keypair.generate().publicKey.toBase58();
    const unmonitoredSender = Keypair.generate().publicKey.toBase58();
    const protocolVault = Keypair.generate().publicKey.toBase58();
    const escrowProgram = Keypair.generate().publicKey.toBase58();

    await sql.query(
      "INSERT INTO economy_asset_config(id,network,mint,escrow_program) VALUES (1,'mainnet-beta',$1,$2)",
      [MAINNET_USDC_MINT, escrowProgram],
    );

    for (const [uid, embPub] of [
      ["alice", embAlice],
      ["bob", embBob],
    ] as const) {
      await sql.query(
        `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ($1, $1, $2, true)`,
        [uid, `${uid}@rave.test`],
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

    // Seed alice with 10,000,000 cleared USDC and 2,000,000 already spent -> 8,000,000 usable allowance
    await tx(async (s) => {
      await creditClearedInflow(s, {
        userId: "alice",
        embeddedPubkey: embAlice,
        mint: MAINNET_USDC_MINT,
        amountAtoms: 10_000_000n,
        now: NOW,
      });
      await consumeClearedEconomySpend(s, {
        userId: "alice",
        mint: MAINNET_USDC_MINT,
        amountAtoms: 2_000_000n,
        now: NOW + 1,
      });
    });

    // External outbound transfer to Phantom (3,500,000 via rawTokenAmount)
    const externalTxPayload = [
      {
        signature: sig(10),
        timestamp: Math.floor((NOW + 10_000) / 1000),
        transactionError: null,
        tokenTransfers: [
          {
            fromUserAccount: embAlice,
            toUserAccount: extPhantom,
            mint: MAINNET_USDC_MINT,
            tokenAmount: 3.5,
            rawTokenAmount: { tokenAmount: "3500000", decimals: 6 },
          },
        ],
      },
    ];

    const res1 = await handleHeliusOutboundWebhook(
      new Request("https://example.com/api/webhooks/helius-outbound", {
        method: "POST",
        headers: { authorization: `Bearer ${WEBHOOK_SECRET}` },
        body: JSON.stringify(externalTxPayload),
      }),
      { secret: WEBHOOK_SECRET, sql, transaction: tx, extraProtocolAddresses: [protocolVault] },
    );
    assert.equal(res1.status, 200);
    assert.deepEqual(await res1.json(), {
      ok: true,
      processed: 1,
      recorded: 1,
      duplicates: 0,
      ignored: 0,
    });

    // Exact duplicate webhook replay must NOT double-decrement
    const resReplay = await handleHeliusOutboundWebhook(
      new Request("https://example.com/api/webhooks/helius-outbound", {
        method: "POST",
        headers: { authorization: WEBHOOK_SECRET },
        body: JSON.stringify(externalTxPayload),
      }),
      { secret: WEBHOOK_SECRET, sql, transaction: tx, extraProtocolAddresses: [protocolVault] },
    );
    assert.equal(resReplay.status, 200);
    assert.deepEqual(await resReplay.json(), {
      ok: true,
      processed: 1,
      recorded: 0,
      duplicates: 1,
      ignored: 0,
    });

    // Second external transfer using decimal tokenAmount fallback (1.25 USDC = 1,250,000)
    // mixed alongside ignored transfers: protocolVault, escrowProgram, failed tx, self-transfer, unmonitored sender
    const mixedSummary = await processHeliusOutboundWebhook(
      sql,
      [
        {
          signature: sig(11),
          timestamp: Math.floor((NOW + 20_000) / 1000),
          transactionError: null,
          tokenTransfers: [
            {
              fromUserAccount: embAlice,
              toUserAccount: extPhantom,
              mint: MAINNET_USDC_MINT,
              tokenAmount: 1.25,
              decimals: 6,
            },
          ],
        },
        {
          signature: sig(12),
          transactionError: null,
          tokenTransfers: [
            {
              fromUserAccount: embAlice,
              toUserAccount: protocolVault,
              mint: MAINNET_USDC_MINT,
              rawTokenAmount: { tokenAmount: "2000000", decimals: 6 },
            },
          ],
        },
        {
          signature: sig(13),
          transactionError: null,
          tokenTransfers: [
            {
              fromUserAccount: embAlice,
              toUserAccount: escrowProgram,
              mint: MAINNET_USDC_MINT,
              rawTokenAmount: { tokenAmount: "1000000", decimals: 6 },
            },
          ],
        },
        {
          signature: sig(14),
          transactionError: { InstructionError: [0, "Custom"] },
          tokenTransfers: [
            {
              fromUserAccount: embAlice,
              toUserAccount: extPhantom,
              mint: MAINNET_USDC_MINT,
              rawTokenAmount: { tokenAmount: "500000", decimals: 6 },
            },
          ],
        },
        {
          signature: sig(15),
          transactionError: null,
          tokenTransfers: [
            {
              fromUserAccount: unmonitoredSender,
              toUserAccount: extPhantom,
              mint: MAINNET_USDC_MINT,
              rawTokenAmount: { tokenAmount: "9000000", decimals: 6 },
            },
          ],
        },
      ],
      { transaction: tx, extraProtocolAddresses: [protocolVault], now: NOW + 20_000 },
    );

    assert.deepEqual(mixedSummary, {
      processed: 5,
      recorded: 1,
      duplicates: 0,
      ignored: 4,
    });

    // Total exited = 3,500,000 + 1,250,000 = 4,750,000
    // Usable provenance allowance = 10,000,000 - 2,000,000 - 4,750,000 = 3,250,000
    const [allowanceRow] = await sql.query<{ total_exited_external_atoms: string }>(
      "SELECT total_exited_external_atoms::text FROM cleared_provenance_allowance WHERE user_id = 'alice' AND mint = $1",
      [MAINNET_USDC_MINT],
    );
    assert.equal(allowanceRow?.total_exited_external_atoms, "4750000");

    // Gatekeeper 1: Wash-back protection (20M live on-chain SPL balance, only 3.25M provenance allowance)
    const allowedOk = await assertClearedEconomyEligibility(sql, "alice", MAINNET_USDC_MINT, 3_250_000n, {
      readLiveSplBalance: async () => 20_000_000n,
    });
    assert.equal(allowedOk.usableAtoms, 3_250_000n);

    await assert.rejects(
      () =>
        assertClearedEconomyEligibility(sql, "alice", MAINNET_USDC_MINT, 3_250_001n, {
          liveOnChainSplBalanceAtoms: 20_000_000n,
        }),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );

    // Gatekeeper 2: Live on-chain balance lag cap (1M live on-chain < 3.25M allowance)
    const liveCapOk = await assertClearedEconomyEligibility(sql, "alice", MAINNET_USDC_MINT, 1_000_000n, {
      liveOnChainSplBalanceAtoms: 1_000_000n,
    });
    assert.equal(liveCapOk.usableAtoms, 1_000_000n);

    await assert.rejects(
      () =>
        assertClearedEconomyEligibility(sql, "alice", MAINNET_USDC_MINT, 1_000_001n, {
          liveOnChainSplBalanceAtoms: 1_000_000n,
        }),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );

    // Gatekeeper 3: User with 0 cleared provenance (even with 50M raw SPL deposited directly) is blocked
    await assert.rejects(
      () =>
        assertClearedEconomyEligibility(sql, "bob", MAINNET_USDC_MINT, 1n, {
          liveOnChainSplBalanceAtoms: 50_000_000n,
        }),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );
  } finally {
    await db.close();
  }
});

test("3. consumeProvenanceAllowance atomically deducts confirmed spend, logs receipt idempotently, and blocks revoked embedded wallets", async () => {
  const { db, sql, tx } = await setupDb();
  try {
    const embAlice = Keypair.generate().publicKey.toBase58();
    await sql.query(
      `INSERT INTO "user"(id, name, email, "emailVerified") VALUES ('alice', 'alice', 'alice@rave.test', true)`,
    );
    await sql.query(
      `UPDATE player_embedded_wallets
          SET provider_app_id = 'privy-app',
              provider_user_id = 'did:privy:alice',
              provider_wallet_id = 'wallet-alice',
              address = $1,
              status = 'ready'
        WHERE player_id = 'alice'`,
      [embAlice],
    );

    await tx((s) =>
      creditClearedInflow(s, {
        userId: "alice",
        embeddedPubkey: embAlice,
        mint: MAINNET_USDC_MINT,
        amountAtoms: 5_000_000n,
        now: NOW,
      }),
    );

    const elig1 = await assertClearedEconomyEligibility(sql, "alice", MAINNET_USDC_MINT, 3_000_000n, {
      liveOnChainSplBalanceAtoms: 10_000_000n,
    });
    assert.equal(elig1.usableClearedAtoms, 5_000_000n);

    // Confirm on-chain economy purchase and atomically consume 3,000,000 atoms + receipt
    const firstConsume = await tx((s) =>
      consumeProvenanceAllowance(s, "alice", MAINNET_USDC_MINT, 3_000_000n, sig(41), {
        slot: 900001,
        actionType: "exchange_instant_buy",
        now: NOW + 100,
      }),
    );
    assert.equal(firstConsume.consumed, true);
    assert.equal(firstConsume.allowance.usableAllowanceAtoms, 2_000_000n);

    // Replaying exact confirmed signature does NOT double-deduct
    const replayConsume = await tx((s) =>
      consumeProvenanceAllowance(s, "alice", MAINNET_USDC_MINT, 3_000_000n, sig(41), {
        slot: 900001,
        actionType: "exchange_instant_buy",
        now: NOW + 101,
      }),
    );
    assert.equal(replayConsume.consumed, false);
    assert.equal(replayConsume.allowance.usableAllowanceAtoms, 2_000_000n);

    // Overspending remaining 2,000,000 fails with UNCLEARED_FUNDS_RESTRICTED and rolls back cleanly
    await assert.rejects(
      () =>
        tx((s) =>
          consumeProvenanceAllowance(s, "alice", MAINNET_USDC_MINT, 2_000_001n, sig(42), {
            slot: 900002,
            actionType: "exchange_instant_buy",
            now: NOW + 102,
          }),
        ),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );

    // 5-argument call works cleanly without slot option
    const remainingConsume = await tx((s) =>
      consumeProvenanceAllowance(s, "alice", MAINNET_USDC_MINT, 2_000_000n, sig(43)),
    );
    assert.equal(remainingConsume.consumed, true);
    assert.equal(remainingConsume.allowance.usableAllowanceAtoms, 0n);

    // Receipt count equals exactly 1 (sig(42) rolled back, sig(43) had no slot receipt)
    const receipts = await sql.query<{ tx_signature: string }>(
      "SELECT tx_signature FROM onchain_economy_receipts",
    );
    assert.deepEqual(receipts, [{ tx_signature: sig(41) }]);

    // Revoked embedded wallet is rejected even if live balance exists
    await tx((s) =>
      creditClearedInflow(s, {
        userId: "alice",
        embeddedPubkey: embAlice,
        mint: MAINNET_USDC_MINT,
        amountAtoms: 1_000_000n,
        now: NOW + 200,
      }),
    );
    await sql.query("UPDATE player_embedded_wallets SET status = 'revoked' WHERE player_id = 'alice'");
    await assert.rejects(
      () =>
        assertClearedEconomyEligibility(sql, "alice", MAINNET_USDC_MINT, 1_000n, {
          liveOnChainSplBalanceAtoms: 5_000_000n,
        }),
      (err: unknown) => err instanceof EconomyFundsError && err.code === "UNCLEARED_FUNDS_RESTRICTED",
    );
  } finally {
    await db.close();
  }
});
