import type { PublicPracticeRoom } from "../../lib/multiplayer/practice-rooms.ts";
import { DEMO_RULES } from "../../lib/game/house-rules.ts";
import { TIERS } from "../../lib/rave/constants.ts";
import type { RoomView } from "../../lib/rave/types.ts";

export type LobbyRoomState = "waiting" | "filling" | "active" | "unavailable";
export type LobbyStatusFilter = "open" | "filling" | "active" | "all";
export type LobbyScopeFilter = "all" | "account" | "demo";

export interface LobbyRoom {
  id: string;
  code: string;
  kind: "account" | "demo";
  title: string;
  hostLabel: string;
  occupied: number;
  limit: number;
  rawStatus: string;
  expiryAt?: string;
  youSeated: boolean;
  entryLabel: string;
  isFunded: boolean;
  rulesetLabel: string;
  settingsChips: string[];
}

export interface RoomClassification {
  state: LobbyRoomState;
  label: string;
  detail: string;
  joinable: boolean;
  reason: string | null;
}

export interface LobbyFilterOptions {
  query: string;
  status: LobbyStatusFilter;
  scope: LobbyScopeFilter;
  seats: number;
}

const CLOSED_STATUSES = new Set(["closed", "cancelled", "settled", "expired"]);

/** Classify a room into Waiting, Filling fast, In game, or Unavailable/Full. */
export function classifyLobbyRoom(room: LobbyRoom, now = Date.now()): RoomClassification {
  if (room.rawStatus === "playing" || room.rawStatus === "live") {
    return {
      state: "active",
      label: "In game",
      detail: "Match in progress",
      joinable: false,
      reason: "This match has already started.",
    };
  }

  const parsedExpiry = room.expiryAt ? Date.parse(room.expiryAt) : NaN;
  const expired = Number.isFinite(parsedExpiry) && parsedExpiry <= now;

  if (CLOSED_STATUSES.has(room.rawStatus) || expired) {
    return {
      state: "unavailable",
      label: "Closed",
      detail: expired ? "Expired" : "Room closed",
      joinable: false,
      reason: "This room is closed or expired.",
    };
  }

  if (room.occupied >= room.limit) {
    return {
      state: "unavailable",
      label: "Full",
      detail: "All seats taken",
      joinable: false,
      reason: "All seats are filled.",
    };
  }

  const remaining = Math.max(0, room.limit - room.occupied);
  if (remaining === 1 || (room.limit > 0 && room.occupied / room.limit >= 0.75)) {
    return {
      state: "filling",
      label: "Filling fast",
      detail: remaining === 1 ? "1 seat left" : `${remaining} seats left`,
      joinable: true,
      reason: null,
    };
  }

  return {
    state: "waiting",
    label: "Waiting",
    detail: `${remaining} open seat${remaining === 1 ? "" : "s"}`,
    joinable: true,
    reason: null,
  };
}

/** Map an authenticated/mainnet RoomView into the unified LobbyRoom model. */
export function mapAccountRoomToLobby(room: RoomView): LobbyRoom {
  const tierLabel = TIERS[room.stakeTier]?.label ?? room.stakeTier;
  const isFunded = Boolean(room.wager);
  const rulesetLabel = room.ruleset === "jackpot" ? "Afters jackpot" : "Classic floor";
  const hostLabel = room.creatorUsername ? `@${room.creatorUsername}` : room.creatorName;

  const settingsChips: string[] = [rulesetLabel];
  if (room.houseRules) {
    if (room.houseRules.turnLimit > 0) {
      settingsChips.push(`${room.houseRules.turnLimit} turns`);
    } else if (room.houseRules.bankruptcyLimit > 0) {
      settingsChips.push(`${room.houseRules.bankruptcyLimit} KO`);
    } else if (room.houseRules.initialCash !== DEMO_RULES.initialCash) {
      settingsChips.push(`$${room.houseRules.initialCash} start`);
    }
  }
  if (isFunded && room.wager) {
    settingsChips.push(room.wager.network === "mainnet-beta" ? "Mainnet SPL" : "Devnet SPL");
  } else {
    settingsChips.push(tierLabel);
  }

  return {
    id: `account:${room.id}`,
    code: room.id,
    kind: "account",
    title: isFunded && room.wager ? `USD entry ${room.wager.entryUsd}` : `${tierLabel} table`,
    hostLabel,
    occupied: room.seats.length,
    limit: room.playerLimit,
    rawStatus: room.status,
    expiryAt: room.expiryAt,
    youSeated: room.youSeated,
    entryLabel: isFunded && room.wager ? room.wager.entryUsd : room.entryGc ? `${room.entryGc} GC` : "Free",
    isFunded,
    rulesetLabel,
    settingsChips: settingsChips.slice(0, 3),
  };
}

/** Map a public practice/demo room into the unified LobbyRoom model. */
export function mapPracticeRoomToLobby(room: PublicPracticeRoom): LobbyRoom {
  return {
    id: `demo:${room.code}`,
    code: room.code,
    kind: "demo",
    title: `${room.hostName}’s table`,
    hostLabel: room.hostName,
    occupied: room.occupied,
    limit: room.limit,
    rawStatus: room.status,
    youSeated: false,
    entryLabel: "Free demo",
    isFunded: false,
    rulesetLabel: "Classic board",
    settingsChips: ["Classic board", "Free demo"],
  };
}

const STATE_PRIORITY: Record<LobbyRoomState, number> = {
  filling: 0,
  waiting: 1,
  active: 2,
  unavailable: 3,
};

/** Filter and sort lobby rooms by search text, availability status, scope, and seat capacity. */
export function filterLobbyRooms(
  rooms: LobbyRoom[],
  options: LobbyFilterOptions,
  now = Date.now(),
): Array<{ room: LobbyRoom; classification: RoomClassification }> {
  const cleanQuery = options.query.trim().toLowerCase();

  const matched: Array<{ room: LobbyRoom; classification: RoomClassification }> = [];
  for (const room of rooms) {
    if (options.scope !== "all" && room.kind !== options.scope) continue;
    if (options.seats > 0 && room.limit !== options.seats) continue;

    const classification = classifyLobbyRoom(room, now);
    if (options.status === "open" && classification.state !== "waiting" && classification.state !== "filling") {
      continue;
    }
    if (options.status === "filling" && classification.state !== "filling") continue;
    if (options.status === "active" && classification.state !== "active") continue;

    if (cleanQuery) {
      const haystack = [
        room.code,
        room.title,
        room.hostLabel,
        room.rulesetLabel,
        room.entryLabel,
        ...room.settingsChips,
        classification.label,
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(cleanQuery)) continue;
    }

    matched.push({ room, classification });
  }

  matched.sort((a, b) => {
    if (a.room.youSeated !== b.room.youSeated) return a.room.youSeated ? -1 : 1;
    const pDiff = STATE_PRIORITY[a.classification.state] - STATE_PRIORITY[b.classification.state];
    if (pDiff !== 0) return pDiff;
    if (b.room.occupied !== a.room.occupied) return b.room.occupied - a.room.occupied;
    return a.room.code.localeCompare(b.room.code);
  });

  return matched;
}
