import { legalActions } from "@/lib/game/engine.ts";
import type { GameState } from "@/lib/game/types.ts";

export function ActionBar({
  state,
  selfId,
  onMenu,
  onBuild,
  onSell,
  onMortgage,
  onUnmortgage,
  onTrade,
}: {
  state: GameState;
  selfId: string;
  onMenu: () => void;
  onBuild: () => void;
  onSell: () => void;
  onMortgage: () => void;
  onUnmortgage: () => void;
  onTrade: () => void;
}) {
  const legal = legalActions(state, selfId);
  const canBuild = legal.some((a) => a.type === "build");
  const canSell = legal.some((a) => a.type === "sell_building");
  const canMort = legal.some((a) => a.type === "mortgage");
  const canUn = legal.some((a) => a.type === "unmortgage");
  const canTrade = state.phase === "post_move" || state.phase === "awaiting_roll" || state.phase === "jail_turn";
  const mine = state.players[state.currentPlayerIndex]?.id === selfId;
  const btn = "machine-btn min-h-11 rounded-md px-1 text-[10px] tracking-[0.08em] sm:text-xs";

  return (
    <footer className="machine-dock action-dock grid grid-cols-3 gap-1 p-2 sm:grid-cols-6">
      <button type="button" className={btn} onClick={onMenu}>
        Menu
      </button>
      <button type="button" className={btn} onClick={onBuild} disabled={!canBuild}>
        Build
      </button>
      <button type="button" className={btn} onClick={onSell} disabled={!canSell}>
        Sell
      </button>
      <button type="button" className={btn} onClick={onMortgage} disabled={!canMort}>
        Mortgage
      </button>
      <button type="button" className={btn} onClick={onUnmortgage} disabled={!canUn}>
        Unmortgage
      </button>
      <button type="button" className={btn} onClick={onTrade} disabled={!mine || !canTrade}>
        Trade
      </button>
    </footer>
  );
}
