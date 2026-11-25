import { TokenGlyph } from "@/components/game/token-glyph.tsx";
import type { LeaderboardResponse, RankingCategory } from "@/lib/player/rankings.server.ts";
import { getLeaderboard } from "@/lib/player/rankings-api.ts";
import { Link } from "@tanstack/react-router";
import { Medal, RefreshCw, Trophy } from "lucide-react";
import { useEffect, useState } from "react";

const CATEGORIES: Array<{ id: RankingCategory; label: string }> = [
  { id: "reputation", label: "Reputation" },
  { id: "wins", label: "Most wins" },
  { id: "win_rate", label: "Win rate" },
];

export function RankingsView({ signedIn }: { signedIn: boolean }) {
  const [category, setCategory] = useState<RankingCategory>("reputation");
  const [data, setData] = useState<LeaderboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    void getLeaderboard({ data: { category } })
      .then((res) => {
        if (active) setData(res);
      })
      .catch((err: unknown) => {
        if (active) {
          setError(err instanceof Error ? err.message : "Could not load rankings.");
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [category, refreshTick]);

  const you = data?.currentPlayer ?? null;

  return (
    <main className="mx-auto max-w-5xl space-y-5 px-3 py-5 sm:py-7">
      {/* Header + Ranking Category Selector */}
      <section className="classic-panel p-5 sm:p-6" aria-label="Leaderboard header">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="account-label text-[11px]">
              {data?.periodLabel ?? "All-time standings"}
            </p>
            <h1 className="account-title mt-0.5 text-3xl leading-none sm:text-4xl">Rankings</h1>
            <p className="mt-2 font-mono text-xs text-[#a9e9df]/90 tabular-nums">
              {data
                ? `${data.totalRankedPlayers} active ${data.totalRankedPlayers === 1 ? "player" : "players"} ranked`
                : "Competitive standings across completed account games"}
            </p>
          </div>

          <button
            type="button"
            className="classic-btn classic-btn--tiny min-h-10 gap-1.5 px-3"
            disabled={loading}
            onClick={() => setRefreshTick((n) => n + 1)}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>

        <div
          className="mt-5 flex flex-wrap gap-2 border-t border-[#8ed8d1]/25 pt-4"
          role="group"
          aria-label="Ranking categories"
        >
          {CATEGORIES.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={category === item.id}
              onClick={() => setCategory(item.id)}
              className={`lobby-chip ${category === item.id ? "is-active" : ""}`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </section>

      {/* Current Player Standing Spotlight */}
      {you ? (
        <section className="classic-panel rankings-spotlight p-5 sm:p-6" aria-label="Your ranking position">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3.5">
              <span className="rankings-rank rankings-rank--you">#{you.rank}</span>
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full gold-ring">
                <TokenGlyph token={you.token} className="h-6 w-6" />
              </span>
              <div className="min-w-0">
                <p className="account-label text-[10px]">Your position</p>
                <p className="truncate font-display text-xl tracking-wide text-[#fbf9ee] uppercase">
                  {you.name}
                  {you.username ? (
                    <span className="ml-2 font-mono text-xs font-normal text-[#a9e9df]">@{you.username}</span>
                  ) : null}
                </p>
              </div>
            </div>

            <dl className="flex flex-wrap items-center gap-5 text-right">
              <div>
                <dt className="account-label text-[10px]">Rep</dt>
                <dd className="font-mono text-lg font-bold text-[#ffe66a] tabular-nums">{you.reputation}</dd>
              </div>
              <div>
                <dt className="account-label text-[10px]">Wins / Games</dt>
                <dd className="font-mono text-sm font-semibold text-[#fbf9ee] tabular-nums">
                  {you.wins} / {you.totalGames}
                </dd>
              </div>
              <div>
                <dt className="account-label text-[10px]">Win rate</dt>
                <dd className="font-mono text-sm font-semibold text-[#8ef06a] tabular-nums">
                  {you.totalGames > 0 ? `${you.winRatePct}%` : "—"}
                </dd>
              </div>
            </dl>
          </div>
        </section>
      ) : signedIn && !loading && data ? (
        <section className="classic-panel flex flex-wrap items-center justify-between gap-3 p-4 sm:px-6" aria-label="Unranked status">
          <div>
            <p className="font-display text-base tracking-wide text-[#fbf9ee] uppercase">
              Unranked in Win rate
            </p>
            <p className="mt-0.5 text-xs text-[#a9e9df]/85">
              Finish at least one account match in the Lobby to qualify for Win rate rankings.
            </p>
          </div>
          <Link to="/lobby" className="classic-btn classic-btn--green classic-btn--tiny">
            Play in Lobby
          </Link>
        </section>
      ) : null}

      {/* Leaderboard List */}
      <section className="classic-panel p-4 sm:p-6" aria-label="Leaderboard table">
        {error ? (
          <div
            className="account-panel-inset flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3 text-sm text-[#ffb4a8]"
            role="alert"
          >
            <span>{error}</span>
            <button type="button" className="classic-btn classic-btn--tiny" onClick={() => setRefreshTick((n) => n + 1)}>
              Retry
            </button>
          </div>
        ) : loading ? (
          <div className="space-y-2.5" role="status" aria-label="Loading leaderboard">
            <div className="dash-skeleton h-16 rounded-xl" />
            <div className="dash-skeleton h-16 rounded-xl" />
            <div className="dash-skeleton h-16 rounded-xl" />
          </div>
        ) : !data || data.entries.length === 0 ? (
          <div className="account-panel-inset flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-6">
            <div>
              <p className="font-display text-lg tracking-wide text-[#fbf9ee] uppercase">No ranked players yet</p>
              <p className="mt-0.5 text-xs text-[#a9e9df]/85">
                {category === "win_rate"
                  ? "No completed account matches recorded yet. Finish a match to appear here."
                  : "Sign in and join a table to take the top spot."}
              </p>
            </div>
            <Link to="/lobby" className="classic-btn classic-btn--green">
              Browse Lobby
            </Link>
          </div>
        ) : (
          <ol className="space-y-2.5">
            {data.entries.map((entry, idx) => {
              const medalClass =
                entry.rank === 1
                  ? "rankings-rank--1"
                  : entry.rank === 2
                    ? "rankings-rank--2"
                    : entry.rank === 3
                      ? "rankings-rank--3"
                      : "";

              return (
                <li
                  key={`${entry.rank}-${entry.username ?? entry.name}-${idx}`}
                  className={`rankings-row ${entry.isYou ? "is-you" : ""}`}
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <span className={`rankings-rank ${medalClass}`}>
                      {entry.rank <= 3 ? (
                        <Medal className="h-3.5 w-3.5" aria-hidden="true" />
                      ) : null}
                      <span>#{entry.rank}</span>
                    </span>
                    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full gold-ring-wait">
                      <TokenGlyph token={entry.token} className="h-6 w-6" />
                    </span>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="truncate font-display text-base tracking-wide text-[#fbf9ee] uppercase">
                          {entry.name}
                        </p>
                        {entry.isYou ? <span className="wallet-pill wallet-pill--ok">You</span> : null}
                      </div>
                      <p className="font-mono text-xs text-[#a9e9df]/85">
                        {entry.username ? `@${entry.username}` : "Account player"}
                      </p>
                    </div>
                  </div>

                  <div className="rankings-stats">
                    <div>
                      <span className="block text-[10px] text-[#a9e9df]/70 uppercase">Rep</span>
                      <span className="text-sm font-semibold text-[#ffe66a]">{entry.reputation}</span>
                    </div>
                    <div>
                      <span className="block text-[10px] text-[#a9e9df]/70 uppercase">Wins / Games</span>
                      <span className="text-sm text-[#fbf9ee]">
                        {entry.wins} / {entry.totalGames}
                      </span>
                    </div>
                    <div>
                      <span className="block text-[10px] text-[#a9e9df]/70 uppercase">Win rate</span>
                      <span className="text-sm font-semibold text-[#8ef06a]">
                        {entry.totalGames > 0 ? `${entry.winRatePct}%` : "—"}
                      </span>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        )}

        <footer className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[#8ed8d1]/20 pt-3 text-xs text-[#a9e9df]/80">
          <span className="inline-flex items-center gap-1.5">
            <Trophy className="h-3.5 w-3.5 text-[#ffe66a]" aria-hidden="true" />
            <span>Standings reflect completed account matches; public Demo matches do not alter rank.</span>
          </span>
          {signedIn ? (
            <Link to="/profile" className="text-[#c3f6f0] underline underline-offset-4 hover:text-[#fbf9ee]">
              Your Profile
            </Link>
          ) : null}
        </footer>
      </section>
    </main>
  );
}
