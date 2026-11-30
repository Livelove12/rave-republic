import { createHash, randomUUID } from "node:crypto";
import type { Keypair } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { allocateRevenue, allocateBankRewards, nextCheckpoint, settleWinnerTakeAll } from "./ledger.ts";
import { ECONOMY_POLICY, cardEarningBps } from "./policy.ts";
import { repayGameOverdrafts } from "./overdraft.server.ts";
import { processOverdraftFunding, type OverdraftFundingAdapter } from "./overdraft-funding.server.ts";
import type { CardRegistry } from "./cards.ts";
import {
  buildAndSponsorSplTransfer,
  resolvePlayerEmbeddedWallet,
  type SponsoredSplTransferResult,
} from "../solana/embedded-signer.server.ts";
import { isWagerSignature } from "../solana/helius-wagers.server.ts";
import { isSolanaAddress } from "../solana/network.ts";
import { SPL_TOKEN_PROGRAM_ID } from "../solana/spl-transfer.ts";
import { assertClearedEconomyFundsSource, EconomyFundsError, processFeaturePurchases, type FeaturePurchaseOperation } from "./feature-purchases.server.ts";
export { assertClearedEconomyFundsSource, EconomyFundsError };
import { processWagerRefunds, type WagerAdapters } from "./wagers.server.ts";
import { runBasketAutomation, type BasketAdapters } from "./basket-settlement.server.ts";
import type { DirectPayoutAdapter } from "./direct-payout-worker.server.ts";
import type { ExchangeBidEscrowAdapter } from "./boardwalk-exchange.server.ts";
import type { DirectTreasurySettlementAdapter } from "./credit-bureau.server.ts";
import type { DirectBackingStakeAdapter } from "./player-backing.server.ts";
import { PAYOUT_FEE } from "./basket-settlement.ts";
import { allocateBankSurplusRevenue } from "./central-bank-drip.server.ts";
import { creditClearedInflow } from "./provenance-allowance.server.ts";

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
export interface DirectEpochClaimTransferRequest {
  actionType: "epoch_claim";
  idempotencyKey: string;
  userId: string;
  recipientEmbeddedPubkey: string;
  epochTreasuryPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram: string;
  amountAtoms: string;
  claimIds: string[];
}

export interface DirectEpochClaimAdapter {
  enabled: boolean;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  epochTreasuryPubkey: string;
  transaction<T>(work: (sql: Sql) => Promise<T>): Promise<T>;
  broadcastAndConfirmEpochClaim(
    request: DirectEpochClaimTransferRequest,
  ): Promise<{ txSignature: string; slot: number }>;
}

export interface DirectEpochClaimResult {
  claimedCount: number;
  totalClaimed: string;
  claimIds: string[];
  txSignature: string | null;
  slot: number | null;
  embeddedPubkey: string;
  clearedAllowanceUsableAtoms: string | null;
}

export interface AutomationAdapters {
  enabled: boolean;
  asset: EconomyAsset | null;
  wagering?: WagerAdapters;
  baskets?: BasketAdapters;
  directPayouts?: DirectPayoutAdapter;
  directEpochClaims?: DirectEpochClaimAdapter;
  exchangeBidEscrow?: ExchangeBidEscrowAdapter;
  directTreasury?: DirectTreasurySettlementAdapter;
  directBacking?: DirectBackingStakeAdapter;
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

export interface EconomyLiveState {
  serverNow: number;
  epochWindowMs: number;
  currentEpochStart: number;
  nextEpochAt: number;
  latestEpoch: {
    startAt: number;
    endAt: number;
    revenue: string;
    bankExpenses: string;
    allocation: Record<string, string>;
  } | null;
  pools: Array<{ pool: string; amount: string }>;
  rewardClaims: Array<{
    id: string;
    epochStart: number;
    cardId: string;
    pool: string;
    amount: string;
    collectedAt: number | null;
    txSignature?: string | null;
  }>;
  unclaimedRewardTotal: string;
  claimedRewardTotal: string;
  practiceGcBalance: number;
  eligibility: {
    unlocked: boolean;
    clearedMatchCount: number;
    eligibleWinnings: string;
    availableEconomy: string;
    basketAssetCount: number;
    basketReferenceUsd: string;
    reason: string;
  };
  centralBank: {
    provisioned: boolean;
    mint: string | null;
    initialReserveAtoms: string;
    availableReserveAtoms: string;
    totalTopupsAtoms: string;
    totalSurplusAbsorbedAtoms: string;
    maxMatchTopupBps: number;
    reserveHealthPct: number;
  };
  currentEpochPnl: {
    epochStart: number;
    epochEnd: number;
    revenueAtoms: string;
    bankExpensesAtoms: string;
  };
  rightsPortfolio: {
    snapshotEpochStart: number | null;
    activeCounts: { apex: number; executive: number; department: number; mayor: number };
    ownedCounts: { apex: number; executive: number; department: number; mayor: number };
    currentEpochNetBankPnlAtoms: string;
  };
  mayorSeat: {
    epochStart: number | null;
    poolBalanceAtoms: string;
    projectedEpochInflowAtoms: string;
    holders: Array<{ cardId: string; displayName: string; isCurrentUser: boolean }>;
  };
}

const POOL_DISPLAY_ORDER = ["bank", "mayor", "community", "house", "bank-expenses", "remainder"] as const;

export async function readEconomyLiveState(
  sql: Sql,
  userId: string,
  now: number,
  basketSummary?: { assets: Array<{ availableAtoms: string }>; availableReferenceUsd: { display: string } },
): Promise<EconomyLiveState> {
  text(userId);
  time(now);

  const epochRows = await sql<{
    start_at: string | number;
    end_at: string | number;
    revenue: string;
    bank_expenses: string;
    allocation: unknown;
  }>`select start_at, end_at, revenue::text, bank_expenses::text, allocation from economy_epochs order by end_at desc limit 1`;
  const latest = epochRows[0];
  const latestEpoch = latest
    ? {
        startAt: Number(latest.start_at),
        endAt: Number(latest.end_at),
        revenue: latest.revenue,
        bankExpenses: latest.bank_expenses,
        allocation:
          typeof latest.allocation === "string"
            ? (JSON.parse(latest.allocation) as Record<string, string>)
            : ((latest.allocation as Record<string, string>) ?? {}),
      }
    : null;

  const poolRows = await sql<{ pool: string; amount: string }>`select pool, amount::text from economy_pools`;
  const poolMap = new Map(poolRows.map((p) => [p.pool, p.amount]));
  const pools = [
    ...POOL_DISPLAY_ORDER.map((pool) => ({ pool, amount: poolMap.get(pool) ?? "0" })),
    ...poolRows.filter((p) => !(POOL_DISPLAY_ORDER as readonly string[]).includes(p.pool)),
  ];

  const claimRows = await sql<{
    id: string;
    epoch_start: string | number;
    card_id: string;
    pool: string;
    amount: string;
    collected_at: string | number | null;
  }>`select id, epoch_start, card_id, pool, amount::text, collected_at from economy_reward_claims where user_id=${userId} order by epoch_start desc, id limit 50`;

  const [receiptReg] = await sql.query<{ has_receipts: boolean }>(
    "SELECT to_regclass('onchain_economy_receipts') IS NOT NULL AS has_receipts",
  );
  const epochClaimReceipts = receiptReg?.has_receipts
    ? await sql.query<{ created_at: string; amount_atoms: string; tx_signature: string }>(
        `SELECT created_at::text, amount_atoms::text, tx_signature
           FROM onchain_economy_receipts
          WHERE user_id = $1 AND action_type = 'epoch_claim'
          ORDER BY created_at DESC
          LIMIT 50`,
        [userId],
      )
    : [];

  let unclaimedTotal = 0n;
  let claimedTotal = 0n;
  const rewardClaims = claimRows.map((row) => {
    const collectedAt = row.collected_at == null ? null : Number(row.collected_at);
    if (collectedAt === null) unclaimedTotal += BigInt(row.amount);
    else claimedTotal += BigInt(row.amount);
    const matchingReceipt =
      collectedAt !== null
        ? epochClaimReceipts.find(
            (r) => Number(r.created_at) === collectedAt || r.amount_atoms === row.amount,
          )
        : undefined;
    return {
      id: row.id,
      epochStart: Number(row.epoch_start),
      cardId: row.card_id,
      pool: row.pool,
      amount: row.amount,
      collectedAt,
      txSignature: matchingReceipt?.tx_signature ?? null,
    };
  });

  const econRows = await sql<{
    available: string;
    eligibleWinnings: string;
  }>`select available::text, eligible_winnings::text as "eligibleWinnings" from economy_accounts where user_id=${userId}`;
  const availableEconomy = econRows[0]?.available ?? "0";
  const eligibleWinnings = econRows[0]?.eligibleWinnings ?? "0";

  const [reg] = await sql.query<{
    has_wallets: boolean;
    has_baskets: boolean;
    has_cb: boolean;
    has_player_accounts: boolean;
  }>(
    `SELECT
       to_regclass('wallets') IS NOT NULL AS has_wallets,
       to_regclass('basket_entitlements') IS NOT NULL AS has_baskets,
       to_regclass('central_bank_vault') IS NOT NULL AS has_cb,
       to_regclass('player_accounts') IS NOT NULL AS has_player_accounts`,
  );

  let practiceGcBalance = 0;
  if (reg?.has_wallets) {
    const [walletRow] = await sql.query<{ gc_balance: string }>(
      "SELECT COALESCE(gc_balance, 0)::text AS gc_balance FROM wallets WHERE user_id=$1",
      [userId],
    );
    practiceGcBalance = Number(walletRow?.gc_balance ?? 0);
  }

  const [settledSingle] = await sql.query<{ count: string }>(
    "SELECT count(*)::text AS count FROM economy_settlements WHERE winner_id=$1",
    [userId],
  );
  let clearedMatchCount = Number(settledSingle?.count ?? 0);
  if (reg?.has_baskets) {
    const [settledBasket] = await sql.query<{ count: string }>(
      `SELECT count(DISTINCT l.match_id)::text AS count
       FROM basket_entitlements e
       JOIN basket_pool_lots l ON l.deposit_id = e.deposit_id
       WHERE e.user_id=$1`,
      [userId],
    );
    clearedMatchCount += Number(settledBasket?.count ?? 0);
  }

  const basketPositiveAssets = (basketSummary?.assets ?? []).filter((a) => BigInt(a.availableAtoms) > 0n);
  const unlocked =
    clearedMatchCount > 0 || BigInt(eligibleWinnings) > 0n || basketPositiveAssets.length > 0;

  const currentEpochStart = Math.floor(now / EPOCH) * EPOCH;
  const nextEpochAt = nextCheckpoint(now);

  let centralBank: EconomyLiveState["centralBank"] = {
    provisioned: false,
    mint: null,
    initialReserveAtoms: "300000000",
    availableReserveAtoms: "300000000",
    totalTopupsAtoms: "0",
    totalSurplusAbsorbedAtoms: "0",
    maxMatchTopupBps: 5000,
    reserveHealthPct: 100,
  };
  let cbSurplusCurrent = "0";
  if (reg?.has_cb) {
    const [vault] = await sql.query<{
      mint: string;
      initial_reserve_atoms: string;
      available_reserve_atoms: string;
      total_topups_atoms: string;
      total_surplus_absorbed_atoms: string;
      max_match_topup_bps: number;
    }>(
      "SELECT mint, initial_reserve_atoms::text, available_reserve_atoms::text, total_topups_atoms::text, total_surplus_absorbed_atoms::text, max_match_topup_bps FROM central_bank_vault WHERE id=1",
    );
    if (vault) {
      const initial = BigInt(vault.initial_reserve_atoms);
      const avail = BigInt(vault.available_reserve_atoms);
      const pct =
        initial > 0n
          ? Math.max(0, Math.min(100, Number((avail * 10_000n) / initial) / 100))
          : 100;
      centralBank = {
        provisioned: true,
        mint: vault.mint,
        initialReserveAtoms: vault.initial_reserve_atoms,
        availableReserveAtoms: vault.available_reserve_atoms,
        totalTopupsAtoms: vault.total_topups_atoms,
        totalSurplusAbsorbedAtoms: vault.total_surplus_absorbed_atoms,
        maxMatchTopupBps: vault.max_match_topup_bps,
        reserveHealthPct: pct,
      };
    }
    const [surplusRow] = await sql.query<{ amount: string }>(
      `SELECT COALESCE(SUM(l.amount_atoms), 0)::text AS amount
       FROM central_bank_drip_ledger l
       JOIN central_bank_vault v ON v.id = 1
       WHERE l.epoch_id = $1 AND l.entry_type = 'match_surplus_inflow' AND l.status <> 'failed'`,
      [currentEpochStart],
    );
    cbSurplusCurrent = surplusRow?.amount ?? "0";
  }

  const [curSettlementRev] = await sql.query<{ amount: string }>(
    "SELECT COALESCE(SUM(fee), 0)::text AS amount FROM economy_settlements WHERE epoch_start=$1",
    [currentEpochStart],
  );
  const [curSweepsReg] = await sql.query<{
    has_sweeps: boolean;
    has_exchange_trades: boolean;
    has_backing_receipts: boolean;
  }>(
    `SELECT
       to_regclass('economy_protocol_fee_sweeps') IS NOT NULL AS has_sweeps,
       to_regclass('exchange_trades') IS NOT NULL AS has_exchange_trades,
       to_regclass('backing_settlement_receipts') IS NOT NULL AS has_backing_receipts`,
  );
  const curSweepRev = curSweepsReg?.has_sweeps
    ? (
        await sql.query<{ amount: string }>(
          "SELECT COALESCE(SUM(fee_atoms), 0)::text AS amount FROM economy_protocol_fee_sweeps WHERE epoch_start=$1",
          [currentEpochStart],
        )
      )[0]?.amount ?? "0"
    : "0";
  const curExchangeTaxRev = curSweepsReg?.has_exchange_trades
    ? (
        await sql.query<{ amount: string }>(
          "SELECT COALESCE(SUM(tax_atoms), 0)::text AS amount FROM exchange_trades WHERE epoch_id=$1",
          [currentEpochStart],
        )
      )[0]?.amount ?? "0"
    : "0";
  const curBackingRakeRev = curSweepsReg?.has_backing_receipts
    ? (
        await sql.query<{ amount: string }>(
          "SELECT COALESCE(SUM(house_rake_atoms), 0)::text AS amount FROM backing_settlement_receipts WHERE epoch_id=$1",
          [currentEpochStart],
        )
      )[0]?.amount ?? "0"
    : "0";
  const [curExpenses] = await sql.query<{ amount: string }>(
    "SELECT COALESCE(SUM(amount), 0)::text AS amount FROM economy_bank_expenses WHERE approved_at >= $1 AND approved_at < $2",
    [currentEpochStart, nextEpochAt],
  );
  const currentRevenueAtoms = (
    units(curSettlementRev?.amount ?? "0") +
    units(curSweepRev) +
    units(cbSurplusCurrent) +
    units(curExchangeTaxRev) +
    units(curBackingRakeRev)
  ).toString();
  const currentBankExpensesAtoms = curExpenses?.amount ?? "0";
  const currentRevBig = units(currentRevenueAtoms);
  const currentExpBig = units(currentBankExpensesAtoms);
  const grossBankShare = (currentRevBig * 7_000n) / 10_000n;
  const currentEpochNetBankPnlAtoms = (
    grossBankShare > currentExpBig ? grossBankShare - currentExpBig : 0n
  ).toString();

  const [snapRow] = await sql.query<{ epoch_start: string | null }>(
    `SELECT COALESCE(
       (SELECT epoch_start FROM economy_reward_entitlements WHERE epoch_start = $1 LIMIT 1),
       (SELECT MAX(epoch_start) FROM economy_reward_entitlements WHERE epoch_start <= $1)
     )::text AS epoch_start`,
    [currentEpochStart],
  );
  const snapshotEpochStart = snapRow?.epoch_start != null ? Number(snapRow.epoch_start) : null;
  const activeCounts = { apex: 0, executive: 0, department: 0, mayor: 0 };
  const ownedCounts = { apex: 0, executive: 0, department: 0, mayor: 0 };
  const mayorRows: Array<{ card_id: string; user_id: string }> = [];

  if (snapshotEpochStart !== null) {
    const snapEntitlements = await sql.query<{ card_id: string; user_id: string; category: string }>(
      `SELECT card_id, user_id, category
       FROM economy_reward_entitlements
       WHERE epoch_start = $1
       ORDER BY card_id`,
      [snapshotEpochStart],
    );
    for (const row of snapEntitlements) {
      if (
        row.category === "apex" ||
        row.category === "executive" ||
        row.category === "department" ||
        row.category === "mayor"
      ) {
        activeCounts[row.category] += 1;
        if (row.user_id === userId) {
          ownedCounts[row.category] += 1;
        }
        if (row.category === "mayor") {
          mayorRows.push({ card_id: row.card_id, user_id: row.user_id });
        }
      }
    }
  }

  const mayorUserIds = [...new Set(mayorRows.map((m) => m.user_id))];
  const mayorNameMap = new Map<string, string>();
  if (mayorUserIds.length > 0) {
    if (reg?.has_player_accounts) {
      const acctNames = await sql.query<{ player_id: string; username: string }>(
        "SELECT player_id, username FROM player_accounts WHERE player_id = ANY($1::text[])",
        [mayorUserIds],
      );
      for (const a of acctNames) {
        if (a.username) mayorNameMap.set(a.player_id, `@${a.username}`);
      }
    }
    if (reg?.has_wallets) {
      const walletNames = await sql.query<{ user_id: string; display_name: string }>(
        "SELECT user_id, display_name FROM wallets WHERE user_id = ANY($1::text[])",
        [mayorUserIds],
      );
      for (const w of walletNames) {
        if (!mayorNameMap.has(w.user_id) && w.display_name) {
          mayorNameMap.set(w.user_id, w.display_name);
        }
      }
    }
  }

  const mayorHolders = mayorRows.map((m) => ({
    cardId: m.card_id,
    displayName: mayorNameMap.get(m.user_id) ?? (m.user_id === userId ? "You" : m.card_id),
    isCurrentUser: m.user_id === userId,
  }));

  return {
    serverNow: now,
    epochWindowMs: EPOCH,
    currentEpochStart,
    nextEpochAt,
    latestEpoch,
    pools,
    rewardClaims,
    unclaimedRewardTotal: unclaimedTotal.toString(),
    claimedRewardTotal: claimedTotal.toString(),
    practiceGcBalance,
    eligibility: {
      unlocked,
      clearedMatchCount,
      eligibleWinnings,
      availableEconomy,
      basketAssetCount: basketPositiveAssets.length,
      basketReferenceUsd: basketSummary?.availableReferenceUsd.display ?? "$0.00",
      reason: unlocked
        ? "Unlocked strictly via finalized, cleared game-room SPL outcomes."
        : "Locked until you finish a funded SPL clearing match. Practice GC and external wallet deposits never unlock economy access.",
    },
    centralBank,
    currentEpochPnl: {
      epochStart: currentEpochStart,
      epochEnd: nextEpochAt,
      revenueAtoms: currentRevenueAtoms,
      bankExpensesAtoms: currentBankExpensesAtoms,
    },
    rightsPortfolio: {
      snapshotEpochStart,
      activeCounts,
      ownedCounts,
      currentEpochNetBankPnlAtoms,
    },
    mayorSeat: {
      epochStart: snapshotEpochStart,
      poolBalanceAtoms: poolMap.get("mayor") ?? "0",
      projectedEpochInflowAtoms: ((currentRevBig * 1_000n) / 10_000n).toString(),
      holders: mayorHolders,
    },
  };
}

export async function collectUserRewardClaims(
  sql: Sql,
  userId: string,
  now: number,
  claimId?: string,
  cardPrefix?: "apex" | "executive" | "department" | "mayor",
): Promise<{ claimedCount: number; totalClaimed: string; claimIds: string[] }> {
  text(userId);
  time(now);
  if (claimId !== undefined) text(claimId);
  if (cardPrefix !== undefined && !["apex", "executive", "department", "mayor"].includes(cardPrefix)) {
    throw new Error("Invalid reward claim card category");
  }

  const pending = claimId
    ? await sql<{ id: string; amount: string }>`
        select id, amount::text from economy_reward_claims
        where user_id=${userId} and collected_at is null and id=${claimId}
        order by id for update`
    : cardPrefix
      ? await sql<{ id: string; amount: string }>`
          select id, amount::text from economy_reward_claims
          where user_id=${userId} and collected_at is null and (card_id=${cardPrefix} or card_id like ${`${cardPrefix}:%`})
          order by id for update`
      : await sql<{ id: string; amount: string }>`
          select id, amount::text from economy_reward_claims
          where user_id=${userId} and collected_at is null
          order by id for update`;

  if (!pending.length) {
    return { claimedCount: 0, totalClaimed: "0", claimIds: [] };
  }

  let totalClaimed = 0n;
  const claimIds: string[] = [];
  for (const row of pending) {
    totalClaimed += units(row.amount);
    claimIds.push(row.id);
  }

  await account(sql, userId);
  await sql`update economy_accounts set available=available+${totalClaimed.toString()}::numeric where user_id=${userId}`;
  await sql.query(
    "UPDATE economy_reward_claims SET collected_at=$2 WHERE id = ANY($1::text[]) AND user_id=$3 AND collected_at IS NULL",
    [claimIds, now, userId],
  );

  return {
    claimedCount: claimIds.length,
    totalClaimed: totalClaimed.toString(),
    claimIds,
  };
}

/**
 * Builds the direct SPL `TransferChecked` + Memo v2 transaction transferring 5-hour Epoch Rent
 * from the Epoch Treasury Solana address directly to the Rights holder's embedded wallet.
 */
export function buildDirectEpochClaimTransaction(params: {
  epochTreasuryPubkey: string;
  recipientEmbeddedPubkey: string;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  amountAtoms: bigint | string;
  idempotencyKey: string;
  recentBlockhash: string;
  protocolRelayerPubkey?: string;
  relayerKeypair?: Keypair | null;
}): SponsoredSplTransferResult {
  return buildAndSponsorSplTransfer({
    actionType: "epoch_claim",
    idempotencyKey: params.idempotencyKey,
    sourceOwner: params.epochTreasuryPubkey,
    destinationOwner: params.recipientEmbeddedPubkey,
    amountAtoms: params.amountAtoms,
    label: "epoch_rent_claim",
    mint: params.mint,
    decimals: params.decimals,
    tokenProgram: params.tokenProgram,
    recentBlockhash: params.recentBlockhash,
    sponsorGas: true,
    protocolRelayerPubkey: params.protocolRelayerPubkey ?? params.epochTreasuryPubkey,
    relayerKeypair: params.relayerKeypair,
  });
}

/**
 * Non-custodial 5-Hour "Claim Epoch Rent" flow:
 * 1. Short DB TX 1: resolves the Rights holder's ready embedded wallet and computes pending claims (0 RPC).
 * 2. Off-TX: broadcasts direct SPL transfer from Epoch Treasury to the Rights holder's embedded
 *    Solana wallet and awaits finality confirmation.
 * 3. Short DB TX 2: locks & marks claims collected, inserts `onchain_economy_receipts` (`epoch_claim`),
 *    and increments `cleared_provenance_allowance.total_cleared_in_atoms` (0 custodial credit).
 */
export async function claimEpochRentDirect(
  sql: Pick<Sql, "query">,
  userId: string,
  now: number,
  adapter: DirectEpochClaimAdapter,
  options?: { claimId?: string; cardPrefix?: "apex" | "executive" | "department" | "mayor" },
): Promise<DirectEpochClaimResult> {
  text(userId);
  time(now);
  if (!adapter.enabled) {
    throw new Error("Direct Epoch Claim adapter is disabled");
  }
  if (!isSolanaAddress(adapter.mint) || !isSolanaAddress(adapter.epochTreasuryPubkey)) {
    throw new Error("Valid Solana mint and Epoch Treasury address are required");
  }
  if (!Number.isInteger(adapter.decimals) || adapter.decimals < 0 || adapter.decimals > 18) {
    throw new Error("Invalid SPL token decimals for epoch claims");
  }
  const tokenProgram = adapter.tokenProgram ?? SPL_TOKEN_PROGRAM_ID;
  const claimId = options?.claimId;
  const cardPrefix = options?.cardPrefix;
  if (claimId !== undefined) text(claimId);
  if (cardPrefix !== undefined && !["apex", "executive", "department", "mayor"].includes(cardPrefix)) {
    throw new Error("Invalid reward claim card category");
  }

  // Step 1 (Short DB TX 1): Resolve embedded wallet and gather pending claims (0 RPC).
  const preflight = await adapter.transaction(async (tx) => {
    const holderWallet = await resolvePlayerEmbeddedWallet(tx, userId);

    const pending = claimId
      ? await tx.query<{ id: string; amount: string }>(
          `SELECT id, amount::text FROM economy_reward_claims
            WHERE user_id = $1 AND collected_at IS NULL AND id = $2
            ORDER BY id`,
          [userId, claimId],
        )
      : cardPrefix
        ? await tx.query<{ id: string; amount: string }>(
            `SELECT id, amount::text FROM economy_reward_claims
              WHERE user_id = $1 AND collected_at IS NULL AND (card_id = $2 OR card_id LIKE $3)
              ORDER BY id`,
            [userId, cardPrefix, `${cardPrefix}:%`],
          )
        : await tx.query<{ id: string; amount: string }>(
            `SELECT id, amount::text FROM economy_reward_claims
              WHERE user_id = $1 AND collected_at IS NULL
              ORDER BY id`,
            [userId],
          );

    if (pending.length === 0) {
      return {
        holderWallet,
        claimIds: [] as string[],
        totalClaimed: 0n,
        idempotencyKey: "",
      };
    }

    let totalClaimed = 0n;
    const claimIds: string[] = [];
    for (const row of pending) {
      totalClaimed += units(row.amount);
      claimIds.push(row.id);
    }

    const digest = createHash("sha256")
      .update(`${userId}:${claimIds.join(",")}`)
      .digest("hex")
      .slice(0, 24);
    return {
      holderWallet,
      claimIds,
      totalClaimed,
      idempotencyKey: `epoch-claim:${digest}`,
    };
  });

  if (preflight.claimIds.length === 0 || preflight.totalClaimed <= 0n) {
    return {
      claimedCount: 0,
      totalClaimed: "0",
      claimIds: [],
      txSignature: null,
      slot: null,
      embeddedPubkey: preflight.holderWallet.address,
      clearedAllowanceUsableAtoms: null,
    };
  }

  // Step 2 (Off-transaction): Broadcast SPL transfer from Epoch Treasury to embedded wallet.
  const confirmed = await adapter.broadcastAndConfirmEpochClaim({
    actionType: "epoch_claim",
    idempotencyKey: preflight.idempotencyKey,
    userId,
    recipientEmbeddedPubkey: preflight.holderWallet.address,
    epochTreasuryPubkey: adapter.epochTreasuryPubkey,
    mint: adapter.mint,
    decimals: adapter.decimals,
    tokenProgram,
    amountAtoms: preflight.totalClaimed.toString(),
    claimIds: preflight.claimIds,
  });

  if (
    !isWagerSignature(confirmed.txSignature) ||
    !Number.isSafeInteger(confirmed.slot) ||
    confirmed.slot < 1
  ) {
    throw new Error("Direct Epoch Claim Solana confirmation returned invalid signature or slot");
  }

  // Step 3 (Short DB TX 2): Collect claims, log receipt, and increment cleared_provenance_allowance (0 RPC).
  return adapter.transaction(async (tx) => {
    const locked = await tx.query<{ id: string; amount: string }>(
      `SELECT id, amount::text
         FROM economy_reward_claims
        WHERE id = ANY($1::text[])
          AND user_id = $2
          AND collected_at IS NULL
        ORDER BY id
        FOR UPDATE`,
      [preflight.claimIds, userId],
    );
    if (locked.length !== preflight.claimIds.length) {
      throw new Error("Epoch reward claim conflict: one or more claims were already collected");
    }

    let lockedTotal = 0n;
    for (const row of locked) {
      lockedTotal += units(row.amount);
    }
    if (lockedTotal !== preflight.totalClaimed) {
      throw new Error("Epoch reward claim total mismatch during confirmation commit");
    }

    await tx.query(
      "UPDATE economy_reward_claims SET collected_at = $2 WHERE id = ANY($1::text[]) AND user_id = $3 AND collected_at IS NULL",
      [preflight.claimIds, now, userId],
    );

    await tx.query(
      `INSERT INTO onchain_economy_receipts (
         action_type, user_id, mint, amount_atoms, tx_signature, slot, created_at
       )
       VALUES ('epoch_claim', $1, $2, $3, $4, $5, $6)
       ON CONFLICT (tx_signature) DO NOTHING`,
      [
        userId,
        adapter.mint,
        preflight.totalClaimed.toString(),
        confirmed.txSignature,
        confirmed.slot,
        now,
      ],
    );

    const allowance = await creditClearedInflow(tx, {
      userId,
      embeddedPubkey: preflight.holderWallet.address,
      mint: adapter.mint,
      amountAtoms: preflight.totalClaimed,
      now,
    });

    return {
      claimedCount: preflight.claimIds.length,
      totalClaimed: preflight.totalClaimed.toString(),
      claimIds: preflight.claimIds,
      txSignature: confirmed.txSignature,
      slot: confirmed.slot,
      embeddedPubkey: preflight.holderWallet.address,
      clearedAllowanceUsableAtoms: allowance.usableAllowanceAtoms.toString(),
    };
  });
}

/** Authenticated server wrapper MUST enforce the disabled-by-default launch flag.
 * All mutation helpers require the caller's DB transaction; no public client SQL.
 * This helper only reserves existing verified funds; it cannot execute a transfer.
 */
export async function requestWithdrawal(
  sql: Sql,
  userId: string,
  input: { requestId: string; amount: string; destination: string; fundingSource?: string },
  now: number,
): Promise<{ id: string; status: string }> {
  time(now);
  assertClearedEconomyFundsSource(input.fundingSource, ["eligible_winnings"]);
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

async function resolveOpenEpochStart(sql: Sql, eventTime: number, now: number): Promise<number> {
  const safeTime = Number.isSafeInteger(eventTime) && eventTime >= 0 ? eventTime : now;
  let candidate = Math.floor(safeTime / EPOCH) * EPOCH;
  const currentBucket = Math.floor(now / EPOCH) * EPOCH;
  if (candidate < currentBucket) {
    const [closed] = await sql`select 1 from economy_epochs where start_at=${candidate}`;
    if (closed) candidate = currentBucket;
  }
  while ((await sql`select 1 from economy_epochs where start_at=${candidate}`).length) {
    candidate += EPOCH;
  }
  return candidate;
}

/**
 * Bridges realized protocol fees matching `economy_asset_config` (single mint)
 * into `economy_protocol_fee_sweeps` so completed 5-hour epochs distribute them
 * across Bank (70%), Mayor (10%), Community (10%), and House (10%).
 * Multi-mint/non-economy mint fees and practice gc_balance never cross this boundary.
 */
export async function sweepProtocolFeesToEpochs(
  sql: Sql,
  asset: EconomyAsset,
  now: number,
): Promise<{ swept: number; totalAtoms: string }> {
  time(now);
  await requireAsset(sql, asset);
  await sql`select pg_advisory_xact_lock(8008)`;

  let swept = 0;
  let totalAtoms = 0n;

  const clearingFees = await sql<{ source_id: string; fee_atoms: string; event_at: string }>`
    SELECT l.deposit_id::text AS source_id, l.fee_atoms::text, r.verified_at::text AS event_at
    FROM basket_pool_lots l
    JOIN basket_settlement_receipts r ON r.match_id = l.match_id
    JOIN wager_deposits d ON d.id = l.deposit_id
    WHERE l.fee_atoms > 0
      AND d.network = ${asset.network}
      AND d.mint = ${asset.mint}
      AND NOT EXISTS (
        SELECT 1 FROM economy_protocol_fee_sweeps s
        WHERE s.source_kind = 'basket_clearing_fee' AND s.source_id = l.deposit_id::text
      )
    ORDER BY r.verified_at, l.deposit_id
  `;

  for (const row of clearingFees) {
    const epochStart = await resolveOpenEpochStart(sql, Number(row.event_at), now);
    const inserted = await sql`
      INSERT INTO economy_protocol_fee_sweeps(source_kind, source_id, network, mint, fee_atoms, epoch_start, swept_at)
      VALUES ('basket_clearing_fee', ${row.source_id}, ${asset.network}, ${asset.mint}, ${row.fee_atoms}::numeric, ${epochStart}, ${now})
      ON CONFLICT (source_kind, source_id) DO NOTHING
      RETURNING id
    `;
    if (inserted.length) {
      swept += 1;
      totalAtoms += units(row.fee_atoms);
    }
  }

  const withdrawalFees = await sql<{ source_id: string; fee_atoms: string; event_at: string }>`
    SELECT w.id::text AS source_id, w.fee_atoms::text, w.updated_at::text AS event_at
    FROM basket_withdrawals w
    WHERE w.status = 'confirmed'
      AND w.fee_atoms > 0
      AND w.network = ${asset.network}
      AND w.mint = ${asset.mint}
      AND NOT EXISTS (
        SELECT 1 FROM economy_protocol_fee_sweeps s
        WHERE s.source_kind = 'basket_withdrawal_fee' AND s.source_id = w.id::text
      )
    ORDER BY w.updated_at, w.id
  `;

  for (const row of withdrawalFees) {
    const epochStart = await resolveOpenEpochStart(sql, Number(row.event_at), now);
    const inserted = await sql`
      INSERT INTO economy_protocol_fee_sweeps(source_kind, source_id, network, mint, fee_atoms, epoch_start, swept_at)
      VALUES ('basket_withdrawal_fee', ${row.source_id}, ${asset.network}, ${asset.mint}, ${row.fee_atoms}::numeric, ${epochStart}, ${now})
      ON CONFLICT (source_kind, source_id) DO NOTHING
      RETURNING id
    `;
    if (inserted.length) {
      swept += 1;
      totalAtoms += units(row.fee_atoms);
    }
  }

  return { swept, totalAtoms: totalAtoms.toString() };
}

async function accrueAndCollect(
  sql: Sql,
  now: number,
  options?: { skipAutoCollect?: boolean },
): Promise<number> {
  await sql`select pg_advisory_xact_lock(8008)`;
  const [extReg] = await sql.query<{
    has_cb: boolean;
    has_exchange_trades: boolean;
    has_backing_receipts: boolean;
  }>(
    `SELECT
       (to_regclass('central_bank_drip_ledger') IS NOT NULL AND to_regclass('central_bank_vault') IS NOT NULL) AS has_cb,
       to_regclass('exchange_trades') IS NOT NULL AS has_exchange_trades,
       to_regclass('backing_settlement_receipts') IS NOT NULL AS has_backing_receipts`,
  );
  const hasCb = Boolean(extReg?.has_cb);
  const hasExchangeTrades = Boolean(extReg?.has_exchange_trades);
  const hasBackingReceipts = Boolean(extReg?.has_backing_receipts);

  const epochSources = [
    "SELECT epoch_start FROM economy_settlements",
    "SELECT epoch_start FROM economy_protocol_fee_sweeps",
  ];
  if (hasCb) {
    epochSources.push(
      `SELECT l.epoch_id AS epoch_start
       FROM central_bank_drip_ledger l
       JOIN central_bank_vault v ON v.id = 1
       JOIN economy_asset_config cfg ON cfg.id = 1 AND cfg.mint = v.mint
       WHERE l.entry_type = 'match_surplus_inflow' AND l.status <> 'failed'`,
    );
  }
  if (hasExchangeTrades) {
    epochSources.push("SELECT epoch_id AS epoch_start FROM exchange_trades WHERE tax_atoms > 0");
  }
  if (hasBackingReceipts) {
    epochSources.push(
      "SELECT epoch_id AS epoch_start FROM backing_settlement_receipts WHERE house_rake_atoms > 0",
    );
  }

  // Only epochs with actual verified fees, exchange taxes, backing rake, or absorbed Central Bank surpluses need a durable batch record.
  const epochs = await sql.query<{ start: string }>(
    `SELECT u.epoch_start::text AS start
     FROM (${epochSources.join(" UNION ")}) u
     WHERE u.epoch_start + $1 <= $2
       AND NOT EXISTS (SELECT 1 FROM economy_epochs e WHERE e.start_at = u.epoch_start)
     ORDER BY u.epoch_start`,
    [EPOCH, now],
  );
  for (const row of epochs) {
    const start = Number(row.start),
      end = start + EPOCH;
    const settlementRev = (
      await sql<{
        amount: string;
      }>`select coalesce(sum(fee),0)::text as amount from economy_settlements where epoch_start=${start}`
    )[0]!.amount;
    const sweepRev = (
      await sql<{
        amount: string;
      }>`select coalesce(sum(fee_atoms),0)::text as amount from economy_protocol_fee_sweeps where epoch_start=${start}`
    )[0]!.amount;
    const surplusRev = hasCb
      ? (
          await sql.query<{ amount: string }>(
            `SELECT COALESCE(SUM(l.amount_atoms), 0)::text AS amount
             FROM central_bank_drip_ledger l
             JOIN central_bank_vault v ON v.id = 1
             JOIN economy_asset_config cfg ON cfg.id = 1 AND cfg.mint = v.mint
             WHERE l.epoch_id = $1 AND l.entry_type = 'match_surplus_inflow' AND l.status <> 'failed'`,
            [start],
          )
        )[0]!.amount
      : "0";
    const exchangeTaxRev = hasExchangeTrades
      ? (
          await sql.query<{ amount: string }>(
            "SELECT COALESCE(SUM(tax_atoms), 0)::text AS amount FROM exchange_trades WHERE epoch_id = $1",
            [start],
          )
        )[0]!.amount
      : "0";
    const backingRakeRev = hasBackingReceipts
      ? (
          await sql.query<{ amount: string }>(
            "SELECT COALESCE(SUM(house_rake_atoms), 0)::text AS amount FROM backing_settlement_receipts WHERE epoch_id = $1",
            [start],
          )
        )[0]!.amount
      : "0";
    const feeRevenueUnits = units(settlementRev) + units(sweepRev);
    const surplusAndTaxUnits = units(surplusRev) + units(exchangeTaxRev) + units(backingRakeRev);
    const revenue = (feeRevenueUnits + surplusAndTaxUnits).toString();
    const baseAlloc = allocateRevenue(feeRevenueUnits);
    const surplusAlloc = allocateBankSurplusRevenue(surplusAndTaxUnits);
    const allocation = {
      bank: baseAlloc.bank + surplusAlloc.bank,
      mayor: baseAlloc.mayor + surplusAlloc.mayor,
      community: baseAlloc.community + surplusAlloc.community,
      house: baseAlloc.house + surplusAlloc.house,
      remainder: baseAlloc.remainder + surplusAlloc.remainder,
    };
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
  if (!options?.skipAutoCollect) {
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
  const epochs = await tx(async (s) => {
    await sweepProtocolFeesToEpochs(s, adapters.asset!, now);
    return accrueAndCollect(s, now, { skipAutoCollect: Boolean(adapters.directEpochClaims?.enabled) });
  });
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
