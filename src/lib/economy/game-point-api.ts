/**
 * Game-point balance API for the signed-in player.
 *
 * Read-only from the browser on purpose: points only move through server-side
 * gameplay operations (room entry, advance settlement, match payout), never
 * through a client call. Every amount comes from the ledger.
 */
import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { authMiddleware } from "@/lib/auth/middleware";
import { auditGamePointAccount, listGamePointEntries, readGamePointBalance } from "./game-point-ledger.server.ts";
import { auditPointProvenance, listPointProvenance, readPointOrigins, transferGamePoints } from "./game-point-provenance.server.ts";
import { loadUsernamesById } from "@/lib/rave/player-identity.server.ts";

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
        return { ...balance, entries: [], audit: null, origins: [], provenance: [], provenanceAudit: null, playerUsernames: {} as Record<string, string> };
      }
      const [entries, audit, origins, provenance, provenanceAudit] = await Promise.all([
        listGamePointEntries(sql, context.userId, { limit: 50 }),
        auditGamePointAccount(sql, context.userId),
        readPointOrigins(sql, context.userId),
        listPointProvenance(sql, context.userId),
        auditPointProvenance(sql, context.userId),
      ]);
      const referencedIds: string[] = [];
      for (const origin of origins) {
        if (origin.originatingPlayerId) referencedIds.push(origin.originatingPlayerId);
      }
      for (const row of provenance) {
        if (row.source_type === "player" && row.source_id) referencedIds.push(row.source_id);
        if (row.destination_type === "player" && row.destination_id) referencedIds.push(row.destination_id);
        if (row.originating_player_id) referencedIds.push(row.originating_player_id);
      }
      const playerUsernames = await loadUsernamesById(sql, referencedIds);
      return { ...balance, entries, audit, origins, provenance, provenanceAudit, playerUsernames };
    });
  });

/**
 * Internal practice-point transfer by username.
 *
 * The browser never supplies an account id, balance or "proof": the sender is
 * the verified session and the recipient is resolved from an active, chosen
 * username. `requestId` makes an uncertain retry safe without posting twice.
 * This is not a withdrawal, a token transfer or a financial payout.
 */
export const sendGamePoints = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.strictObject({
    username: z.string().min(3).max(50),
    amount: z.number().int().min(1).max(1_000_000),
    requestId: z.string().uuid(),
  }))
  .handler(async ({ context, data }) => {
    const { getSql, withSqlTransaction } = await import("@/lib/db");
    const { limitPlayerRequest, readPlayerAccount, recordAccountAuditEvent } = await import("@/lib/player/accounts.server");
    const { normalizeUsername } = await import("@/lib/player/usernames");
    const outerSql = await getSql();
    await readPlayerAccount(outerSql, context.userId);
    // Count failed probes/transfers against the rate limit outside the rollbackable transaction.
    await limitPlayerRequest(outerSql, context.userId, "game-point-transfer", 20, 60);
    return withSqlTransaction(async (sql) => {
      const sender = await readPlayerAccount(sql, context.userId);
      const username = normalizeUsername(data.username);
      const [recipient] = await sql.query<{ player_id: string }>(
        `SELECT p.player_id FROM player_accounts p JOIN wallets w ON w.user_id=p.player_id
          WHERE p.username=$1 AND p.status='active' AND p.username_chosen FOR SHARE OF p`,
        [username],
      );
      if (!recipient) throw new Error("No player with that username");
      if (recipient.player_id === context.userId) throw new Error("You cannot send points to yourself");
      const transfer = await transferGamePoints(sql, {
        senderId: context.userId,
        recipientId: recipient.player_id,
        amount: data.amount,
        idempotencyKey: `send:${data.requestId}`,
        description: `Transfer @${sender.username} to @${username}`,
      });
      await recordAccountAuditEvent(sql, context.userId, "game-point-transfer", {
        transferId: transfer.id,
        amount: transfer.amount,
      });
      return { ...transfer, recipientUsername: username };
    });
  });
