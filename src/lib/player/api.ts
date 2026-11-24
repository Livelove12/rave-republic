import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { authMiddleware } from "@/lib/auth/middleware";

export const getMyPlayerAccount = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { getSql } = await import("../db");
    const { readPlayerAccount } = await import("./accounts.server");
    return readPlayerAccount(await getSql(), context.userId);
  });

export const checkUsername = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.strictObject({ username: z.string().min(1).max(50) }))
  .handler(async ({ context, data }) => {
    const { getSql } = await import("../db");
    const { readPlayerAccount, limitPlayerRequest, usernameAvailability } = await import("./accounts.server");
    const sql = await getSql();
    await readPlayerAccount(sql, context.userId);
    await limitPlayerRequest(sql, context.userId, "username-availability", 30, 60);
    return usernameAvailability(sql, data.username);
  });

export const registerUsername = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.strictObject({ username: z.string().min(1).max(50), expectedVersion: z.number().int().min(0) }))
  .handler(async ({ context, data }) => {
    const { getSql, withSqlTransaction } = await import("../db");
    const { changeUsername, limitPlayerRequest, readPlayerAccount } = await import("./accounts.server");
    const outerSql = await getSql();
    await readPlayerAccount(outerSql, context.userId);
    // Rate-limit outside the transaction so failed attempts cannot roll back the counter.
    await limitPlayerRequest(outerSql, context.userId, "username-change-attempt", 15, 3600);
    return withSqlTransaction(sql => changeUsername(sql, context.userId, data));
  });

export const getMySecurityEvents = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { getSql } = await import("../db");
    const { listAccountAuditEvents } = await import("./accounts.server");
    return listAccountAuditEvents(await getSql(), context.userId, 50);
  });

export const searchPlayers = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.strictObject({ query: z.string().min(3).max(50) }))
  .handler(async ({ context, data }) => {
    const { getSql } = await import("../db");
    const { readPlayerAccount, limitPlayerRequest, discoverPlayers } = await import("./accounts.server");
    const sql = await getSql();
    await readPlayerAccount(sql, context.userId);
    await limitPlayerRequest(sql, context.userId, "player-search", 20, 60);
    // Discovery never returns emails, auth methods, wallet addresses or balances.
    return (await discoverPlayers(sql, data.query)).map(({ playerId, username, name, token }) => ({ playerId, username, name, token }));
  });
