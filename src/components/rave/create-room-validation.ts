import type { TokenId } from "../../lib/game/types.ts";
import { RULESETS, TIERS, type Ruleset, type StakeTier } from "../../lib/rave/constants.ts";

export type CreateRoomMode = "account" | "demo";

export interface CreateRoomDraft {
  mode: CreateRoomMode;
  hostName: string;
  token: TokenId;
  playerLimit: number;
  ruleset: Ruleset;
  tier: StakeTier;
  useUsdEntry: boolean;
  usdEntry: string;
  wagerEnabled: boolean;
}

export interface CreateRoomErrors {
  hostName?: string;
  playerLimit?: string;
  usdEntry?: string;
}

export interface CreateRoomValidation {
  valid: boolean;
  errors: CreateRoomErrors;
  cleanHostName: string;
  cleanUsdEntry: string | undefined;
}

export interface CreateRoomSummary {
  modeLabel: string;
  hostLabel: string;
  seatsLabel: string;
  rulesetLabel: string;
  entryLabel: string;
  visibilityLabel: string;
}

const USD_AMOUNT_PATTERN = /^\d+(?:\.\d{1,2})?$/;

/** Validate room setup fields close to each input before allowing submission. */
export function validateCreateRoomDraft(draft: CreateRoomDraft): CreateRoomValidation {
  const errors: CreateRoomErrors = {};
  const cleanHostName = draft.hostName.trim();

  if (!cleanHostName) {
    errors.hostName = "Enter a host display name.";
  } else if (cleanHostName.length > 18) {
    errors.hostName = "Host name must be 18 characters or fewer.";
  }

  if (!Number.isInteger(draft.playerLimit) || draft.playerLimit < 2 || draft.playerLimit > 5) {
    errors.playerLimit = "Choose between 2 and 5 player seats.";
  }

  let cleanUsdEntry: string | undefined;
  if (draft.mode === "account" && draft.wagerEnabled && draft.useUsdEntry) {
    const rawUsd = draft.usdEntry.trim();
    const numeric = Number(rawUsd);
    if (!USD_AMOUNT_PATTERN.test(rawUsd) || !Number.isFinite(numeric) || numeric <= 0 || numeric > 10_000) {
      errors.usdEntry = "Enter a valid USD amount (for example, 5 or 10.50).";
    } else {
      cleanUsdEntry = rawUsd;
    }
  }

  return {
    valid: Object.keys(errors).length === 0,
    errors,
    cleanHostName,
    cleanUsdEntry,
  };
}

/** Build a human-readable summary for the Final Room Review confirmation panel. */
export function summarizeCreateRoomDraft(draft: CreateRoomDraft): CreateRoomSummary {
  const cleanHost = draft.hostName.trim() || "Player";

  if (draft.mode === "demo") {
    return {
      modeLabel: "Public demo room",
      hostLabel: cleanHost,
      seatsLabel: `${draft.playerLimit} players`,
      rulesetLabel: "Classic board",
      entryLabel: "Free demo",
      visibilityLabel: "Listed in public lobby",
    };
  }

  const tierDef = TIERS[draft.tier];
  const rulesetLabel = RULESETS[draft.ruleset]?.label ?? "Classic floor";
  const hasUsd = draft.wagerEnabled && draft.useUsdEntry && draft.usdEntry.trim();

  return {
    modeLabel: hasUsd ? "Funded SPL room" : "Account room",
    hostLabel: cleanHost,
    seatsLabel: `${draft.playerLimit} players`,
    rulesetLabel,
    entryLabel: hasUsd
      ? `$${Number(draft.usdEntry.trim()).toFixed(2)} USD (SPL)`
      : tierDef.entryGc > 0
        ? `${tierDef.label} tier`
        : "Free open table",
    visibilityLabel: "Account lobby & room code",
  };
}
