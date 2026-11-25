import type { RoomView } from "../../lib/rave/types.ts";

export type WaitingRoomTone = "ready" | "filling" | "waiting" | "closed";

export interface WaitingRoomSummary {
  statusLabel: string;
  statusTone: WaitingRoomTone;
  openSeats: number;
  humanCount: number;
  botCount: number;
  acceptedHumans: number;
  needsRulesAccept: boolean;
  canHostStart: boolean;
  startBlockReason: string | null;
  remainingMs: number;
  countdownLabel: string;
  freeParkingLabel: string;
  endConditionLabel: string;
}

/**
 * Derive purely presentational readiness, occupancy, countdown, and settings
 * labels from an authoritative RoomView without altering server lifecycle rules.
 */
export function summarizeWaitingRoom(room: RoomView, now = Date.now()): WaitingRoomSummary {
  const botCount = room.seats.filter((s) => s.isBot).length;
  const humanCount = room.seats.length - botCount;
  const acceptedHumans = room.seats.filter((s) => !s.isBot && s.rulesAccepted).length;
  const openSeats = Math.max(0, room.playerLimit - room.seats.length);
  const needsRulesAccept = humanCount >= 2 && !room.rulesReady;

  const canHostStart =
    room.youHost &&
    room.status === "open" &&
    room.seats.length >= 2 &&
    !needsRulesAccept;

  let startBlockReason: string | null = null;
  if (room.seats.length < 2) {
    startBlockReason = "Need at least 2 seated players to start.";
  } else if (needsRulesAccept) {
    startBlockReason = "Waiting for all seated players to accept house rules.";
  }

  let statusLabel = "Waiting for players";
  let statusTone: WaitingRoomTone = "waiting";

  if (room.status === "expired" || room.status === "cancelled" || room.status === "settled") {
    statusLabel = "Room closed";
    statusTone = "closed";
  } else if (room.status === "live") {
    statusLabel = "Match live";
    statusTone = "ready";
  } else if (needsRulesAccept) {
    statusLabel = "Waiting on rules";
    statusTone = "filling";
  } else if (room.seats.length >= 2 && openSeats === 0) {
    statusLabel = "Table full · Ready";
    statusTone = "ready";
  } else if (room.seats.length >= 2 && room.rulesReady) {
    statusLabel = "Ready to start";
    statusTone = "ready";
  } else if (openSeats === 1 || (room.playerLimit > 0 && room.seats.length / room.playerLimit >= 0.75)) {
    statusLabel = "Filling fast";
    statusTone = "filling";
  }

  const expiryMs = Date.parse(room.expiryAt);
  const remainingMs = Number.isFinite(expiryMs) ? Math.max(0, expiryMs - now) : 0;
  const mins = Math.floor(remainingMs / 60_000);
  const secs = Math.floor((remainingMs % 60_000) / 1000);
  const countdownLabel = `${mins}:${String(secs).padStart(2, "0")}`;

  const fp = room.houseRules?.freeParking;
  const freeParkingLabel =
    fp === "tax" ? "Tax jackpot" : fp === 250 || fp === 500 ? `$${fp}` : "Standard";

  const turnLimit = room.houseRules?.turnLimit ?? 0;
  const bankruptcyLimit = room.houseRules?.bankruptcyLimit ?? 0;
  const endConditionLabel =
    turnLimit > 0
      ? `${turnLimit} turns`
      : bankruptcyLimit > 0
        ? `${bankruptcyLimit} bankruptcies`
        : "Last solvent";

  return {
    statusLabel,
    statusTone,
    openSeats,
    humanCount,
    botCount,
    acceptedHumans,
    needsRulesAccept,
    canHostStart,
    startBlockReason,
    remainingMs,
    countdownLabel,
    freeParkingLabel,
    endConditionLabel,
  };
}
