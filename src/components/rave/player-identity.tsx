import { useEffect, useState } from "react";
import { checkUsername, getMyPlayerAccount, registerUsername, searchPlayers } from "@/lib/player/api";
import type { PlayerAccount } from "@/lib/player/accounts.server";
import { TokenGlyph } from "@/components/game/token-glyph";
import type { TokenId } from "@/lib/game/types";

const field = "account-field mt-1 min-h-11 w-full rounded-lg px-3";
const label = "account-label block text-[11px]";

export function PlayerIdentity({ onUsernameChanged }: { onUsernameChanged?: (username: string) => void } = {}) {
  const [account, setAccount] = useState<PlayerAccount | null>(null);
  const [loading, setLoading] = useState(true);
  const [username, setUsername] = useState("");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Array<Pick<PlayerAccount, "playerId" | "username" | "name" | "token">>>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let live = true;
    void getMyPlayerAccount()
      .then(player => { if (live) { setAccount(player); setUsername(player.usernameChosen ? player.username : ""); } })
      .catch(err => { if (live) setError(err instanceof Error ? err.message : "Could not load your player account."); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, []);
  async function run(work: () => Promise<void>) {
    setBusy(true); setError(""); setNotice("");
    try { await work(); } catch (err) { setError(err instanceof Error ? err.message : "Something went wrong. Please try again."); }
    finally { setBusy(false); }
  }
  const unchanged = Boolean(account?.usernameChosen && username.trim().toLowerCase() === account.username.toLowerCase());
  return <section className="account-panel mt-6 p-5 sm:p-6" aria-label="Player identity" aria-busy={busy}>
    <header className="flex flex-wrap items-end justify-between gap-2 border-b border-[#d5ad45]/30 pb-3">
      <h2 className="account-title text-2xl">Your player identity</h2>
      <span className="account-label text-[10px]">Username</span>
    </header>
    {loading ? (
      <p className="account-panel-inset mt-4 px-3 py-2 text-sm text-muted" role="status">Checking your seat…</p>
    ) : account ? (
      account.usernameChosen ? (
        <p className="account-panel-inset mt-4 break-all px-3 py-2 font-mono text-sm text-gold">@{account.username}</p>
      ) : (
        <p className="account-panel-inset mt-4 px-3 py-2 text-sm text-sage">No username chosen yet. Pick one below so other players can find you.</p>
      )
    ) : null}
    <p className="mt-3 text-sm leading-relaxed text-sage">Your username is how players find you. Changing sign-in methods or external wallets never changes your player ID or game history.</p>
    <form className="mt-4 space-y-3" onSubmit={event => { event.preventDefault(); if (!account) return; void run(async () => {
      if (account.usernameChosen && username.trim().toLowerCase() !== account.username.toLowerCase()) {
        const confirmed = window.confirm(`Change your username to @${username.trim()}? Your player ID, games and balances stay the same, and the old username stays reserved.`);
        if (!confirmed) return;
      }
      const saved = await registerUsername({ data: { username: username.trim(), expectedVersion: account.version } });
      setAccount(saved); setUsername(saved.username); onUsernameChanged?.(saved.username); setNotice("Username saved. Your player ID and game history are unchanged.");
    }); }}>
      <label className="block">
        <span className={label}>Username</span>
        <input
          className={field}
          name="username"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={24}
          value={username}
          onChange={event => setUsername(event.target.value)}
          placeholder="Choose a unique username…"
          aria-describedby="username-help"
        />
      </label>
      <p id="username-help" className="text-xs leading-relaxed text-muted">3–24 letters, numbers or underscores; start with a letter. Case-insensitive. Former usernames stay reserved so nobody can impersonate your old identity.</p>
      <div className="flex flex-wrap gap-3">
        <button type="button" className="btn-bottom-bar min-h-11 rounded-lg px-3 font-display text-sm tracking-[0.12em] uppercase" disabled={busy || !account || username.trim().length < 3} onClick={() => void run(async () => {
          const result = await checkUsername({ data: { username: username.trim() } });
          setNotice(result.reason);
        })}>Check availability</button>
        <button type="submit" className="btn-gold min-h-11 rounded-lg px-3 font-display text-sm tracking-[0.12em] uppercase" disabled={busy || !account || username.trim().length < 3 || unchanged}>{busy ? "Please wait…" : "Save username"}</button>
      </div>
    </form>
    <form className="mt-7 space-y-3 border-t border-[#d5ad45]/25 pt-5" onSubmit={event => { event.preventDefault(); void run(async () => {
      setResults([]);
      const found = await searchPlayers({ data: { query: query.trim() } });
      setResults(found);
      if (!found.length) setNotice("No matching players. Check the spelling, or try their current username.");
    }); }}>
      <label className="block">
        <span className={label}>Find a player by username</span>
        <input
          className={field}
          name="player-search"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          minLength={3}
          maxLength={24}
          value={query}
          onChange={event => setQuery(event.target.value)}
          placeholder="At least 3 characters…"
          aria-describedby="player-search-help"
        />
      </label>
      <p id="player-search-help" className="text-xs leading-relaxed text-muted">Players are listed by their current username, not by wallet address.</p>
      <button type="submit" className="btn-emerald min-h-11 rounded-lg px-3 font-display text-sm tracking-[0.12em] uppercase" disabled={busy || !account || query.trim().length < 3}>Find players</button>
      <ul className="space-y-2" aria-label="Matching players" aria-live="polite">{results.map(player => <li key={player.playerId} className="account-panel-inset flex items-center gap-3 px-3 py-2">
        <TokenGlyph token={player.token as TokenId} className="h-6 w-6 shrink-0" />
        <div className="min-w-0">
          <p className="break-all text-sm text-gold">@{player.username}</p>
          <p className="truncate text-xs text-sage">{player.name}</p>
        </div>
      </li>)}</ul>
    </form>
    {error && <p role="alert" className="account-panel-inset mt-4 px-3 py-2 text-sm text-[#ffb4a8]">{error}</p>}
    {notice && <p role="status" className="account-panel-inset mt-4 px-3 py-2 text-sm text-sage">{notice}</p>}
  </section>;
}
