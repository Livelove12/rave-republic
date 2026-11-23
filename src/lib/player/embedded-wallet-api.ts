import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";

export const getMyGameWallet = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { getSql } = await import("../db");
    const { readGameWalletState } = await import("./embedded-wallets.server");
    const { privyConfiguration } = await import("./privy.server");
    return readGameWalletState(await getSql(), context.playerId, Boolean(privyConfiguration()));
  });

// Automatic authenticated bootstrap/retry. No player ID, address, provider ID,
// JWT, signature, private key or transfer payload is accepted from the browser.
export const syncMyGameWallet = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { getSql, withSqlTransaction } = await import("../db");
    const { ensureGameWallet } = await import("./embedded-wallets.server");
    return ensureGameWallet(await getSql(), withSqlTransaction, context.playerId);
  });
