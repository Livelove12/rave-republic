import type { ColorGroup, Edge, Space } from "./types.ts";

export const COLOR_HEX: Record<ColorGroup, string> = {
  brown: "#6b3a22",
  lightblue: "#aad9ea",
  pink: "#d13d91",
  orange: "#e8891a",
  red: "#d3121b",
  yellow: "#f2d000",
  green: "#1e8f45",
  darkblue: "#1c5aa8",
};

export const SPACES: Space[] = [
  { id: 0, name: "GO", kind: "go" },
  { id: 1, name: "Mediterranean Avenue", kind: "property", price: 60, color: "brown", rents: [2, 10, 30, 90, 160, 250], houseCost: 50 },
  { id: 2, name: "Community Chest", kind: "chest" },
  { id: 3, name: "Baltic Avenue", kind: "property", price: 60, color: "brown", rents: [4, 20, 60, 180, 320, 450], houseCost: 50 },
  { id: 4, name: "Income Tax", kind: "tax", tax: 200 },
  { id: 5, name: "Reading Railroad", kind: "railroad", price: 200 },
  { id: 6, name: "Oriental Avenue", kind: "property", price: 100, color: "lightblue", rents: [6, 30, 90, 270, 400, 550], houseCost: 50 },
  { id: 7, name: "Chance", kind: "chance" },
  { id: 8, name: "Vermont Avenue", kind: "property", price: 100, color: "lightblue", rents: [6, 30, 90, 270, 400, 550], houseCost: 50 },
  { id: 9, name: "Connecticut Avenue", kind: "property", price: 120, color: "lightblue", rents: [8, 40, 100, 300, 450, 600], houseCost: 50 },
  { id: 10, name: "Jail / Just Visiting", kind: "jail" },
  { id: 11, name: "St. Charles Place", kind: "property", price: 140, color: "pink", rents: [10, 50, 150, 450, 625, 750], houseCost: 100 },
  { id: 12, name: "Electric Company", kind: "utility", price: 150 },
  { id: 13, name: "States Avenue", kind: "property", price: 140, color: "pink", rents: [10, 50, 150, 450, 625, 750], houseCost: 100 },
  { id: 14, name: "Virginia Avenue", kind: "property", price: 160, color: "pink", rents: [12, 60, 180, 500, 700, 900], houseCost: 100 },
  { id: 15, name: "Pennsylvania Railroad", kind: "railroad", price: 200 },
  { id: 16, name: "St. James Place", kind: "property", price: 180, color: "orange", rents: [14, 70, 200, 550, 750, 950], houseCost: 100 },
  { id: 17, name: "Community Chest", kind: "chest" },
  { id: 18, name: "Tennessee Avenue", kind: "property", price: 180, color: "orange", rents: [14, 70, 200, 550, 750, 950], houseCost: 100 },
  { id: 19, name: "New York Avenue", kind: "property", price: 200, color: "orange", rents: [16, 80, 220, 600, 800, 1000], houseCost: 100 },
  { id: 20, name: "Free Parking", kind: "free_parking" },
  { id: 21, name: "Kentucky Avenue", kind: "property", price: 220, color: "red", rents: [18, 90, 250, 700, 875, 1050], houseCost: 150 },
  { id: 22, name: "Chance", kind: "chance" },
  { id: 23, name: "Indiana Avenue", kind: "property", price: 220, color: "red", rents: [18, 90, 250, 700, 875, 1050], houseCost: 150 },
  { id: 24, name: "Illinois Avenue", kind: "property", price: 240, color: "red", rents: [20, 100, 300, 750, 925, 1100], houseCost: 150 },
  { id: 25, name: "B&O Railroad", kind: "railroad", price: 200 },
  { id: 26, name: "Atlantic Avenue", kind: "property", price: 260, color: "yellow", rents: [22, 110, 330, 800, 975, 1150], houseCost: 150 },
  { id: 27, name: "Ventnor Avenue", kind: "property", price: 260, color: "yellow", rents: [22, 110, 330, 800, 975, 1150], houseCost: 150 },
  { id: 28, name: "Water Works", kind: "utility", price: 150 },
  { id: 29, name: "Marvin Gardens", kind: "property", price: 280, color: "yellow", rents: [24, 120, 360, 850, 1025, 1200], houseCost: 150 },
  { id: 30, name: "Go To Jail", kind: "go_to_jail" },
  { id: 31, name: "Pacific Avenue", kind: "property", price: 300, color: "green", rents: [26, 130, 390, 900, 1100, 1275], houseCost: 200 },
  { id: 32, name: "North Carolina Avenue", kind: "property", price: 300, color: "green", rents: [26, 130, 390, 900, 1100, 1275], houseCost: 200 },
  { id: 33, name: "Community Chest", kind: "chest" },
  { id: 34, name: "Pennsylvania Avenue", kind: "property", price: 320, color: "green", rents: [28, 150, 450, 1000, 1200, 1400], houseCost: 200 },
  { id: 35, name: "Short Line", kind: "railroad", price: 200 },
  { id: 36, name: "Chance", kind: "chance" },
  { id: 37, name: "Park Place", kind: "property", price: 350, color: "darkblue", rents: [35, 175, 500, 1100, 1300, 1500], houseCost: 200 },
  { id: 38, name: "Luxury Tax", kind: "tax", tax: 200 },
  { id: 39, name: "Boardwalk", kind: "property", price: 400, color: "darkblue", rents: [50, 200, 600, 1400, 1700, 2000], houseCost: 200 },
];

export const RAILROADS = [5, 15, 25, 35] as const;
export const UTILITIES = [12, 28] as const;

export function isOwnable(space: Space): boolean {
  return space.kind === "property" || space.kind === "railroad" || space.kind === "utility";
}

export function spaceEdge(id: number): Edge {
  if (id <= 10) return "bottom";
  if (id <= 20) return "left";
  if (id <= 30) return "top";
  return "right";
}

/** 1-indexed CSS grid placement on an 11×11 board. */
export function cellGrid(id: number): { column: number; row: number } {
  if (id === 0) return { column: 11, row: 11 };
  if (id >= 1 && id <= 9) return { column: 11 - id, row: 11 };
  if (id === 10) return { column: 1, row: 11 };
  if (id >= 11 && id <= 19) return { column: 1, row: 11 - (id - 10) };
  if (id === 20) return { column: 1, row: 1 };
  if (id >= 21 && id <= 29) return { column: 1 + (id - 20), row: 1 };
  if (id === 30) return { column: 11, row: 1 };
  return { column: 11, row: 1 + (id - 30) };
}

export function groupIds(color: ColorGroup): number[] {
  return SPACES.filter((s) => s.color === color).map((s) => s.id);
}

export function mortgageValue(space: Space): number {
  return Math.floor((space.price ?? 0) / 2);
}

export function unmortgageCost(space: Space, rate = 10): number {
  return Math.ceil(mortgageValue(space) * (1 + rate / 100));
}

export function shortName(name: string): string {
  return name
    .replace(" Avenue", " Ave")
    .replace(" Place", " Pl")
    .replace(" Railroad", " RR")
    .replace(" Company", "")
    .replace(" Works", "")
    .replace(" / Just Visiting", "");
}
