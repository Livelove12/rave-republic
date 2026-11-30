import { legalActions } from "@/lib/game/engine.ts";
import type { GameState } from "@/lib/game/types.ts";
import { ClassicLogo } from "./classic/classic-chrome.tsx";
import { SoundToggle } from "./sound-toggle.tsx";

export function ActionBar({
  state,
  selfId,
  onMenu,
  onBuild,
  onSell,
  onMortgage,
  onUnmortgage,
  onTrade,
  onHoldings,
  onRoll,
  onEnd,
  onJailPay,
  onJailCard,
  canBurnExchangeJailCard,
  onBurnExchangeJailCard,
}: {
  state: GameState;
  selfId: string;
  onMenu: () => void;
  onBuild: () => void;
  onSell: () => void;
  onMortgage: () => void;
  onUnmortgage: () => void;
  onTrade: () => void;
  onHoldings: () => void;
  onRoll: () => void;
  onEnd: () => void;
  onJailPay: () => void;
  onJailCard: () => void;
  canBurnExchangeJailCard?: boolean;
  onBurnExchangeJailCard?: () => void;
}) {
  const legal = legalActions(state, selfId);
  const canBuild = legal.some((a) => a.type === "build");
  const canSell = legal.some((a) => a.type === "sell_building");
  const canMort = legal.some((a) => a.type === "mortgage");
  const canUn = legal.some((a) => a.type === "unmortgage");
  const canTrade = state.phase === "post_move" || state.phase === "awaiting_roll" || state.phase === "jail_turn";
  const mine = state.players[state.currentPlayerIndex]?.id === selfId;
  const inJail = state.players[state.currentPlayerIndex]?.inJail ?? false;
  const canRoll = legal.some((a) => a.type === "roll" || a.type === "jail_roll");
  const canEnd = legal.some((a) => a.type === "end_turn");
  const jailPay = legal.some((a) => a.type === "jail_pay");
  const jailCard = legal.some((a) => a.type === "jail_use_card");
  const playing = mine && (canRoll || canEnd);

  const btn = "classic-btn classic-btn--chrome classic-btn--bar";

  return (
    <footer className="classic-actionbar">
      <div className="classic-actionbar-left">
        <button type="button" className={btn} onClick={onMenu}>
          <span>Menu</span>
        </button>
        <button type="button" className={btn} onClick={onBuild} disabled={!canBuild}>
          <span>Build</span>
        </button>
        <button type="button" className={btn} onClick={onSell} disabled={!canSell}>
          <span>Sell</span>
        </button>
        <button type="button" className={btn} onClick={onMortgage} disabled={!canMort}>
          <span>Mortgage</span>
        </button>
        <button type="button" className={btn} onClick={onUnmortgage} disabled={!canUn}>
          <span>Unmortgage</span>
        </button>
        <button type="button" className={btn} onClick={onTrade} disabled={!mine || !canTrade}>
          <span>Trade</span>
        </button>
        <SoundToggle />
      </div>

      {/* The middle of the bar mirrors the turn prompt: Roll and End Turn take
          it over while it is your move, otherwise Holdings sits here. */}
      <div className="classic-actionbar-center">
        {playing ? (
          <>
            {canRoll ? (
              <button type="button" className="classic-btn classic-btn--chrome classic-btn--bar classic-btn--green" onClick={onRoll}>
                <span>{inJail ? "Roll For Doubles" : "Roll Dice"}</span>
              </button>
            ) : null}
            {canEnd ? (
              <button type="button" className="classic-btn classic-btn--chrome classic-btn--bar classic-btn--green" onClick={onEnd}>
                <span>End Turn</span>
              </button>
            ) : null}
            {inJail && jailPay ? (
              <button type="button" className="classic-btn classic-btn--chrome classic-btn--bar" onClick={onJailPay}>
                <span>Pay $50</span>
              </button>
            ) : null}
            {inJail && jailCard ? (
              <button type="button" className="classic-btn classic-btn--chrome classic-btn--bar" onClick={onJailCard}>
                <span>Use Card</span>
              </button>
            ) : null}
            {inJail && canBurnExchangeJailCard && onBurnExchangeJailCard ? (
              <button
                type="button"
                className="classic-btn classic-btn--chrome classic-btn--bar classic-btn--gold-orange"
                onClick={onBurnExchangeJailCard}
              >
                <span>Burn Exchange Jail Card (Free Exit)</span>
              </button>
            ) : null}
          </>
        ) : (
          <button type="button" className="classic-btn classic-btn--chrome classic-btn--bar" onClick={onHoldings}>
            <span>Holdings</span>
          </button>
        )}
      </div>

      <ClassicLogo className="classic-actionbar-logo" />
    </footer>
  );
}
