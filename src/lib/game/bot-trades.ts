import { groupIds, SPACES } from "./board.ts";
import { evaluateTradeFairness } from "./engine.ts";
import type { Action, GameState, Player } from "./types.ts";

/** Public-board-only, cash-balanced swaps. One offer at most per two rounds. */
export function proposeBotTrade(g: GameState, player: Player): Extract<Action, { type: "propose_trade" }> | null {
  if (!player.isBot || player.skill === "rookie" || g.trade || g.currentPlayerIndex !== g.players.indexOf(player)
    || !["awaiting_roll", "post_move", "jail_turn"].includes(g.phase)) return null;
  const turn = g.turnsPlayed ?? 0;
  const last = g.botTradeTurns?.[player.id];
  if (last != null && turn - last < g.players.length * 2) return null;
  const tradable = (id: number) => {
    const s = SPACES[id]!, lot = g.lots[id];
    return !!s.color && !lot?.mortgaged && groupIds(s.color).every(i => !(g.lots[i]?.houses));
  };
  const completes = (id: number, owner: string) => groupIds(SPACES[id]!.color!).every(i => i === id || g.lots[i]?.ownerId === owner);
  const mine = SPACES.filter(s => g.lots[s.id]?.ownerId === player.id && tradable(s.id));
  for (const other of g.players) {
    if (other.id === player.id || other.bankrupt) continue;
    const theirs = SPACES.filter(s => g.lots[s.id]?.ownerId === other.id && tradable(s.id));
    for (const wanted of theirs) {
      if (!completes(wanted.id, player.id)) continue;
      for (const offered of mine) {
        if (offered.color === wanted.color || !completes(offered.id, other.id)) continue;
        // Never break an existing monopoly to repeatedly swap it back.
        if (groupIds(offered.color!).every(i => g.lots[i]?.ownerId === player.id)) continue;
        const difference = (wanted.price ?? 0) - (offered.price ?? 0);
        const offerCash = Math.max(0, difference), requestCash = Math.max(0, -difference);
        if (player.cash - offerCash < 150 || other.cash - requestCash < 150) continue;
        const action = { type: "propose_trade" as const, toId: other.id, offerCash, requestCash, offerProps: [offered.id], requestProps: [wanted.id] };
        if (evaluateTradeFairness(g, action).fair) return action;
      }
    }
  }
  return null;
}
