import type { Player } from "@/lib/game/types.ts";

export function AutoTurnBadge({ player }: { player: Player }) {
  const strikes = player.inactivity?.consecutiveAutoTurns ?? 0;
  if (player.isBot || player.bankrupt || !strikes) return null;
  return <span className="classic-jail-chip" title="Three consecutive automatic turns cause forfeiture. Complete a manual turn to reset.">
    Auto {Math.min(3, strikes)}/3
  </span>;
}
