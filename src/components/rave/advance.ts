import { quoteAdvance } from "@/lib/economy/advance.ts";
import type { SeatView, WalletView } from "@/lib/rave/types.ts";

/** Extra fields another agent may attach. Keep optional so UI compiles either way. */
export type WalletAdvance = WalletView & {
  advancePrincipal?: number;
  advanceFee?: number;
  advanceUnlockAt?: number;
  advanceMaxBps?: number;
  advanceFeeBps?: number;
};

const DEFAULT_UNLOCK = 0;
const DEFAULT_MAX_BPS = 2000; // 20%
const DEFAULT_FEE_BPS = 200; // 2%

export function asAdvance(wallet: WalletView): WalletAdvance {
  return wallet as WalletAdvance;
}

export function advanceUnlockAt(wallet: WalletView): number {
  return asAdvance(wallet).advanceUnlockAt ?? DEFAULT_UNLOCK;
}

export function canDrawAdvance(wallet: WalletView): boolean {
  return quoteAdvance(wallet.gc, wallet.locked, wallet.borrowed).ok;
}

export function spendableGc(wallet: WalletView): number {
  return Math.max(0, wallet.gc - (wallet.locked ?? 0));
}

export function advanceQuote(wallet: WalletView): {
  principal: number;
  fee: number;
  maxBps: number;
  feeBps: number;
  open: boolean;
} {
  const w = asAdvance(wallet);
  const maxBps = w.advanceMaxBps ?? DEFAULT_MAX_BPS;
  const feeBps = w.advanceFeeBps ?? DEFAULT_FEE_BPS;
  const openPrincipal = w.advancePrincipal ?? 0;
  const open = openPrincipal > 0 || wallet.borrowed > 0;
  if (open) {
    const principal = openPrincipal || wallet.borrowed;
    const fee = w.advanceFee ?? Math.floor((principal * feeBps) / 10_000);
    return { principal, fee, maxBps, feeBps, open: true };
  }
  const quoted = quoteAdvance(wallet.gc, wallet.locked, wallet.borrowed);
  if (quoted.ok) {
    return { principal: quoted.principal, fee: quoted.fee, maxBps, feeBps, open: false };
  }
  const principal = Math.floor(wallet.gc * maxBps / 10_000);
  const fee = Math.floor((principal * feeBps) / 10_000);
  return { principal, fee, maxBps, feeBps, open: false };
}

export function formatGc(n: number): string {
  return n.toLocaleString("en-US");
}

/** Attach `advance: true` at runtime without tripping older API typings. */
export function withAdvance<T extends Record<string, unknown>>(base: T, on: boolean): T & { advance: boolean } {
  return { ...base, advance: on };
}

export function seatAdvanceDrawn(seat: SeatView): boolean {
  const s = seat as SeatView & {
    advance?: boolean;
    drewAdvance?: boolean;
    advanceGc?: number;
    advancePrincipal?: number;
  };
  if (s.advance === true || s.drewAdvance === true) return true;
  if ((s.advanceGc ?? 0) > 0 || (s.advancePrincipal ?? 0) > 0) return true;
  return false;
}
