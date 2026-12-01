import { TokenGlyph, TOKEN_LABEL } from "@/components/game/token-glyph.tsx";
import { RivalriesPanel } from "@/components/rave/rivalries-panel.tsx";
import { useGameWallet } from "@/components/rave/game-wallet-provider";
import { TOKENS, type TokenId } from "@/lib/game/types.ts";
import type { LeaderboardEntry } from "@/lib/player/rankings.server.ts";
import type { MatchHistoryEntry, WalletView } from "@/lib/rave/types.ts";
import { Link } from "@tanstack/react-router";
import { Award, Check, Pencil, ShieldCheck, Trophy, Wallet } from "lucide-react";
import { useState } from "react";

function shortRef(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function ProfileView({
  wallet,
  avatarUrl,
  email,
  emailVerified,
  isDevFallback,
  verifiedWallet,
  matches,
  ranking,
  onSaveProfile,
}: {
  wallet: WalletView;
  avatarUrl?: string | null;
  email?: string | null;
  emailVerified?: boolean;
  isDevFallback: boolean;
  verifiedWallet: string | null;
  matches: MatchHistoryEntry[];
  ranking: LeaderboardEntry | null;
  onSaveProfile: (name: string, token: TokenId) => Promise<void>;
}) {
  const gameWallet = useGameWallet();
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState(wallet.name);
  const [draftToken, setDraftToken] = useState<TokenId>(wallet.token);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [imgBroken, setImgBroken] = useState(false);

  const winRate =
    wallet.totalGames > 0 ? `${Math.round((wallet.wins / wallet.totalGames) * 100)}%` : "—";

  const gameWalletStatus = isDevFallback
    ? "Local dev preview"
    : gameWallet.state?.status === "ready"
      ? "Ready"
      : gameWallet.state?.status === "revoked"
        ? "Paused"
        : gameWallet.failed || gameWallet.state?.status === "retry"
          ? "Retry needed"
          : gameWallet.state && !gameWallet.state.providerConfigured
            ? "Unavailable"
            : "Syncing";

  async function submitEdit(event: React.FormEvent) {
    event.preventDefault();
    const clean = draftName.trim();
    if (!clean) {
      setSaveError("Enter a display name.");
      return;
    }
    setSaving(true);
    setSaveError(null);
    setSavedNotice(null);
    try {
      await onSaveProfile(clean, draftToken);
      setEditing(false);
      setSavedNotice("Profile updated.");
      window.setTimeout(() => setSavedNotice(null), 2200);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Could not update profile.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="mx-auto max-w-5xl space-y-5 px-3 py-5 sm:py-7">
      {/* Player Identity Hero */}
      <section className="classic-panel p-5 sm:p-7" aria-label="Player profile">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-center gap-4">
            <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-full gold-ring">
              {avatarUrl && !imgBroken ? (
                <img
                  src={avatarUrl}
                  alt={wallet.name}
                  className="h-full w-full object-cover"
                  onError={() => setImgBroken(true)}
                />
              ) : (
                <TokenGlyph token={wallet.token} className="h-9 w-9" />
              )}
            </div>

            <div className="min-w-0">
              <p className="account-label text-[10px]">Player identity</p>
              <h1 className="account-title truncate text-3xl leading-none sm:text-4xl">
                {wallet.name}
              </h1>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {wallet.username ? (
                  <span className="wallet-pill max-w-full truncate font-mono" title={`@${wallet.username}`}>@{wallet.username}</span>
                ) : (
                  <Link to="/settings" className="wallet-pill hover:border-[#ffe66a] hover:text-[#ffe66a]">
                    Set @username
                  </Link>
                )}
                {ranking ? (
                  <Link to="/rankings" className="wallet-pill wallet-pill--ok gap-1">
                    <Trophy className="h-3 w-3" aria-hidden="true" />
                    <span>Rank #{ranking.rank}</span>
                  </Link>
                ) : null}
                <span className="inline-flex items-center gap-1.5 font-mono text-xs text-[#a9e9df]/90">
                  <TokenGlyph token={wallet.token} className="h-4 w-4" />
                  <span>{TOKEN_LABEL[wallet.token]}</span>
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="classic-btn classic-btn--tiny min-h-10 gap-1.5 px-3"
              onClick={() => {
                setDraftName(wallet.name);
                setDraftToken(wallet.token);
                setSaveError(null);
                setEditing((v) => !v);
              }}
            >
              <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
              <span>{editing ? "Cancel" : "Edit profile"}</span>
            </button>
            <Link to="/settings" className="classic-btn classic-btn--tiny min-h-10 px-3">
              Settings
            </Link>
            <Link to="/wallet" className="classic-btn classic-btn--green classic-btn--tiny min-h-10 gap-1.5 px-3">
              <Wallet className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Wallet</span>
            </Link>
          </div>
        </div>

        {savedNotice ? (
          <p className="mt-3 inline-flex items-center gap-1.5 text-xs text-[#8ef06a]" role="status">
            <Check className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{savedNotice}</span>
          </p>
        ) : null}

        {editing ? (
          <form className="account-panel-inset mt-5 space-y-4 rounded-xl p-4" onSubmit={submitEdit}>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block text-xs text-[#d9f3ec]">
                <span className="account-label block text-[10px]">Display name</span>
                <input
                  type="text"
                  maxLength={18}
                  value={draftName}
                  disabled={saving}
                  onChange={(e) => setDraftName(e.target.value)}
                  className="sunken-recess mt-1.5 min-h-11 w-full rounded-lg px-3 text-sm text-white"
                  placeholder="Player"
                />
              </label>

              <div>
                <p className="account-label text-[10px]">Preferred board piece ({TOKEN_LABEL[draftToken]})</p>
                <div className="mt-1.5 flex flex-wrap gap-2">
                  {TOKENS.map((t) => (
                    <button
                      key={t}
                      type="button"
                      disabled={saving}
                      aria-label={TOKEN_LABEL[t]}
                      aria-pressed={draftToken === t}
                      onClick={() => setDraftToken(t)}
                      className={`flex h-11 w-11 items-center justify-center rounded-full ${
                        draftToken === t ? "gold-ring" : "gold-ring-wait opacity-80 hover:opacity-100"
                      }`}
                    >
                      <TokenGlyph token={t} className="h-6 w-6" />
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {saveError ? (
              <p className="text-xs text-[#ffb4a8]" role="alert">
                {saveError}
              </p>
            ) : null}

            <div className="flex justify-end gap-2">
              <button type="submit" className="classic-btn classic-btn--green" disabled={saving}>
                {saving ? "Saving…" : "Save changes"}
              </button>
            </div>
          </form>
        ) : null}

        {/* Real Career Statistics */}
        <dl className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="account-panel-inset rounded-xl px-4 py-3">
            <dt className="account-label text-[10px]">Games played</dt>
            <dd className="mt-1 font-display text-2xl text-[#fbf9ee] tabular-nums">{wallet.totalGames}</dd>
          </div>
          <div className="account-panel-inset rounded-xl px-4 py-3">
            <dt className="account-label text-[10px]">Wins</dt>
            <dd className="mt-1 font-display text-2xl text-[#8ef06a] tabular-nums">{wallet.wins}</dd>
          </div>
          <div className="account-panel-inset rounded-xl px-4 py-3">
            <dt className="account-label text-[10px]">Win rate</dt>
            <dd className="mt-1 font-display text-2xl text-[#fbf9ee] tabular-nums">{winRate}</dd>
          </div>
          <div className="account-panel-inset rounded-xl px-4 py-3">
            <dt className="account-label text-[10px]">Reputation</dt>
            <dd className="mt-1 font-display text-2xl text-[#ffe66a] tabular-nums">{wallet.reputation}</dd>
          </div>
        </dl>
      </section>

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_300px]">
        {/* Match History */}
        <section className="classic-panel p-5 sm:p-6" aria-label="Game history">
          <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#8ed8d1]/25 pb-3">
            <div className="flex items-center gap-2">
              <Award className="h-4 w-4 text-[#8ef06a]" aria-hidden="true" />
              <h2 className="account-title text-2xl">Game history</h2>
            </div>
            <span className="font-mono text-xs text-[#a9e9df]/85 tabular-nums">
              {matches.length} {matches.length === 1 ? "match" : "matches"}
            </span>
          </header>

          {matches.length === 0 ? (
            <div className="account-panel-inset mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-5">
              <div>
                <p className="font-display text-base tracking-wide text-[#fbf9ee] uppercase">No recorded matches yet</p>
                <p className="mt-0.5 text-xs text-[#a9e9df]/85">
                  Finish an account match from the Lobby to build your standing and history.
                </p>
              </div>
              <Link to="/lobby" className="classic-btn classic-btn--green classic-btn--tiny">
                Open Lobby
              </Link>
            </div>
          ) : (
            <ul className="ext-list mt-2">
              {matches.map((m) => {
                const statusText =
                  m.status === "live"
                    ? "Live"
                    : m.won
                      ? "Won"
                      : m.forfeited
                        ? "Forfeited"
                        : m.rank
                          ? `#${m.rank}`
                          : "Settled";
                const statusTone = m.won
                  ? "wallet-pill--ok"
                  : m.forfeited
                    ? "wallet-pill--warn"
                    : "";

                return (
                  <li key={m.matchId} className="ext-row">
                    <div className="min-w-0">
                      <p className="font-display text-sm tracking-wide text-[#fbf9ee] uppercase">
                        Room {m.roomId} · {m.stakeTier}
                      </p>
                      <p className="mt-0.5 break-words text-xs text-[#a9e9df]/90">
                        {m.players
                          .map((p) => `${p.name}${p.username ? ` (@${p.username})` : ""}${p.isBot ? " [Bot]" : ""}`)
                          .join(", ")}
                      </p>
                      <p className="mt-0.5 font-mono text-[11px] text-[#a9e9df]/75">
                        <time dateTime={m.endedAt ?? m.startedAt}>
                          {new Date(m.endedAt ?? m.startedAt).toLocaleString()}
                        </time>
                        {m.winnerName
                          ? ` · Winner ${m.winnerName}${m.winnerUsername ? ` (@${m.winnerUsername})` : ""}`
                          : ""}
                      </p>
                    </div>

                    <div className="shrink-0 text-right">
                      <span className={`wallet-pill ${statusTone}`}>{statusText}</span>
                      {m.status === "live" ? (
                        <div className="mt-1">
                          <Link
                            to="/play/$code"
                            params={{ code: m.roomId }}
                            className="text-xs text-[#8ef06a] underline underline-offset-4"
                          >
                            Rejoin
                          </Link>
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          <RivalriesPanel matches={matches} selfId={wallet.userId} embedded />
        </section>

        {/* Account Information */}
        <aside className="classic-panel p-5 sm:p-6" aria-label="Account information">
          <header className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/25 pb-3">
            <h2 className="account-title text-xl">Account info</h2>
            <ShieldCheck className="h-4 w-4 text-[#8ef06a]" aria-hidden="true" />
          </header>

          <dl className="mt-4 space-y-3 text-xs">
            <div className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/15 pb-2.5">
              <dt className="text-[#a9e9df]/80">Account status</dt>
              <dd className="wallet-pill wallet-pill--ok">Active</dd>
            </div>
            <div className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/15 pb-2.5">
              <dt className="shrink-0 text-[#a9e9df]/80">Handle</dt>
              <dd className="min-w-0 truncate text-right font-mono text-[#fbf9ee]" title={wallet.username ? `@${wallet.username}` : undefined}>
                {wallet.username ? `@${wallet.username}` : "Not set"}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/15 pb-2.5">
              <dt className="shrink-0 text-[#a9e9df]/80">Email</dt>
              <dd className="min-w-0 truncate text-right font-mono text-[#fbf9ee]" title={email ?? undefined}>
                {email ? (emailVerified ? email : `${email} (unverified)`) : isDevFallback ? "Local dev" : "Not linked"}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/15 pb-2.5">
              <dt className="text-[#a9e9df]/80">Game wallet</dt>
              <dd className="font-mono text-[#c3f6f0]">{gameWalletStatus}</dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-[#a9e9df]/80">Payout wallet</dt>
              <dd className="font-mono text-[#fbf9ee]">
                {verifiedWallet ? shortRef(verifiedWallet) : "Not linked"}
              </dd>
            </div>
          </dl>

          <div className="mt-5 flex flex-col gap-2">
            <Link to="/rankings" className="classic-btn min-h-10">
              View rankings
            </Link>
            <Link to="/settings" className="classic-btn classic-btn--green min-h-10">
              Account &amp; security
            </Link>
          </div>
        </aside>
      </div>
    </main>
  );
}
