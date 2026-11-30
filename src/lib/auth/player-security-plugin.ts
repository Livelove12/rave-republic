import type { BetterAuthPlugin } from "better-auth";
import { APIError, addOAuthServerContext, createAuthEndpoint, createAuthMiddleware, getAuthoritativeSessionFromCtx, getOAuthState, freshSessionMiddleware, sensitiveSessionMiddleware } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Sql } from "../db.ts";
import { decodeWalletPublicKey } from "../solana/wallet-proof.ts";
import { limitPlayerRequest, readPlayerAccount, recordAccountAuditEvent } from "../player/accounts.server.ts";
import { assertFreshAuthentication, authBinding, FRESH_AUTH_MS, verifyWalletLogin, walletLoginMessage, type WalletLoginChallenge } from "./player-security.ts";

type Db = Pick<Sql, "query">;
export type PlayerSecurityStorage = {
  database(): Promise<Db>;
  transaction<T>(work: (sql: Db) => Promise<T>): Promise<T>;
  activeProviders?: () => string[];
  emailDeliveryConfigured?: () => boolean;
};
type StoredChallenge = { id: string; player_id: string | null; binding_hash: string; pubkey: string; provider: string; message: string; issued_at: Date | string; expires_at: Date | string; used_at: Date | string | null };

/** Existing Better Auth owns all sessions and credentials. This plugin adds
 * explicit link-session binding and optional login for previously verified
 * wallets only; it never provisions a wallet or signs a transaction. */
export function playerSecurity(storage: PlayerSecurityStorage) {
  return {
    id: "rave-player-security",
    hooks: {
      before: [{
        matcher: (ctx) => ["/link-social", "/unlink-account", "/change-password", "/set-password", "/revoke-sessions", "/revoke-other-sessions"].includes(ctx.path ?? ""),
        handler: createAuthMiddleware(async ctx => {
          const session = await getAuthoritativeSessionFromCtx(ctx);
          if (!session) throw new APIError("UNAUTHORIZED", { message: "Sign in to manage your account" });
          try { assertFreshAuthentication(session.session.createdAt); }
          catch { throw new APIError("FORBIDDEN", { message: "Sign in again before changing sign-in methods" }); }
          const sql = await storage.database();
          await readPlayerAccount(sql, session.user.id);
          if (ctx.path === "/link-social") {
            if (ctx.body?.idToken) throw new APIError("BAD_REQUEST", { message: "Use the interactive account-linking flow" });
            const id = randomUUID();
            await limitPlayerRequest(sql, session.user.id, "provider-link", 5, 300);
            await sql.query(
              `INSERT INTO player_auth_challenges(id,purpose,player_id,binding_hash,provider,expires_at)
               VALUES($1,'provider-link',$2,$3,$4,clock_timestamp()+interval '5 minutes')`,
              [id, session.user.id, authBinding(session.session.id), String(ctx.body?.provider ?? "")],
            );
            await addOAuthServerContext({ raveLinkIntent: id });
          }
        }),
      }],
      after: [{
        matcher: (ctx) => [
          "/unlink-account",
          "/change-password",
          "/set-password",
          "/revoke-sessions",
          "/revoke-other-sessions",
          "/reset-password",
        ].includes(ctx.path ?? ""),
        handler: createAuthMiddleware(async ctx => {
          const returned = ctx.context.returned;
          if (!returned || returned instanceof APIError || (typeof returned === "object" && "status" in returned && Number((returned as { status?: number }).status) >= 400)) {
            return;
          }
          const session = await getAuthoritativeSessionFromCtx(ctx).catch(() => null);
          if (!session) return;
          const kindMap: Record<string, string> = {
            "/unlink-account": "sign-in-method-unlinked",
            "/change-password": "password-changed",
            "/set-password": "password-set",
            "/revoke-sessions": "sessions-revoked",
            "/revoke-other-sessions": "other-sessions-revoked",
          };
          const kind = kindMap[ctx.path ?? ""];
          if (!kind) return;
          const meta: Record<string, unknown> = {};
          if (ctx.path === "/unlink-account" && typeof ctx.body?.providerId === "string") {
            meta.provider = ctx.body.providerId.slice(0, 64);
          }
          try {
            await recordAccountAuditEvent(await storage.database(), session.user.id, kind, meta);
          } catch {
            // Never expose raw DB errors or break completed auth revocation.
          }
        }),
      }],
    },
    init() {
      return { options: { databaseHooks: { account: {
        create: { before: async (account, ctx) => {
          const state = await getOAuthState();
          if (!state?.link) return;
          if (!ctx) throw new APIError("UNAUTHORIZED", { message: "Account link requires a session" });
          const session = await getAuthoritativeSessionFromCtx(ctx);
          const intentId = state.serverContext?.raveLinkIntent;
          if (!session || session.user.id !== state.link.userId || account.userId !== session.user.id || typeof intentId !== "string") {
            throw new APIError("FORBIDDEN", { message: "Account link does not match the signed-in player" });
          }
          const rows = await (await storage.database()).query(
            `UPDATE player_auth_challenges SET used_at=clock_timestamp()
             WHERE id=$1 AND purpose='provider-link' AND player_id=$2 AND binding_hash=$3 AND provider=$4
               AND used_at IS NULL AND expires_at>clock_timestamp() RETURNING id`,
            [intentId, session.user.id, authBinding(session.session.id), account.providerId],
          );
          if (rows.length !== 1) throw new APIError("FORBIDDEN", { message: "Account link expired or was already used" });
          await (await storage.database()).query("INSERT INTO player_account_events(player_id,kind,metadata) VALUES($1,'sign-in-method-linked',$2::jsonb)", [session.user.id, JSON.stringify({ provider: account.providerId })]);
        } },
      } },
      // Better Auth's supported reset hook. The account update hook only sees
      // the affected-row count, so the owner is resolved here instead. The
      // `enabled: false` is only a merge default: real options win in defu, so
      // this can never switch password auth on.
      emailAndPassword: { enabled: false, onPasswordReset: async ({ user }) => {
        try {
          await recordAccountAuditEvent(await storage.database(), user.id, "password-reset", {});
        } catch {
          // Never break a completed password reset if audit logging fails.
        }
      } } } };
    },
    endpoints: {
      walletLoginChallenge: createAuthEndpoint("/wallet-login/challenge", {
        method: "POST", requireHeaders: true, body: z.strictObject({ pubkey: z.string().min(32).max(44) }),
      }, async ctx => {
        decodeWalletPublicKey(ctx.body.pubkey);
        const origin = new URL(ctx.context.baseURL).origin;
        if (ctx.headers?.get("origin") !== origin) throw new APIError("FORBIDDEN", { message: "Wallet sign-in requires the application origin" });
        const sql = await storage.database();
        await limitPlayerRequest(sql, authBinding(ctx.body.pubkey), "wallet-login", 5, 300);
        const browser = randomBytes(32).toString("hex"), now = Date.now();
        const challenge: WalletLoginChallenge = {
          id: randomUUID(), pubkey: ctx.body.pubkey, origin, bindingHash: authBinding(browser), nonce: randomBytes(32).toString("hex"),
          issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + FRESH_AUTH_MS).toISOString(),
        };
        await sql.query(
          `INSERT INTO player_auth_challenges(id,purpose,binding_hash,pubkey,message,issued_at,expires_at) VALUES($1,'wallet-login',$2,$3,$4,$5,$6)`,
          [challenge.id, challenge.bindingHash, challenge.pubkey, JSON.stringify(challenge), challenge.issuedAt, challenge.expiresAt],
        );
        ctx.setCookie("__Host-rave-wallet-login", browser, { path: "/", secure: true, httpOnly: true, sameSite: "lax", maxAge: 300 });
        return ctx.json({ challengeId: challenge.id, message: walletLoginMessage(challenge) });
      }),
      walletLoginVerify: createAuthEndpoint("/wallet-login/verify", {
        method: "POST", requireHeaders: true, body: z.strictObject({ challengeId: z.string().uuid(), signature: z.string().length(88) }),
      }, async ctx => {
        const origin = new URL(ctx.context.baseURL).origin;
        const browser = ctx.getCookie("__Host-rave-wallet-login");
        if (!browser || ctx.headers?.get("origin") !== origin) throw new APIError("FORBIDDEN", { message: "Wallet sign-in requires the original browser" });
        // Rate-limit verify attempts outside the rollbackable transaction so brute-force probes still count.
        await limitPlayerRequest(await storage.database(), authBinding(ctx.body.challengeId), "wallet-login-verify", 5, 300);
        const playerId = await storage.transaction(async sql => {
          const [row] = await sql.query<StoredChallenge>("SELECT * FROM player_auth_challenges WHERE id=$1 AND purpose='wallet-login' AND expires_at>clock_timestamp() FOR UPDATE", [ctx.body.challengeId]);
          if (!row || row.used_at !== null) throw new APIError("UNAUTHORIZED", { message: "Wallet sign-in failed. Request a new challenge" });
          try { verifyWalletLogin(JSON.parse(row.message) as WalletLoginChallenge, ctx.body.signature, { origin, bindingHash: authBinding(browser) }); }
          catch { throw new APIError("UNAUTHORIZED", { message: "Wallet sign-in proof is invalid or expired" }); }
          const [login] = await sql.query<{ player_id: string }>(
            `SELECT l.player_id FROM player_wallet_logins l JOIN verified_wallets v ON v.user_id=l.player_id AND v.pubkey=l.pubkey
             JOIN player_accounts p ON p.player_id=l.player_id AND p.status='active' WHERE l.pubkey=$1 FOR UPDATE OF l,v,p`, [row.pubkey],
          );
          if (!login) throw new APIError("UNAUTHORIZED", { message: "Wallet sign-in is not enabled for this wallet" });
          await sql.query("UPDATE player_auth_challenges SET used_at=clock_timestamp() WHERE id=$1", [row.id]);
          await sql.query("INSERT INTO player_account_events(player_id,kind) VALUES($1,'wallet-sign-in')", [login.player_id]);
          return login.player_id;
        });
        const user = await ctx.context.internalAdapter.findUserById(playerId);
        if (!user) throw new APIError("UNAUTHORIZED", { message: "Player account is unavailable" });
        const session = await ctx.context.internalAdapter.createSession(playerId);
        if (!session) throw new APIError("INTERNAL_SERVER_ERROR", { message: "Could not create a player session" });
        // A later disable/key change can revoke wallet-derived sessions too.
        // Recheck the grant after issuing the session to close the revoke race.
        const bound = await storage.transaction(async sql => {
          await sql.query("SELECT player_id FROM player_accounts WHERE player_id=$1 AND status='active' FOR UPDATE", [playerId]);
          const [grant] = await sql.query<{ pubkey: string }>("SELECT l.pubkey FROM player_wallet_logins l JOIN verified_wallets v ON v.user_id=l.player_id AND v.pubkey=l.pubkey JOIN player_accounts p ON p.player_id=l.player_id AND p.status='active' WHERE l.player_id=$1 FOR UPDATE OF l", [playerId]);
          const [challenge] = await sql.query<{ pubkey: string }>("SELECT pubkey FROM player_auth_challenges WHERE id=$1", [ctx.body.challengeId]);
          if (!grant || grant.pubkey !== challenge?.pubkey) return false;
          await sql.query("INSERT INTO player_wallet_sessions(session_id,player_id,pubkey) VALUES($1,$2,$3)", [session.id, playerId, grant.pubkey]);
          return true;
        });
        if (!bound) {
          await ctx.context.internalAdapter.deleteSession(session.token);
          throw new APIError("UNAUTHORIZED", { message: "Wallet sign-in was disabled. Sign in with another method" });
        }
        await setSessionCookie(ctx, { session, user });
        ctx.setCookie("__Host-rave-wallet-login", "", { path: "/", secure: true, httpOnly: true, sameSite: "lax", maxAge: 0 });
        return ctx.json({ success: true });
      }),
      walletLoginPermission: createAuthEndpoint("/wallet-login/permission", {
        method: "POST", requireHeaders: true, use: [freshSessionMiddleware], body: z.strictObject({ enabled: z.boolean() }),
      }, async ctx => {
        const session = await getAuthoritativeSessionFromCtx(ctx);
        if (!session) throw new APIError("UNAUTHORIZED", { message: "Sign in to manage wallet login" });
        try { assertFreshAuthentication(session.session.createdAt); }
        catch { throw new APIError("FORBIDDEN", { message: "Sign in again before changing wallet login" }); }
        await limitPlayerRequest(await storage.database(), session.user.id, "wallet-login-permission", 10, 300);
        return ctx.json(await storage.transaction(async sql => {
          await readPlayerAccount(sql, session.user.id);
          // Lock the owner before changing grants/revoking sessions.
          await sql.query("SELECT player_id FROM player_accounts WHERE player_id=$1 FOR UPDATE", [session.user.id]);
          await sql.query('DELETE FROM "session" WHERE id IN (SELECT session_id FROM player_wallet_sessions WHERE player_id=$1)', [session.user.id]);
          if (ctx.body.enabled) {
            const [verified] = await sql.query<{ pubkey: string }>("SELECT pubkey FROM verified_wallets WHERE user_id=$1 FOR UPDATE", [session.user.id]);
            if (!verified) throw new APIError("BAD_REQUEST", { message: "Verify ownership in External Wallet first" });
            await sql.query("INSERT INTO player_wallet_logins(player_id,pubkey) VALUES($1,$2) ON CONFLICT(player_id) DO UPDATE SET pubkey=excluded.pubkey,enabled_at=clock_timestamp()", [session.user.id, verified.pubkey]);
          } else await sql.query("DELETE FROM player_wallet_logins WHERE player_id=$1", [session.user.id]);
          await sql.query("INSERT INTO player_account_events(player_id,kind) VALUES($1,$2)", [session.user.id, ctx.body.enabled ? "wallet-login-enabled" : "wallet-login-disabled"]);
          return { enabled: ctx.body.enabled };
        }));
      }),
      walletLoginStatus: createAuthEndpoint("/wallet-login/status", { method: "GET", use: [sensitiveSessionMiddleware] }, async ctx => {
        const session = ctx.context.session;
        const [row] = await (await storage.database()).query(
          "SELECT 1 FROM player_wallet_logins l JOIN verified_wallets v ON v.user_id=l.player_id AND v.pubkey=l.pubkey JOIN player_accounts p ON p.player_id=l.player_id AND p.status='active' WHERE l.player_id=$1",
          [session.user.id],
        );
        return ctx.json({ enabled: Boolean(row) });
      }),
      providersStatus: createAuthEndpoint("/providers-status", { method: "GET" }, async ctx => {
        // Non-secret runtime capability flags so UI only displays configured OAuth providers.
        return ctx.json({
          providers: storage.activeProviders ? storage.activeProviders() : ["grok-google", "grok-x"],
          emailDeliveryConfigured: storage.emailDeliveryConfigured ? storage.emailDeliveryConfigured() : false,
        });
      }),
    },
  } satisfies BetterAuthPlugin;
}
