import type { Sql } from "../db.ts";

/** Resolve origin from the server request, never from a submitted domain/URI. */
async function proofContext(userId: string, bearerToken?: string) {
  if (userId === "dev-user") throw new Error("Sign in with a real account to verify wallet ownership");
  const { getRequest } = await import("@tanstack/react-start/server");
  const { auth } = await import("@/lib/auth/server");
  const { createHash } = await import("node:crypto");
  const request = getRequest();
  const requestOrigin = new URL(request.url).origin;
  const configured = process.env.APP_ORIGIN?.trim();
  const origin = configured ? new URL(configured).origin : requestOrigin;
  if (origin !== requestOrigin || request.headers.get("origin") !== origin) throw new Error("Wallet proof requires the exact application origin");
  const headers = new Headers(request.headers);
  if (bearerToken) headers.set("Authorization", `Bearer ${bearerToken}`);
  const session = await auth.api.getSession({ headers, query: { disableCookieCache: true } });
  if (!session?.session?.id || session.user.id !== userId) throw new Error("Sign in to verify wallet ownership");
  const network = process.env.VITE_SOLANA_NETWORK ?? "devnet";
  if (network !== "devnet" && network !== "mainnet-beta") throw new Error("Unsupported Solana network");
  return {
    userId, sessionId: createHash("sha256").update(session.session.id).digest("hex"),
    domain: new URL(origin).host, uri: `${origin}/`, network,
  } as const;
}

type ProofSession = { userId: string; bearerToken?: string };

/**
 * Rotating a verified wallet must invalidate every session and wallet-login
 * grant that was derived from the previous key. Migration 0021 also enforces
 * this in the database; this explicit delete keeps the guarantee inside the
 * verification transaction and covers schemas where the trigger is absent.
 */
export async function revokeRotatedWalletGrants(
  sql: Pick<Sql, "query">,
  userId: string,
  previousPubkey: string,
  nextPubkey: string,
): Promise<void> {
  if (previousPubkey === nextPubkey) return;
  await sql.query(
    `DELETE FROM "session" WHERE id IN (SELECT session_id FROM player_wallet_sessions WHERE player_id = $1)`,
    [userId],
  );
  await sql.query("DELETE FROM player_wallet_logins WHERE player_id = $1 AND pubkey <> $2", [userId, nextPubkey]);
}

/** Server-only implementation; context must come from authMiddleware. */
export async function requestWalletChallengeForSession(context: ProofSession, data: { pubkey: string }) {
    const { randomBytes, randomUUID } = await import("node:crypto");
    const { decodeWalletPublicKey, walletChallengeMessage, WALLET_PROOF_TTL_MS } = await import("./wallet-proof");
    const { withSqlTransaction } = await import("@/lib/db");
    const binding = await proofContext(context.userId, context.bearerToken);
    decodeWalletPublicKey(data.pubkey);
    const now = Date.now();
    const challenge = {
      ...binding, id: randomUUID(), pubkey: data.pubkey, nonce: randomBytes(32).toString("hex"),
      issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + WALLET_PROOF_TTL_MS).toISOString(),
    };
    const message = walletChallengeMessage(challenge);
    return withSqlTransaction(async (sql) => {
    await sql`SELECT pg_advisory_xact_lock(hashtext(${binding.userId})::bigint)`;
    const [recent] = await sql<{ count: number }>`SELECT count(*)::integer AS count FROM wallet_proof_challenges WHERE user_id=${binding.userId} AND issued_at > now() - interval '5 minutes'`;
    if ((recent?.count ?? 0) >= 5) throw new Error("Too many wallet verification requests. Wait five minutes before trying again.");
    await sql`INSERT INTO wallet_proof_challenges
      (id, user_id, session_id, pubkey, domain, uri, network, nonce, message, issued_at, expires_at)
      VALUES (${challenge.id}, ${binding.userId}, ${binding.sessionId}, ${data.pubkey}, ${binding.domain},
      ${binding.uri}, ${binding.network}, ${challenge.nonce}, ${message}, ${challenge.issuedAt}, ${challenge.expiresAt})`;
    return { challengeId: challenge.id, pubkey: challenge.pubkey, message, expiresAt: challenge.expiresAt, network: binding.network };
    });
}

/** Server-only implementation; context must come from authMiddleware. */
export async function verifyWalletChallengeForSession(context: ProofSession, data: { challengeId: string; signature: string }) {
    const binding = await proofContext(context.userId, context.bearerToken);
    const { getSql, withSqlTransaction } = await import("@/lib/db");
    const { limitPlayerRequest } = await import("@/lib/player/accounts.server");
    const { verifyWalletProof } = await import("./wallet-proof");
    await limitPlayerRequest(await getSql(), context.userId, "wallet-proof-verify", 15, 300);
    type Row = {
      id: string; user_id: string; session_id: string; pubkey: string; domain: string; uri: string;
      network: "devnet" | "mainnet-beta"; nonce: string; message: string;
      issued_at: string | Date; expires_at: string | Date; used_at: string | Date | null;
    };
    return withSqlTransaction(async (sql) => {
      const [row] = await sql<Row>`SELECT * FROM wallet_proof_challenges
        WHERE id = ${data.challengeId} AND user_id = ${context.userId} AND session_id = ${binding.sessionId} FOR UPDATE`;
      if (!row) throw new Error("Wallet challenge not found for this session");
      verifyWalletProof({
        id: row.id, userId: row.user_id, sessionId: row.session_id, pubkey: row.pubkey,
        domain: row.domain, uri: row.uri, network: row.network, nonce: row.nonce, message: row.message,
        issuedAt: new Date(row.issued_at).toISOString(), expiresAt: new Date(row.expires_at).toISOString(),
        usedAt: row.used_at === null ? null : new Date(row.used_at).toISOString(),
      }, data.signature, binding);
      const consumed = await sql`UPDATE wallet_proof_challenges SET used_at = clock_timestamp()
        WHERE id = ${row.id} AND user_id = ${context.userId} AND session_id = ${binding.sessionId}
        AND used_at IS NULL AND expires_at > clock_timestamp() RETURNING id`;
      if (consumed.length !== 1) throw new Error("Wallet challenge expired or already used");
      const [previous] = await sql<{ pubkey: string }>`SELECT pubkey FROM verified_wallets WHERE user_id = ${context.userId} FOR UPDATE`;
      // Unique pubkey constraint rejects wallets already verified by another account.
      const [wallet] = await sql<{ pubkey: string; verified_at: string | Date }>`INSERT INTO verified_wallets (user_id, pubkey)
        VALUES (${context.userId}, ${row.pubkey}) ON CONFLICT (user_id)
        DO UPDATE SET pubkey = EXCLUDED.pubkey, verified_at = clock_timestamp() RETURNING pubkey, verified_at`;
      // Rotating the verified wallet must revoke wallet-derived sessions and
      // disable any wallet-login grant tied to the previous key.
      if (previous) {
        await revokeRotatedWalletGrants(sql, context.userId, previous.pubkey, row.pubkey);
      }
      return { pubkey: wallet.pubkey, verifiedAt: new Date(wallet.verified_at).toISOString() };
    });
}

/** Server-only implementation; context must come from authMiddleware. */
export async function getVerifiedWalletForSession(context: ProofSession) {
    if (context.userId === "dev-user") throw new Error("Sign in with a real account to view verified wallets");
    const { getSql } = await import("@/lib/db");
    const sql = await getSql();
    const [wallet] = await sql<{ pubkey: string; verified_at: string | Date }>`SELECT pubkey, verified_at FROM verified_wallets WHERE user_id = ${context.userId}`;
    return wallet ? { pubkey: wallet.pubkey, verifiedAt: new Date(wallet.verified_at).toISOString() } : null;
}
