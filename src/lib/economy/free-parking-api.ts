import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { authMiddleware } from "@/lib/auth/middleware";
import { isSolanaAddress, networkConfig, type SolanaNetwork } from "@/lib/solana/network.ts";
import { MAINNET_USDC_MINT } from "@/lib/solana/spl-transfer.ts";

const DEVNET_USDC_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

export type {
  FreeParkingOverview,
  FreeParkingPurchaseView,
  FreeParkingRoundView,
  FreeParkingSettledRoundView,
} from "./free-parking.server.ts";

function requireVerifiedTransfers(): void {
  // The current service changes allowance accounting only. Generated fp-buy/
  // fp-settle references are not evidence of an SPL transfer.
  throw new Error("Free Parking token transfers are not connected. Purchases, claims and payouts are unavailable.");
}

function resolveConfiguredSolanaNetwork(): SolanaNetwork {
  try {
    return networkConfig(process.env).network;
  } catch {
    return process.env.SOLANA_MAINNET_VAULT_ENABLED === "true" ? "mainnet-beta" : "devnet";
  }
}

function resolveEconomyMint(): string {
  const configured = process.env.SOLANA_ECONOMY_MINT?.trim();
  if (configured && isSolanaAddress(configured)) return configured;
  return resolveConfiguredSolanaNetwork() === "devnet" ? DEVNET_USDC_MINT : MAINNET_USDC_MINT;
}

export const getFreeParkingOverview = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to enter Free Parking");
    }
    const { withSqlTransaction } = await import("@/lib/db");
    const { readFreeParkingOverview } = await import("./free-parking.server.ts");
    return withSqlTransaction((sql) =>
      readFreeParkingOverview(sql, context.userId, resolveEconomyMint(), Date.now()),
    );
  });

export const getFreeParkingReceipts = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async () => {
    const { getSql } = await import("@/lib/db");
    const { loadFreeParkingReceiptCandidates, verifyFreeParkingReceipt } = await import("./free-parking-receipts.server.ts");
    const { heliusWagerRpc } = await import("../solana/helius-wagers.server.ts");
    const mint = resolveEconomyMint();
    const candidates = await loadFreeParkingReceiptCandidates(await getSql(), mint, Date.now());
    if (!candidates.length) return { receipts: [], unavailable: false };
    const vaultOwner = process.env.SOLANA_FREE_PARKING_VAULT_ADDRESS?.trim() ?? "";
    const decimals = mint === MAINNET_USDC_MINT || mint === DEVNET_USDC_MINT
      ? 6 : Number(process.env.SOLANA_FREE_PARKING_TOKEN_DECIMALS);
    if (!isSolanaAddress(vaultOwner) || !Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
      return { receipts: [], unavailable: true };
    }
    const network = resolveConfiguredSolanaNetwork();
    const rpc = heliusWagerRpc(network);
    const results = await Promise.allSettled(candidates.map(candidate =>
      verifyFreeParkingReceipt(rpc, candidate, { network, mint, decimals, vaultOwner })));
    return {
      receipts: results.flatMap(result => result.status === "fulfilled" ? [result.value] : []),
      unavailable: results.some(result => result.status === "rejected"),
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
    requireVerifiedTransfers();
    const { withSqlTransaction } = await import("@/lib/db");
    const { buyFreeParkingTickets, readFreeParkingOverview } = await import("./free-parking.server.ts");
    const mint = resolveEconomyMint();
    const now = Date.now();
    return withSqlTransaction(async (sql) => {
      const receipt = await buyFreeParkingTickets(sql, {
        userId: context.userId,
        mint,
        quantity: data.quantity,
        txSignature: `fp-buy:${data.requestId}`,
        now,
      });
      const overview = await readFreeParkingOverview(sql, context.userId, mint, now);
      return { receipt, overview };
    });
  });

export const claimMyFreeParkingDividends = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.strictObject({ roundId: z.number().int().positive() }))
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") {
      throw new Error("Sign in with a real account to claim Free Parking dividends");
    }
    requireVerifiedTransfers();
    const { withSqlTransaction } = await import("@/lib/db");
    const { claimFreeParkingDividends } = await import("./free-parking.server.ts");
    return withSqlTransaction((sql) =>
      claimFreeParkingDividends(sql, {
        userId: context.userId,
        roundId: data.roundId,
        now: Date.now(),
      }),
    );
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
    requireVerifiedTransfers();
    const { withSqlTransaction } = await import("@/lib/db");
    const { settleExpiredFreeParkingRound } = await import("./free-parking.server.ts");
    return withSqlTransaction((sql) =>
      settleExpiredFreeParkingRound(sql, {
        roundId: data.roundId,
        payoutTxSignature: `fp-settle:${data.requestId}`,
        now: Date.now(),
      }),
    );
  });
