import type { Sql } from "../db.ts";
import { isWagerSignature } from "../solana/helius-wagers.server.ts";
import { isSolanaAddress, type SolanaNetwork } from "../solana/network.ts";
import { SPL_TOKEN_PROGRAM_ID } from "../solana/spl-transfer.ts";

export interface DirectPayoutOperation {
  payoutId: string;
  matchId: string;
  userId: string;
  actionType: "match_payout" | "backing_payout";
  isProtocolTreasuryRecipient: boolean;
  destinationEmbeddedPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram: string;
  grossAtoms: string;
  clearingFeeAtoms: string;
  netPayoutAtoms: string;
  idempotencyKey: string;
  txSignature: string | null;
}

export const BACKING_EPOCH_TREASURY_USER_ID = "system:epoch-treasury";

export type DirectPayoutConfirmation =
  | { status: "pending" }
  | { status: "failed"; terminal: true }
  | { status: "confirmed"; signature: string; slot: number };

export interface DirectPayoutAdapter {
  enabled: boolean;
  network: SolanaNetwork | null;
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  broadcastDirectPayout(op: DirectPayoutOperation): Promise<{ signature: string }>;
  confirmDirectPayout(op: DirectPayoutOperation): Promise<DirectPayoutConfirmation>;
}

function validTime(now: number): void {
  if (!Number.isSafeInteger(now) || now <= 0) {
    throw new Error("Invalid direct payout processing timestamp");
  }
}

/**
 * Polls `'queued'` / `'broadcasting'` rows in `direct_payout_outbox`, broadcasts sponsored SPL
 * `TransferChecked` transfers from Room/Vault Escrow directly to each winner's
 * `destination_embedded_pubkey`, waits for finality confirmation, marks `'confirmed'` with
 * `tx_signature` + `slot`, records an immutable `onchain_economy_receipts` audit entry, and
 * increments `cleared_provenance_allowance.total_cleared_in_atoms`.
 *
 * Strictly separates short PostgreSQL state transitions from off-transaction Solana RPC calls.
 */
export async function processDirectPayoutOutbox(
  sql: Sql,
  adapter: DirectPayoutAdapter | undefined,
  now: number,
  options?: { idempotencyPrefix?: string; excludeIdempotencyPrefix?: string },
): Promise<{ confirmed: number; pending: number; failed: number }> {
  validTime(now);
  const result = { confirmed: 0, pending: 0, failed: 0 };
  if (!adapter?.enabled) {
    return result;
  }

  const [tableReg] = await sql.query<{ has_outbox: boolean }>(
    "SELECT to_regclass('direct_payout_outbox') IS NOT NULL AS has_outbox",
  );
  if (!tableReg?.has_outbox) {
    return result;
  }

  const filterClauses = ["status IN ('queued', 'broadcasting')"];
  const filterParams: unknown[] = [];
  if (options?.idempotencyPrefix) {
    filterParams.push(`${options.idempotencyPrefix}%`);
    filterClauses.push(`idempotency_key LIKE $${filterParams.length}`);
  }
  if (options?.excludeIdempotencyPrefix) {
    filterParams.push(`${options.excludeIdempotencyPrefix}%`);
    filterClauses.push(`idempotency_key NOT LIKE $${filterParams.length}`);
  }

  const pendingRows = await sql.query<{ payout_id: string }>(
    `SELECT payout_id::text AS payout_id
       FROM direct_payout_outbox
      WHERE ${filterClauses.join(" AND ")}
      ORDER BY created_at ASC, payout_id ASC
      LIMIT 100`,
    filterParams,
  );

  for (const row of pendingRows) {
    // 1. Short DB tx to claim row ('queued' -> 'broadcasting') and read immutable terms.
    const claimed = await adapter.transaction(async (tx) => {
      const [rec] = await tx.query<{
        payout_id: string;
        match_id: string;
        user_id: string;
        destination_embedded_pubkey: string;
        mint: string;
        gross_atoms: string;
        clearing_fee_atoms: string;
        net_payout_atoms: string;
        status: string;
        tx_signature: string | null;
        idempotency_key: string;
      }>(
        `SELECT payout_id::text AS payout_id,
                match_id,
                user_id,
                destination_embedded_pubkey,
                mint,
                gross_atoms::text AS gross_atoms,
                clearing_fee_atoms::text AS clearing_fee_atoms,
                net_payout_atoms::text AS net_payout_atoms,
                status,
                tx_signature,
                idempotency_key
           FROM direct_payout_outbox
          WHERE payout_id = $1
          FOR UPDATE`,
        [row.payout_id],
      );

      if (!rec || !["queued", "broadcasting"].includes(rec.status)) {
        return null;
      }

      const [matchRow] = await tx.query<{ room_id: string }>(
        "SELECT room_id FROM matches WHERE id = $1",
        [rec.match_id],
      );

      let decimals = 6;
      let tokenProgram = SPL_TOKEN_PROGRAM_ID;
      if (matchRow?.room_id) {
        const [dep] = await tx.query<{ decimals: number; token_program: string | null }>(
          `SELECT d.decimals, t.token_program
             FROM wager_deposits d
             LEFT JOIN wager_supported_tokens t
               ON t.network = d.network AND t.mint = d.mint
            WHERE d.room_id = $1 AND d.mint = $2
            ORDER BY t.approved DESC NULLS LAST, d.accepted_at DESC
            LIMIT 1`,
          [matchRow.room_id, rec.mint],
        );
        if (dep) {
          decimals = Number(dep.decimals);
          if (dep.token_program) tokenProgram = dep.token_program;
        }
      }

      if (decimals === 6 && tokenProgram === SPL_TOKEN_PROGRAM_ID) {
        const [tok] = await tx.query<{ decimals: number; token_program: string }>(
          `SELECT decimals, token_program
             FROM wager_supported_tokens
            WHERE mint = $1
            ORDER BY approved DESC, version DESC
            LIMIT 1`,
          [rec.mint],
        );
        if (tok) {
          decimals = Number(tok.decimals);
          tokenProgram = tok.token_program;
        }
      }

      const shouldBroadcast = rec.status === "queued" && !rec.tx_signature;
      if (rec.status === "queued") {
        await tx.query(
          "UPDATE direct_payout_outbox SET status = 'broadcasting' WHERE payout_id = $1 AND status = 'queued'",
          [rec.payout_id],
        );
      }

      const actionType: DirectPayoutOperation["actionType"] = rec.idempotency_key.startsWith("backing-")
        ? "backing_payout"
        : "match_payout";
      const isProtocolTreasuryRecipient = rec.user_id === BACKING_EPOCH_TREASURY_USER_ID;

      const op: DirectPayoutOperation = {
        payoutId: rec.payout_id,
        matchId: rec.match_id,
        userId: rec.user_id,
        actionType,
        isProtocolTreasuryRecipient,
        destinationEmbeddedPubkey: rec.destination_embedded_pubkey,
        mint: rec.mint,
        decimals,
        tokenProgram,
        grossAtoms: rec.gross_atoms,
        clearingFeeAtoms: rec.clearing_fee_atoms,
        netPayoutAtoms: rec.net_payout_atoms,
        idempotencyKey: rec.idempotency_key,
        txSignature: rec.tx_signature,
      };
      return { shouldBroadcast, op };
    });

    if (!claimed) continue;
    const { shouldBroadcast, op } = claimed;

    try {
      // 2. Execute Solana RPC broadcast & confirmation strictly outside DB transactions.
      if (shouldBroadcast) {
        const sent = await adapter.broadcastDirectPayout(op);
        if (!isWagerSignature(sent.signature)) {
          throw new Error("Invalid direct payout Solana signature");
        }
        op.txSignature = sent.signature;
        await adapter.transaction(async (tx) => {
          await tx.query(
            `UPDATE direct_payout_outbox
                SET tx_signature = $2
              WHERE payout_id = $1
                AND status = 'broadcasting'
                AND tx_signature IS NULL`,
            [op.payoutId, sent.signature],
          );
        });
      }

      const confirmation = await adapter.confirmDirectPayout(op);
      if (confirmation.status === "pending") {
        result.pending++;
        continue;
      }

      if (confirmation.status === "confirmed") {
        if (
          !isWagerSignature(confirmation.signature) ||
          !Number.isSafeInteger(confirmation.slot) ||
          confirmation.slot < 1 ||
          (op.txSignature !== null && confirmation.signature !== op.txSignature)
        ) {
          throw new Error("Direct payout finality signature/slot mismatch");
        }

        if (!isSolanaAddress(op.destinationEmbeddedPubkey) || !isSolanaAddress(op.mint)) {
          throw new Error("Invalid direct payout Solana addresses");
        }

        // 3. Short DB tx to mark 'confirmed', insert Solscan receipt, and increment cleared provenance allowance.
        const finalized = await adapter.transaction(async (tx) => {
          const [locked] = await tx.query<{ status: string }>(
            "SELECT status FROM direct_payout_outbox WHERE payout_id = $1 FOR UPDATE",
            [op.payoutId],
          );
          if (!locked || locked.status !== "broadcasting") {
            return false;
          }

          await tx.query(
            `UPDATE direct_payout_outbox
                SET status = 'confirmed',
                    tx_signature = COALESCE(tx_signature, $2),
                    slot = $3,
                    confirmed_at = $4
              WHERE payout_id = $1`,
            [op.payoutId, confirmation.signature, confirmation.slot, now],
          );

          await tx.query(
            `INSERT INTO onchain_economy_receipts (
               action_type, user_id, mint, amount_atoms, tx_signature, slot, created_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (tx_signature) DO NOTHING`,
            [
              op.actionType,
              op.userId,
              op.mint,
              op.netPayoutAtoms,
              confirmation.signature,
              confirmation.slot,
              now,
            ],
          );

          if (!op.isProtocolTreasuryRecipient) {
            await tx.query(
              `INSERT INTO cleared_provenance_allowance (
                 user_id, embedded_pubkey, mint,
                 total_cleared_in_atoms, total_spent_in_economy_atoms, total_exited_external_atoms, updated_at
               )
               VALUES ($1, $2, $3, $4, 0, 0, $5)
               ON CONFLICT (user_id, mint) DO UPDATE
                 SET total_cleared_in_atoms = cleared_provenance_allowance.total_cleared_in_atoms + EXCLUDED.total_cleared_in_atoms,
                     updated_at = GREATEST(cleared_provenance_allowance.updated_at, EXCLUDED.updated_at)`,
              [
                op.userId,
                op.destinationEmbeddedPubkey,
                op.mint,
                op.netPayoutAtoms,
                now,
              ],
            );
          }

          return true;
        });

        if (finalized) {
          result.confirmed++;
        }
      } else if (confirmation.status === "failed" && confirmation.terminal === true) {
        const markedFailed = await adapter.transaction(async (tx) => {
          const [locked] = await tx.query<{ status: string }>(
            "SELECT status FROM direct_payout_outbox WHERE payout_id = $1 FOR UPDATE",
            [op.payoutId],
          );
          if (!locked || locked.status !== "broadcasting") {
            return false;
          }
          await tx.query(
            "UPDATE direct_payout_outbox SET status = 'failed' WHERE payout_id = $1",
            [op.payoutId],
          );
          return true;
        });
        if (markedFailed) {
          result.failed++;
        }
      }
    } catch {
      // Leave row in 'broadcasting' so ambiguous RPC errors reconcile safely without double-spending.
      result.pending++;
    }
  }

  return result;
}
