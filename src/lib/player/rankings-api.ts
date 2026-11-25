import { createMiddleware, createServerFn } from "@tanstack/react-start";
import { z } from "zod";

const optionalAuthMiddleware = createMiddleware({ type: "function" })
  .client(async ({ next }) => {
    const { getBearerToken } = await import("@/lib/auth/client");
    return next({ sendContext: { bearerToken: getBearerToken() ?? undefined } });
  })
  .server(async ({ next, context }) => {
    let userId: string | null = null;
    try {
      const { requireUserId } = await import("@/lib/auth/verify.server");
      userId = await requireUserId(context.bearerToken);
    } catch {
      userId = null;
    }
    return next({ context: { userId } });
  });

export const getLeaderboard = createServerFn({ method: "GET" })
  .middleware([optionalAuthMiddleware])
  .validator(
    z.strictObject({
      category: z.enum(["reputation", "wins", "win_rate"]).default("reputation"),
    }),
  )
  .handler(async ({ context, data }) => {
    const { getSql } = await import("../db");
    const { readLeaderboard } = await import("./rankings.server");
    return readLeaderboard(await getSql(), data.category, context.userId);
  });
