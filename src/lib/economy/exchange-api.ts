import { createServerFn } from "@tanstack/react-start";
import type { z } from "zod";
import { authMiddleware } from "@/lib/auth/middleware";
import type {
  BoardwalkExchangeAssetOverview,
  BoardwalkExchangeOverview,
  ExchangeCancelReceipt,
  ExchangeOrderReceipt,
  UserExchangePortfolio,
  UserExchangeTradeSummary,
  UserHeldBankRightSummary,
} from "./boardwalk-exchange.server.ts";
import {
  acceptTopBidSchema,
  cancelExchangeOrderSchema,
  normalizeExchangeFundingSource,
  submitEscrowedBidSchema,
  submitExchangeOrderSchema,
} from "./exchange-schemas.ts";

export {
  acceptTopBidSchema,
  cancelExchangeOrderSchema,
  submitEscrowedBidSchema,
  submitExchangeOrderSchema,
};
export type {
  BoardwalkExchangeAssetOverview,
  BoardwalkExchangeOverview,
  ExchangeCancelReceipt,
  ExchangeOrderReceipt,
  UserExchangePortfolio,
  UserExchangeTradeSummary,
  UserHeldBankRightSummary,
};

function requireRealExchangeAccount(userId: string): void {
  if (userId === "dev-user") {
    throw new Error("Sign in with a real account to access The Boardwalk Exchange");
  }
}

export const getBoardwalkExchangeOverview = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    requireRealExchangeAccount(context.userId);
    const { withSqlTransaction } = await import("@/lib/db");
    const { readBoardwalkExchangeOverview } = await import("./boardwalk-exchange.server.ts");
    return withSqlTransaction((sql) =>
      readBoardwalkExchangeOverview(sql, context.userId, Date.now()),
    );
  });

export const getMyExchangePortfolio = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    requireRealExchangeAccount(context.userId);
    const { withSqlTransaction } = await import("@/lib/db");
    const { readUserExchangePortfolio } = await import("./boardwalk-exchange.server.ts");
    return withSqlTransaction((sql) =>
      readUserExchangePortfolio(sql, context.userId, Date.now()),
    );
  });

export const submitExchangeOrder = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: z.input<typeof submitExchangeOrderSchema>) =>
    submitExchangeOrderSchema.parse(data),
  )
  .handler(async ({ context, data }) => {
    requireRealExchangeAccount(context.userId);
    const { withSqlTransaction } = await import("@/lib/db");
    const { buildExchangeOrderReceipt, placeExchangeOrder } = await import(
      "./boardwalk-exchange.server.ts"
    );
    const now = Date.now();
    const fundingSource = normalizeExchangeFundingSource(data.fundingSource);
    return withSqlTransaction(async (sql) => {
      const result = await placeExchangeOrder(
        sql,
        {
          userId: context.userId,
          assetKey: data.assetKey,
          side: data.side,
          limitPriceAtoms: data.limitPriceAtoms,
          quantity: data.quantity,
          fundingSource,
        },
        now,
      );
      return buildExchangeOrderReceipt(result);
    });
  });

export const cancelMyExchangeOrder = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: string | { orderId: string }) => {
    const parsed = cancelExchangeOrderSchema.parse(data);
    return typeof parsed === "string" ? { orderId: parsed } : parsed;
  })
  .handler(async ({ context, data }) => {
    requireRealExchangeAccount(context.userId);
    const { withSqlTransaction } = await import("@/lib/db");
    const { buildExchangeCancelReceipt, cancelExchangeOrder } = await import(
      "./boardwalk-exchange.server.ts"
    );
    const now = Date.now();
    return withSqlTransaction(async (sql) => {
      const result = await cancelExchangeOrder(sql, context.userId, data.orderId, now);
      return buildExchangeCancelReceipt(result, now);
    });
  });

export const submitEscrowedBid = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: z.input<typeof submitEscrowedBidSchema>) => submitEscrowedBidSchema.parse(data))
  .handler(async ({ context, data }) => {
    requireRealExchangeAccount(context.userId);
    const { paymentAdapters } = await import("./payment-adapters.server.ts");
    const adapters = paymentAdapters();
    const now = Date.now();
    if (adapters.exchangeBidEscrow?.enabled) {
      const { getSql } = await import("@/lib/db");
      const { placeEscrowedFloorBid } = await import("./boardwalk-exchange.server.ts");
      const res = await placeEscrowedFloorBid(
        await getSql(),
        adapters.exchangeBidEscrow,
        {
          buyerUserId: context.userId,
          assetKey: data.assetKey,
          bidPriceAtoms: data.bidPriceAtoms,
        },
        now,
      );
      return {
        mode: "escrowed_bid" as const,
        assetKey: res.bid.assetKey,
        bidPriceAtoms: res.bid.bidPriceAtoms,
        bidId: res.bid.bidId,
        txSignature: res.bid.escrowTxSignature,
        orderId: null as string | null,
      };
    }
    const { withSqlTransaction } = await import("@/lib/db");
    const { placeExchangeOrder } = await import("./boardwalk-exchange.server.ts");
    return withSqlTransaction(async (sql) => {
      const res = await placeExchangeOrder(
        sql,
        {
          userId: context.userId,
          assetKey: data.assetKey,
          side: "buy",
          limitPriceAtoms: data.bidPriceAtoms,
          quantity: 1,
          fundingSource: "eligible_winnings",
        },
        now,
      );
      return {
        mode: "order_book" as const,
        assetKey: res.order.assetKey,
        bidPriceAtoms: res.order.limitPriceAtoms,
        bidId: null as string | null,
        txSignature: res.fills[0]?.txSignature ?? null,
        orderId: res.order.orderId,
      };
    });
  });

export const acceptTopExchangeBid = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: z.input<typeof acceptTopBidSchema>) => acceptTopBidSchema.parse(data))
  .handler(async ({ context, data }) => {
    requireRealExchangeAccount(context.userId);
    const { paymentAdapters } = await import("./payment-adapters.server.ts");
    const adapters = paymentAdapters();
    if (adapters.exchangeBidEscrow?.enabled) {
      const { acceptTopEscrowedBidViaJobs } = await import("./jobs.server.ts");
      const res = await acceptTopEscrowedBidViaJobs({
        sellerUserId: context.userId,
        assetKey: data.assetKey,
        minBidPriceAtoms: data.minBidPriceAtoms,
      });
      return {
        mode: "escrowed_bid" as const,
        assetKey: res.bid.assetKey,
        executionPriceAtoms: res.executionPriceAtoms,
        sellerNetAtoms: res.sellerNetAtoms,
        taxAtoms: res.taxAtoms,
        txSignature: res.txSignature,
      };
    }
    const { withSqlTransaction } = await import("@/lib/db");
    const { placeExchangeOrder, readExchangeTabletopMetrics } = await import(
      "./boardwalk-exchange.server.ts"
    );
    const now = Date.now();
    return withSqlTransaction(async (sql) => {
      const metrics = await readExchangeTabletopMetrics(sql, data.assetKey);
      const targetPrice = data.minBidPriceAtoms ?? metrics.topInstantBidAtoms;
      if (!targetPrice) {
        throw new Error(`No open floor bid available to accept for ${data.assetKey}.`);
      }
      const res = await placeExchangeOrder(
        sql,
        {
          userId: context.userId,
          assetKey: data.assetKey,
          side: "sell",
          limitPriceAtoms: targetPrice,
          quantity: 1,
        },
        now,
      );
      const fill = res.fills[0];
      if (!fill) {
        throw new Error(`Top floor bid for ${data.assetKey} is no longer available.`);
      }
      return {
        mode: "order_book" as const,
        assetKey: res.order.assetKey,
        executionPriceAtoms: fill.executionPriceAtoms,
        sellerNetAtoms: (BigInt(fill.executionPriceAtoms) - BigInt(fill.taxAtoms)).toString(),
        taxAtoms: fill.taxAtoms,
        txSignature: fill.txSignature ?? null,
      };
    });
  });
