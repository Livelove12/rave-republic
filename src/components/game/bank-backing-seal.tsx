import { activeBoardProgress } from "@/lib/game/rules.ts";
import type { GameState } from "@/lib/game/types.ts";

export function BankBackingSeal({ state }: { state: GameState }) {
  const progress = activeBoardProgress(state);
  const tooltipText = `${progress.ownedCount}/${progress.totalOwnable} properties owned — ${progress.thresholdCount} needed for 50% threshold, or ≥1 property per surviving human. Without active board ownership, Pass GO earns virtual MM only and payouts stay within the escrowed pot.`;

  return (
    <div className="cb-hud-seal-wrap">
      <span
        tabIndex={0}
        role="status"
        data-testid="bank-backing-seal"
        aria-describedby="bank-backing-tip"
        title={tooltipText}
        className={`cb-hud-seal ${progress.qualified ? "cb-hud-seal--active" : "cb-hud-seal--pending"}`}
      >
        <span className="cb-hud-seal-dot" aria-hidden="true" />
        <span>
          {progress.qualified
            ? "Bank Backing: Active"
            : "Bank Backing: Buy Properties to Unlock"}
        </span>
      </span>
      <div id="bank-backing-tip" role="tooltip" className="cb-hud-tooltip">
        <p className="font-mono text-[10px] font-semibold tracking-wider text-[#a9e9df] uppercase">
          Active-Board Rule · {progress.ownedCount}/{progress.totalOwnable} Properties Owned
        </p>
        <p className="mt-1 text-[11px] leading-snug text-[#d9f3ec]">
          Requires {progress.thresholdCount}+ properties owned (50% threshold) or at least 1 property held by every surviving human player. Without active ownership, Pass GO earns virtual MM only and payouts remain capped strictly to the escrowed pot.
        </p>
      </div>
    </div>
  );
}
