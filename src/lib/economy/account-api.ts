import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { authMiddleware } from "@/lib/auth/middleware";
import type { ExternalTokenHolding } from "@/lib/solana/external-rpc.server.ts";
import { isSolanaAddress, networkConfig, type SolanaNetwork } from "@/lib/solana/network.ts";
import { MAINNET_USDC_MINT, MAINNET_USDT_MINT, SPL_TOKEN_PROGRAM_ID } from "@/lib/solana/spl-transfer.ts";
import { assertPaymentReadiness, PAYMENT_BLOCKER, paymentReadiness } from "./readiness.ts";

export interface OnchainReceiptView {
  receiptId: string;
  actionType: string;
  mint: string;
  amountAtoms: string;
  txSignature: string;
  slot: number;
  createdAt: number;
}

export interface DirectPayoutOutboxView {
  payoutId: string;
  matchId: string;
  mint: string;
  netPayoutAtoms: string;
  status: string;
  txSignature: string | null;
  slot: number | null;
  createdAt: number;
  confirmedAt: number | null;
}

export interface EmbeddedWalletOverviewPayload {
  network: SolanaNetwork;
  walletStatus: string;
  walletReady: boolean;
  liveRpcStatus: "ok" | "unavailable" | "unprovisioned";
  solBalance: string;
  totalOnChainUsdDisplay: string;
  primaryMint: string;
  primarySymbol: string;
  primaryDecimals: number;
  onChainPrimaryAtoms: string;
  allowanceDbUsableAtoms: string;
  clearedAllowanceAtoms: string;
  totalClearedInAtoms: string;
  totalSpentInEconomyAtoms: string;
  totalExitedExternalAtoms: string;
  tokens: ExternalTokenHolding[];
  onchainReceipts: OnchainReceiptView[];
  directPayouts: DirectPayoutOutboxView[];
}

function formatUsdDisplay(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(value) ? value : 0);
}

function resolveConfiguredSolanaNetwork(): SolanaNetwork {
  try {
    return networkConfig(process.env).network;
  } catch {
    return process.env.SOLANA_MAINNET_VAULT_ENABLED === "true" ? "mainnet-beta" : "devnet";
  }
}

export const getEconomyAccount = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (context.userId === "dev-user") throw new Error("Sign in with a real account to access verified winnings");
    const { withSqlTransaction } = await import("@/lib/db");
    const { readEconomyAccount, readEconomyLiveState } = await import("./automation.server.ts");
    return withSqlTransaction(async (sql) => {
      const account = await readEconomyAccount(sql, context.userId);
      const links = await sql.query<{ pubkey: string }>("SELECT pubkey FROM verified_wallets WHERE user_id = $1", [context.userId]);
      const features = await sql.query<{ featureId: string; configurationVersion: string; price: string }>(
        'SELECT feature_id AS "featureId",configuration_version AS "configurationVersion",price::text FROM economy_feature_catalog WHERE enabled=true ORDER BY feature_id,configuration_version',
      );
      const purchases = await sql.query<{ id: string; featureId: string; amount: string; status: string }>(
        'SELECT id,feature_id AS "featureId",amount::text,status FROM economy_feature_orders WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50', [context.userId],
      );
      const [receiptReg] = await sql.query<{ has_receipts: boolean }>(
        "SELECT to_regclass('onchain_economy_receipts') IS NOT NULL AS has_receipts",
      );
      const receiptRows = receiptReg?.has_receipts
        ? await sql.query<{
            receipt_id: string;
            action_type: string;
            mint: string;
            amount_atoms: string;
            tx_signature: string;
            slot: string | number;
            created_at: string | number;
          }>(
            `SELECT receipt_id::text, action_type, mint, amount_atoms::text, tx_signature, slot, created_at
               FROM onchain_economy_receipts
              WHERE user_id = $1
              ORDER BY created_at DESC
              LIMIT 30`,
            [context.userId],
          )
        : [];
      const onchainReceipts: OnchainReceiptView[] = receiptRows.map((r) => ({
        receiptId: r.receipt_id,
        actionType: r.action_type,
        mint: r.mint,
        amountAtoms: r.amount_atoms,
        txSignature: r.tx_signature,
        slot: Number(r.slot),
        createdAt: Number(r.created_at),
      }));
      const { readBasketAccount } = await import("./basket-account.server.ts");
      const { listOpenForeclosureListings, readUserCreditBureauStatus } = await import("./credit-bureau.server.ts");
      const now = Date.now();
      const basket = await readBasketAccount(sql, context.userId);
      const live = await readEconomyLiveState(sql, context.userId, now, basket);
      const creditBureau = await readUserCreditBureauStatus(sql, context.userId, now);
      const foreclosureListings = await listOpenForeclosureListings(sql, context.userId);
      return { ...account, basket, live, creditBureau, foreclosureListings, onchainReceipts, features, purchases, verifiedWallet: links[0]?.pubkey ?? null, payments: paymentReadiness() };
    });
  });

export const claimEconomyRewards = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.strictObject({
      claimId: z.string().min(1).max(256).optional(),
      cardPrefix: z.enum(["apex", "executive", "department", "mayor"]).optional(),
    }),
  )
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") throw new Error("Sign in with a real account to claim epoch rewards");
    const { paymentAdapters } = await import("./payment-adapters.server.ts");
    const adapters = paymentAdapters();
    if (adapters.directEpochClaims?.enabled) {
      const { getSql } = await import("@/lib/db");
      const { claimEpochRentDirect } = await import("./automation.server.ts");
      return claimEpochRentDirect(await getSql(), context.userId, Date.now(), adapters.directEpochClaims, {
        claimId: data.claimId,
        cardPrefix: data.cardPrefix,
      });
    }
    const { withSqlTransaction } = await import("@/lib/db");
    const { collectUserRewardClaims } = await import("./automation.server.ts");
    return withSqlTransaction((sql) =>
      collectUserRewardClaims(sql, context.userId, Date.now(), data.claimId, data.cardPrefix),
    );
  });

export const buyEconomyFeature = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: { requestId: string; featureId: string; configurationVersion: string; fundingSource?: string }) => z.strictObject({
    requestId: z.string().uuid(), featureId: z.string().min(1).max(256), configurationVersion: z.string().min(1).max(256), fundingSource: z.string().max(64).optional(),
  }).parse(data))
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") throw new Error("Sign in with a real account to use verified winnings");
    assertPaymentReadiness();
    const { withSqlTransaction } = await import("@/lib/db");
    const { reserveFeaturePurchase } = await import("./feature-purchases.server.ts");
    return withSqlTransaction((sql) => reserveFeaturePurchase(sql, context.userId, data, Date.now()));
  });

export const withdrawEconomyFunds = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: { requestId: string; amount: string; destination: string; fundingSource?: string }) => z.strictObject({
    requestId: z.string().uuid(),
    amount: z.string().regex(/^[1-9]\d{0,77}$/),
    destination: z.string().refine(isSolanaAddress, "Invalid Solana destination"),
    fundingSource: z.string().max(64).optional(),
  }).parse(data))
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") throw new Error("Sign in with a real account to withdraw");
    // Deliberately checked again server-side; changing HTML cannot enable funds.
    assertPaymentReadiness();
    const { withSqlTransaction } = await import("@/lib/db");
    const { requestWithdrawal } = await import("./automation.server.ts");
    return withSqlTransaction((sql) => requestWithdrawal(sql, context.userId, data, Date.now()));
  });

export const withdrawBasketFunds = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.strictObject({ requestId: z.string().uuid(), network: z.literal("mainnet-beta"), mint: z.string().refine(isSolanaAddress),
    amount: z.string().regex(/^[1-9]\d{0,19}$/), destination: z.string().refine(isSolanaAddress), fundingSource: z.string().max(64).optional() }))
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") throw new Error("A real authenticated payout account is required");
    assertPaymentReadiness();
    const { paymentAdapters } = await import("./payment-adapters.server.ts");
    const adapter = paymentAdapters().baskets;
    if (!adapter?.enabled || adapter?.network !== data.network) throw new Error("Basket withdrawals are disabled");
    const { withSqlTransaction } = await import("../db.ts");
    const { reserveBasketWithdrawal } = await import("./basket-settlement.server.ts");
    return withSqlTransaction(async (sql) => {
      return reserveBasketWithdrawal(sql, context.userId, data, Date.now());
    });
  });

export const getBasketMarketValues = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (context.userId === "dev-user") throw new Error("A real authenticated payout account is required");
    const { getSql, withSqlTransaction } = await import("../db.ts");
    const { paymentAdapters } = await import("./payment-adapters.server.ts");
    const { readBasketMarketValues, reserveBasketMarketRefresh } = await import("./basket-account.server.ts");
    const now = Date.now();
    await withSqlTransaction(sql => reserveBasketMarketRefresh(sql, context.userId, now));
    return readBasketMarketValues(await getSql(), paymentAdapters().baskets ?? {}, context.userId, now);
  });

export const syncMainnetSettlements = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (context.userId === "dev-user" || !paymentReadiness().enabled) {
      return { synced: false as const, confirmed: 0, pending: 0 };
    }
    const { paymentAdapters } = await import("./payment-adapters.server.ts");
    const adapter = paymentAdapters().baskets;
    if (!adapter?.enabled) {
      return { synced: false as const, confirmed: 0, pending: 0 };
    }
    const { getSql } = await import("../db.ts");
    const { limitPlayerRequest } = await import("@/lib/player/accounts.server");
    const sql = await getSql();
    await limitPlayerRequest(sql, context.userId, "basket-sync", 6, 60);
    const { runBasketAutomation } = await import("./basket-settlement.server.ts");
    const result = await runBasketAutomation(sql, adapter, Date.now());
    return { synced: true as const, ...result };
  });

export const openCreditLine = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.strictObject({
      requestedAtoms: z.string().regex(/^[1-9]\d{0,77}$/),
      collateralRightId: z.string().min(1).max(128),
      collateralType: z
        .enum(["bank_right_apex", "bank_right_executive", "bank_right_department", "get_out_of_jail_free"])
        .optional(),
      targetRoomId: z.string().min(1).max(64).nullable().optional(),
      targetRoomEscrowPubkey: z.string().refine(isSolanaAddress).nullable().optional(),
    }),
  )
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to access the Central Bank Credit Bureau");
    }
    const { withSqlTransaction } = await import("@/lib/db");
    const { openCreditPosition } = await import("./credit-bureau.server.ts");
    return withSqlTransaction((sql) =>
      openCreditPosition(sql, context.userId, data.requestedAtoms, data.collateralRightId, Date.now(), {
        collateralType: data.collateralType,
        targetRoomId: data.targetRoomId ?? null,
        targetRoomEscrowPubkey: data.targetRoomEscrowPubkey ?? null,
      }),
    );
  });

export const repayMyCreditLine = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to repay Central Bank credit");
    }
    const { withSqlTransaction } = await import("@/lib/db");
    const { repayCreditPosition } = await import("./credit-bureau.server.ts");
    return withSqlTransaction((sql) => repayCreditPosition(sql, context.userId, Date.now()));
  });

export const seizeForeclosureListing = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.strictObject({ listingId: z.string().uuid() }))
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to seize foreclosed deeds");
    }
    assertPaymentReadiness();
    const { getSql } = await import("@/lib/db");
    const { paymentAdapters } = await import("./payment-adapters.server.ts");
    const adapters = paymentAdapters();
    if (!adapters.enabled || !adapters.directTreasury) {
      throw new Error(PAYMENT_BLOCKER);
    }
    const { executeForeclosure } = await import("./credit-bureau.server.ts");
    return executeForeclosure(await getSql(), context.userId, data.listingId, adapters.directTreasury, {
      now: Date.now(),
    });
  });

export const getBackingSlipContext = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator(
    z.strictObject({
      roomId: z.string().min(1).max(64),
      targetUserId: z.string().min(1).max(256),
    }),
  )
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to view backing markets");
    }
    const { withSqlTransaction } = await import("@/lib/db");
    const { readBackingSlipContext } = await import("./player-backing.server.ts");
    const slip = await withSqlTransaction((sql) =>
      readBackingSlipContext(sql, context.userId, data.roomId, data.targetUserId),
    );
    return { viewerUserId: context.userId, ...slip };
  });

export const submitBackingBet = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.strictObject({
      roomId: z.string().min(1).max(64),
      targetUserId: z.string().min(1).max(256),
      targetTier: z.enum(["grow_25", "dominate_60", "shark_100"]),
      side: z.enum(["long", "short"]),
      stakeAtoms: z.string().regex(/^[1-9]\d{0,77}$/),
    }),
  )
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to back or short players");
    }
    const { paymentAdapters } = await import("./payment-adapters.server.ts");
    const adapters = paymentAdapters();
    if (adapters.directBacking?.enabled) {
      const { getSql } = await import("@/lib/db");
      const { placeDirectBackingBet } = await import("./player-backing.server.ts");
      return placeDirectBackingBet(
        await getSql(),
        context.userId,
        data.roomId,
        data.targetUserId,
        data.targetTier,
        data.side,
        data.stakeAtoms,
        adapters.directBacking,
      );
    }
    const { withSqlTransaction } = await import("@/lib/db");
    const { placeBackingBet } = await import("./player-backing.server.ts");
    return withSqlTransaction((sql) =>
      placeBackingBet(
        sql,
        context.userId,
        data.roomId,
        data.targetUserId,
        data.targetTier,
        data.side,
        data.stakeAtoms,
        { fundingSource: "eligible_winnings" },
      ),
    );
  });

export const getEmbeddedWalletOverview = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<EmbeddedWalletOverviewPayload> => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to inspect your embedded Solana wallet");
    }
    const network = resolveConfiguredSolanaNetwork();
    const { withSqlTransaction } = await import("@/lib/db");

    const envMint = process.env.SOLANA_ECONOMY_MINT?.trim();
    const defaultPrimaryMint =
      envMint && isSolanaAddress(envMint)
        ? envMint
        : network === "devnet"
          ? "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU"
          : MAINNET_USDC_MINT;

    const dbState = await withSqlTransaction(async (sql) => {
      const [reg] = await sql.query<{
        has_embedded: boolean;
        has_allowance: boolean;
        has_receipts: boolean;
        has_outbox: boolean;
      }>(
        `SELECT
           to_regclass('player_embedded_wallets') IS NOT NULL AS has_embedded,
           to_regclass('cleared_provenance_allowance') IS NOT NULL AS has_allowance,
           to_regclass('onchain_economy_receipts') IS NOT NULL AS has_receipts,
           to_regclass('direct_payout_outbox') IS NOT NULL AS has_outbox`,
      );

      const embRow = reg?.has_embedded
        ? (
            await sql.query<{ address: string | null; status: string; provider: string }>(
              "SELECT address, status, provider FROM player_embedded_wallets WHERE player_id = $1 LIMIT 1",
              [context.userId],
            )
          )[0] ?? null
        : null;

      const allowanceRows = reg?.has_allowance
        ? await sql.query<{
            mint: string;
            total_cleared_in_atoms: string;
            total_spent_in_economy_atoms: string;
            total_exited_external_atoms: string;
          }>(
            `SELECT mint, total_cleared_in_atoms::text, total_spent_in_economy_atoms::text, total_exited_external_atoms::text
               FROM cleared_provenance_allowance
              WHERE user_id = $1`,
            [context.userId],
          )
        : [];

      const receiptRows = reg?.has_receipts
        ? await sql.query<{
            receipt_id: string;
            action_type: string;
            mint: string;
            amount_atoms: string;
            tx_signature: string;
            slot: string | number;
            created_at: string | number;
          }>(
            `SELECT receipt_id::text, action_type, mint, amount_atoms::text, tx_signature, slot, created_at
               FROM onchain_economy_receipts
              WHERE user_id = $1
              ORDER BY created_at DESC
              LIMIT 30`,
            [context.userId],
          )
        : [];

      const outboxRows = reg?.has_outbox
        ? await sql.query<{
            payout_id: string;
            match_id: string;
            mint: string;
            net_payout_atoms: string;
            status: string;
            tx_signature: string | null;
            slot: string | number | null;
            created_at: string | number;
            confirmed_at: string | number | null;
          }>(
            `SELECT payout_id::text, match_id, mint, net_payout_atoms::text, status, tx_signature, slot, created_at, confirmed_at
               FROM direct_payout_outbox
              WHERE user_id = $1
              ORDER BY created_at DESC
              LIMIT 20`,
            [context.userId],
          )
        : [];

      return { embRow, allowanceRows, receiptRows, outboxRows };
    });

    const address =
      dbState.embRow?.status === "ready" &&
      dbState.embRow.address &&
      isSolanaAddress(dbState.embRow.address)
        ? dbState.embRow.address
        : null;

    let totalCleared = 0n;
    let totalSpent = 0n;
    let totalExited = 0n;
    let allowanceDbUsable = 0n;
    let primaryMint = defaultPrimaryMint;
    for (const row of dbState.allowanceRows) {
      const c = BigInt(row.total_cleared_in_atoms);
      const s = BigInt(row.total_spent_in_economy_atoms);
      const e = BigInt(row.total_exited_external_atoms);
      const rem = c - s - e;
      totalCleared += c;
      totalSpent += s;
      totalExited += e;
      allowanceDbUsable += rem > 0n ? rem : 0n;
      if (rem > 0n && row.mint !== primaryMint && row.mint === MAINNET_USDT_MINT) {
        primaryMint = row.mint;
      }
    }

    let liveRpcStatus: EmbeddedWalletOverviewPayload["liveRpcStatus"] = address ? "unavailable" : "unprovisioned";
    let solBalance = "0";
    let tokens: ExternalTokenHolding[] = [];
    let totalUsd = 0;

    if (address) {
      try {
        const { readExternalWalletSnapshotServer } = await import("@/lib/solana/external-rpc.server.ts");
        const snap = await readExternalWalletSnapshotServer({
          network,
          address,
          extraMint: primaryMint,
        });
        liveRpcStatus = "ok";
        solBalance = snap.balances.sol;
        tokens = snap.balances.tokens;
        for (const t of tokens) {
          if (t.usdValue !== null && Number.isFinite(t.usdValue)) {
            totalUsd += t.usdValue;
          } else if (t.symbol === "USDC" || t.symbol === "USDT") {
            const qtyNum = Number(t.quantity);
            if (Number.isFinite(qtyNum)) totalUsd += qtyNum;
          }
        }
      } catch {
        liveRpcStatus = "unavailable";
      }
    }

    const primaryToken =
      tokens.find((t) => t.mint === primaryMint) ??
      tokens.find((t) => t.symbol === "USDC" || t.symbol === "USDT") ??
      null;
    const primarySymbol = primaryToken?.symbol ?? (primaryMint === MAINNET_USDT_MINT ? "USDT" : "USDC");
    const primaryDecimals = primaryToken?.decimals ?? 6;
    const onChainPrimary = primaryToken ? BigInt(primaryToken.amountAtoms) : 0n;
    const clearedAllowance =
      liveRpcStatus === "ok"
        ? onChainPrimary < allowanceDbUsable
          ? onChainPrimary
          : allowanceDbUsable
        : allowanceDbUsable;

    return {
      network,
      walletStatus: dbState.embRow?.status ?? "pending",
      walletReady: Boolean(address),
      liveRpcStatus,
      solBalance,
      totalOnChainUsdDisplay: formatUsdDisplay(totalUsd),
      primaryMint: primaryToken?.mint ?? primaryMint,
      primarySymbol,
      primaryDecimals,
      onChainPrimaryAtoms: onChainPrimary.toString(),
      allowanceDbUsableAtoms: allowanceDbUsable.toString(),
      clearedAllowanceAtoms: clearedAllowance.toString(),
      totalClearedInAtoms: totalCleared.toString(),
      totalSpentInEconomyAtoms: totalSpent.toString(),
      totalExitedExternalAtoms: totalExited.toString(),
      tokens,
      onchainReceipts: dbState.receiptRows.map((r) => ({
        receiptId: r.receipt_id,
        actionType: r.action_type,
        mint: r.mint,
        amountAtoms: r.amount_atoms,
        txSignature: r.tx_signature,
        slot: Number(r.slot),
        createdAt: Number(r.created_at),
      })),
      directPayouts: dbState.outboxRows.map((p) => ({
        payoutId: p.payout_id,
        matchId: p.match_id,
        mint: p.mint,
        netPayoutAtoms: p.net_payout_atoms,
        status: p.status,
        txSignature: p.tx_signature,
        slot: p.slot == null ? null : Number(p.slot),
        createdAt: Number(p.created_at),
        confirmedAt: p.confirmed_at == null ? null : Number(p.confirmed_at),
      })),
    };
  });

export const sendFromEmbeddedWallet = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.strictObject({
      target: z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("connected_external") }),
        z.strictObject({ kind: z.literal("player"), username: z.string().min(1).max(50) }),
      ]),
      mint: z.string().refine(isSolanaAddress, "Invalid SPL token mint"),
      amountAtoms: z.string().regex(/^[1-9]\d{0,19}$/, "Enter a valid positive token amount"),
      decimals: z.number().int().min(0).max(18).optional(),
      tokenProgram: z.string().optional(),
      requestId: z.string().uuid().optional(),
    }),
  )
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to transfer from your embedded Solana wallet");
    }
    const { getSql } = await import("@/lib/db");
    const {
      buildSelfCustodyExternalTransfer,
      createEmbeddedWalletAdapter,
      resolvePlayerEmbeddedWallet,
      signEmbeddedSplitTransaction,
    } = await import("@/lib/solana/embedded-signer.server.ts");
    const {
      readExternalWalletSnapshotServer,
      readRecentBlockhashServer,
      resolveServerSolanaRpcUrl,
    } = await import("@/lib/solana/external-rpc.server.ts");
    const { isWagerSignature } = await import("@/lib/solana/helius-wagers.server.ts");

    const sql = await getSql();
    const network = resolveConfiguredSolanaNetwork();
    const wallet = await resolvePlayerEmbeddedWallet(sql, context.userId);

    let destinationPubkey: string;
    let targetLabel: string;
    if (data.target.kind === "connected_external") {
      const [verifiedRow] = await sql.query<{ pubkey: string }>(
        "SELECT pubkey FROM verified_wallets WHERE user_id = $1 LIMIT 1",
        [context.userId],
      );
      if (!verifiedRow || !isSolanaAddress(verifiedRow.pubkey)) {
        throw new Error("Connect and verify your external wallet first to send directly to it.");
      }
      if (verifiedRow.pubkey === wallet.address) {
        throw new Error("Destination address must differ from your game wallet");
      }
      const [destIsEmbedded] = await sql.query<{ player_id: string }>(
        "SELECT player_id FROM player_embedded_wallets WHERE address = $1 LIMIT 1",
        [verifiedRow.pubkey],
      );
      if (destIsEmbedded) {
        throw new Error("Use an external self-custody Solana address (Phantom/Solflare)");
      }
      destinationPubkey = verifiedRow.pubkey;
      targetLabel = "Connected external wallet";
    } else {
      const { resolveGameWalletSendTarget } = await import("@/lib/player/embedded-wallets.server.ts");
      const resolved = await resolveGameWalletSendTarget(sql, context.userId, {
        kind: "player",
        username: data.target.username,
      });
      if (resolved.kind !== "player") throw new Error("Choose another player's current username");
      const [recipientWallet] = await sql.query<{ address: string }>(
        "SELECT address FROM player_embedded_wallets WHERE player_id = $1 AND status = 'ready' LIMIT 1",
        [resolved.playerId],
      );
      if (
        !recipientWallet ||
        !isSolanaAddress(recipientWallet.address) ||
        recipientWallet.address === wallet.address
      ) {
        throw new Error("Recipient's game wallet is not ready yet.");
      }
      destinationPubkey = recipientWallet.address;
      targetLabel = `@${resolved.username}`;
    }

    const signerAdapter = createEmbeddedWalletAdapter({ provider: wallet.provider });
    if (!signerAdapter) {
      throw new Error("Embedded wallet signing provider is not configured on this server yet");
    }

    const snap = await readExternalWalletSnapshotServer({
      network,
      address: wallet.address,
      extraMint: data.mint,
    });
    const heldToken = snap.balances.tokens.find((t) => t.mint === data.mint);
    const heldAtoms = heldToken ? BigInt(heldToken.amountAtoms) : 0n;
    const requestedAtoms = BigInt(data.amountAtoms);
    if (requestedAtoms > heldAtoms) {
      throw new Error(`Insufficient on-chain ${heldToken?.symbol ?? "SPL"} balance in embedded wallet`);
    }

    const [solWhole = "0", solFrac = ""] = snap.balances.sol.split(".");
    const solLamports = BigInt(`${solWhole}${solFrac.slice(0, 9).padEnd(9, "0")}`);
    const { blockhash } = await readRecentBlockhashServer(network);

    const built = buildSelfCustodyExternalTransfer({
      sourceEmbeddedPubkey: wallet.address,
      externalDestinationPubkey: destinationPubkey,
      mint: data.mint,
      decimals: data.decimals ?? heldToken?.decimals ?? 6,
      tokenProgram: data.tokenProgram ?? SPL_TOKEN_PROGRAM_ID,
      amountAtoms: requestedAtoms,
      idempotencyKey: `${data.target.kind === "player" ? "player-send" : "ext-exit"}:${context.userId}:${data.requestId ?? Date.now()}`,
      recentBlockhash: blockhash,
      userSolBalanceLamports: solLamports,
    });

    const signed = await signEmbeddedSplitTransaction({
      wallet,
      built,
      adapter: signerAdapter,
      network,
      idempotencyKey: `${data.target.kind === "player" ? "player-send-sign" : "ext-exit-sign"}:${context.userId}:${data.requestId ?? Date.now()}`,
    });

    const rpcUrl = resolveServerSolanaRpcUrl(network);
    const rpcRes = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "sendTransaction",
        params: [signed.signedTransactionBase64, { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3 }],
      }),
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
      cache: "no-store",
    });
    if (!rpcRes.ok) {
      throw new Error(`Solana RPC broadcast failed (${rpcRes.status})`);
    }
    const rpcBody = (await rpcRes.json()) as { result?: unknown; error?: { message?: string } };
    const txSignature = typeof rpcBody.result === "string" ? rpcBody.result.trim() : "";
    if (!isWagerSignature(txSignature)) {
      throw new Error(rpcBody.error?.message || "Solana RPC rejected external self-custody transfer");
    }

    return {
      ok: true as const,
      txSignature,
      targetKind: data.target.kind,
      targetLabel,
      mint: data.mint,
      amountAtoms: data.amountAtoms,
      solscanUrl: `https://solscan.io/tx/${encodeURIComponent(txSignature)}`,
    };
  });
