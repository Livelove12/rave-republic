import type { Sql } from "../db.ts";
import { isSolanaAddress, type SolanaNetwork } from "../solana/network.ts";
import { deriveAssociatedTokenAddress } from "../solana/spl-transfer.ts";
import { isWagerSignature, verifyFinalizedSplMovement, type WagerRpc } from "../solana/helius-wagers.server.ts";

export interface FreeParkingReceiptCandidate {
  id: string;
  roundId: number;
  kind: "purchase" | "payout";
  signature: string;
  amountAtoms: string;
  wallet: string;
  earliestAt: number;
  latestAt: number;
}

export interface VerifiedFreeParkingReceipt {
  id: string;
  roundId: number;
  kind: "purchase" | "payout";
  signature: string;
  amountAtoms: string;
  slot: number;
  blockTime: number;
  network: SolanaNetwork;
}

/** Only server-owned records select the expected amount, wallet and round.
 * RPC work runs after the database read, never inside a transaction.
 * This verifies movement for display; it does not authorize an allowance credit.
 */
export async function verifyFreeParkingReceipt(
  rpc: WagerRpc,
  candidate: FreeParkingReceiptCandidate,
  config: { network: SolanaNetwork; mint: string; decimals: number; vaultOwner: string },
): Promise<VerifiedFreeParkingReceipt> {
  if (!isWagerSignature(candidate.signature)) throw new Error("No chain receipt");
  if (!isSolanaAddress(config.vaultOwner) || !isSolanaAddress(candidate.wallet)) throw new Error("Invalid receipt custody");
  const source = candidate.kind === "purchase" ? candidate.wallet : config.vaultOwner;
  const destination = candidate.kind === "purchase" ? config.vaultOwner : candidate.wallet;
  const proof = await verifyFinalizedSplMovement(rpc, {
    network: config.network, mint: config.mint, decimals: config.decimals,
    atoms: candidate.amountAtoms, wallet: source,
    sourceTokenAccount: deriveAssociatedTokenAddress(source, config.mint),
    vaultTokenAccount: deriveAssociatedTokenAddress(destination, config.mint),
    vaultOwner: destination, signature: candidate.signature,
    issuedAt: candidate.earliestAt, expiresAt: candidate.latestAt,
  });
  return { id: candidate.id, roundId: candidate.roundId, kind: candidate.kind,
    signature: candidate.signature, amountAtoms: candidate.amountAtoms,
    slot: proof.slot, blockTime: proof.blockTime, network: config.network };
}

export async function loadFreeParkingReceiptCandidates(sql: Pick<Sql, "query">, mint: string, now: number) {
  const rows = await sql.query<{
    id: string; round_id: string; kind: "purchase" | "payout"; signature: string;
    amount_atoms: string; wallet: string; earliest_at: string; latest_at: string;
  }>(`SELECT p.purchase_id::text AS id, r.round_id::text, 'purchase' AS kind,
       p.tx_signature AS signature, p.total_paid_atoms::text AS amount_atoms,
       t.embedded_pubkey AS wallet, r.started_at::text AS earliest_at,
       LEAST(r.ends_at, $2)::text AS latest_at
     FROM free_parking_purchases p
     JOIN free_parking_rounds r ON r.round_id = p.round_id
     JOIN free_parking_tickets t ON t.round_id = p.round_id AND t.user_id = p.user_id
     WHERE r.mint = $1
     UNION ALL
     SELECT 'payout-' || r.round_id, r.round_id::text, 'payout',
       r.payout_tx_signature, r.pot_atoms::text, r.last_buyer_embedded_pubkey,
       r.ends_at::text, $2::text
     FROM free_parking_rounds r
     WHERE r.mint = $1 AND r.status = 'settled' AND r.payout_tx_signature IS NOT NULL
     ORDER BY earliest_at DESC LIMIT 20`, [mint, now]);
  return rows.filter(row => isWagerSignature(row.signature)).map(row => ({
    id: row.id, roundId: Number(row.round_id), kind: row.kind,
    signature: row.signature, amountAtoms: row.amount_atoms, wallet: row.wallet,
    earliestAt: Number(row.earliest_at), latestAt: Number(row.latest_at),
  }));
}
