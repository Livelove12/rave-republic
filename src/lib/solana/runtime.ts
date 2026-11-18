// Practice-only ledger. No RPC submissions, SPL transfers, or real signatures.
import { applyQuoteToBalances, quoteAdvance, settleAdvance } from "../economy/advance.ts";
import { TIERS, type StakeTier } from "../rave/constants.ts";
import { computePayouts, matchPot, type Payout } from "../rave/settlement.ts";
import type { GameState } from "../game/types.ts";
import { GC_MINT, PROGRAM_ID, TREASURY_PDA, playerPda, roomPda, signatureFrom } from "./encoding.ts";

export type IxName =
  | "InitializePlayer"
  | "CreateRoom"
  | "JoinRoom"
  | "LeaveRoom"
  | "ExpireRoom"
  | "StartMatch"
  | "SettleMatch"
  | "FaucetDenied"
  | "BorrowDenied"
  | "TakeAdvance"
  | "SettleAdvance";

export interface ChainTx {
  signature: string;
  slot: number;
  ix: IxName;
  programId: string;
  mint: string;
  signer: string;
  accounts: string[];
  data: Record<string, string | number | boolean | null>;
  gcDelta: number;
  memo: string;
}

export interface PlayerBalances {
  userId: string;
  pubkey: string;
  gc: number;
  locked: number;
  borrowed: number;
}

export type ApplyOk<T> = { ok: true } & T;
export type ApplyErr = { ok: false; error: string };
export type Apply<T> = ApplyOk<T> | ApplyErr;

let slotSeq = 1;

export function nextSlot(): number {
  slotSeq += 1;
  return slotSeq;
}

export function setSlot(n: number) {
  slotSeq = n;
}

function tx(ix: IxName, signer: string, accounts: string[], data: ChainTx["data"], gcDelta: number, memo: string, slot: number): ChainTx {
  return {
    signature: signatureFrom(`${slot}:${ix}:${signer}:${JSON.stringify(data)}`),
    slot,
    ix,
    programId: PROGRAM_ID,
    mint: GC_MINT,
    signer,
    accounts,
    data,
    gcDelta,
    memo,
  };
}

export function applyInitializePlayer(p: PlayerBalances | null, userId: string, starterGc: number, slot: number): Apply<{ player: PlayerBalances; chain: ChainTx }> {
  if (p) return { ok: false, error: "Player account already initialized" };
  const pubkey = playerPda(userId);
  const player: PlayerBalances = { userId, pubkey, gc: starterGc, locked: 0, borrowed: 0 };
  return {
    ok: true,
    player,
    chain: tx("InitializePlayer", pubkey, [pubkey, GC_MINT], { amount: starterGc }, starterGc, `Mint ${starterGc} GC starter`, slot),
  };
}

export function applyJoin(player: PlayerBalances, entryGc: number, slot: number, roomId: string): Apply<{ player: PlayerBalances; vaultDelta: number; chain: ChainTx }> {
  if (player.borrowed > 0 && entryGc > 0) {
    return { ok: false, error: "Borrowed GC cannot enter a stake pool" };
  }
  const spendable = player.gc - player.locked;
  if (spendable < entryGc) return { ok: false, error: "Not enough GC for this door" };
  const next: PlayerBalances = { ...player, gc: player.gc - entryGc, locked: player.locked };
  return {
    ok: true,
    player: next,
    vaultDelta: entryGc,
    chain: tx(
      "JoinRoom",
      player.pubkey,
      [player.pubkey, roomPda(roomId), GC_MINT],
      { roomId, amount: entryGc },
      -entryGc,
      entryGc ? `Lock ${entryGc} GC into room vault` : "Seat claimed (street)",
      slot,
    ),
  };
}

export function applyLeave(player: PlayerBalances, refundGc: number, slot: number, roomId: string): Apply<{ player: PlayerBalances; vaultDelta: number; chain: ChainTx }> {
  const next: PlayerBalances = { ...player, gc: player.gc + refundGc };
  return {
    ok: true,
    player: next,
    vaultDelta: -refundGc,
    chain: tx(
      "LeaveRoom",
      player.pubkey,
      [player.pubkey, roomPda(roomId), GC_MINT],
      { roomId, amount: refundGc },
      refundGc,
      refundGc ? `Refund ${refundGc} GC` : "Left the room",
      slot,
    ),
  };
}

export function applyExpireRefunds(
  seated: PlayerBalances[],
  entryGc: number,
  slot: number,
  roomId: string,
): Apply<{ players: PlayerBalances[]; chain: ChainTx }> {
  const players = seated.map((p) => ({ ...p, gc: p.gc + entryGc }));
  return {
    ok: true,
    players,
    chain: tx(
      "ExpireRoom",
      TREASURY_PDA,
      [roomPda(roomId), TREASURY_PDA],
      { roomId, refunded: seated.length * entryGc },
      0,
      "Room expired — stake returned",
      slot,
    ),
  };
}

export function applyStartMatch(slot: number, roomId: string, signer: string): Apply<{ chain: ChainTx }> {
  return {
    ok: true,
    chain: tx("StartMatch", signer, [roomPda(roomId), signer], { roomId }, 0, "Match accounts locked", slot),
  };
}

export interface SettlementPatch {
  payouts: Payout[];
  pot: number;
  house: number;
  credited: Array<{ userId: string; gc: number }>;
  chain: ChainTx;
}

/** Only humans receive GC. Street mints from the protocol; paid tiers split the vault. */
export function applySettleMatch(
  state: GameState,
  tier: StakeTier,
  slot: number,
  roomId: string,
): Apply<SettlementPatch> {
  const payouts = computePayouts(state, tier);
  const { pot, house } = matchPot(
    tier,
    payouts.filter((p) => !p.isBot).length,
  );
  const credited = payouts.filter((p) => !p.isBot && p.gc > 0).map((p) => ({ userId: p.userId, gc: p.gc }));
  const def = TIERS[tier];
  const minted = def.protocolPool > 0 ? pot + house : 0;
  return {
    ok: true,
    payouts,
    pot,
    house,
    credited,
    chain: tx(
      "SettleMatch",
      TREASURY_PDA,
      [roomPda(roomId), GC_MINT, TREASURY_PDA],
      { roomId, pot, house, minted, humans: credited.length },
      minted,
      minted ? `Protocol mint ${minted} GC · pot ${pot}` : `Vault split pot ${pot} · house ${house}`,
      slot,
    ),
  };
}

export function applyBorrowDenied(slot: number, signer: string): ApplyErr {
  void slot;
  void signer;
  return { ok: false, error: "Real-token overdrafts require eligible game-wallet funds and reviewed custody; they are not live." };
}

export function applyTakeAdvance(
  player: PlayerBalances,
  slot: number,
  roomId: string,
): Apply<{ player: PlayerBalances; extraMm: number; principal: number; fee: number; chain: ChainTx }> {
  const recursive = assertNoRecursiveBorrow(player);
  if (recursive) return recursive;
  const quote = quoteAdvance(player.gc, player.locked, player.borrowed);
  if (!quote.ok) return quote;
  const next = applyQuoteToBalances(player, quote);
  const playerNext: PlayerBalances = { ...player, ...next };
  return {
    ok: true,
    player: playerNext,
    extraMm: quote.extraMm,
    principal: quote.principal,
    fee: quote.fee,
    chain: tx(
      "TakeAdvance",
      player.pubkey,
      [player.pubkey, roomPda(roomId), GC_MINT],
      { roomId, principal: quote.principal, fee: quote.fee, extraMm: quote.extraMm },
      0,
      `Advance ${quote.principal} GC · fee ${quote.fee}`,
      slot,
    ),
  };
}

export function applySettleAdvance(
  player: PlayerBalances,
  principal: number,
  fee: number,
  slot: number,
  roomId: string,
): Apply<{ player: PlayerBalances; chain: ChainTx }> {
  if (principal < 0 || fee < 0) return { ok: false, error: "Invalid advance settlement" };
  const total = principal + fee;
  const next = settleAdvance(player, principal, fee);
  const playerNext: PlayerBalances = { ...player, ...next };
  return {
    ok: true,
    player: playerNext,
    chain: tx(
      "SettleAdvance",
      player.pubkey,
      [player.pubkey, roomPda(roomId), GC_MINT, TREASURY_PDA],
      { roomId, principal, fee },
      -total,
      `Settle advance ${principal} GC · fee ${fee}`,
      slot,
    ),
  };
}

export function assertNoRecursiveBorrow(player: PlayerBalances): ApplyErr | null {
  if (player.borrowed > 0 && player.locked > 0) {
    return { ok: false, error: "Borrowed GC cannot be used as collateral" };
  }
  return null;
}
