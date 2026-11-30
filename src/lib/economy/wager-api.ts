import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { authMiddleware } from "@/lib/auth/middleware";
import { deriveAssociatedTokenAddress } from "@/lib/solana/spl-transfer.ts";
import { assertPaymentReadiness, paymentReadiness } from "./readiness.ts";

const roomId = z.string().regex(/^[A-Z0-9]{1,8}$/);
const mint = z.string().min(32).max(44);
export const getWagerConfiguration = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    if (context.userId === "dev-user") throw new Error("Sign in with a real account to configure wager entry");
    const { getSql } = await import("../db.ts");
    const { readFriendClearingDailyStatus, supportedWagerTokens } = await import("./wagers.server.ts");
    const sql = await getSql();
    return {
      payments: paymentReadiness(),
      tokens: await supportedWagerTokens(sql),
      friendClearingCap: await readFriendClearingDailyStatus(sql, context.userId),
    };
  });
export const quoteWagerEntry = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.strictObject({ roomId, mint, tokenVersion: z.string().min(1).max(128) }))
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") throw new Error("A real authenticated account is required");
    assertPaymentReadiness();
    const { getSql } = await import("../db.ts");
    const { paymentAdapters } = await import("./payment-adapters.server.ts");
    const { issueWagerQuote } = await import("./wagers.server.ts");
    const adapter = paymentAdapters().wagering;
    if (!adapter) throw new Error("Wager escrow unavailable");
    const quote = await issueWagerQuote(await getSql(), adapter!, { ...data, userId: context.userId });
    return {
      ...quote,
      vaultOwner: quote.terms.escrow_program,
      vaultTokenAccount: deriveAssociatedTokenAddress(
        quote.terms.escrow_program,
        quote.token.mint,
        quote.token.token_program,
      ),
    };
  });
export const commitWagerEntry = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.strictObject({ quoteId: z.string().uuid(), signature: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/), name: z.string().trim().min(1).max(18), token: z.enum(["shoe", "hat", "car", "dog", "cat", "rocket", "diamond", "skull"]) }))
  .handler(async ({ context, data }) => {
    if (context.userId === "dev-user") throw new Error("A real authenticated account is required");
    assertPaymentReadiness();
    const { getSql } = await import("../db.ts");
    const { paymentAdapters } = await import("./payment-adapters.server.ts");
    const { acceptWagerDeposit } = await import("./wagers.server.ts");
    const adapter = paymentAdapters().wagering;
    if (!adapter) throw new Error("Wager escrow unavailable");
    return acceptWagerDeposit(await getSql(), adapter!, { ...data, userId: context.userId });
  });
