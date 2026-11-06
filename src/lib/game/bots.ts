import { chooseAction } from "./ai.ts";
import { automaticTurnActor, legalActions } from "./engine.ts";
import { currentPlayer } from "./rules.ts";
import type { Action, GameState } from "./types.ts";

export function botActor(state: GameState): string | null {
  if (state.phase === "game_over") return null;
  const cur = currentPlayer(state);
  if (state.phase === "auction" && state.auction) {
    const p = state.players.find((x) => x.id === state.auction!.awaitingId);
    return p?.isBot ? p.id : null;
  }
  if (state.phase === "awaiting_debt" && state.pendingDebt) {
    const p = state.players.find((x) => x.id === state.pendingDebt!.playerId);
    return p?.isBot ? p.id : null;
  }
  if (state.phase === "trading" && state.trade) {
    const p = state.players.find((x) => x.id === state.trade!.toId);
    return p?.isBot ? p.id : null;
  }
  if (state.phase === "mortgage_decision" && state.mortgageQueue?.[0]) {
    const p = state.players.find((x) => x.id === state.mortgageQueue![0]!.playerId);
    return p?.isBot ? p.id : null;
  }
  if (cur.isBot && legalActions(state, cur.id).length) return cur.id;
  return null;
}

export function botAction(state: GameState): { actorId: string; action: Action } | null {
  const automatic = automaticTurnActor(state);
  if (automatic) return { actorId: automatic, action: { type: "shot_clock" } };
  const actorId = botActor(state);
  if (!actorId) return null;
  const action = chooseAction(state, actorId);
  if (!action) return null;
  return { actorId, action };
}
