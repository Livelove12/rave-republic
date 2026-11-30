import type { BasketPlan } from "../economy/basket-settlement.ts";
import { queueBasketSettlement } from "../economy/basket-settlement.server.ts";
import { exchangeEpochFor } from "../economy/boardwalk-exchange.server.ts";
import { recordMatchBankNetting } from "../economy/central-bank-drip.server.ts";
import { applyFirstLienSweep } from "../economy/credit-bureau.server.ts";
import {
  settleBackingMarketsForMatch,
  type DirectBackingSettlementOptions,
} from "../economy/player-backing.server.ts";
import { bankerTier, reputationDelta } from "../economy/unlocks.ts";
import {
  meetsMinimumClearingFloor,
  settleFundedMatchOutcome,
  wagerTerms,
  type ClearingMode,
} from "../economy/wagers.server.ts";
import { evaluateTradeFairness } from "../game/engine.ts";
import { SHOT_CLOCK_MS, type Action, type GameState } from "../game/types.ts";
import { rankPlayers } from "./settlement.ts";

type Database = {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<T[]>;
};

export async function assertBotsAllowedInRoom(
  sql: Database,
  roomId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const terms = await wagerTerms(sql, roomId);
  if (terms) {
    return {
      ok: false as const,
      error: `Every USD wager seat must be funded by a verified human wallet; bots cannot fund entries (${terms.clearing_mode})`,
    };
  }
  return { ok: true as const };
}

export type TradeFairnessEnforcementResult =
  | { ok: true }
  | {
      ok: false;
      code: "TRADE_VALUE_IMBALANCE";
      error: string;
      offerValue: number;
      requestValue: number;
      deviationPercent: number;
    };

export async function enforceClearingTradeFairness(
  sql: Database,
  roomId: string,
  state: GameState,
  action: Action,
): Promise<TradeFairnessEnforcementResult> {
  const terms = await wagerTerms(sql, roomId);
  if (!terms) return { ok: true };

  const tradeTerms =
    action.type === "propose_trade"
      ? action
      : action.type === "respond_trade" && action.accept && state.phase === "trading" && state.trade
        ? state.trade
        : null;
  if (!tradeTerms) return { ok: true };

  const fairness = evaluateTradeFairness(state, tradeTerms);
  if (!fairness.fair) {
    return {
      ok: false,
      code: "TRADE_VALUE_IMBALANCE",
      error: `TRADE_VALUE_IMBALANCE: Trade valuation differs by ${fairness.deviationPercent}% (max ±25% in funded wager rooms; offer $${fairness.offerValue} vs request $${fairness.requestValue})`,
      offerValue: fairness.offerValue,
      requestValue: fairness.requestValue,
      deviationPercent: fairness.deviationPercent,
    };
  }
  return { ok: true };
}

export async function settleFundedClearingMatch(
  sql: Database,
  input: {
    roomId: string;
    matchId: string;
    state: GameState;
    now?: number;
    requireEmbeddedPayoutWallets?: boolean;
    directBackingSettlement?: DirectBackingSettlementOptions;
  },
): Promise<
  | {
      alreadySettled: true;
      state: GameState;
      payouts: unknown;
      pot: number;
      house: number;
      sig: string | null;
    }
  | {
      alreadySettled: false;
      outcome: {
        status: "awaiting-verifier" | "voided-early-forfeit";
        completedRounds: number;
        requiredRounds: number;
        clearingMode: ClearingMode;
        directPayoutsQueued?: number;
      };
    }
> {
  // Strict lock ordering:
  // matches -> rooms -> wallets (ORDER BY user_id COLLATE "C") -> economy_accounts
  // -> model_b_mortgages (+ legacy credit_positions) -> backing_markets
  // -> basket_settlement_plans (+ direct_payout_outbox) -> central_bank_vault -> economy_epochs
  const [current] = await sql.query<{
    status: string;
    state: unknown;
    payouts: unknown;
    pot: number;
    house_cut: number;
    cluster_sig: string | null;
  }>(
    "select status, state, payouts, pot, house_cut, cluster_sig from matches where id = $1 for update",
    [input.matchId],
  );
  if (current?.status === "settled") {
    const parsedState =
      typeof current.state === "string" ? (JSON.parse(current.state) as GameState) : (current.state as GameState);
    const parsedPayouts =
      typeof current.payouts === "string" ? JSON.parse(current.payouts) : (current.payouts ?? null);
    return {
      alreadySettled: true,
      state: parsedState,
      payouts: parsedPayouts,
      pot: Number(current.pot),
      house: Number(current.house_cut),
      sig: current.cluster_sig,
    };
  }

  await sql.query("select id from rooms where id = $1 for update", [input.roomId]);
  const terms = await wagerTerms(sql, input.roomId);
  if (!terms) throw new Error("Only funded clearing matches use funded clearing settlement");

  const now = input.now ?? Date.now();
  const floor = meetsMinimumClearingFloor(terms.clearing_mode, input.state);

  const [extReg] = await sql.query<{
    has_economy_accounts: boolean;
    has_credit_positions: boolean;
    has_model_b_mortgages: boolean;
    has_direct_payout_outbox: boolean;
    has_embedded_wallets: boolean;
    has_backing_markets: boolean;
    has_economy_epochs: boolean;
  }>(
    `SELECT
       to_regclass('economy_accounts') IS NOT NULL AS has_economy_accounts,
       to_regclass('credit_positions') IS NOT NULL AS has_credit_positions,
       to_regclass('model_b_mortgages') IS NOT NULL AS has_model_b_mortgages,
       to_regclass('direct_payout_outbox') IS NOT NULL AS has_direct_payout_outbox,
       to_regclass('player_embedded_wallets') IS NOT NULL AS has_embedded_wallets,
       to_regclass('backing_markets') IS NOT NULL AS has_backing_markets,
       to_regclass('economy_epochs') IS NOT NULL AS has_economy_epochs`,
  );

  const humanIds = [...new Set(input.state.players.filter((p) => !p.isBot).map((p) => p.id))].sort();
  const backerIds = extReg?.has_backing_markets
    ? (
        await sql.query<{ user_id: string }>(
          `SELECT DISTINCT p.backer_user_id AS user_id
           FROM backing_positions p
           JOIN backing_markets m ON m.market_id = p.market_id
           WHERE m.match_id = $1 AND m.status = 'locked'`,
          [input.matchId],
        )
      ).map((r) => r.user_id)
    : [];
  const allParticipantIds = [...new Set([...humanIds, ...backerIds])].sort();

  // 3. wallets (ORDER BY user_id COLLATE "C")
  if (allParticipantIds.length > 0) {
    await sql.query(
      'select user_id from wallets where user_id = any($1::text[]) order by user_id collate "C" for update',
      [allParticipantIds],
    );
  }

  // 4. economy_accounts (ORDER BY user_id COLLATE "C")
  if (extReg?.has_economy_accounts && allParticipantIds.length > 0) {
    for (const uid of allParticipantIds) {
      await sql.query("INSERT INTO economy_accounts(user_id) VALUES ($1) ON CONFLICT DO NOTHING", [uid]);
    }
    await sql.query(
      'SELECT user_id FROM economy_accounts WHERE user_id = ANY($1::text[]) ORDER BY user_id COLLATE "C" FOR UPDATE',
      [allParticipantIds],
    );
  }

  // 5. Model B mortgages & legacy credit_positions first-lien sweep check
  const creditActiveUserIds = new Set<string>();
  if (extReg?.has_credit_positions && humanIds.length > 0) {
    const posRows = await sql.query<{ user_id: string }>(
      `SELECT user_id
       FROM credit_positions
       WHERE user_id = ANY($1::text[])
         AND status IN ('active', 'foreclosure_listed')
       ORDER BY user_id COLLATE "C", position_id
       FOR UPDATE`,
      [humanIds],
    );
    for (const r of posRows) creditActiveUserIds.add(r.user_id);
  }
  const modelBMortgageRows: Array<{
    mortgage_id: string;
    user_id: string;
    principal_atoms: string;
    accrued_fee_atoms: string;
  }> = [];
  if (extReg?.has_model_b_mortgages && humanIds.length > 0) {
    const mRows = await sql.query<{
      mortgage_id: string;
      user_id: string;
      principal_atoms: string;
      accrued_fee_atoms: string;
    }>(
      `SELECT mortgage_id::text AS mortgage_id,
              user_id,
              principal_atoms::text AS principal_atoms,
              accrued_fee_atoms::text AS accrued_fee_atoms
       FROM model_b_mortgages
       WHERE user_id = ANY($1::text[])
         AND status IN ('active', 'foreclosure_listed')
       ORDER BY user_id COLLATE "C", created_at, mortgage_id
       FOR UPDATE`,
      [humanIds],
    );
    modelBMortgageRows.push(...mRows);
  }

  // 6. backing_markets (FOR UPDATE)
  if (extReg?.has_backing_markets) {
    await sql.query(
      `SELECT market_id::text
       FROM backing_markets
       WHERE match_id = $1 AND status = 'locked'
       ORDER BY market_id
       FOR UPDATE`,
      [input.matchId],
    );
  }

  if (floor.met) {
    const ranked = rankPlayers(input.state);
    for (const p of input.state.players.filter((x) => !x.isBot)) {
      const [w] = await sql.query<{ gc_balance: number | string; reputation_score: number | string }>(
        "select gc_balance, reputation_score from wallets where user_id = $1",
        [p.id],
      );
      if (!w) continue;
      const rank = ranked.findIndex((r) => r.id === p.id) + 1 || ranked.length;
      const won = input.state.winnerId === p.id;
      const rep = Number(w.reputation_score) + reputationDelta(rank, won);
      const tier = bankerTier(Number(w.gc_balance));
      await sql.query(
        "update wallets set total_games = total_games + 1, wins = wins + $2, reputation_score = $3, banker_tier = $4 where user_id = $1",
        [p.id, won ? 1 : 0, rep, tier],
      );
    }
  }

  const outcome = await settleFundedMatchOutcome(sql, {
    matchId: input.matchId,
    roomId: input.roomId,
    state: input.state,
    now,
  });
  await sql.query(
    "UPDATE matches SET state=$2::jsonb,status='settled',winner_id=$3,ended_at=now(),payouts=NULL,pot=0,house_cut=0,cluster_sig=NULL WHERE id=$1",
    [input.matchId, JSON.stringify(input.state), input.state.winnerId],
  );
  await sql.query("UPDATE rooms SET status='settled' WHERE id=$1", [input.roomId]);

  let directPayoutsQueued = 0;

  if (outcome.status === "awaiting-verifier") {
    // 7. basket_settlement_plans (+ direct_payout_outbox) -> 8. central_bank_vault
    await sql.query("SELECT match_id FROM basket_settlement_plans WHERE match_id=$1 FOR UPDATE", [input.matchId]);
    const [hasPnl] = await sql.query<{ exists: boolean }>(
      "SELECT to_regclass('match_bank_settlement_pnl') IS NOT NULL AS exists",
    );
    if (hasPnl?.exists) {
      const deposits = await sql.query<{ mint: string; token_atoms: string; usd_micros: string }>(
        "SELECT mint, token_atoms::text, usd_micros::text FROM wager_deposits WHERE room_id=$1 ORDER BY id",
        [input.roomId],
      );
      if (deposits.length > 0) {
        const singleMint = new Set(deposits.map((d) => d.mint)).size === 1;
        const roomMint = singleMint ? deposits[0]!.mint : null;
        const entryAtomsPerSeat = singleMint ? deposits[0]!.token_atoms : terms.entry_usd_micros;
        const escrowedPotAtoms = singleMint
          ? deposits.reduce((sum, d) => sum + BigInt(d.token_atoms), 0n)
          : BigInt(terms.entry_usd_micros) * BigInt(deposits.length);
        await recordMatchBankNetting(sql, {
          matchId: input.matchId,
          roomId: input.roomId,
          state: input.state,
          escrowedPotAtoms,
          entryAtomsPerSeat,
          roomMint,
          now,
        });
      }
    }
    await queueBasketSettlement(sql, input.matchId, now);

    // Aggregate per-(userId, mint) net winnings & proportional clearing fee directly from the immutable plan.
    // Zero custodial IOUs are written into basket_entitlements.
    const [planRow] = await sql.query<{ payload: unknown }>(
      "SELECT payload FROM basket_settlement_plans WHERE match_id = $1",
      [input.matchId],
    );
    const bucketsByUserMint = new Map<
      string,
      { userId: string; mint: string; netAtoms: bigint; feeAtoms: bigint }
    >();
    const addBucket = (userId: string, mint: string, addNet: bigint, addFee: bigint) => {
      const key = `${userId}\0${mint}`;
      const existing = bucketsByUserMint.get(key) ?? {
        userId,
        mint,
        netAtoms: 0n,
        feeAtoms: 0n,
      };
      existing.netAtoms += addNet;
      existing.feeAtoms += addFee;
      bucketsByUserMint.set(key, existing);
    };

    if (planRow) {
      const plan = (
        typeof planRow.payload === "string" ? JSON.parse(planRow.payload) : planRow.payload
      ) as BasketPlan;
      const totalEligible = BigInt(plan.totalEligibleUnits || "0");
      const eligibleByUser = new Map<string, bigint>();
      for (const h of plan.holdings ?? []) {
        eligibleByUser.set(h.userId, BigInt(h.eligibleUnits || "0"));
      }
      for (const pool of plan.pools ?? []) {
        const poolFee = BigInt(pool.feeAtoms || "0");
        for (const alloc of pool.allocations ?? []) {
          const net = BigInt(alloc.atoms);
          if (net <= 0n) continue;
          const userEligible = eligibleByUser.get(alloc.userId) ?? 0n;
          const feeShare = totalEligible > 0n && poolFee > 0n ? (poolFee * userEligible) / totalEligible : 0n;
          addBucket(alloc.userId, pool.lot.mint, net, feeShare);
        }
      }
      const topupMint = plan.centralBankTopup?.mint ?? plan.pools?.[0]?.lot.mint ?? null;
      if (topupMint) {
        for (const payout of plan.centralBankTopup?.payouts ?? []) {
          const topupAtoms = BigInt(payout.atoms);
          if (topupAtoms > 0n) {
            addBucket(payout.userId, topupMint, topupAtoms, 0n);
          }
        }
      }
    }

    // First-Lien Sweep on active/foreclosure_listed non-custodial model_b_mortgages positions.
    for (const mortgage of modelBMortgageRows) {
      const debtAtoms = BigInt(mortgage.principal_atoms) + BigInt(mortgage.accrued_fee_atoms);
      if (debtAtoms <= 0n) continue;
      const userBuckets = [...bucketsByUserMint.values()]
        .filter((b) => b.userId === mortgage.user_id && b.netAtoms > 0n)
        .sort((a, b) => a.mint.localeCompare(b.mint));
      const totalUserNet = userBuckets.reduce((sum, b) => sum + b.netAtoms, 0n);
      if (totalUserNet < debtAtoms) continue;

      let remainingDebt = debtAtoms;
      for (const bucket of userBuckets) {
        if (remainingDebt <= 0n) break;
        const take = bucket.netAtoms < remainingDebt ? bucket.netAtoms : remainingDebt;
        bucket.netAtoms -= take;
        remainingDebt -= take;
      }

      await sql.query("UPDATE model_b_mortgages SET status = 'repaid' WHERE mortgage_id = $1", [
        mortgage.mortgage_id,
      ]);
      await sql.query("UPDATE wallets SET reputation_score = reputation_score + 5 WHERE user_id = $1", [
        mortgage.user_id,
      ]);
    }

    // Apply legacy credit_positions first-lien sweep & 50% probation garnishment on remaining winnings.
    if (creditActiveUserIds.size > 0) {
      const postMortgageWinnings = new Map<string, bigint>();
      for (const bucket of bucketsByUserMint.values()) {
        postMortgageWinnings.set(
          bucket.userId,
          (postMortgageWinnings.get(bucket.userId) ?? 0n) + bucket.netAtoms,
        );
      }
      for (const uid of humanIds) {
        if (!creditActiveUserIds.has(uid)) continue;
        const sweep = await applyFirstLienSweep(sql, uid, postMortgageWinnings.get(uid) ?? 0n, now, {
          rowsPreLocked: true,
        });
        let remainingSwept = BigInt(sweep.sweptToVaultAtoms || "0");
        if (remainingSwept > 0n) {
          const userBuckets = [...bucketsByUserMint.values()]
            .filter((b) => b.userId === uid && b.netAtoms > 0n)
            .sort((a, b) => a.mint.localeCompare(b.mint));
          for (const bucket of userBuckets) {
            if (remainingSwept <= 0n) break;
            const take = bucket.netAtoms < remainingSwept ? bucket.netAtoms : remainingSwept;
            bucket.netAtoms -= take;
            remainingSwept -= take;
          }
        }
      }
    }

    // Queue remaining net winnings directly into direct_payout_outbox targeting each winner's embedded wallet.
    const winningBuckets = [...bucketsByUserMint.values()]
      .filter((b) => b.netAtoms > 0n)
      .sort((a, b) => a.userId.localeCompare(b.userId) || a.mint.localeCompare(b.mint));

    if (winningBuckets.length > 0 && extReg?.has_direct_payout_outbox && extReg?.has_embedded_wallets) {
      const winnerIds = [...new Set(winningBuckets.map((b) => b.userId))].sort();
      const embeddedRows = await sql.query<{ player_id: string; address: string }>(
        `SELECT player_id, address
           FROM player_embedded_wallets
          WHERE player_id = ANY($1::text[])
            AND status = 'ready'
            AND address IS NOT NULL`,
        [winnerIds],
      );
      const embeddedByUser = new Map(embeddedRows.map((r) => [r.player_id, r.address]));

      for (const bucket of winningBuckets) {
        const destPubkey = embeddedByUser.get(bucket.userId);
        if (!destPubkey) {
          if (input.requireEmbeddedPayoutWallets) {
            throw new Error(`Embedded Solana wallet is not ready for winner ${bucket.userId}`);
          }
          continue;
        }
        const grossAtoms = bucket.netAtoms + bucket.feeAtoms;
        const idempotencyKey = `direct-payout:${input.matchId}:${bucket.userId}:${bucket.mint}`;
        const inserted = await sql.query<{ payout_id: string }>(
          `INSERT INTO direct_payout_outbox (
             match_id, user_id, destination_embedded_pubkey, mint,
             gross_atoms, clearing_fee_atoms, net_payout_atoms,
             status, idempotency_key, created_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued', $8, $9)
           ON CONFLICT (idempotency_key) DO NOTHING
           RETURNING payout_id::text AS payout_id`,
          [
            input.matchId,
            bucket.userId,
            destPubkey,
            bucket.mint,
            grossAtoms.toString(),
            bucket.feeAtoms.toString(),
            bucket.netAtoms.toString(),
            idempotencyKey,
            now,
          ],
        );
        if (inserted.length > 0) {
          directPayoutsQueued++;
        }
      }
    }
  }

  // 9. backing settlement + economy_epochs
  const backingResult = await settleBackingMarketsForMatch(sql, input.matchId, input.state, now, {
    outcomeStatus: outcome.status,
    accountsPreLocked: Boolean(extReg?.has_economy_accounts),
    directSettlement: input.directBackingSettlement,
  });
  if (extReg?.has_economy_epochs && backingResult.markets.length === 0) {
    await sql.query(
      `SELECT start_at::text
       FROM economy_epochs
       WHERE start_at >= $1
       ORDER BY start_at DESC
       LIMIT 1
       FOR UPDATE`,
      [exchangeEpochFor(now)],
    );
  }

  return {
    alreadySettled: false,
    outcome: {
      ...outcome,
      ...(directPayoutsQueued > 0 || input.requireEmbeddedPayoutWallets ? { directPayoutsQueued } : {}),
    },
  };
}

/**
 * Releases the active jailed human player cleanly after burning a global Boardwalk Exchange
 * Get Out of Jail Free card without charging the $50 MM bail fine or altering virtual deck cards.
 */
export function releasePlayerWithExchangeJailCard(
  state: GameState,
  userId: string,
  now: number,
): { ok: true; state: GameState } | { ok: false; error: string } {
  if (state.phase === "lobby" || state.phase === "game_over") {
    return { ok: false, error: "Game is not active" };
  }
  const active = state.players[state.currentPlayerIndex];
  if (!active || active.id !== userId || active.isBot) {
    return { ok: false, error: "Not your turn" };
  }
  if (state.phase !== "jail_turn" || !active.inJail || active.bankrupt) {
    return { ok: false, error: "Not in jail" };
  }

  const next = structuredClone(state);
  const player = next.players[next.currentPlayerIndex]!;
  player.inJail = false;
  player.jailTurns = 0;
  next.phase = "awaiting_roll";
  next.lastUpdated = now;
  next.lastPath = null;
  next.revision = (state.revision ?? 0) + 1;
  next.turnDeadline = now + SHOT_CLOCK_MS;
  if (next.automaticTurn?.playerId === userId) {
    next.automaticTurn = null;
  }
  next.seq += 1;
  next.log.unshift({
    id: next.seq,
    at: now,
    text: `${player.name} burns a Boardwalk Exchange Get Out of Jail Free card and is free.`,
  });
  if (next.log.length > 100) next.log.length = 100;

  return { ok: true, state: next };
}
