import { COLOR_HEX, SPACES } from "@/lib/game/board.ts";
import { assetValue } from "@/lib/game/rules.ts";
import type { GameState } from "@/lib/game/types.ts";
import { money } from "@/lib/utils.ts";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { BankBackingSeal } from "./bank-backing-seal.tsx";
import { TokenGlyph } from "./token-glyph.tsx";

export type MobileFeedTab = "deeds" | "backing" | "rivalries";

const TABS: ReadonlyArray<{ id: MobileFeedTab; label: string }> = [
  { id: "deeds", label: "Deeds" },
  { id: "backing", label: "Backing" },
  { id: "rivalries", label: "Rivalries" },
];

/** Absolute net-worth milestones: +25%, +60% and +100% over the $1,500 start. */
const BACKING_TIERS = [
  { pct: 25, value: 1875 },
  { pct: 60, value: 2400 },
  { pct: 100, value: 3000 },
] as const;

function deedCount(state: GameState, playerId: string): number {
  return SPACES.reduce((count, space) => count + (state.lots[space.id]?.ownerId === playerId ? 1 : 0), 0);
}

export function MobileFeedSheet({
  openTab,
  onTabChange,
  state,
  selfId,
  acting,
  canBuild,
  canMortgage,
  canTrade,
  onBuild,
  onMortgage,
  onTrade,
  onHoldings,
}: {
  openTab: MobileFeedTab | null;
  onTabChange: (tab: MobileFeedTab | null) => void;
  state: GameState;
  selfId: string;
  acting: string;
  canBuild: boolean;
  canMortgage: boolean;
  canTrade: boolean;
  onBuild: () => void;
  onMortgage: () => void;
  onTrade: () => void;
  onHoldings: () => void;
}) {
  const dragStart = useRef<number | null>(null);
  const dragYRef = useRef(0);
  const [dragY, setDragY] = useState(0);

  useEffect(() => {
    if (!openTab) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onTabChange(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openTab, onTabChange]);

  if (!openTab) return null;

  const actingPlayer = state.players.find((p) => p.id === acting) ?? null;
  const ownedDeeds = SPACES.filter((space) => state.lots[space.id]?.ownerId === acting);
  const netWorth = actingPlayer ? assetValue(state, actingPlayer) : 0;
  const ranked = [...state.players].sort((a, b) => {
    const aWorth = a.bankrupt ? -1 : assetValue(state, a);
    const bWorth = b.bankrupt ? -1 : assetValue(state, b);
    return bWorth - aWorth;
  });
  const recent = state.log.slice(0, 8);

  function handleTab(tab: MobileFeedTab) {
    onTabChange(tab);
  }

  function quick(action: () => void) {
    onTabChange(null);
    action();
  }

  function onGrabDown(event: ReactPointerEvent<HTMLDivElement>) {
    dragStart.current = event.clientY;
    dragYRef.current = 0;
    setDragY(0);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function onGrabMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (dragStart.current == null) return;
    const next = Math.max(0, event.clientY - dragStart.current);
    dragYRef.current = next;
    setDragY(next);
  }

  function onGrabUp(event: ReactPointerEvent<HTMLDivElement>) {
    if (dragStart.current == null) return;
    dragStart.current = null;
    const dropped = dragYRef.current;
    dragYRef.current = 0;
    setDragY(0);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (dropped > 64 || dropped <= 6) onTabChange(null);
  }

  return (
    <div className="classic-mobile-sheet-backdrop lg:hidden" onClick={() => onTabChange(null)}>
      <section
        className="classic-mobile-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Table feed"
        data-testid="mobile-feed-sheet"
        style={{ transform: `translateY(${dragY}px)` }}
        onClick={(event) => event.stopPropagation()}
      >
        <div
          className="classic-mobile-sheet-grab"
          role="button"
          tabIndex={0}
          aria-label="Swipe down to close"
          onPointerDown={onGrabDown}
          onPointerMove={onGrabMove}
          onPointerUp={onGrabUp}
          onPointerCancel={onGrabUp}
        />

        <div className="classic-mobile-sheet-tabs" role="tablist" aria-label="Table feed tabs">
          {TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={openTab === tab.id}
              className={`classic-mobile-sheet-tab ${openTab === tab.id ? "is-on" : ""}`}
              onClick={() => handleTab(tab.id)}
            >
              {tab.label}
            </button>
          ))}
          <button type="button" className="classic-mobile-sheet-close" onClick={() => onTabChange(null)}>
            Close
          </button>
        </div>

        {openTab === "deeds" ? (
          <div className="classic-mobile-feed" role="tabpanel" data-testid="mobile-feed-deeds">
            <div className="classic-mobile-feed-actions">
              <button type="button" className="classic-btn" disabled={!canBuild} onClick={() => quick(onBuild)}>
                Build
              </button>
              <button type="button" className="classic-btn" disabled={!canMortgage} onClick={() => quick(onMortgage)}>
                Mortgage
              </button>
              <button type="button" className="classic-btn" disabled={!canTrade} onClick={() => quick(onTrade)}>
                Trade
              </button>
              <button type="button" className="classic-btn" onClick={() => quick(onHoldings)}>
                All Holdings
              </button>
            </div>

            {ownedDeeds.length === 0 ? (
              <p className="classic-mobile-feed-empty">No deeds owned yet. Buy properties to build your portfolio.</p>
            ) : (
              <ul className="classic-mobile-deed-list">
                {ownedDeeds.map((space) => {
                  const lot = state.lots[space.id];
                  if (!lot) return null;
                  return (
                    <li key={space.id} className="classic-mobile-deed">
                      <span
                        className="classic-mobile-deed-swatch"
                        style={{ background: space.color ? COLOR_HEX[space.color] : "#8aa090" }}
                        aria-hidden="true"
                      />
                      <span className="classic-mobile-deed-name">{space.name}</span>
                      {lot.mortgaged ? <span className="classic-mobile-deed-tag is-mortgaged">Mortgaged</span> : null}
                      {!lot.mortgaged && lot.houses === 5 ? (
                        <span className="classic-mobile-deed-tag">Hotel</span>
                      ) : null}
                      {!lot.mortgaged && lot.houses > 0 && lot.houses < 5 ? (
                        <span className="classic-mobile-deed-tag">
                          {lot.houses} house{lot.houses === 1 ? "" : "s"}
                        </span>
                      ) : null}
                      <span className="classic-mobile-deed-price">{money(space.price ?? 0)}</span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        ) : null}

        {openTab === "backing" ? (
          <div className="classic-mobile-feed" role="tabpanel" data-testid="mobile-feed-backing">
            <BankBackingSeal state={state} />
            <div className="classic-mobile-backing-worth">
              <span>Live net worth</span>
              <strong>{money(netWorth)}</strong>
            </div>
            <ul className="classic-mobile-backing-tiers">
              {BACKING_TIERS.map((tier) => {
                const unlocked = netWorth >= tier.value;
                return (
                  <li key={tier.value} className={`classic-mobile-backing-tier ${unlocked ? "is-on" : ""}`}>
                    <span className="classic-mobile-backing-tier-label">
                      +{tier.pct}% ({money(tier.value)})
                    </span>
                    <span className={`classic-mobile-backing-badge ${unlocked ? "is-on" : "is-off"}`}>
                      {unlocked ? "Unlocked" : `${money(tier.value - netWorth)} remaining`}
                    </span>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}

        {openTab === "rivalries" ? (
          <div className="classic-mobile-feed" role="tabpanel" data-testid="mobile-feed-rivalries">
            <ul className="classic-mobile-rival-list">
              {ranked.map((player) => {
                const worth = player.bankrupt ? -1 : assetValue(state, player);
                return (
                  <li key={player.id} className={`classic-mobile-rival ${player.bankrupt ? "is-out" : ""}`}>
                    <TokenGlyph token={player.token} className="classic-mobile-rival-glyph" />
                    <span className="classic-mobile-rival-name">
                      {player.name}
                      {player.id === selfId ? <span className="classic-mobile-rival-tag">You</span> : null}
                      {player.id === acting && !player.bankrupt ? (
                        <span className="classic-mobile-rival-tag is-active">Active</span>
                      ) : null}
                      {player.bankrupt ? <span className="classic-mobile-rival-tag is-out">Out</span> : null}
                    </span>
                    <span className="classic-mobile-rival-stats">
                      <span>{player.bankrupt ? "—" : money(player.cash)}</span>
                      <span>{deedCount(state, player.id)} deeds</span>
                      <strong>{worth < 0 ? "Out" : money(worth)}</strong>
                    </span>
                  </li>
                );
              })}
            </ul>

            <div className="classic-mobile-feed-log">
              <h3 className="classic-mobile-feed-title">Recent turns</h3>
              {recent.length === 0 ? (
                <p className="classic-mobile-feed-empty">No moves yet.</p>
              ) : (
                recent.map((row) => <p key={row.id}>{row.text}</p>)
              )}
            </div>
          </div>
        ) : null}
      </section>
    </div>
  );
}
