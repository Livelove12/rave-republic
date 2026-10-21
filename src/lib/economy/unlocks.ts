/** GC is the only progression gate. Thresholds are protocol constants. */

export const UNLOCKS = {
  street: 0,
  club: 50,
  warehouse: 200,
  mainstage: 500,
  customHost: 400,
  borrow: 1000,
  banker1: 2500,
  banker2: 5000,
  banker3: 10000,
} as const;

export function bankerTier(gc: number): 0 | 1 | 2 | 3 {
  if (gc >= UNLOCKS.banker3) return 3;
  if (gc >= UNLOCKS.banker2) return 2;
  if (gc >= UNLOCKS.banker1) return 1;
  return 0;
}

export function canEnterTier(gc: number, minGc: number): boolean {
  return gc >= minGc;
}

export function canHostCustom(gc: number): boolean {
  return gc >= UNLOCKS.customHost;
}

export function canBorrow(gc: number): boolean {
  return gc >= UNLOCKS.borrow;
}

export function reputationDelta(rank: number, win: boolean): number {
  if (win) return 12;
  if (rank === 2) return 5;
  if (rank === 3) return 2;
  return 1;
}
