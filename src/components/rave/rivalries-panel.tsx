import { buildRivalries, type RivalryRecord } from "@/lib/rave/rivalries.ts";
import type { MatchHistoryEntry } from "@/lib/rave/types.ts";
import { Swords } from "lucide-react";

const RESULT_LABEL: Record<RivalryRecord["lastResult"], string> = {
  win: "won",
  loss: "lost",
  draw: "drew",
};

function money(value: number): string {
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}$${Math.abs(Math.round(value)).toLocaleString()}`;
}

export function RivalriesPanel({
  matches,
  selfId,
  limit = 6,
  className = "",
  embedded = false,
}: {
  matches: MatchHistoryEntry[];
  selfId: string;
  limit?: number;
  className?: string;
  /** Render inside an existing panel without a second card border. */
  embedded?: boolean;
}) {
  const rivalries = buildRivalries(matches, selfId, limit);
  if (rivalries.length === 0) return null;

  return (
    <section
      className={embedded ? "mt-5 border-t border-[#8ed8d1]/25 pt-4" : `classic-panel p-5 sm:p-6 ${className}`}
      aria-label="Rivalries"
    >
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#8ed8d1]/25 pb-3">
        <div className="flex items-center gap-2">
          <Swords className="h-4 w-4 text-[#ffe66a]" aria-hidden="true" />
          <h2 className="account-title text-xl">Rivalries</h2>
        </div>
        <span className="font-mono text-[11px] text-[#a9e9df]/85">Head-to-head · settled matches</span>
      </header>

      <ul className="ext-list mt-2">
        {rivalries.map((record) => (
          <li key={record.opponentId} className="ext-row">
            <div className="min-w-0">
              <p className="font-display text-sm tracking-wide text-[#fbf9ee] uppercase">
                {record.name}
                {record.username ? ` (@${record.username})` : ""}
                {record.isBot ? " [Bot]" : ""}
              </p>
              <p className="mt-0.5 text-xs text-[#a9e9df]/85">
                {record.matches} {record.matches === 1 ? "match" : "matches"} · last {RESULT_LABEL[record.lastResult]} ·{" "}
                {new Date(record.lastPlayedAt).toLocaleDateString()}
              </p>
            </div>
            <div className="shrink-0 text-right">
              <p className="font-display text-base text-[#fbf9ee] tabular-nums" aria-label={`${record.wins} wins, ${record.losses} losses, ${record.draws} draws`}>
                {record.wins}–{record.losses}
                {record.draws > 0 ? `–${record.draws}` : ""}
              </p>
              <p className={`font-mono text-[11px] tabular-nums ${record.netWorthEdge >= 0 ? "text-[#8ef06a]" : "text-[#ffb4a8]"}`}>
                {money(record.netWorthEdge)} net worth
              </p>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
