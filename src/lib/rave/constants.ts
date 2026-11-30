import type { TokenId } from "../game/types.ts";

export type StakeTier = "street" | "club" | "warehouse" | "mainstage";
export type Ruleset = "classic" | "jackpot";
export type RoomStatus = "open" | "live" | "settled" | "expired" | "cancelled";

export interface TierDef {
  id: StakeTier;
  label: string;
  blurb: string;
  entryGc: number;
  /** Protocol emission for 0-entry rooms; otherwise 0 and the pot is player entry. */
  protocolPool: number;
  minGcToEnter: number;
  houseBps: number;
}

export const TIERS: Record<StakeTier, TierDef> = {
  street: {
    id: "street",
    label: "Street",
    blurb: "Zero entry. Protocol drip. Learn the floor.",
    entryGc: 0,
    protocolPool: 40,
    minGcToEnter: 0,
    houseBps: 0,
  },
  club: {
    id: "club",
    label: "Club",
    blurb: "50 GC on the door. Pot is player-funded.",
    entryGc: 50,
    protocolPool: 0,
    minGcToEnter: 50,
    houseBps: 500,
  },
  warehouse: {
    id: "warehouse",
    label: "Warehouse",
    blurb: "200 GC. Serious night.",
    entryGc: 200,
    protocolPool: 0,
    minGcToEnter: 200,
    houseBps: 500,
  },
  mainstage: {
    id: "mainstage",
    label: "Mainstage",
    blurb: "500 GC. Status room.",
    entryGc: 500,
    protocolPool: 0,
    minGcToEnter: 500,
    houseBps: 400,
  },
};

export const STARTER_GC = 100;
/** Pretend door stake for the no-account demo. Never moves GC or SOL. */
export const DEMO_STAKE = 100;
/** Waiting-room creator inactivity window, refreshed only by real room activity. */
export const ROOM_TTL_MS = 5 * 60_000;
export const PROTOCOL_USER = "protocol";
export const BOT_NAMES = ["Vega", "Orion", "Nyx", "Helix"];
export const TOKENS_CYCLE: TokenId[] = ["hat", "car", "dog", "cat", "rocket", "diamond", "skull"];
export const ADVANCE_DEFAULT = false;

export const RULESETS: Record<Ruleset, { label: string; jackpot: boolean; auctions: boolean }> = {
  classic: { label: "Classic floor", jackpot: true, auctions: true },
  jackpot: { label: "Afters jackpot", jackpot: true, auctions: true },
};

export const TIER_ORDER: StakeTier[] = ["street", "club", "warehouse", "mainstage"];

export function makeRoomCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  let s = "";
  for (let i = 0; i < 6; i++) s += chars[bytes[i]! % chars.length]!;
  return s;
}
