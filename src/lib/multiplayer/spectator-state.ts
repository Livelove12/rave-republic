import { publicMatchState } from "../game/action-validation.ts";
import type { GameState } from "../game/types.ts";

/** Display-only projection; never include external wallet addresses or RNG. */
export function spectatorState(state: GameState): GameState {
  const view = structuredClone(publicMatchState(state));
  for (const p of view.players) p.wallet = "";
  return view;
}
