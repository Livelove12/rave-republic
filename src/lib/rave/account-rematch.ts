import { parseHouseRules, rulesStamp, type HouseRuleSettings } from "../game/house-rules.ts";
import type { GameMode } from "../game/types.ts";

export interface RematchSeat {
  userId: string;
  isBot: boolean;
  seat: number;
  token: string;
  name: string;
}

export interface RematchSource {
  matchStatus: string;
  roomId: string;
  stakeTier: string;
  playerLimit: number;
  ruleset: string;
  houseRules: unknown;
  mode?: string;
  seats: RematchSeat[];
  hasWager: boolean;
}

export type RematchPlan =
  | {
      ok: true;
      tier: string;
      playerLimit: number;
      ruleset: "classic" | "jackpot";
      rules: HouseRuleSettings;
      stamp: string;
      mode: GameMode;
      token: string;
      name: string;
      bots: Array<{ token: string; name: string }>;
    }
  | { ok: false; error: string };

/**
 * Decide whether an account player may open a rematch and what the fresh room
 * must preserve. This never seats another human or spends their GC: opponents
 * join with the new room code and accept the copied rules themselves.
 */
export function planAccountRematch(source: RematchSource, userId: string): RematchPlan {
  const mine = source.seats.find((seat) => seat.userId === userId && !seat.isBot);
  if (!mine) return { ok: false, error: "Only seated players can request a rematch" };
  if (source.matchStatus !== "settled") return { ok: false, error: "Finish the match before a rematch" };
  if (source.hasWager) {
    return {
      ok: false,
      error: "Wager rematches need fresh USD entries. Create a new wager room from the Lobby.",
    };
  }

  const rules = parseHouseRules(source.houseRules);
  return {
    ok: true,
    tier: source.stakeTier,
    playerLimit: Math.min(5, Math.max(2, Number(source.playerLimit) || 4)),
    ruleset: source.ruleset === "jackpot" ? "jackpot" : "classic",
    rules,
    stamp: rulesStamp(rules),
    mode: source.mode === "timed" ? "timed" : "normal",
    token: mine.token,
    name: mine.name,
    bots: source.seats
      .filter((seat) => seat.isBot)
      .sort((a, b) => a.seat - b.seat)
      .map((seat) => ({ token: seat.token, name: seat.name })),
  };
}
