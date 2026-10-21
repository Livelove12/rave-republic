/** Mulberry32 — deterministic, seedable, unbiased enough for dice. */
export function nextUnit(rng: number): { rng: number; unit: number } {
  let t = (rng + 0x6d2b79f5) | 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  const next = t | 0;
  return { rng: next, unit: ((t ^ (t >>> 14)) >>> 0) / 4294967296 };
}

export function nextInt(rng: number, n: number): { rng: number; value: number } {
  const r = nextUnit(rng);
  return { rng: r.rng, value: Math.floor(r.unit * n) };
}

export function nextDie(rng: number): { rng: number; value: number } {
  const r = nextInt(rng, 6);
  return { rng: r.rng, value: r.value + 1 };
}

export function shuffleInPlace<T>(items: T[], rng: number): number {
  for (let i = items.length - 1; i > 0; i--) {
    const r = nextInt(rng, i + 1);
    rng = r.rng;
    const j = r.value;
    const tmp = items[i]!;
    items[i] = items[j]!;
    items[j] = tmp;
  }
  return rng;
}

export function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h | 0;
}
