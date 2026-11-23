/**
 * Game-point balance API for the signed-in player.
 *
 * Read-only from the browser on purpose: points only move through server-side
 * gameplay operations (room entry, advance settlement, match payout), never
 * through a client call. Every amount comes from the ledger.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { auditGamePointAccount, listGamePointEntries, readGamePointBalance } from "./game-point-ledger.server.ts";

export const getGamePointAccount = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    // `ensurePlayer` normally creates the wallet on first account visit; before
    // that, report an empty account instead of inventing points.
    const balance = await readGamePointBalance(sql, context.userId);
    if (!balance.exists) {
      return { ...balance, entries: [], audit: null };
    }
    const [entries, audit] = await Promise.all([
      listGamePointEntries(sql, context.userId, { limit: 50 }),
      auditGamePointAccount(sql, context.userId),
    ]);
    return { ...balance, entries, audit };
  });
