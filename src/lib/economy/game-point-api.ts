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
    const { withSqlTransaction } = await import("@/lib/db");
    return withSqlTransaction(async (sql) => {
      // Balance, history and audit describe the same committed snapshot, even
      // when gameplay commits a new entry between these queries.
      await sql.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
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
  });
