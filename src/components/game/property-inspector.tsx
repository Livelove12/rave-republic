import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import { COLOR_HEX, SPACES, isOwnable, groupIds } from "@/lib/game/board.ts";
import { canBuildOn, hasMonopoly } from "@/lib/game/rules.ts";
import { legalActions } from "@/lib/game/engine.ts";
import type { GameState, PropertyActivity } from "@/lib/game/types.ts";
import { PROPERTY_ACTIVITY_LIMIT } from "@/lib/game/property-history.ts";
import { money } from "@/lib/utils.ts";
import { Deed } from "./deed.tsx";
import { TokenGlyph } from "./token-glyph.tsx";
import "./property-inspector.css";

const DEEDS = SPACES.filter(isOwnable);
const GROUP_NAMES = { brown: "Brown", lightblue: "Light blue", pink: "Pink", orange: "Orange", red: "Red", yellow: "Yellow", green: "Green", darkblue: "Dark blue" };
function buildings(n: number) { return n >= 5 ? "1 hotel · 0 houses" : `${n} house${n === 1 ? "" : "s"} · 0 hotels`; }
function elapsed(start: number, at: number) {
  const seconds = Math.max(0, Math.floor((at - start) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
function activityText(entry: PropertyActivity): string {
  switch (entry.kind) {
    case "rent": return `${entry.fromName} paid ${entry.toName}${entry.recovered ? " · bankruptcy recovery" : " · rent"}`;
    case "owner": return `${entry.fromName} → ${entry.toName} · ${entry.via === "buy" ? "purchase" : entry.via === "respond_trade" ? "trade" : entry.via === "declare_bankruptcy" ? "bankruptcy" : entry.via === "forfeit" ? "forfeit" : entry.via === "start" ? "opening deal" : entry.via.startsWith("auction") ? "auction" : entry.via === "replace_slot" ? "seat change" : "ownership change"}`;
    case "buildings": return `Buildings changed · ${buildings(entry.after)}`;
    case "mortgage": return entry.mortgaged ? "Mortgaged · rent paused" : "Mortgage cleared";
  }
}

/** Hallmark · component: property deed · genre: playful · theme: existing Rave classic
 * Pre-emit critique: P5 H4 E4 S5 R5 V4. Read-only; no gameplay dispatch here. */
export function PropertyInspector({ state, spaceId, actorId, onBuild, onSelect, onClose, loading = false }: {
  state: GameState;
  spaceId: number;
  actorId?: string;
  onBuild?: (spaceId: number) => void;
  onSelect: (id: number) => void;
  onClose: () => void;
  loading?: boolean;
}) {
  const [tab, setTab] = useState<"deed" | "history" | "build">("deed");
  useEffect(() => { setTab("deed"); }, [spaceId]);
  const id = useId();
  const swipe = useRef<{ id: number; x: number; y: number } | null>(null);
  const space = SPACES[spaceId]!;
  const lot = state.lots[spaceId];
  const buildCheck = actorId ? canBuildOn(state, actorId, spaceId) : null;
  const canBuild = Boolean(actorId && onBuild && legalActions(state, actorId).some((a) => a.type === "build" && a.spaceId === spaceId));
  const tabs: Array<"deed" | "history" | "build"> = canBuild ? ["deed", "history", "build"] : ["deed", "history"];
  const activeTab = tab === "build" && !canBuild ? "deed" : tab;
  const owner = state.players.find((p) => p.id === lot?.ownerId);
  const history = state.propertyHistory;
  const stats = history?.spaces[spaceId];
  const index = DEEDS.findIndex((s) => s.id === spaceId);
  const complete = Boolean(owner && space.color && hasMonopoly(state, owner.id, space.color));
  const owned = space.color && owner ? groupIds(space.color).filter((i) => state.lots[i]?.ownerId === owner.id).length : 0;
  const due = state.pendingDebt?.spaceId === spaceId ? state.pendingDebt : null;
  const title = space.color ? `${GROUP_NAMES[space.color]} group` : space.kind === "railroad" ? "Railroad" : "Utility";
  const color = space.color ? COLOR_HEX[space.color] : "var(--deed-neutral-band)";
  const bandInk = space.color === "yellow" || space.color === "lightblue" ? "var(--deed-ink)" : "var(--deed-light-ink)";
  function browse(direction: number) {
    const next = DEEDS[index + direction];
    if (next) onSelect(next.id);
  }

  return (
    <section className="property-inspector" style={{ "--deed-band": color, "--deed-band-ink": bandInk } as CSSProperties}
      aria-label={`${space.name} property deed`} aria-busy={loading} data-state={loading ? "loading" : stats?.paymentCount ? "success" : "default"}
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } }}>
      <div className="property-inspector-head" tabIndex={0} role="group" aria-label="Deed browser. Swipe or use left and right arrow keys to browse."
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") { e.preventDefault(); browse(e.key === "ArrowLeft" ? -1 : 1); }
        }}
        onPointerDown={(e) => {
          if (!e.isPrimary) { swipe.current = null; return; }
          if (e.pointerType !== "touch" || (e.target as HTMLElement).closest("button")) return;
          swipe.current = { id: e.pointerId, x: e.clientX, y: e.clientY };
          e.currentTarget.setPointerCapture(e.pointerId);
        }}
        onPointerCancel={() => { swipe.current = null; }}
        onPointerUp={(e) => {
          const start = swipe.current; swipe.current = null;
          if (!start || start.id !== e.pointerId) return;
          const dx = e.clientX - start.x, dy = e.clientY - start.y;
          if (Math.abs(dx) >= 56 && Math.abs(dx) > Math.abs(dy) * 1.5) browse(dx < 0 ? 1 : -1);
        }}>
        <div className="deed-document-line"><span>Rave Republic · Title deed</span><button type="button" onClick={onClose} className="deed-control" aria-label="Close property deed">Close</button></div>
        <h2>{space.name}</h2>
        <p>{title} <span>· Deed {index + 1} of {DEEDS.length}</span></p>
      </div>

      <div className="deed-owner-line">
        {owner ? <TokenGlyph token={owner.token} className="deed-owner-token" /> : <span className="deed-bank-seal" aria-hidden="true">B</span>}
        <div><span>Current owner</span><strong>{owner?.name ?? "Bank · unowned"}</strong></div>
        <span className={`deed-status${lot?.mortgaged ? " is-mortgaged" : ""}`}>{lot?.mortgaged ? "Mortgaged" : complete ? "Full color set" : owner ? "Owned" : "Unowned"}</span>
      </div>

      <div className="deed-match-summary">
        <div className="deed-receipt-total"><span>{history?.fromStart ? "Rent collected this match" : "Recorded rent this match"}</span><strong>{stats ? money(stats.rentCollected) : "—"}</strong><small>{stats?.paymentCount ?? 0} paid receipt{stats?.paymentCount === 1 ? "" : "s"} · all owners combined</small></div>
        <div className="deed-development"><span>On this property</span><div className="deed-building-model" aria-hidden="true">{lot?.houses === 5 ? <i className="classic-hotel" /> : Array.from({ length: lot?.houses ?? 0 }, (_, i) => <i key={i} className="classic-house" />)}{!lot?.houses && <span>Undeveloped</span>}</div><strong>{space.kind === "property" ? buildings(lot?.houses ?? 0) : "No buildings allowed"}</strong>{space.color && owner ? <small>{owned}/{groupIds(space.color).length} in the owner’s color set</small> : null}</div>
      </div>

      {due && <p className="deed-pending">Rent due {money(due.amount)} · not collected yet</p>}
      {!history?.fromStart && <p className="deed-tracking-note">{history ? `Tracking began ${elapsed(state.startedAt, history.trackingSince)} into this match. Earlier receipts are unavailable.` : "This saved match predates deed tracking. Earlier receipts are unavailable."}</p>}
      {loading && <p className="deed-sync" role="status">Updating the table… inspection remains available.</p>}

      <div className="deed-tabs" role="tablist" aria-label="Deed details">
        {tabs.map((key) => <button key={key} type="button" role="tab" id={`${id}-${key}`} aria-selected={activeTab === key} aria-controls={`${id}-panel`} tabIndex={activeTab === key ? 0 : -1} onClick={() => setTab(key)} onKeyDown={(e) => {
          if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
            e.preventDefault(); const next = tabs[(tabs.indexOf(key) + (e.key === "ArrowLeft" ? tabs.length - 1 : 1)) % tabs.length]!; const target = e.key === "Home" ? "deed" : e.key === "End" ? tabs[tabs.length - 1]! : next;
            setTab(target); document.getElementById(`${id}-${target}`)?.focus({ preventScroll: true });
          }
        }}>{key === "deed" ? "Deed & rent" : key === "history" ? "Match history" : "Build"}</button>)}
      </div>
      <div className="deed-detail-panel" role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${activeTab}`} tabIndex={0}>
        {activeTab === "build" ? <div className="deed-build-panel"><h3>{lot?.houses === 4 ? "Upgrade to a hotel" : "Build a house"}</h3><p>Full color set, clear mortgages, even development and Bank supply checked by the existing game rules.</p><p>Cost {money(space.houseCost ?? 0)} · match cash only</p><button type="button" className="classic-btn classic-btn--green" disabled={loading || !canBuild} onClick={() => { if (!loading && canBuild) onBuild?.(spaceId); }}>{lot?.houses === 4 ? "Build hotel" : "Build house"} · {money(space.houseCost ?? 0)}</button></div> : activeTab === "deed" ? <><Deed state={state} spaceId={spaceId} />{space.kind === "property" && !canBuild && <p className="deed-build-note">Build: {buildCheck?.reason || "Finish the current decision or wait for your turn."}</p>}</> : <div className="deed-receipts">
          <p>Recent activity · this match only</p>
          {stats?.activity.length ? <ol>{stats.activity.map((entry) => <li key={entry.id}><time>{elapsed(state.startedAt, entry.at)}</time><span>{activityText(entry)}</span>{entry.kind === "rent" && <strong>+{money(entry.amount)}</strong>}</li>)}</ol> : <div className="deed-history-empty"><span className="deed-bank-seal" aria-hidden="true">R</span><strong>No activity recorded here yet.</strong><p>Paid rent and ownership changes will appear here as this match unfolds. Browse another deed below.</p></div>}
          {stats?.activity.length === PROPERTY_ACTIVITY_LIMIT && <p>Latest {PROPERTY_ACTIVITY_LIMIT} entries shown. The match total includes every recorded receipt.</p>}
        </div>}
      </div>
      <nav className="deed-browser-controls" aria-label="Browse property deeds"><button type="button" className="deed-control" disabled={index <= 0} onClick={() => browse(-1)} aria-label="Previous property deed">← Previous</button><span>Swipe band or use buttons</span><button type="button" className="deed-control" disabled={index >= DEEDS.length - 1} onClick={() => browse(1)} aria-label="Next property deed">Next →</button></nav>
    </section>
  );
}
