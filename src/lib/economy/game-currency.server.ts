import type { Sql } from "../db.ts";
import { STARTING_CASH, type GameState } from "../game/types.ts";
import { ECONOMY_POLICY } from "./policy.ts";
import { displayUsd } from "./wager-values.ts";
import { readBasketAccount } from "./basket-account.server.ts";
import { addUsd, exactUsd, lotUsd, type ExactUsd } from "./basket-values.ts";
import { wagerTerms } from "./wagers.server.ts";
import { loadUsernamesById } from "../rave/player-identity.server.ts";
import { gameMoneyPostings, gameUsdReference, gameplayBalances, nextGameBalances, openingGameBalances, playerAccount, sameBalances,
  type GameBalances, type GameMoneyPosting, type GameUsdReference } from "./game-currency.ts";

type Database = Pick<Sql, "query">;
interface JournalPayload {
  actorId: string; action: unknown; before: GameBalances; balances: GameBalances; postings: GameMoneyPosting[];
}
const decode = <T>(value: unknown): T => typeof value === "string" ? JSON.parse(value) : value as T;
function time(now: number) { if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid journal time"); }

/** Caller owns the existing match/room transaction. No external network calls,
 * swaps, token credits or withdrawals are performed by the game journal. */
export async function initializeGameCurrency(sql: Database, matchId: string, now: number): Promise<void> {
  time(now);
  const [match] = await sql.query<{ room_id: string; state: unknown; action_revision: number }>("SELECT room_id,state,action_revision FROM matches WHERE id=$1 FOR UPDATE", [matchId]);
  if (!match || Number(match.action_revision) !== 0) throw new Error("Currency terms must be locked at game start");
  const terms = await wagerTerms(sql, match.room_id);
  if (!terms) throw new Error("Verified USD game required");
  const state = decode<GameState>(match.state);
  if (state.players.length < 2 || state.players.length > 5) throw new Error("Invalid funded player count");
  const deposits = await sql.query<{ user_id: string; usd_micros: string }>("SELECT user_id,usd_micros::text FROM wager_deposits WHERE room_id=$1", [match.room_id]);
  if (deposits.length !== state.players.length || state.players.some(player => !deposits.some(d => d.user_id === player.id && d.usd_micros === terms.entry_usd_micros))) throw new Error("Every initial Monopoly balance must have a verified equal-USD entry");
  const balances = openingGameBalances(state);
  await sql.query("INSERT INTO match_currency_terms(match_id,room_id,entry_usd_micros,starting_units,version,created_at) VALUES ($1,$2,$3,$4,'monopoly-reference-v1',$5) ON CONFLICT DO NOTHING", [matchId, match.room_id, terms.entry_usd_micros, STARTING_CASH, now]);
  const [locked] = await sql.query<{ same: boolean }>("SELECT room_id=$2 AND entry_usd_micros=$3::numeric AND starting_units=$4 AS same FROM match_currency_terms WHERE match_id=$1", [matchId, match.room_id, terms.entry_usd_micros, STARTING_CASH]);
  if (!locked?.same) throw new Error("Game conversion terms conflict");
  await append(sql, matchId, 0, "start", { actorId: state.hostId, action: { type: "start" }, before: {}, balances, postings: gameMoneyPostings({}, balances, terms.entry_usd_micros) }, now);
}

async function append(sql: Database, matchId: string, revision: number, operationId: string, payload: JournalPayload, now: number): Promise<boolean> {
  const rows = await sql.query("INSERT INTO match_money_journal(match_id,action_revision,operation_id,payload,created_at) VALUES ($1,$2,$3,$4::jsonb,$5) ON CONFLICT DO NOTHING RETURNING match_id", [matchId, revision, operationId, JSON.stringify(payload), now]);
  if (rows.length) return true;
  const [previous] = await sql.query<{ same: boolean }>("SELECT action_revision=$2 AND operation_id=$3 AND payload=$4::jsonb AS same FROM match_money_journal WHERE match_id=$1 AND (action_revision=$2 OR operation_id=$3)", [matchId, revision, operationId, JSON.stringify(payload)]);
  if (!previous?.same) throw new Error("Game money journal replay conflict");
  return false;
}

/** Runs BEFORE the authoritative state/revision update in mutateMatch, sharing
 * its lock, event and action-receipt commit. Never takes browser balances. */
export async function recordGameCurrency(sql: Database, input: {
  matchId: string; revision: number; operationId: string; actorId: string; action: unknown;
  before: GameState; after: GameState; now: number;
}): Promise<boolean> {
  time(input.now);
  if (!Number.isSafeInteger(input.revision) || input.revision < 1) throw new Error("Invalid money journal revision");
  const [match] = await sql.query<{ state: unknown; action_revision: number }>("SELECT state,action_revision FROM matches WHERE id=$1 FOR UPDATE", [input.matchId]);
  const [terms] = await sql.query<{ entry_usd_micros: string }>("SELECT entry_usd_micros::text FROM match_currency_terms WHERE match_id=$1", [input.matchId]);
  if (!match || !terms) throw new Error("Locked game conversion terms are missing");
  const [prior] = await sql.query<{ payload: unknown }>("SELECT payload FROM match_money_journal WHERE match_id=$1 AND action_revision=$2", [input.matchId, input.revision - 1]);
  if (!prior) throw new Error("Game money journal revision gap");
  const before = decode<JournalPayload>(prior.payload).balances;
  const balances = nextGameBalances(before, input.before, input.after);
  const payload: JournalPayload = { actorId: input.actorId, action: input.action, before, balances, postings: gameMoneyPostings(before, balances, terms.entry_usd_micros) };
  const [existing] = await sql.query<{ same: boolean }>("SELECT action_revision=$2 AND operation_id=$3 AND payload=$4::jsonb AS same FROM match_money_journal WHERE match_id=$1 AND (action_revision=$2 OR operation_id=$3)", [input.matchId, input.revision, input.operationId, JSON.stringify(payload)]);
  if (existing) {
    if (!existing.same) throw new Error("Game money journal replay conflict");
    return false;
  }
  if (Number(match.action_revision) !== input.revision - 1 || !sameBalances(gameplayBalances(decode<GameState>(match.state)), gameplayBalances(input.before))) throw new Error("Stale game money journal state");
  return append(sql, input.matchId, input.revision, input.operationId, payload, input.now);
}

export interface GameWalletView {
  revision: number; startingUnits: number; entryUsd: string; contributionUsd: string; poolUsd: string;
  players: Array<{ id: string; name: string; username?: string; monopolyUnits: string; usdReference: GameUsdReference }>;
  assets: Array<{ network: string; mint: string; symbol: string; decimals: number; depositedAtoms: string; refundReservedAtoms: string; refundedAtoms: string; retainedAtoms: string; withdrawalReservedAtoms: string; withdrawnAtoms: string }>;
  bank: { capitalSupplyBps: number; netGameUnits: string; usdReference: GameUsdReference; backingStatus: "not-verified" };
  entitlement: { status: "awaiting-verifier" | "not-configured" | "verified"; eligibleUsd: ExactUsd | null };
  withdrawals: { status: "disabled"; platformFeeUsd: string; pending: number; completed: number };
}

/** Uses the immutable snapshot for THIS revision, not a newer mutable balance
 * observed between reads. No mint atom amounts are ever added across assets. */
export async function readGameWallet(sql: Database, matchId: string, userId: string, state: GameState, revision: number): Promise<GameWalletView | null> {
  const [terms] = await sql.query<{ room_id: string; entry_usd_micros: string }>("SELECT room_id,entry_usd_micros::text FROM match_currency_terms WHERE match_id=$1", [matchId]);
  if (!terms) return null; // No invented historical opening balances/backfill.
  if (!state.players.some(player => player.id === userId)) throw new Error("Not a game wallet participant");
  const [journal] = await sql.query<{ payload: unknown }>("SELECT payload FROM match_money_journal WHERE match_id=$1 AND action_revision=$2", [matchId, revision]);
  if (!journal) throw new Error("Game wallet journal is incomplete");
  const balances = decode<JournalPayload>(journal.payload).balances;
  const frame = gameplayBalances(state);
  if (!sameBalances(frame, Object.fromEntries(Object.keys(frame).map(key => [key, balances[key]!])))) throw new Error("Game wallet does not match this state revision");
  const assets = await sql.query<GameWalletView["assets"][number]>(`SELECT d.network,d.mint,d.symbol,d.decimals,
    sum(d.token_atoms)::text AS "depositedAtoms",
    coalesce(sum(d.token_atoms) FILTER (WHERE r.status IS NOT NULL AND r.status<>'confirmed'),0)::text AS "refundReservedAtoms",
    coalesce(sum(d.token_atoms) FILTER (WHERE r.status='confirmed'),0)::text AS "refundedAtoms",
    sum(coalesce(w.reserved,0))::text AS "withdrawalReservedAtoms",sum(coalesce(w.withdrawn,0))::text AS "withdrawnAtoms",
    (sum(d.token_atoms)-coalesce(sum(d.token_atoms) FILTER (WHERE r.status='confirmed'),0)-sum(coalesce(w.withdrawn,0)))::text AS "retainedAtoms"
    FROM wager_deposits d LEFT JOIN wager_refund_intents r ON r.deposit_id=d.id
    LEFT JOIN LATERAL (SELECT
      sum(i.atoms) FILTER(WHERE x.status IN ('queued','dispatching','submitted')) AS reserved,
      sum(i.atoms) FILTER(WHERE x.status='confirmed') AS withdrawn
      FROM basket_withdrawal_items i JOIN basket_withdrawals x ON x.id=i.withdrawal_id WHERE i.deposit_id=d.id) w ON true
    WHERE d.room_id=$1
    GROUP BY d.network,d.mint,d.symbol,d.decimals ORDER BY d.network,d.mint,d.symbol`, [terms.room_id]);
  const [contributions] = await sql.query<{ own: string }>("SELECT coalesce(sum(usd_micros),0)::text AS own FROM wager_deposits WHERE room_id=$1 AND user_id=$2", [terms.room_id, userId]);
  const [settlement] = await sql.query("SELECT 1 FROM wager_settlement_intents WHERE match_id=$1", [matchId]);
  const [verified] = await sql.query("SELECT 1 FROM basket_settlement_receipts WHERE match_id=$1", [matchId]);
  const basket = verified ? await readBasketAccount(sql, userId, matchId) : null;
  const retained = await sql.query<{ atoms: string; usd: string; remaining: string }>(`SELECT d.token_atoms::text AS atoms,d.usd_micros::text AS usd,
    (CASE WHEN r.status='confirmed' THEN 0 ELSE d.token_atoms END-coalesce((SELECT sum(i.atoms) FROM basket_withdrawal_items i JOIN basket_withdrawals x ON x.id=i.withdrawal_id WHERE i.deposit_id=d.id AND x.status='confirmed'),0))::text AS remaining
    FROM wager_deposits d LEFT JOIN wager_refund_intents r ON r.deposit_id=d.id WHERE d.room_id=$1`, [terms.room_id]);
  const retainedUsd = retained.reduce((sum, lot) => addUsd(sum, lotUsd(lot.remaining, lot.atoms, lot.usd)), exactUsd(0n));
  const usernames = await loadUsernamesById(sql, state.players.filter(p => !p.isBot).map(p => p.id));
  return {
    revision, startingUnits: STARTING_CASH, entryUsd: displayUsd(terms.entry_usd_micros), contributionUsd: displayUsd(contributions!.own), poolUsd: retainedUsd.display,
    players: state.players.map(player => ({ id: player.id, name: player.name, ...(usernames[player.id] || player.username ? { username: usernames[player.id] ?? player.username } : {}), monopolyUnits: balances[playerAccount(player.id)]!, usdReference: gameUsdReference(balances[playerAccount(player.id)]!, terms.entry_usd_micros) })),
    assets, bank: { capitalSupplyBps: ECONOMY_POLICY.bankSupplyReserveBps, netGameUnits: balances.bank!, usdReference: gameUsdReference(balances.bank!, terms.entry_usd_micros), backingStatus: "not-verified" },
    entitlement: { status: verified ? "verified" : settlement ? "awaiting-verifier" : "not-configured", eligibleUsd: basket?.availableReferenceUsd ?? null },
    withdrawals: { status: "disabled", platformFeeUsd: "0.30%", pending: basket?.withdrawals.filter(w => ["queued", "dispatching", "submitted"].includes(w.status)).length ?? 0,
      completed: basket?.withdrawals.filter(w => w.status === "confirmed").length ?? 0 },
  };
}
