import { createHash, randomUUID } from "node:crypto";
import type { Sql } from "../db.ts";
import type { GameState } from "../game/types.ts";
import { gameplayBalances, sameBalances } from "./game-currency.ts";
import { planBasketSettlement, PAYOUT_FEE, type BasketLot, type BasketPlan } from "./basket-settlement.ts";
import { integer, positive } from "./wager-values.ts";
import { isSolanaAddress, type SolanaNetwork } from "../solana/network.ts";
import { isWagerSignature, isSupportedTokenProgram, type WagerRpc } from "../solana/helius-wagers.server.ts";
import { verifyBasketCustody, verifyBasketWithdrawalMovement } from "../solana/helius-baskets.server.ts";
import type { WagerPrice } from "../solana/wager-prices.server.ts";
import { assertClearedEconomyFundsSource } from "./feature-purchases.server.ts";

const decode = <T>(value: unknown): T => typeof value === "string" ? JSON.parse(value) : value as T;
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  return JSON.stringify(value);
}
export const basketHash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
function time(now: number) { if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid basket accounting time"); }
export interface BasketSettlementProof {
  source: "solana-basket-escrow"; finalized: true; disposition: "retained-in-escrow"; exclusiveAllocations: true;
  matchId: string; roomId: string; planHash: string; stateHash: string; eventHash: string; revision: number;
  network: SolanaNetwork; escrowProgram: string; signature: string; slot: number;
  lots: Array<{ depositId: string; retainedAtoms: string }>;
}
export interface BasketWithdrawalOperation {
  operationId: string; userId: string; network: SolanaNetwork; mint: string; decimals: number;
  amount: string; feeAtoms: string; destination: string; escrowProgram: string; signature: string | null;
  items: Array<{ depositId: string; matchId: string; planHash: string; atoms: string; vaultTokenAccount: string; vaultOwner: string }>;
}
export type BasketWithdrawalConfirmation =
  | { status: "pending" }
  | { status: "failed"; terminal: true; operationId: string }
  | { status: "confirmed"; source: "solana-basket-escrow"; finalized: true; operationId: string; operationHash: string; signature: string; slot: number };
export interface BasketAdapters {
  enabled: boolean; network: SolanaNetwork | null; escrowProgram: string | null; onchainIdempotency: boolean;
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  rpc: WagerRpc;
  verifySettlement(request: { plan: BasketPlan; planHash: string; eventHash: string }): Promise<BasketSettlementProof>;
  submitWithdrawal(operation: BasketWithdrawalOperation): Promise<{ signature: string }>;
  confirmWithdrawal(operation: BasketWithdrawalOperation): Promise<BasketWithdrawalConfirmation>;
  readPrice?(asset: { network: SolanaNetwork; mint: string; decimals: number }, now: number): Promise<WagerPrice>;
  feeCustody?(mint: string): { account: string; owner: string };
}
function ready(adapter: BasketAdapters) {
  if (!adapter.enabled || !adapter.onchainIdempotency || adapter.network !== "mainnet-beta" || !adapter.escrowProgram || !isSolanaAddress(adapter.escrowProgram)) throw new Error("Reviewed multi-asset escrow integration is disabled");
}

async function derivePlan(sql: Pick<Sql, "query">, matchId: string): Promise<BasketPlan> {
  const [match] = await sql.query<{ room_id: string; state: unknown; action_revision: number; entry_usd_micros: string }>(`SELECT m.room_id,m.state,m.action_revision,c.entry_usd_micros::text
    FROM matches m JOIN match_currency_terms c ON c.match_id=m.id WHERE m.id=$1 FOR UPDATE OF m`, [matchId]);
  if (!match) throw new Error("Funded match currency terms required");
  const state = decode<GameState>(match.state);
  const [journal] = await sql.query<{ payload: unknown }>("SELECT payload FROM match_money_journal WHERE match_id=$1 AND action_revision=$2", [matchId, match.action_revision]);
  const balances = journal && decode<{ balances: Record<string, string> }>(journal.payload).balances;
  const frame = gameplayBalances(state);
  if (!balances || !sameBalances(frame, Object.fromEntries(Object.keys(frame).map(key => [key, balances[key]!])))) throw new Error("Final game money journal does not reconcile");
  const rows = await sql.query<any>(`SELECT d.*,d.id::text AS deposit_id,d.token_atoms::text AS atoms,d.usd_micros::text AS usd,t.escrow_program,t.clearing_fee_bps
    FROM wager_deposits d JOIN room_wager_terms t ON t.room_id=d.room_id WHERE d.room_id=$1 ORDER BY d.id`, [match.room_id]);
  const clearingFeeBps = rows.length ? Number(rows[0].clearing_fee_bps ?? 0) : 0;
  if (rows.some(row => Number(row.clearing_fee_bps ?? 0) !== clearingFeeBps)) throw new Error("Inconsistent room clearing fee rate");
  const lots: BasketLot[] = rows.map(row => {
    const receipt = decode<any>(row.receipt);
    if (row.usd !== match.entry_usd_micros) throw new Error("Accepted game value mismatch");
    return { id: row.deposit_id, userId: row.user_id, network: row.network, mint: row.mint, symbol: row.symbol, decimals: row.decimals,
      tokenAtoms: row.atoms, usdMicros: row.usd, price: decode(row.price), conversionRate: decode(row.conversion_rate), signature: row.signature,
      acceptedAt: Number(row.accepted_at), startingUnits: 1500, escrowProgram: row.escrow_program, vaultTokenAccount: receipt.vaultTokenAccount, vaultOwner: receipt.vaultOwner };
  });
  const basePlan = planBasketSettlement({ matchId, roomId: match.room_id, revision: Number(match.action_revision), stateHash: basketHash(state), state, lots, clearingFeeBps });
  const [hasPnl] = await sql.query<{ exists: boolean }>("SELECT to_regclass('match_bank_settlement_pnl') IS NOT NULL AS exists");
  if (!hasPnl?.exists) return basePlan;
  const [pnl] = await sql.query<{ capped_topup_atoms: string }>(
    "SELECT capped_topup_atoms::text FROM match_bank_settlement_pnl WHERE match_id=$1",
    [matchId],
  );
  const topup = pnl ? BigInt(pnl.capped_topup_atoms) : 0n;
  if (topup <= 0n) return basePlan;
  const totalEligible = BigInt(basePlan.totalEligibleUnits);
  const payouts = basePlan.holdings
    .filter(h => BigInt(h.eligibleUnits) > 0n)
    .sort((a, b) => a.userId.localeCompare(b.userId))
    .map(h => ({
      userId: h.userId,
      atoms: (topup * BigInt(h.eligibleUnits) / totalEligible).toString(),
    }));
  const [hasVault] = await sql.query<{ exists: boolean }>("SELECT to_regclass('central_bank_vault') IS NOT NULL AS exists");
  const vaultRow = hasVault?.exists
    ? (await sql.query<{ mint: string }>("SELECT mint FROM central_bank_vault WHERE id=1"))[0]
    : undefined;
  return planBasketSettlement({
    matchId,
    roomId: match.room_id,
    revision: Number(match.action_revision),
    stateHash: basketHash(state),
    state,
    lots,
    clearingFeeBps,
    centralBankTopup: {
      mint: vaultRow?.mint ?? lots[0]?.mint ?? null,
      cappedTopupAtoms: topup.toString(),
      payouts,
    },
  });
}

/** Existing match completion transaction: plan only, never credits money. */
export async function queueBasketSettlement(sql: Pick<Sql, "query">, matchId: string, now: number): Promise<void> {
  time(now);
  const plan = await derivePlan(sql, matchId), hash = basketHash(plan);
  await sql.query("INSERT INTO basket_settlement_plans(match_id,room_id,plan_hash,state_hash,action_revision,payload,created_at) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7) ON CONFLICT DO NOTHING", [matchId, plan.roomId, hash, plan.stateHash, plan.revision, JSON.stringify(plan), now]);
  const [previous] = await sql.query<{ plan_hash: string }>("SELECT plan_hash FROM basket_settlement_plans WHERE match_id=$1", [matchId]);
  if (previous?.plan_hash !== hash) throw new Error("Immutable basket settlement plan conflict");
}

export async function verifyAndCreditBasket(sql: Sql, adapter: BasketAdapters, matchId: string, now: number): Promise<boolean> {
  ready(adapter); time(now);
  const [stored] = await sql.query<{ plan_hash: string; payload: unknown }>("SELECT plan_hash,payload FROM basket_settlement_plans WHERE match_id=$1", [matchId]);
  if (!stored) throw new Error("Basket settlement plan missing");
  const plan = decode<BasketPlan>(stored.payload);
  if (basketHash(plan) !== stored.plan_hash) throw new Error("Corrupt basket settlement plan");
  if ((await sql.query("SELECT 1 FROM basket_settlement_receipts WHERE match_id=$1", [matchId])).length) return false;
  const [event] = await sql.query<{ event_hash: string; post_state_hash: string }>("SELECT event_hash,post_state_hash FROM match_events WHERE match_id=$1 AND action_revision=$2", [matchId, plan.revision]);
  if (!event || event.post_state_hash !== plan.stateHash) throw new Error("Final authoritative action event missing or mismatched");
  const proof = await adapter.verifySettlement({ plan, planHash: stored.plan_hash, eventHash: event.event_hash });
  if (proof.source !== "solana-basket-escrow" || proof.finalized !== true || proof.disposition !== "retained-in-escrow" || proof.exclusiveAllocations !== true
    || proof.matchId !== matchId || proof.roomId !== plan.roomId || proof.planHash !== stored.plan_hash || proof.stateHash !== plan.stateHash || proof.revision !== plan.revision || proof.eventHash !== event.event_hash
    || proof.network !== adapter.network || proof.escrowProgram !== adapter.escrowProgram || !isWagerSignature(proof.signature) || !Number.isSafeInteger(proof.slot) || proof.slot < 1
    || !Array.isArray(proof.lots) || proof.lots.length !== plan.pools.length || new Set(proof.lots.map(l => l.depositId)).size !== proof.lots.length
    || plan.pools.some(p => p.lot.network !== proof.network || p.lot.escrowProgram !== proof.escrowProgram || !proof.lots.some(l => l.depositId === p.lot.id && l.retainedAtoms === p.lot.tokenAtoms))) throw new Error("Finalized exclusive basket allocation proof mismatch");
  await verifyBasketCustody(adapter.rpc, { network: proof.network, signature: proof.signature, slot: proof.slot, program: proof.escrowProgram,
    vaults: plan.pools.map(p => ({ mint: p.lot.mint, decimals: p.lot.decimals, account: p.lot.vaultTokenAccount, owner: p.lot.vaultOwner, atoms: p.lot.tokenAtoms })) });
  return adapter.transaction(async tx => {
    // Match -> room is the same lock order as authoritative game completion.
    if (basketHash(await derivePlan(tx, matchId)) !== stored.plan_hash) throw new Error("Authoritative basket outcome changed");
    const [room] = await tx.query<{ status: string }>("SELECT status FROM rooms WHERE id=$1 FOR UPDATE", [plan.roomId]);
    if (!room || room.status === "cancelled") throw new Error("Cancelled room cannot settle");
    if ((await tx.query("SELECT 1 FROM basket_settlement_receipts WHERE match_id=$1", [matchId])).length) return false;
    const [intent] = await tx.query<{ status: string }>("SELECT status FROM wager_settlement_intents WHERE match_id=$1 FOR UPDATE", [matchId]);
    if (room.status !== "settled" || intent?.status !== "awaiting-verifier") throw new Error("Completed room with an authorized pending settlement intent required");
    if ((await tx.query("SELECT 1 FROM wager_refund_intents WHERE room_id=$1 LIMIT 1", [plan.roomId])).length) throw new Error("Refunded or refund-reserved deposits cannot fund settlement");
    await tx.query("INSERT INTO basket_settlement_receipts VALUES ($1,$2,$3,$4,$5::jsonb,$6)", [matchId, proof.network, proof.signature, proof.slot, JSON.stringify(proof), now]);
    for (const pool of plan.pools) {
      await tx.query("INSERT INTO basket_pool_lots VALUES ($1,$2,$3,$4,$5,$6)", [pool.lot.id, matchId, pool.lot.tokenAtoms, pool.allocatedAtoms, pool.feeAtoms, pool.remainingAtoms]);
      for (const allocation of pool.allocations.filter(a => BigInt(a.atoms) > 0n)) await tx.query("INSERT INTO basket_entitlements VALUES ($1,$2,$3,$4::jsonb)", [pool.lot.id, allocation.userId, allocation.atoms, JSON.stringify(allocation.referenceUsd)]);
    }
    await tx.query("UPDATE wager_settlement_intents SET status='verified' WHERE match_id=$1", [matchId]);
    return true;
  });
}

export async function reserveBasketWithdrawal(sql: Sql, userId: string, input: { requestId: string; network: SolanaNetwork; mint: string; amount: string; destination: string; fundingSource?: string }, now: number): Promise<{ id: string; status: string }> {
  time(now);
  assertClearedEconomyFundsSource(input.fundingSource, ["basket_entitlements"]);
  if (userId === "dev-user" || !isSolanaAddress(input.destination) || !isSolanaAddress(input.mint) || input.network !== "mainnet-beta" || positive(input.amount) > 18_446_744_073_709_551_615n) throw new Error("Invalid authenticated asset withdrawal");
  await sql.query("SELECT pg_advisory_xact_lock(hashtext($1)::bigint)", [`basket:${userId}`]);
  const [previous] = await sql.query<any>("SELECT id::text,status,network,mint,amount::text,destination FROM basket_withdrawals WHERE user_id=$1 AND request_id=$2", [userId, input.requestId]);
  if (previous) {
    if (previous.network !== input.network || previous.mint !== input.mint || previous.amount !== input.amount || previous.destination !== input.destination) throw new Error("Basket withdrawal request conflict");
    return { id: previous.id, status: previous.status };
  }
  const [wallet] = await sql.query("SELECT 1 FROM verified_wallets WHERE user_id=$1 AND pubkey=$2 FOR SHARE", [userId, input.destination]);
  if (!wallet) throw new Error("Verified linked withdrawal wallet required");
  const [supported] = await sql.query<{ decimals: number; token_program: string }>("SELECT decimals,token_program FROM wager_supported_tokens WHERE network=$1 AND mint=$2 AND approved=true FOR SHARE", [input.network, input.mint]);
  if (!supported || !isSupportedTokenProgram(supported.token_program)) throw new Error("Unsupported withdrawal asset");
  const lots = await sql.query<{ deposit_id: string; available: string; decimals: number; escrow_program: string }>(`SELECT e.deposit_id::text,d.decimals,t.escrow_program,
    (e.atoms-coalesce((SELECT sum(i.atoms) FROM basket_withdrawal_items i JOIN basket_withdrawals w ON w.id=i.withdrawal_id
     WHERE i.deposit_id=e.deposit_id AND i.user_id=e.user_id AND w.status<>'failed'),0))::text AS available
    FROM basket_entitlements e JOIN wager_deposits d ON d.id=e.deposit_id JOIN room_wager_terms t ON t.room_id=d.room_id WHERE e.user_id=$1 AND d.network=$2 AND d.mint=$3 ORDER BY e.deposit_id FOR UPDATE OF e`, [userId, input.network, input.mint]);
  if (new Set(lots.filter(l => integer(l.available) > 0n).map(l => l.escrow_program)).size > 1) throw new Error("Different escrow deployments require separately reviewed withdrawal routing");
  if (lots.some(l => l.decimals !== supported.decimals) || lots.reduce((sum, l) => sum + integer(l.available), 0n) < positive(input.amount)) throw new Error("Insufficient eligible asset balance");
  // Entry is free; a win is credited to the in-game wallet in full. The payout
  // fee is charged only when value leaves for a real-money destination, and it
  // is fixed on the immutable request so a later rate change cannot alter it.
  const fee = positive(input.amount) * BigInt(PAYOUT_FEE.withdrawalBps) / 10_000n;
  if (fee >= positive(input.amount)) throw new Error("Withdrawal is too small to cover the payout fee");
  const id = randomUUID();
  await sql.query("INSERT INTO basket_withdrawals(id,user_id,request_id,network,mint,decimals,amount,destination,status,created_at,updated_at,fee_bps,fee_atoms) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'queued',$9,$9,$10,$11)", [id, userId, input.requestId, input.network, input.mint, supported.decimals, input.amount, input.destination, now, PAYOUT_FEE.withdrawalBps, fee.toString()]);
  let remaining = positive(input.amount);
  for (const lot of lots) {
    const atoms = remaining < integer(lot.available) ? remaining : integer(lot.available);
    if (atoms > 0n) await sql.query("INSERT INTO basket_withdrawal_items VALUES ($1,$2,$3,$4)", [id, lot.deposit_id, userId, atoms.toString()]);
    remaining -= atoms; if (!remaining) break;
  }
  return { id, status: "queued" };
}

export const withdrawalOperationHash = (op: BasketWithdrawalOperation) => basketHash({ ...op, signature: null });
async function withdrawalOperation(sql: Sql, id: string): Promise<BasketWithdrawalOperation> {
  const [row] = await sql.query<any>("SELECT * FROM basket_withdrawals WHERE id=$1", [id]);
  const items = await sql.query<any>(`SELECT i.deposit_id::text AS "depositId",i.atoms::text,l.match_id AS "matchId",p.plan_hash AS "planHash",
    t.escrow_program,d.receipt->>'vaultTokenAccount' AS "vaultTokenAccount",d.receipt->>'vaultOwner' AS "vaultOwner"
    FROM basket_withdrawal_items i JOIN basket_pool_lots l ON l.deposit_id=i.deposit_id JOIN basket_settlement_plans p ON p.match_id=l.match_id
    JOIN wager_deposits d ON d.id=i.deposit_id JOIN room_wager_terms t ON t.room_id=d.room_id WHERE i.withdrawal_id=$1 ORDER BY i.deposit_id`, [id]);
  if (!row || !items.length || items.some(i => i.escrow_program !== items[0].escrow_program) || items.reduce((sum, i) => sum + integer(i.atoms), 0n) !== positive(row.amount)) throw new Error("Invalid withdrawal allocation");
  const fee = integer(row.fee_atoms);
  if (fee < 0n || fee >= positive(row.amount)) throw new Error("Invalid payout fee");
  return { operationId: id, userId: row.user_id, network: row.network, mint: row.mint, decimals: row.decimals, amount: row.amount, destination: row.destination,
    feeAtoms: row.fee_atoms, signature: row.signature, escrowProgram: items[0].escrow_program, items: items.map(({ escrow_program: _, ...item }) => item) };
}

export async function runBasketAutomation(sql: Sql, adapter: BasketAdapters, now: number): Promise<{ confirmed: number; pending: number }> {
  ready(adapter); time(now);
  const result = { confirmed: 0, pending: 0 };
  // Planning is asynchronous so an unallocatable financial outcome cannot undo
  // an otherwise valid Monopoly game ending.
  const intents = await sql.query<{ match_id: string }>("SELECT i.match_id FROM wager_settlement_intents i LEFT JOIN basket_settlement_plans p ON p.match_id=i.match_id WHERE i.status='awaiting-verifier' AND p.match_id IS NULL ORDER BY i.created_at,i.match_id LIMIT 100");
  for (const intent of intents) {
    try { await adapter.transaction(tx => queueBasketSettlement(tx, intent.match_id, now)); }
    catch { result.pending++; /* Remains reserved and retryable; never mint a fallback payout. */ }
  }
  const [hasOutboxReg] = await sql.query<{ exists: boolean }>(
    "SELECT to_regclass('direct_payout_outbox') IS NOT NULL AS exists",
  );
  const plans = await sql.query<{ match_id: string }>(
    hasOutboxReg?.exists
      ? `SELECT p.match_id
           FROM basket_settlement_plans p
           LEFT JOIN basket_settlement_receipts r ON r.match_id = p.match_id
           LEFT JOIN direct_payout_outbox o ON o.match_id = p.match_id
          WHERE r.match_id IS NULL
            AND o.match_id IS NULL
          ORDER BY p.created_at, p.match_id
          LIMIT 100`
      : `SELECT p.match_id
           FROM basket_settlement_plans p
           LEFT JOIN basket_settlement_receipts r ON r.match_id = p.match_id
          WHERE r.match_id IS NULL
          ORDER BY p.created_at, p.match_id
          LIMIT 100`,
  );
  for (const plan of plans) {
    try { if (await verifyAndCreditBasket(sql, adapter, plan.match_id, now)) result.confirmed++; }
    catch { result.pending++; }
  }
  const withdrawals = await sql.query<{ id: string }>("SELECT id::text FROM basket_withdrawals WHERE status IN ('queued','dispatching','submitted') ORDER BY created_at,id LIMIT 100");
  for (const row of withdrawals) {
    const prepared = await adapter.transaction(async tx => {
      const [record] = await tx.query<{ status: string }>("SELECT status FROM basket_withdrawals WHERE id=$1 FOR UPDATE", [row.id]);
      if (!record || !["queued", "dispatching", "submitted"].includes(record.status)) return null;
      const operation = await withdrawalOperation(tx, row.id);
      if (operation.network !== adapter.network || operation.escrowProgram !== adapter.escrowProgram) throw new Error("Withdrawal adapter asset mismatch");
      const dispatch = record.status === "queued";
      if (dispatch) await tx.query("UPDATE basket_withdrawals SET status='dispatching',updated_at=$2 WHERE id=$1", [row.id, now]);
      return { dispatch, operation };
    });
    if (!prepared) continue;
    const op = prepared.operation;
    try {
      if (prepared.dispatch) {
        const sent = await adapter.submitWithdrawal(op);
        if (!isWagerSignature(sent.signature)) throw new Error("Invalid withdrawal signature");
        op.signature = sent.signature;
        await adapter.transaction(tx => tx.query("UPDATE basket_withdrawals SET status='submitted',signature=$2,updated_at=$3 WHERE id=$1 AND status='dispatching'", [row.id, sent.signature, now]));
      }
      const confirmation = await adapter.confirmWithdrawal(op);
      if (confirmation.status === "pending") { result.pending++; continue; }
      if (confirmation.operationId !== op.operationId) throw new Error("Withdrawal operation ID mismatch");
      if (confirmation.status === "confirmed") {
        if (confirmation.source !== "solana-basket-escrow" || confirmation.finalized !== true || confirmation.operationHash !== withdrawalOperationHash(op) || (op.signature !== null && op.signature !== confirmation.signature)) throw new Error("Withdrawal authorization mismatch");
        await verifyBasketWithdrawalMovement(adapter.rpc, { network: op.network, signature: confirmation.signature, slot: confirmation.slot, program: op.escrowProgram,
          mint: op.mint, decimals: op.decimals, amount: op.amount, feeAtoms: op.feeAtoms, destination: op.destination,
          feeCustodyOverride: adapter.feeCustody?.(op.mint),
          vaults: op.items.map(i => ({ account: i.vaultTokenAccount, owner: i.vaultOwner, atoms: i.atoms })) });
      } else if (confirmation.terminal !== true) throw new Error("Withdrawal failure is not terminal");
      const changed = await adapter.transaction(async tx => {
        const [current] = await tx.query<{ status: string }>("SELECT status FROM basket_withdrawals WHERE id=$1 FOR UPDATE", [row.id]);
        if (!current || !["dispatching", "submitted"].includes(current.status)) return false;
        await tx.query("UPDATE basket_withdrawals SET status=$2,signature=coalesce($3,signature),confirmation=$4::jsonb,updated_at=$5 WHERE id=$1", [row.id, confirmation.status, confirmation.status === "confirmed" ? confirmation.signature : null, JSON.stringify(confirmation), now]);
        return true;
      });
      if (changed && confirmation.status === "confirmed") result.confirmed++;
    } catch { result.pending++; } // Ambiguous broadcasts stay reserved; never resubmit.
  }
  return result;
}
