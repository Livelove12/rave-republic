import { REACTIONS, standings } from "@/lib/game/match-insights.ts";
import type { Action, GameState } from "@/lib/game/types.ts";
import { money } from "@/lib/utils.ts";

/** Uses the existing menu controls and typography; no new design tokens. */
export function MatchPanel({ state, selfId, busy, send }: { state: GameState; selfId: string; busy: boolean; send: (a: Action) => void }) {
  return <section aria-label="Match statistics">
    <h2 className="font-display text-2xl">Match standings</h2>
    <p className="text-xs">Ranked by current net worth; tied totals share a rank. Eliminated players follow active players. Final settlement uses the existing match rules.</p>
    {!state.insights?.fromStart && <p className="text-xs">Historical counters cover activity recorded since tracking began in this saved match.</p>}
    <ol>{standings(state).map((p) => <li key={p.id} className="mt-3">
      <strong>#{p.rank} {p.name}{p.username ? ` (@${p.username})` : ""}{p.id === selfId ? " · You" : ""}{p.bankrupt ? " · Eliminated" : ""}</strong>
      <p className="text-sm">Net worth {money(p.netWorth)} · Gameplay cash {money(p.cash)}</p>
      <p className="text-sm">{p.properties} properties · {p.districts} districts · {p.auctionWins} auction wins</p>
      <p className="text-sm">Rent paid {money(p.rentPaid)} · collected {money(p.rentCollected)}</p>
      <p className="text-sm">{p.purchased} purchased · {p.traded} deeds traded in/out</p>
    </li>)}</ol>
    <h3 className="mt-4 font-display">Quick reactions</h3>
    <div className="flex flex-wrap gap-2">{Object.entries(REACTIONS).map(([reaction, label]) => <button key={reaction} type="button" className="classic-btn" disabled={busy || state.players.find((p) => p.id === selfId)?.bankrupt || state.phase === "game_over"} onClick={() => send({ type: "react", reaction: reaction as keyof typeof REACTIONS })}>{label}</button>)}</div>
    <details className="mt-4"><summary>Match activity · oldest first</summary>
      <p className="text-xs">Latest 200 property transactions, trades, auctions and reactions. Counters retain all recorded activity.</p>
      <ol>{state.insights?.activity.map((e) => <li className="mt-2 text-sm" key={e.id}><time>{new Date(e.at).toLocaleTimeString()}</time> · {e.text}</li>)}</ol>
    </details>
    <details className="mt-4"><summary>Gameplay history · oldest first</summary><p className="text-xs">Latest 100 gameplay events, including movement, special events and eliminations.</p><ol>{[...state.log].reverse().map((e) => <li className="mt-2 text-sm" key={e.id}><time>{new Date(e.at).toLocaleTimeString()}</time> · {e.text}</li>)}</ol></details>
  </section>;
}
