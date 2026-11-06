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
      return { ...account, features, purchases, verifiedWallet: links[0]?.pubkey ?? null, payments: paymentReadiness() };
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
