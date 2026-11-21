import { randomUUID } from "node:crypto";
import type { Sql } from "../db.ts";
import { allocateRevenue, allocateBankRewards, settleWinnerTakeAll } from "./ledger.ts";
import { ECONOMY_POLICY, cardEarningBps } from "./policy.ts";
import { repayGameOverdrafts } from "./overdraft.server.ts";
import { processOverdraftFunding, type OverdraftFundingAdapter } from "./overdraft-funding.server.ts";
import type { CardRegistry } from "./cards.ts";
import { isSolanaAddress } from "../solana/network.ts";
import { processFeaturePurchases, type FeaturePurchaseOperation } from "./feature-purchases.server.ts";
import { processWagerRefunds, type WagerAdapters } from "./wagers.server.ts";
import { runBasketAutomation, type BasketAdapters } from "./basket-settlement.server.ts";
import { PAYOUT_FEE } from "./basket-settlement.ts";

export interface EconomyAsset {
  network: "devnet" | "mainnet-beta";
  mint: string;
  escrowProgram: string;
}

/** Server-only capability. The verifier must independently validate finalized chain
 * escrow custody, mint, entry funding, authenticated entrant IDs and accepted match
 * outcome. A browser result, practice GC or merely signed transaction is NOT proof.
 * No RPC implementation, token address, escrow program or transfer is supplied here.
 */
export interface VerifiedMatchSettlement {
  asset: EconomyAsset;
  source: "solana-escrow";
  finalized: true;
  /** Available balances must still be backed in escrow, not already paid out. */
  payoutDisposition: "retained-in-escrow";
  matchId: string;
  receiptSignature: string;
  winnerId: string;
  entries: Array<{ playerId: string; amount: string }>;
  feeBps: number;
}
export interface WithdrawalOperation {
  operationId: string;
  userId: string;
  amount: string;
  /** Portion of `amount` retained as the payout fee; the wallet receives amount - feeAtoms. */
  feeAtoms: string;
  destination: string;
  signature: string | null;
}
export interface AutomationAdapters {
  enabled: boolean;
  asset: EconomyAsset | null;
  wagering?: WagerAdapters;
  baskets?: BasketAdapters;
  overdrafts?: OverdraftFundingAdapter;
  verifySettlement(proof: unknown): Promise<VerifiedMatchSettlement>;
  /** Must enforce operationId uniqueness ON CHAIN, not only in process memory. */
  submitWithdrawal(request: WithdrawalOperation): Promise<{ signature: string }>;
  /** With a null signature reconcile by operationId. 'failed' means definitively
   * terminal and incapable of later execution; not merely absent from one RPC. */
  confirmWithdrawal(request: WithdrawalOperation): Promise<"confirmed" | "failed" | "pending">;
  onchainIdempotency?: boolean;
  /** Required by the worker: commits before/after RPC, never holds a tx over RPC. */
  transaction?: <T>(work: (sql: Sql) => Promise<T>) => Promise<T>;
  /** Trusted chain indexer, never a browser-submitted winner or practice result. */
  discoverSettlements?: () => Promise<unknown[]>;
  submitFeaturePurchase?: (request: FeaturePurchaseOperation) => Promise<{ signature: string }>;
  confirmFeaturePurchase?: (request: FeaturePurchaseOperation) => Promise<"confirmed" | "failed" | "pending">;
}
const EPOCH = ECONOMY_POLICY.rewardEpochMs;
function text(value: string): void {
  if (typeof value !== "string" || !value.trim() || value.length > 512)
    throw new Error("Invalid identifier");
}
function time(now: number): void {
  if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid time");
}
function units(value: string): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,77})$/.test(value))
    throw new Error("Invalid token amount");
  return BigInt(value);
}

function validateAsset(asset: EconomyAsset | null): asserts asset is EconomyAsset {
  if (!asset || !["devnet", "mainnet-beta"].includes(asset.network) || !isSolanaAddress(asset.mint) || !isSolanaAddress(asset.escrowProgram)) throw new Error("Configured Solana asset required");
}
function sameAsset(a: EconomyAsset, b: EconomyAsset): boolean {
  return a.network === b.network && a.mint === b.mint && a.escrowProgram === b.escrowProgram;
}
/** Provisioning only, never exposed as a browser setting. Refuses asset changes. */
export async function configureEconomyAsset(sql: Sql, asset: EconomyAsset): Promise<void> {
  validateAsset(asset);
  await sql`insert into economy_asset_config(id,network,mint,escrow_program) values (1,${asset.network},${asset.mint},${asset.escrowProgram}) on conflict do nothing`;
  await requireAsset(sql, asset);
}
async function requireAsset(sql: Sql, asset: EconomyAsset | null): Promise<void> {
  validateAsset(asset);
  const rows = await sql<{ network: EconomyAsset["network"]; mint: string; escrow_program: string }>`select network,mint,escrow_program from economy_asset_config where id=1`;
  const row = rows[0];
  if (!row || !sameAsset(asset, { network: row.network, mint: row.mint, escrowProgram: row.escrow_program })) throw new Error("Economy mint, network or escrow mismatch");
}
async function account(sql: Sql, userId: string) {
  text(userId);
  await sql`insert into economy_accounts(user_id) values (${userId}) on conflict do nothing`;
  return (
    await sql<{
      available: string;
      eligible: string;
    }>`select available::text, eligible_winnings::text as eligible from economy_accounts where user_id=${userId} for update`
  )[0]!;
}

export async function readEconomyAccount(
  sql: Sql,
  userId: string,
): Promise<{
  available: string;
  eligibleWinnings: string;
  reserved: string;
  withdrawals: Array<{
    id: string;
    amount: string;
    feeAtoms: string;
    netAtoms: string;
    status: string;
    signature: string | null;
    destination: string;
  }>;
}> {
  text(userId);
  const rows = await sql<{
    available: string;
    eligibleWinnings: string;
    reserved: string;
  }>`select available::text, eligible_winnings::text as "eligibleWinnings", reserved::text from economy_accounts where user_id=${userId}`;
  const withdrawals = await sql<{
    id: string;
    amount: string;
    feeAtoms: string;
    netAtoms: string;
    status: string;
    signature: string | null;
    destination: string;
   }>`select id,amount::text,fee_atoms::text as "feeAtoms",(amount-fee_atoms)::text as "netAtoms",status,signature,destination from economy_withdrawals where user_id=${userId} order by created_at desc,id limit 50`;
  return { ...(rows[0] ?? { available: "0", eligibleWinnings: "0", reserved: "0" }), withdrawals };
}

/** Authenticated server wrapper MUST enforce the disabled-by-default launch flag.
 * All mutation helpers require the caller's DB transaction; no public client SQL.
 * This helper only reserves existing verified funds; it cannot execute a transfer.
 */
export async function requestWithdrawal(
  sql: Sql,
  userId: string,
  input: { requestId: string; amount: string; destination: string },
  now: number,
): Promise<{ id: string; status: string }> {
  time(now);
  text(input.requestId);
  text(input.destination);
  const amount = units(input.amount);
  if (!amount) throw new Error("Positive amount required");
  const balance = await account(sql, userId);
  const previous = await sql<{
    id: string;
    status: string;
    amount: string;
    destination: string;
  }>`select id,status,amount::text,destination from economy_withdrawals where user_id=${userId} and request_id=${input.requestId}`;
  if (previous[0]) {
    if (previous[0].amount !== input.amount || previous[0].destination !== input.destination)
      throw new Error("Withdrawal request conflict");
    return { id: previous[0].id, status: previous[0].status };
  }
  const wallets =
    await sql`select pubkey from verified_wallets where user_id=${userId} and pubkey=${input.destination} for update`;
  if (!wallets.length) throw new Error("Verified linked wallet required");
  if (units(balance.available) < amount) throw new Error("Insufficient available balance");
  // Same versioned payout policy as the mixed-token wallet: entry and the
  // in-game credit are free; 0.3% is taken only when value leaves to a wallet.
  const fee = amount * BigInt(PAYOUT_FEE.withdrawalBps) / 10_000n;
  if (fee >= amount) throw new Error("Withdrawal is too small to cover the payout fee");
  // Conservatively consume eligibility first, never restore on failed withdrawal.
  await sql`update economy_accounts set available=available-${input.amount}::numeric, reserved=reserved+${input.amount}::numeric, eligible_winnings=greatest(0,eligible_winnings-${input.amount}::numeric) where user_id=${userId}`;
  const id = randomUUID();
  await sql`insert into economy_withdrawals(id,user_id,request_id,amount,destination,status,created_at,updated_at,fee_bps,fee_atoms) values (${id},${userId},${input.requestId},${input.amount}::numeric,${input.destination},'queued',${now},${now},${PAYOUT_FEE.withdrawalBps},${fee.toString()}::numeric)`;
  return { id, status: "queued" };
}

export async function ingestVerifiedSettlement(
  sql: Sql,
  adapter: Pick<AutomationAdapters, "enabled" | "asset" | "verifySettlement">,
  proof: unknown,
  now: number,
): Promise<{ matchId: string; credited: boolean }> {
  time(now);
  if (!adapter.enabled) throw new Error("Token automation disabled");
  await requireAsset(sql, adapter.asset);
  const result = await adapter.verifySettlement(proof);
  if (result.source !== "solana-escrow" || result.finalized !== true || result.payoutDisposition !== "retained-in-escrow")
    throw new Error("Finalized escrow settlement required");
  validateAsset(result.asset);
  if (!sameAsset(result.asset, adapter.asset!)) throw new Error("Settlement asset mismatch");
  text(result.matchId);
  text(result.receiptSignature);
  text(result.winnerId);
  const mixed = await sql.query("SELECT 1 FROM room_wager_terms w LEFT JOIN matches m ON m.room_id=w.room_id WHERE w.room_id=$1 OR m.id=$1 LIMIT 1", [result.matchId]);
  if (mixed.length) throw new Error("Multi-token game settlement cannot be credited to a single-mint account ledger");
  const settlement = settleWinnerTakeAll(
    result.entries.map((e) => ({ playerId: e.playerId, amount: units(e.amount) })),
    result.winnerId,
    result.feeBps,
  );
  units(settlement.gross.toString());
  // Canonicalize entrant order so an identical proof has an identical payload.
  const payload = JSON.stringify({
    asset: result.asset, source: result.source, finalized: result.finalized, payoutDisposition: result.payoutDisposition,
    matchId: result.matchId, receiptSignature: result.receiptSignature,
    winnerId: result.winnerId, feeBps: result.feeBps,
    entries: [...result.entries].sort((a, b) => a.playerId.localeCompare(b.playerId)),
  });
  await sql`select pg_advisory_xact_lock(8008)`;
  const previous = await sql<{
    same: boolean;
  }>`select (match_id=${result.matchId} and receipt_signature=${result.receiptSignature} and payload=${payload}::jsonb) as same from economy_settlements where match_id=${result.matchId} or receipt_signature=${result.receiptSignature}`;
  if (previous.length) {
    if (previous.length !== 1 || !previous[0]!.same) throw new Error("Settlement receipt conflict");
    return { matchId: result.matchId, credited: false };
  }
  const closed =
    await sql`select 1 from economy_epochs where start_at=${Math.floor(now / EPOCH) * EPOCH}`;
  if (closed.length) throw new Error("Accounting epoch already closed");
  const inserted =
    await sql`insert into economy_settlements(match_id,receipt_signature,source,winner_id,payload,gross,fee,payout,received_at,epoch_start) values (${result.matchId},${result.receiptSignature},'solana-escrow',${result.winnerId},${payload}::jsonb,${settlement.gross.toString()}::numeric,${settlement.fee.toString()}::numeric,${settlement.payout.toString()}::numeric,${now},${Math.floor(now / EPOCH) * EPOCH}) on conflict do nothing returning match_id`;
  if (!inserted.length) {
    const same =
      await sql`select match_id from economy_settlements where match_id=${result.matchId} and receipt_signature=${result.receiptSignature} and payload=${payload}::jsonb`;
    if (!same.length) throw new Error("Settlement receipt conflict");
    return { matchId: result.matchId, credited: false };
  }
  await repayGameOverdrafts(sql, result.matchId, result.entries.map((entry) => entry.playerId), now);
  await account(sql, result.winnerId);
  // Every atom the winner receives here — their own returned stake included —
  // has just passed through a settled game, so the full payout becomes seasoned.
  // Fresh deposits, cancelled-room refunds and practice credits never do.
  await sql`update economy_accounts set available=available+${settlement.payout.toString()}::numeric, eligible_winnings=eligible_winnings+${settlement.payout.toString()}::numeric where user_id=${result.winnerId}`;
  return { matchId: result.matchId, credited: true };
}

/** Trusted independently authorized expense accrual, not an expense payment.
 * Funding is deducted before Bank rewards. No external expense transfer is made. */
export async function approveEconomyBankExpense(
  sql: Sql,
  input: { id: string; amount: string },
  now: number,
): Promise<void> {
  time(now);
  text(input.id);
  if (!units(input.amount)) throw new Error("Positive expense required");
  await sql`select pg_advisory_xact_lock(8008)`;
  const closed = await sql`select 1 from economy_epochs where end_at > ${now} limit 1`;
  if (closed.length) throw new Error("Cannot add expenses to a closed accounting period");
  const inserted =
    await sql`insert into economy_bank_expenses(id,amount,approved_at) values (${input.id},${input.amount}::numeric,${now}) on conflict do nothing returning id`;
  if (!inserted.length) {
    const same =
      await sql`select id from economy_bank_expenses where id=${input.id} and amount=${input.amount}::numeric`;
    if (!same.length) throw new Error("Expense conflict");
  }
}

/** Trusted provisioning only: registry must be independently verified, not the
 * browser preview registry. Explicit shares never infer Community tier weights.
 * Configure BEFORE epoch start; no first-staker claim on historical reserves. */
export async function snapshotRewardEntitlements(
  sql: Sql,
  registry: CardRegistry,
  input: {
    epochStart: number;
    configurationVersion: string;
    stakes: Array<{ cardId: string; shareBps?: number }>;
  },
  now: number,
): Promise<void> {
  time(now);
  time(input.epochStart);
  text(input.configurationVersion);
  if (input.epochStart % EPOCH || input.epochStart <= now)
    throw new Error("Future epoch boundary required");
  const seen = new Set<string>();
  for (const stake of input.stakes) {
    const card = registry.cards.find((c) => c.id === stake.cardId);
    if (!card || card.retired || !card.positionId || seen.has(card.id))
      throw new Error("Verified registered staked card required");
    text(card.owner);
    const supply = card.kind === "community" ? ECONOMY_POLICY.communityLifetimeSupply
      : card.kind === "mayor" ? ECONOMY_POLICY.mayorSupply
      : ECONOMY_POLICY.bank[card.kind]?.supply;
    if (!supply || !Number.isSafeInteger(card.serial) || card.serial < 1 || card.serial > supply || card.id !== `${card.kind}:${card.serial}`) throw new Error("Invalid canonical card identity");
    seen.add(card.id);
    if (stake.shareBps !== undefined && stake.shareBps !== 0)
      throw new Error("All pools use equal actively staked card shares");
  }
  // Immutable epoch snapshot, including an empty snapshot via advisory serialization.
  await sql`select pg_advisory_xact_lock(8008)`;
  const existing =
    await sql`select 1 from economy_reward_snapshots where epoch_start=${input.epochStart}`;
  if (existing.length) throw new Error("Epoch already snapshotted");
  await sql`insert into economy_reward_snapshots(epoch_start,configuration_version,snapshotted_at,reward_basis) values (${input.epochStart},${input.configurationVersion},${now},'active-equal-v1')`;
  for (const stake of input.stakes) {
    const card = registry.cards.find((c) => c.id === stake.cardId)!;
    await sql`insert into economy_reward_entitlements(epoch_start,card_id,user_id,category,share_bps,configuration_version,snapshotted_at) values (${input.epochStart},${card.id},${card.owner},${card.kind},${stake.shareBps ?? 0},${input.configurationVersion},${now})`;
  }
}

async function accrueAndCollect(sql: Sql, now: number): Promise<number> {
  await sql`select pg_advisory_xact_lock(8008)`;
  // Only epochs with actual verified fees need a durable batch record.
  const epochs = await sql<{
    start: string;
  }>`select s.epoch_start::text as start from economy_settlements s where s.epoch_start+${EPOCH}<=${now} and not exists(select 1 from economy_epochs e where e.start_at=s.epoch_start) group by s.epoch_start order by s.epoch_start`;
  for (const row of epochs) {
    const start = Number(row.start),
      end = start + EPOCH;
    const revenue = (
      await sql<{
        amount: string;
      }>`select coalesce(sum(fee),0)::text as amount from economy_settlements where epoch_start=${start}`
    )[0]!.amount;
    const allocation = { ...allocateRevenue(units(revenue)) };
    let remaining = allocation.bank;
    let deducted = 0n;
    const expenses = await sql<{
      id: string;
      due: string;
    }>`select id,(amount-funded)::text as due from economy_bank_expenses where approved_at<${end} and funded<amount order by approved_at,id for update`;
    for (const expense of expenses) {
      const due = units(expense.due),
        funded = due < remaining ? due : remaining;
      await sql`update economy_bank_expenses set funded=funded+${funded.toString()}::numeric where id=${expense.id}`;
      remaining -= funded;
      deducted += funded;
    }
    allocation.bank = remaining;
    const json = JSON.stringify(
      Object.fromEntries(Object.entries(allocation).map(([k, v]) => [k, v.toString()])),
    );
    await sql`insert into economy_epochs(start_at,end_at,revenue,bank_expenses,allocation) values (${start},${end},${revenue}::numeric,${deducted.toString()}::numeric,${json}::jsonb)`;
    for (const [pool, amount] of Object.entries({ ...allocation, "bank-expenses": deducted }))
      await sql`update economy_pools set amount=amount+${amount.toString()}::numeric where pool=${pool}`;
    const bank = allocateBankRewards(remaining);
    const budgets = {
      apex: bank.apex,
      executive: bank.executive,
      department: bank.department,
      mayor: allocation.mayor,
      community: allocation.community,
    };
    const entitlements = await sql<{
      card_id: string;
      user_id: string;
      category: keyof typeof budgets;
      share_bps: number;
      reward_basis: string;
    }>`select e.card_id,e.user_id,e.category,e.share_bps,s.reward_basis from economy_reward_entitlements e join economy_reward_snapshots s on s.epoch_start=e.epoch_start where e.epoch_start=${start} order by e.card_id`;
    const totals: Record<string, number> = {};
    const activeCounts: Record<string, number> = {};
    // Multi-card pricing counts per player and per pool. Snapshot rows are read
    // in card_id order so each index is stable across replays.
    const groups = new Map<string, { index: number; cards: number }>();
    for (const e of entitlements) {
      activeCounts[e.category] = (activeCounts[e.category] ?? 0) + 1;
      const key = `${e.user_id}\u0000${e.category}`;
      const group = groups.get(key) ?? { index: 0, cards: 0 };
      groups.set(key, { index: group.index, cards: group.cards + 1 });
    }
    for (const e of entitlements) {
      totals[e.category] = (totals[e.category] ?? 0) + e.share_bps;
      if (totals[e.category]! > 10000) throw new Error("Overallocated snapshot");
      const group = groups.get(`${e.user_id}\u0000${e.category}`)!;
      const earningBps = e.reward_basis === "active-equal-v1"
        ? BigInt(cardEarningBps(group.index++, group.cards)) : 10_000n;
      const amount = e.reward_basis === "active-equal-v1"
        ? budgets[e.category] * earningBps / (BigInt(activeCounts[e.category]!) * 10_000n)
        : e.category === "community"
        ? (budgets.community * BigInt(e.share_bps) * earningBps) / 100_000_000n
        : e.category === "mayor"
          ? (budgets.mayor * earningBps) / (BigInt(ECONOMY_POLICY.mayorSupply) * 10_000n)
          : (budgets[e.category] * earningBps) /
            (BigInt(ECONOMY_POLICY.bank[e.category].supply) * 10_000n);
      if (!amount) continue;
      const pool = ["apex", "executive", "department"].includes(e.category) ? "bank" : e.category;
      await sql`update economy_pools set amount=amount-${amount.toString()}::numeric where pool=${pool}`;
      await sql`insert into economy_reward_claims(id,epoch_start,card_id,user_id,pool,amount) values (${`${start}:${e.card_id}`},${start},${e.card_id},${e.user_id},${pool},${amount.toString()}::numeric)`;
    }
  }
  const claims = await sql<{
    id: string;
    user_id: string;
    amount: string;
  }>`select id,user_id,amount::text from economy_reward_claims where collected_at is null order by user_id,id for update`;
  for (const claim of claims) {
    await account(sql, claim.user_id);
    await sql`update economy_accounts set available=available+${claim.amount}::numeric where user_id=${claim.user_id}`;
    await sql`update economy_reward_claims set collected_at=${now} where id=${claim.id}`;
  }
  return epochs.length;
}

/** Run with a BASE Sql, not inside a transaction. Explicit local prepare/complete
 * transactions surround network calls. Unknown submissions remain reserved forever
 * until reconciliation proves finality/terminal failure. Dispatching is never resent.
 */
export async function runEconomyAutomation(
  sql: Sql,
  adapters: AutomationAdapters,
  now: number,
): Promise<{ enabled: boolean; epochs: number; confirmed: number; pending: number }> {
  time(now);
  if (!adapters.enabled) return { enabled: false, epochs: 0, confirmed: 0, pending: 0 };
  // A mixed-token worker must not pretend its basket is one configured mint.
  if (!adapters.asset && adapters.baskets?.enabled) {
    const basket = await runBasketAutomation(sql, adapters.baskets, now);
    const refunds = adapters.wagering?.enabled ? await processWagerRefunds(sql, adapters.wagering, now) : { confirmed: 0, pending: 0 };
    return { enabled: true, epochs: 0, confirmed: basket.confirmed + refunds.confirmed, pending: basket.pending + refunds.pending };
  }
  await requireAsset(sql, adapters.asset);
  const tx = adapters.transaction;
  if (!tx) throw new Error("Worker transaction adapter required");
  if (adapters.overdrafts) await processOverdraftFunding(sql, adapters.overdrafts, now);
  if (adapters.discoverSettlements) {
    const proofs = await adapters.discoverSettlements();
    if (!Array.isArray(proofs) || proofs.length > 100) throw new Error("Invalid settlement discovery batch");
    for (const proof of proofs) {
      // External verification happens before the transaction; credit and receipt
      // consumption then commit atomically without holding a DB lock over RPC.
      const verified = await adapters.verifySettlement(proof);
      await tx((s) => ingestVerifiedSettlement(s, { enabled: true, asset: adapters.asset, verifySettlement: async () => verified }, undefined, now));
    }
  }
  const epochs = await tx((s) => accrueAndCollect(s, now));
  let confirmed = 0,
    pending = 0;
  const rows = await sql<{
    id: string;
  }>`select id from economy_withdrawals where status in ('queued','dispatching','submitted') order by created_at,id`;
  for (const row of rows) {
    const prepared = await tx(async (s) => {
      const records = await s<{
        id: string;
        user_id: string;
        amount: string;
        fee_atoms: string;
        destination: string;
        signature: string | null;
        status: string;
      }>`select id,user_id,amount::text,fee_atoms::text,destination,signature,status from economy_withdrawals where id=${row.id} for update`;
      const record = records[0]!;
      if (record.status === "confirmed" || record.status === "failed") return null;
      const dispatch = record.status === "queued";
      if (dispatch && adapters.onchainIdempotency !== true) return null;
      if (dispatch)
        await s`update economy_withdrawals set status='dispatching',updated_at=${now} where id=${row.id}`;
      return {
        dispatch,
        operation: {
          operationId: record.id,
          userId: record.user_id,
          amount: record.amount,
          feeAtoms: record.fee_atoms,
          destination: record.destination,
          signature: record.signature,
        },
      };
    });
    if (!prepared) {
      pending++;
      continue;
    }
    const operation = prepared.operation;
    if (prepared.dispatch) {
      try {
        const submitted = await adapters.submitWithdrawal(operation);
        text(submitted.signature);
        operation.signature = submitted.signature;
        await tx(async (s) => {
          await s`update economy_withdrawals set signature=${submitted.signature},status='submitted',updated_at=${now} where id=${row.id} and status='dispatching'`;
        });
      } catch {
        pending++;
        continue;
      }
    }
    let status: "confirmed" | "failed" | "pending";
    try {
      status = await adapters.confirmWithdrawal(operation);
    } catch {
      pending++;
      continue;
    }
    // Confirmation may be recovered by stable operationId after a crash even when
    // the broadcast signature was lost. The adapter must establish chain finality.
    if (status === "pending") {
      pending++;
      continue;
    }
    const changed = await tx(async (s) => {
      const active =
        await s`select id from economy_withdrawals where id=${row.id} and status in ('dispatching','submitted') for update`;
      if (!active.length) return false;
      await account(s, operation.userId);
      await s`update economy_accounts set reserved=reserved-${operation.amount}::numeric,available=available+${status === "failed" ? operation.amount : "0"}::numeric where user_id=${operation.userId}`;
      await s`update economy_withdrawals set status=${status},updated_at=${now} where id=${row.id}`;
      return true;
    });
    if (changed && status === "confirmed") confirmed++;
  }
  const features = await processFeaturePurchases(sql, adapters, now);
  const wagerRefunds = adapters.wagering?.enabled ? await processWagerRefunds(sql, adapters.wagering, now) : { confirmed: 0, pending: 0 };
  const baskets = adapters.baskets?.enabled ? await runBasketAutomation(sql, adapters.baskets, now) : { confirmed: 0, pending: 0 };
  return { enabled: true, epochs, confirmed: confirmed + features.confirmed + wagerRefunds.confirmed + baskets.confirmed, pending: pending + features.pending + wagerRefunds.pending + baskets.pending };
}
