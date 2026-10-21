import { UNLOCKS } from "./unlocks.ts";

export const PROTOCOL_ADVANCE = {
  id: "protocol-advance-v1",
  maxBps: 2000, // 20% of spendable GC
  feeBps: 800, // 8% fee on principal
  mmPerGc: 1, // extra starting MM = principal (engine does not know GC)
} as const;

export type AdvanceQuoteOk = {
  ok: true;
  principal: number;
  fee: number;
  extraMm: number;
  totalLock: number;
};
export type AdvanceQuoteErr = { ok: false; error: string };
export type AdvanceQuote = AdvanceQuoteOk | AdvanceQuoteErr;

export function spendableGc(gc: number, locked: number): number {
  return Math.max(0, gc - locked);
}

function feeOn(principal: number): number {
  return Math.floor((principal * PROTOCOL_ADVANCE.feeBps) / 10_000);
}

/** Floor principal to integer GC. Fee = floor(principal * feeBps / 10000). */
export function quoteAdvance(gc: number, locked: number, borrowed: number): AdvanceQuote {
  if (borrowed > 0) return { ok: false, error: "Advance already open" };
  if (gc < UNLOCKS.borrow) return { ok: false, error: "Advance unlocks at 1,000 GC" };

  const spendable = spendableGc(gc, locked);
  let principal = Math.floor((spendable * PROTOCOL_ADVANCE.maxBps) / 10_000);
  if (principal <= 0) return { ok: false, error: "Nothing to advance" };

  let fee = feeOn(principal);
  while (principal > 0 && spendable < principal + fee) {
    principal -= 1;
    fee = feeOn(principal);
  }
  if (principal <= 0) return { ok: false, error: "Nothing to advance" };

  const extraMm = principal * PROTOCOL_ADVANCE.mmPerGc;
  return { ok: true, principal, fee, extraMm, totalLock: principal + fee };
}

export function applyQuoteToBalances(
  player: { gc: number; locked: number; borrowed: number },
  quote: { principal: number; fee: number },
): { gc: number; locked: number; borrowed: number } {
  const principal = Math.max(0, Math.floor(quote.principal));
  const fee = Math.max(0, Math.floor(quote.fee));
  const totalLock = principal + fee;
  return {
    gc: player.gc,
    locked: player.locked + totalLock,
    borrowed: player.borrowed + principal,
  };
}

export function settleAdvance(
  player: { gc: number; locked: number; borrowed: number },
  principal: number,
  fee: number,
): { gc: number; locked: number; borrowed: number } {
  const p = Math.max(0, Math.floor(principal));
  const f = Math.max(0, Math.floor(fee));
  const total = p + f;
  return {
    gc: Math.max(0, player.gc - total),
    locked: Math.max(0, player.locked - total),
    borrowed: Math.max(0, player.borrowed - p),
  };
}

/** Unlock without debiting GC — match never started. No fee, no mint. */
export function voidAdvance(
  player: { gc: number; locked: number; borrowed: number },
  principal: number,
  fee: number,
): { gc: number; locked: number; borrowed: number } {
  const p = Math.max(0, Math.floor(principal));
  const f = Math.max(0, Math.floor(fee));
  const total = p + f;
  return {
    gc: player.gc,
    locked: Math.max(0, player.locked - total),
    borrowed: Math.max(0, player.borrowed - p),
  };
}
