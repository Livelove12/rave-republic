import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { authMiddleware } from "@/lib/auth/middleware";
import { isSolanaAddress } from "@/lib/solana/network.ts";
import { assertPaymentReadiness, paymentReadiness } from "./readiness.ts";

export const getEconomyAccount = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (context.userId === "dev-user") throw new Error("Sign in with a real account to access verified winnings");
    const { withSqlTransaction } = await import("@/lib/db");
    const { readEconomyAccount } = await import("./automation.server.ts");
    return withSqlTransaction(async (sql) => {
      const account = await readEconomyAccount(sql, context.userId);
      const links = await sql.query<{ pubkey: string }>("SELECT pubkey FROM verified_wallets WHERE user_id = $1", [context.userId]);
      const features = await sql.query<{ featureId: string; configurationVersion: string; price: string }>(
        'SELECT feature_id AS "featureId",configuration_version AS "configurationVersion",price::text FROM economy_feature_catalog WHERE enabled=true ORDER BY feature_id,configuration_version',
      );
      const purchases = await sql.query<{ id: string; featureId: string; amount: string; status: string }>(
        'SELECT id,feature_id AS "featureId",amount::text,status FROM economy_feature_orders WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50', [context.userId],
      );
      const { readBasketAccount } = await import("./basket-account.server.ts");
      return { ...account, basket: await readBasketAccount(sql, context.userId), features, purchases, verifiedWallet: links[0]?.pubkey ?? null, payments: paymentReadiness() };
    });
  });

export const buyEconomyFeature = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: { requestId: string; featureId: string; configurationVersion: string }) => z.strictObject({
    requestId: z.string().uuid(), featureId: z.string().min(1).max(256), configurationVersion: z.string().min(1).max(256),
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
  .validator((data: { requestId: string; amount: string; destination: string }) => z.strictObject({
    requestId: z.string().uuid(),
    amount: z.string().regex(/^[1-9]\d{0,77}$/),
    destination: z.string().refine(isSolanaAddress, "Invalid Solana destination"),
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
    amount: z.string().regex(/^[1-9]\d{0,19}$/), destination: z.string().refine(isSolanaAddress) }))
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") throw new Error("A real authenticated payout account is required");
    assertPaymentReadiness();
    const { paymentAdapters } = await import("./payment-adapters.server.ts");
    const adapter = paymentAdapters().baskets;
    if (!adapter?.enabled || adapter?.network !== data.network) throw new Error("Basket withdrawals are disabled");
    const { withSqlTransaction } = await import("../db.ts");
    const { reserveBasketWithdrawal } = await import("./basket-settlement.server.ts");
    return withSqlTransaction(sql => reserveBasketWithdrawal(sql, context.userId, data, Date.now()));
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
    if (context.userId === "dev-user") {
      return { synced: false as const, confirmed: 0, pending: 0 };
    }
    const { paymentAdapters } = await import("./payment-adapters.server.ts");
    const adapter = paymentAdapters().baskets;
    if (!adapter?.enabled) {
      return { synced: false as const, confirmed: 0, pending: 0 };
    }
    const { getSql } = await import("../db.ts");
    const { runBasketAutomation } = await import("./basket-settlement.server.ts");
    const result = await runBasketAutomation(await getSql(), adapter, Date.now());
    return { synced: true as const, ...result };
  });
