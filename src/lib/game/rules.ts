import { groupIds, isOwnable, mortgageValue, RAILROADS, SPACES, unmortgageCost, UTILITIES } from "./board.ts";
import type { ColorGroup, GameState, Lot, Player, Space } from "./types.ts";

export function currentPlayer(g: GameState): Player {
  return g.players[g.currentPlayerIndex]!;
}

export function playerById(g: GameState, id: string): Player | undefined {
  return g.players.find((p) => p.id === id);
}

export function activePlayers(g: GameState): Player[] {
  return g.players.filter((p) => !p.bankrupt);
}

export function lotAt(g: GameState, spaceId: number): Lot | null {
  return g.lots[spaceId] ?? null;
}

export function ownedInGroup(g: GameState, ownerId: string, color: ColorGroup): number {
  return groupIds(color).filter((id) => g.lots[id]?.ownerId === ownerId).length;
}

export function hasMonopoly(g: GameState, ownerId: string, color: ColorGroup): boolean {
  const ids = groupIds(color);
  return ids.every((id) => g.lots[id]?.ownerId === ownerId);
}

export function groupHouses(g: GameState, color: ColorGroup): number[] {
  return groupIds(color).map((id) => g.lots[id]?.houses ?? 0);
}

export function countRailroads(g: GameState, ownerId: string): number {
  return RAILROADS.filter((id) => g.lots[id]?.ownerId === ownerId).length;
}

export function countUtilities(g: GameState, ownerId: string): number {
  return UTILITIES.filter((id) => g.lots[id]?.ownerId === ownerId).length;
}

export function buildingsOnGroup(g: GameState, color: ColorGroup): number {
  return groupHouses(g, color).reduce((a, b) => a + b, 0);
}

export function canBuildOn(g: GameState, playerId: string, spaceId: number): { ok: boolean; reason: string } {
  const space = SPACES[spaceId];
  const lot = g.lots[spaceId];
  if (!space || space.kind !== "property" || !space.color || !lot) {
    return { ok: false, reason: "Not a buildable property" };
  }
  if (lot.ownerId !== playerId) return { ok: false, reason: "You do not own this" };
  if (lot.mortgaged) return { ok: false, reason: "Mortgaged" };
  if (!hasMonopoly(g, playerId, space.color)) return { ok: false, reason: "Need a monopoly" };
  if (groupIds(space.color).some((id) => g.lots[id]?.mortgaged)) {
    return { ok: false, reason: "A property in this group is mortgaged" };
  }
  if (lot.houses >= 5) return { ok: false, reason: "Already a hotel" };
  const houses = groupHouses(g, space.color);
  const min = Math.min(...houses);
  if (g.houseRules.evenBuild !== false && lot.houses > min) return { ok: false, reason: "Even-build: develop the rest of the set first" };
  if (lot.houses === 4) {
    if (g.hotelsBank <= 0) return { ok: false, reason: "No hotels left in the bank" };
  } else if (g.housesBank <= 0) {
    return { ok: false, reason: "No houses left in the bank" };
  }
  if ((currentPlayer(g).id !== playerId ? playerById(g, playerId)?.cash : currentPlayer(g).cash) !== undefined) {
    const p = playerById(g, playerId);
    if (!p || p.cash < (space.houseCost ?? 0)) return { ok: false, reason: "Not enough cash" };
  }
  return { ok: true, reason: "" };
}

export function canSellBuilding(g: GameState, playerId: string, spaceId: number): { ok: boolean; reason: string } {
  const space = SPACES[spaceId];
  const lot = g.lots[spaceId];
  if (!space || space.kind !== "property" || !space.color || !lot) {
    return { ok: false, reason: "Not a property" };
  }
  if (lot.ownerId !== playerId) return { ok: false, reason: "You do not own this" };
  if (lot.houses <= 0) return { ok: false, reason: "No buildings" };
  const houses = groupHouses(g, space.color);
  const max = Math.max(...houses);
  if (g.houseRules.evenBuild !== false && lot.houses < max) return { ok: false, reason: "Even-sell: strip the most developed first" };
  return { ok: true, reason: "" };
}

export function canMortgage(g: GameState, playerId: string, spaceId: number): { ok: boolean; reason: string } {
  const space = SPACES[spaceId];
  const lot = g.lots[spaceId];
  if (!space || !isOwnable(space) || !lot) return { ok: false, reason: "Not ownable" };
  if (lot.ownerId !== playerId) return { ok: false, reason: "You do not own this" };
  if (lot.mortgaged) return { ok: false, reason: "Already mortgaged" };
  if (space.kind === "property" && space.color && buildingsOnGroup(g, space.color) > 0) {
    return { ok: false, reason: "Sell buildings on this color first" };
  }
  return { ok: true, reason: "" };
}

export function canUnmortgage(g: GameState, playerId: string, spaceId: number): { ok: boolean; reason: string } {
  const space = SPACES[spaceId];
  const lot = g.lots[spaceId];
  const p = playerById(g, playerId);
  if (!space || !lot || !p) return { ok: false, reason: "Invalid" };
  if (lot.ownerId !== playerId) return { ok: false, reason: "You do not own this" };
  if (!lot.mortgaged) return { ok: false, reason: "Not mortgaged" };
  if (p.cash < unmortgageCost(space, g.houseRules.mortgageRate ?? 10)) return { ok: false, reason: "Not enough cash" };
  return { ok: true, reason: "" };
}

export function calcRent(g: GameState, spaceId: number, diceTotal: number): number {
  const space = SPACES[spaceId];
  const lot = g.lots[spaceId];
  if (!space || !lot || !lot.ownerId || lot.mortgaged) return 0;
  if (space.kind === "railroad") {
    const n = countRailroads(g, lot.ownerId);
    const base = n <= 0 ? 0 : 25 * 2 ** (n - 1);
    return g.rentFlags.doubleRailroad ? base * 2 : base;
  }
  if (space.kind === "utility") {
    const n = countUtilities(g, lot.ownerId);
    const mult = g.rentFlags.utilityTen || n >= 2 ? 10 : 4;
    return mult * diceTotal;
  }
  if (space.kind === "property" && space.color && space.rents) {
    if (lot.houses > 0) {
      const idx = Math.min(lot.houses, 5);
      return space.rents[idx] ?? 0;
    }
    const base = space.rents[0] ?? 0;
    if (hasMonopoly(g, lot.ownerId, space.color) && buildingsOnGroup(g, space.color) === 0) {
      return base * 2;
    }
    return base;
  }
  return 0;
}

export function buildingRepairBill(g: GameState, playerId: string, houseFee: number, hotelFee: number): number {
  let total = 0;
  for (let i = 0; i < SPACES.length; i++) {
    const lot = g.lots[i];
    if (!lot || lot.ownerId !== playerId || lot.houses <= 0) continue;
    if (lot.houses === 5) total += hotelFee;
    else total += lot.houses * houseFee;
  }
  return total;
}

export function assetValue(g: GameState, p: Player): number {
  let v = p.cash;
  for (let i = 0; i < SPACES.length; i++) {
    const lot = g.lots[i];
    const space = SPACES[i]!;
    if (!lot || lot.ownerId !== p.id) continue;
    if (lot.mortgaged) v += mortgageValue(space);
    else v += space.price ?? 0;
    if (space.kind === "property") v += lot.houses * (space.houseCost ?? 0);
  }
  return v;
}

export function raisableCash(g: GameState, playerId: string): number {
  const p = playerById(g, playerId);
  if (!p) return 0;
  let extra = 0;
  for (let i = 0; i < SPACES.length; i++) {
    const lot = g.lots[i];
    const space = SPACES[i]!;
    if (!lot || lot.ownerId !== playerId) continue;
    if (lot.houses > 0 && space.kind === "property") {
      extra += lot.houses * Math.floor((space.houseCost ?? 0) / 2);
    }
    if (!lot.mortgaged) extra += mortgageValue(space);
  }
  return p.cash + extra;
}

export function ownedSpaceIds(g: GameState, playerId: string): number[] {
  const ids: number[] = [];
  for (let i = 0; i < SPACES.length; i++) {
    if (g.lots[i]?.ownerId === playerId) ids.push(i);
  }
  return ids;
}

export function nearestOf(from: number, targets: readonly number[]): number {
  for (let step = 1; step <= 40; step++) {
    const id = (from + step) % 40;
    if (targets.includes(id)) return id;
  }
  return targets[0]!;
}

export function spaceLabel(space: Space): string {
  return space.name;
}

export interface ActiveBoardProgress {
  ownedCount: number;
  totalOwnable: number;
  thresholdCount: number;
  meetsHalfBoard: boolean;
  allSurvivingHumansOwnOne: boolean;
  qualified: boolean;
}

export function activeBoardProgress(state: GameState): ActiveBoardProgress {
  const ownable = SPACES.filter(isOwnable);
  const totalOwnable = ownable.length;
  const thresholdCount = Math.ceil(totalOwnable / 2);
  if (totalOwnable === 0) {
    return {
      ownedCount: 0,
      totalOwnable: 0,
      thresholdCount: 0,
      meetsHalfBoard: false,
      allSurvivingHumansOwnOne: false,
      qualified: false,
    };
  }

  const validOwners = new Set(state.players.map((p) => p.id));
  let ownedCount = 0;
  for (const space of ownable) {
    const ownerId = state.lots[space.id]?.ownerId;
    if (ownerId && validOwners.has(ownerId)) {
      ownedCount += 1;
    }
  }
  const meetsHalfBoard = ownedCount * 2 >= totalOwnable;
  const survivingHumans = state.players.filter((p) => !p.isBot && !p.bankrupt && !p.forfeited);
  const allSurvivingHumansOwnOne =
    survivingHumans.length > 0 &&
    survivingHumans.every((player) =>
      ownable.some((space) => state.lots[space.id]?.ownerId === player.id),
    );

  return {
    ownedCount,
    totalOwnable,
    thresholdCount,
    meetsHalfBoard,
    allSurvivingHumansOwnOne,
    qualified: meetsHalfBoard || allSurvivingHumansOwnOne,
  };
}
