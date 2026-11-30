import type { HouseRules } from "./types.ts";

export interface HouseRuleSettings {
  housesPerHotel: 4 | 5;
  totalHouses: 12 | 32 | 60 | 88;
  totalHotels: 4 | 12 | 16 | 22;
  freeParking: 0 | 250 | 500 | "tax";
  initialCash: 500 | 1000 | 1500 | 2000;
  salary: 0 | 100 | 200 | 400;
  incomeTaxRate: 0 | 5 | 10 | 15;
  incomeTaxAmount: 0 | 100 | 200 | 400;
  luxuryTax: 0 | 75 | 150 | 200 | 300;
  maxJailTurns: 1 | 2 | 3 | 4;
  bail: 0 | 50 | 100 | 200;
  mortgageRate: 0 | 5 | 10 | 20;
  dealtAtStart: 0 | 2 | 4 | "all";
  bidToStart: boolean;
  evenBuild: boolean;
  doubleGo: boolean;
  auctionBankrupt: boolean;
  forcedAuctions: boolean;
  turnLimit: number;
  bankruptcyLimit: number;
  speedBlitz?: boolean;
}

export const OFFICIAL_RULES: HouseRuleSettings = {
  housesPerHotel: 5,
  totalHouses: 32,
  totalHotels: 12,
  freeParking: 0,
  initialCash: 1500,
  salary: 200,
  incomeTaxRate: 10,
  incomeTaxAmount: 200,
  luxuryTax: 75,
  maxJailTurns: 3,
  bail: 50,
  mortgageRate: 10,
  dealtAtStart: 0,
  bidToStart: false,
  evenBuild: true,
  doubleGo: false,
  auctionBankrupt: true,
  forcedAuctions: true,
  turnLimit: 0,
  bankruptcyLimit: 0,
};

export const DEMO_RULES: HouseRuleSettings = {
  ...OFFICIAL_RULES,
  freeParking: "tax",
  luxuryTax: 200,
};

function oneOf<T>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

export function parseHouseRules(raw: unknown): HouseRuleSettings {
  const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const turn = Number(o.turnLimit);
  return {
    housesPerHotel: oneOf(o.housesPerHotel, [4, 5] as const, OFFICIAL_RULES.housesPerHotel),
    totalHouses: oneOf(o.totalHouses, [12, 32, 60, 88] as const, OFFICIAL_RULES.totalHouses),
    totalHotels: oneOf(o.totalHotels, [4, 12, 16, 22] as const, OFFICIAL_RULES.totalHotels),
    freeParking: oneOf(o.freeParking, [0, 250, 500, "tax"] as const, OFFICIAL_RULES.freeParking),
    initialCash: oneOf(o.initialCash, [500, 1000, 1500, 2000] as const, OFFICIAL_RULES.initialCash),
    salary: oneOf(o.salary, [0, 100, 200, 400] as const, OFFICIAL_RULES.salary),
    incomeTaxRate: oneOf(o.incomeTaxRate, [0, 5, 10, 15] as const, OFFICIAL_RULES.incomeTaxRate),
    incomeTaxAmount: oneOf(o.incomeTaxAmount, [0, 100, 200, 400] as const, OFFICIAL_RULES.incomeTaxAmount),
    luxuryTax: oneOf(o.luxuryTax, [0, 75, 150, 200, 300] as const, OFFICIAL_RULES.luxuryTax),
    maxJailTurns: oneOf(o.maxJailTurns, [1, 2, 3, 4] as const, OFFICIAL_RULES.maxJailTurns),
    bail: oneOf(o.bail, [0, 50, 100, 200] as const, OFFICIAL_RULES.bail),
    mortgageRate: oneOf(o.mortgageRate, [0, 5, 10, 20] as const, OFFICIAL_RULES.mortgageRate),
    dealtAtStart: o.speedBlitz === true ? 2 : oneOf(o.dealtAtStart, [0, 2, 4, "all"] as const, OFFICIAL_RULES.dealtAtStart),
    bidToStart: typeof o.bidToStart === "boolean" ? o.bidToStart : OFFICIAL_RULES.bidToStart,
    evenBuild: typeof o.evenBuild === "boolean" ? o.evenBuild : OFFICIAL_RULES.evenBuild,
    doubleGo: typeof o.doubleGo === "boolean" ? o.doubleGo : OFFICIAL_RULES.doubleGo,
    auctionBankrupt: typeof o.auctionBankrupt === "boolean" ? o.auctionBankrupt : OFFICIAL_RULES.auctionBankrupt,
    forcedAuctions: o.speedBlitz === true || (typeof o.forcedAuctions === "boolean" ? o.forcedAuctions : OFFICIAL_RULES.forcedAuctions),
    turnLimit: Number.isFinite(turn) ? Math.max(0, Math.min(200, Math.round(turn))) : 0,
    bankruptcyLimit: oneOf(o.bankruptcyLimit, [0, 1, 2, 3, 4], 0),
    speedBlitz: o.speedBlitz === true,
  };
}

export function rulesStamp(rules: HouseRuleSettings): string {
  return JSON.stringify(parseHouseRules(rules));
}

export function toEngineRules(s: HouseRuleSettings): HouseRules {
  const rules = parseHouseRules(s);
  return {
    freeParkingJackpot: rules.freeParking === "tax",
    auctions: rules.forcedAuctions,
    doubleGo: rules.doubleGo,
    housesPerHotel: rules.housesPerHotel,
    totalHouses: rules.totalHouses,
    totalHotels: rules.totalHotels,
    freeParking: rules.freeParking,
    initialCash: rules.initialCash,
    salary: rules.salary,
    incomeTaxRate: rules.incomeTaxRate,
    incomeTaxAmount: rules.incomeTaxAmount,
    luxuryTax: rules.luxuryTax,
    maxJailTurns: rules.maxJailTurns,
    bail: rules.bail,
    mortgageRate: rules.mortgageRate,
    dealtAtStart: rules.dealtAtStart,
    bidToStart: rules.bidToStart,
    evenBuild: rules.evenBuild,
    auctionBankrupt: rules.auctionBankrupt,
    forcedAuctions: rules.forcedAuctions,
    turnLimit: rules.turnLimit,
    bankruptcyLimit: rules.bankruptcyLimit,
    speedBlitz: rules.speedBlitz,
  };
}
