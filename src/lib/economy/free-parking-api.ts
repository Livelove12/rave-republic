import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { authMiddleware } from "@/lib/auth/middleware";
import { isSolanaAddress } from "@/lib/solana/network.ts";

export type {
  FreeParkingOverview,
  FreeParkingPurchaseView,
  FreeParkingRoundView,
  FreeParkingSettledRoundView,
} from "./free-parking.server.ts";
export type { FreeParkingTransferStatus } from "./free-parking-settlement.server.ts";

export const getFreeParkingOverview = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to enter Free Parking");
    }
    const { withSqlTransaction } = await import("@/lib/db");
    const { readFreeParkingOverview } = await import("./free-parking.server.ts");
    const { getFreeParkingTransferStatus } = await import("./free-parking-settlement.server.ts");
    const transfers = getFreeParkingTransferStatus();
    const overview = await withSqlTransaction((sql) =>
      readFreeParkingOverview(sql, context.userId, transfers.mint, Date.now()),
    );
    return {
      ...overview,
      transfers,
    };
  });

export const getFreeParkingReceipts = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async () => {
    const { getSql } = await import("@/lib/db");
    const { loadFreeParkingReceiptCandidates, verifyFreeParkingReceipt } = await import(
      "./free-parking-receipts.server.ts"
    );
    const {
      resolveFreeParkingDecimals,
      resolveFreeParkingMint,
      resolveFreeParkingNetwork,
      resolveFreeParkingRuntimeFromEnv,
    } = await import("./free-parking-settlement.server.ts");
    const { heliusWagerRpc } = await import("../solana/helius-wagers.server.ts");

    const network = resolveFreeParkingNetwork();
    const mint = resolveFreeParkingMint();
    const decimals = resolveFreeParkingDecimals(mint);
    const candidates = await loadFreeParkingReceiptCandidates(await getSql(), mint, Date.now());
    if (!candidates.length) return { receipts: [], unavailable: false };

    let vaultOwner = process.env.SOLANA_FREE_PARKING_VAULT_ADDRESS?.trim() ?? "";
    if (!isSolanaAddress(vaultOwner)) {
      try {
        const rpc = heliusWagerRpc(network);
        vaultOwner = resolveFreeParkingRuntimeFromEnv(rpc).vaultOwner;
      } catch {
        vaultOwner = "";
      }
    }
    if (!isSolanaAddress(vaultOwner) || decimals === null) {
      return { receipts: [], unavailable: true };
    }

    const rpc = heliusWagerRpc(network);
    const results = await Promise.allSettled(
      candidates.map((candidate) =>
        verifyFreeParkingReceipt(rpc, candidate, { network, mint, decimals, vaultOwner }),
      ),
    );
    return {
      receipts: results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : [])),
      unavailable: results.some((result) => result.status === "rejected"),
    };
  });

export const purchaseFreeParkingTickets = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.strictObject({
      quantity: z.number().int().min(1).max(25),
      requestId: z.string().uuid(),
    }),
  )
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to buy Free Parking tickets");
    }
    const { withSqlTransaction } = await import("@/lib/db");
    const { heliusWagerRpc } = await import("../solana/helius-wagers.server.ts");
    const {
      executeVerifiedFreeParkingPurchase,
      getFreeParkingTransferStatus,
      resolveFreeParkingNetwork,
      resolveFreeParkingRuntimeFromEnv,
    } = await import("./free-parking-settlement.server.ts");

    const network = resolveFreeParkingNetwork();
    const runtime = resolveFreeParkingRuntimeFromEnv(heliusWagerRpc(network));
    const result = await executeVerifiedFreeParkingPurchase(withSqlTransaction, runtime, {
      userId: context.userId,
      quantity: data.quantity,
      requestId: data.requestId,
      now: Date.now(),
    });
    return {
      receipt: result.receipt,
      overview: {
        ...result.overview,
        transfers: getFreeParkingTransferStatus(),
      },
    };
  });

export const claimMyFreeParkingDividends = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.strictObject({
      roundId: z.number().int().positive(),
      requestId: z.string().uuid().optional(),
    }),
  )
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to claim Free Parking dividends");
    }
    const { withSqlTransaction } = await import("@/lib/db");
    const { heliusWagerRpc } = await import("../solana/helius-wagers.server.ts");
    const {
      executeVerifiedFreeParkingDividendClaim,
      resolveFreeParkingNetwork,
      resolveFreeParkingRuntimeFromEnv,
    } = await import("./free-parking-settlement.server.ts");

    const network = resolveFreeParkingNetwork();
    const runtime = resolveFreeParkingRuntimeFromEnv(heliusWagerRpc(network));
    return executeVerifiedFreeParkingDividendClaim(withSqlTransaction, runtime, {
      userId: context.userId,
      roundId: data.roundId,
      requestId: data.requestId ?? crypto.randomUUID(),
      now: Date.now(),
    });
  });

export const settleFreeParkingRound = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(
    z.strictObject({
      roundId: z.number().int().positive(),
      requestId: z.string().uuid(),
    }),
  )
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to settle Free Parking");
    }
    const { withSqlTransaction } = await import("@/lib/db");
    const { heliusWagerRpc } = await import("../solana/helius-wagers.server.ts");
    const {
      executeVerifiedFreeParkingSettlement,
      resolveFreeParkingNetwork,
      resolveFreeParkingRuntimeFromEnv,
    } = await import("./free-parking-settlement.server.ts");

    const network = resolveFreeParkingNetwork();
    const runtime = resolveFreeParkingRuntimeFromEnv(heliusWagerRpc(network));
    return executeVerifiedFreeParkingSettlement(withSqlTransaction, runtime, {
      roundId: data.roundId,
      requestId: data.requestId,
      now: Date.now(),
    });
  });
