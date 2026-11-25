import { RaveBaron } from "@/components/game/classic/mascot.tsx";
import { TokenGlyph, TOKEN_LABEL } from "@/components/game/token-glyph.tsx";
import { withAdvance } from "@/components/rave/advance.ts";
import { useGameWallet } from "@/components/rave/game-wallet-provider";
import { classifyLobbyRoom, mapAccountRoomToLobby } from "@/components/rave/lobby-rooms.ts";
import { PublicLobby } from "@/components/rave/public-lobby.tsx";
import { RoomListingRow } from "@/components/rave/room-listing.tsx";
import { TOKENS, type TokenId } from "@/lib/game/types.ts";
import { dropInStreet, joinRoom, listRooms, updateMyProfile } from "@/lib/rave/api.ts";
import type { RoomView, WalletView } from "@/lib/rave/types.ts";
import { Link, useNavigate } from "@tanstack/react-router";
import { AlertCircle, ArrowRight, Play, Plus, RefreshCw, Wallet } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

export function Lobby({
  wallet,
  onWallet,
  onCreatePractice,
}: {
  wallet: WalletView;
  onWallet: (w: WalletView) => void;
  onCreatePractice: () => void;
}) {
  const nav = useNavigate();
  const gameWallet = useGameWallet();
  const [rooms, setRooms] = useState<RoomView[]>([]);
  const [roomsLoading, setRoomsLoading] = useState(true);
  const [roomsError, setRoomsError] = useState<string | null>(null);
  const [lobbyTab, setLobbyTab] = useState<"account" | "practice">("account");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [joinCode, setJoinCode] = useState("");
  const [name, setName] = useState(wallet.name);
  const [token, setToken] = useState<TokenId>(wallet.token);
  const [profileSaved, setProfileSaved] = useState(false);

  useEffect(() => {
    setName(wallet.name);
    setToken(wallet.token);
  }, [wallet.name, wallet.token]);

  const pullRooms = useCallback(async () => {
    try {
      const rows = await listRooms();
      setRooms(rows);
      setRoomsError(null);
    } catch (err) {
      setRoomsError(err instanceof Error ? err.message : "Could not load account rooms.");
    } finally {
      setRoomsLoading(false);
    }
  }, []);

  useEffect(() => {
    let live = true;
    let inFlight = false;
    const pull = (force = false) => {
      if (inFlight || (!force && typeof document !== "undefined" && document.hidden)) return;
      inFlight = true;
      void listRooms()
        .then((rows) => {
          if (live) {
            setRooms(rows);
            setRoomsError(null);
          }
        })
        .catch((err) => {
          if (live) setRoomsError(err instanceof Error ? err.message : "Could not load account rooms.");
        })
        .finally(() => {
          inFlight = false;
          if (live) setRoomsLoading(false);
        });
    };
    const onVisibility = () => {
      if (!document.hidden) pull(true);
    };
    pull(true);
    const timer = window.setInterval(() => pull(false), 4000);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      live = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  async function persistIdentity(nextName = name, nextToken = token) {
    if (nextName === wallet.name && nextToken === wallet.token) return;
    const next = await updateMyProfile({ data: { name: nextName, token: nextToken } });
    onWallet(next);
    setProfileSaved(true);
    window.setTimeout(() => setProfileSaved(false), 1800);
  }

  async function playNow() {
    setBusy(true);
    setError(null);
    try {
      await persistIdentity();
      const res = await dropInStreet({ data: withAdvance({ name, token }, false) });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      await nav({ to: "/play/$code", params: { code: res.roomId } });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start match.");
    } finally {
      setBusy(false);
    }
  }

  async function join(id: string) {
    setBusy(true);
    setError(null);
    try {
      await persistIdentity();
      const res = await joinRoom({ data: withAdvance({ id, name, token }, false) });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      if (res.room.status === "live") await nav({ to: "/play/$code", params: { code: res.room.id } });
      else await nav({ to: "/room/$code", params: { code: res.room.id } });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not join room.");
    } finally {
      setBusy(false);
    }
  }

  const seatedRooms = rooms.filter((r) => r.youSeated);
  const walletNeedsAttention = gameWallet.failed || gameWallet.state?.status === "retry" || gameWallet.state?.status === "revoked";
  const notificationsCount = seatedRooms.length + (!wallet.username ? 1 : 0) + (walletNeedsAttention ? 1 : 0);

  return (
    <main className="mx-auto max-w-5xl space-y-5 px-3 py-5 sm:py-7">
      <section className="classic-panel dash-hero p-5 sm:p-7" aria-label="Player dashboard">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full gold-ring">
              <TokenGlyph token={token} className="h-6 w-6" />
            </span>
            <div className="min-w-0">
              <p className="account-label text-[10px]">
                {wallet.username ? `@${wallet.username}` : "Game account"}
              </p>
              <h1 className="account-title truncate text-3xl leading-none sm:text-4xl">
                {wallet.name}
              </h1>
            </div>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              id="start-game"
              className="classic-btn classic-btn--green dash-cta-primary min-h-12 gap-2 px-5"
              disabled={busy}
              onClick={() => void playNow()}
            >
              <Play className="h-4 w-4 fill-current" aria-hidden="true" />
              <span>{busy ? "Opening table…" : "Play now"}</span>
            </button>
            <Link
              to="/create"
              className="classic-btn min-h-12 gap-1.5"
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Create room</span>
            </Link>
            <Link to="/wallet" className="classic-btn min-h-12 gap-2">
              <Wallet className="h-4 w-4" aria-hidden="true" />
              <span>Wallet</span>
            </Link>
          </div>
        </div>

        <div className="hidden shrink-0 items-center gap-4 md:flex">
          <dl className="account-panel-inset grid gap-2.5 rounded-xl px-4 py-3 text-right">
            <div>
              <dt className="account-label text-[10px]">Reputation</dt>
              <dd className="font-mono text-lg font-semibold text-[#ffe66a] tabular-nums">{wallet.reputation}</dd>
            </div>
            <div>
              <dt className="account-label text-[10px]">Wins / Games</dt>
              <dd className="font-mono text-sm text-[#fbf9ee] tabular-nums">
                {wallet.wins} / {wallet.totalGames}
              </dd>
            </div>
          </dl>
          <RaveBaron className="h-40 w-auto drop-shadow-[0_10px_18px_rgba(0,0,0,0.45)]" />
        </div>
      </section>

      {notificationsCount > 0 ? (
        <section className="space-y-2" aria-label="Game notifications">
          {seatedRooms.map((r) => (
            <div key={`seated-${r.id}`} className="classic-panel dash-notice px-4 py-3">
              <div className="flex min-w-0 items-center gap-2.5">
                <AlertCircle className="h-4 w-4 shrink-0 text-[#8ef06a]" aria-hidden="true" />
                <p className="truncate text-sm text-[#fbf9ee]">
                  {r.status === "live" ? `Active match in room ${r.id}` : `Waiting in room ${r.id}`}
                </p>
              </div>
              <Link
                to={r.status === "live" ? "/play/$code" : "/room/$code"}
                params={{ code: r.id }}
                className="classic-btn classic-btn--green classic-btn--tiny shrink-0 gap-1 px-3"
              >
                <span>Rejoin</span>
                <ArrowRight className="h-3 w-3" aria-hidden="true" />
              </Link>
            </div>
          ))}

          {!wallet.username ? (
            <div className="classic-panel dash-notice px-4 py-3">
              <p className="text-sm text-[#d9f3ec]">Choose a @username so players can find you in lobbies and rankings.</p>
              <Link to="/settings" className="classic-btn classic-btn--tiny shrink-0 px-3">
                Set @username
              </Link>
            </div>
          ) : null}

          {walletNeedsAttention ? (
            <div className="classic-panel dash-notice px-4 py-3" role="alert">
              <p className="text-sm text-[#ffb4a8]">
                {gameWallet.state?.status === "revoked"
                  ? "Automatic game wallet access is paused."
                  : "Could not finish automatic game wallet setup."}
              </p>
              <div className="flex items-center gap-2">
                {gameWallet.state?.status !== "revoked" ? (
                  <button type="button" className="classic-btn classic-btn--tiny px-3" onClick={gameWallet.retry}>
                    Retry
                  </button>
                ) : null}
                <Link to="/wallet" className="classic-btn classic-btn--tiny px-3">
                  Wallet
                </Link>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_280px]">
        <section className="classic-panel p-4 sm:p-5" aria-label="Available rooms">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#8ed8d1]/30 pb-3">
            <div className="dash-tabs" role="tablist" aria-label="Lobby views">
              <button
                type="button"
                role="tab"
                aria-selected={lobbyTab === "account"}
                className={`dash-tab ${lobbyTab === "account" ? "is-active" : ""}`}
                onClick={() => setLobbyTab("account")}
              >
                Account tables ({rooms.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={lobbyTab === "practice"}
                className={`dash-tab ${lobbyTab === "practice" ? "is-active" : ""}`}
                onClick={() => setLobbyTab("practice")}
              >
                Public practice
              </button>
            </div>

            {lobbyTab === "account" ? (
              <div className="flex items-center gap-3">
                <Link
                  to="/lobby"
                  className="text-xs font-semibold tracking-wider text-[#a9e9df] uppercase underline underline-offset-4 hover:text-[#fbf9ee]"
                >
                  Full lobby
                </Link>
                <button
                  type="button"
                  className="classic-btn classic-btn--tiny gap-1.5 px-3"
                  aria-label="Refresh account rooms"
                  onClick={() => void pullRooms()}
                >
                  <RefreshCw className="h-3 w-3" aria-hidden="true" />
                  <span>Refresh</span>
                </button>
              </div>
            ) : (
              <Link
                to="/lobby"
                className="text-xs font-semibold tracking-wider text-[#a9e9df] uppercase underline underline-offset-4 hover:text-[#fbf9ee]"
              >
                Full lobby
              </Link>
            )}
          </div>

          {lobbyTab === "account" ? (
            <div className="mt-4">
              {roomsError ? (
                <div className="account-panel-inset mb-3 flex flex-wrap items-center justify-between gap-3 rounded-lg px-3.5 py-2.5 text-sm text-[#ffb4a8]" role="alert">
                  <span>{roomsError}</span>
                  <button type="button" className="classic-btn classic-btn--tiny" onClick={() => void pullRooms()}>
                    Retry
                  </button>
                </div>
              ) : null}

              {roomsLoading ? (
                <div className="space-y-2.5" role="status" aria-label="Loading account rooms">
                  <div className="dash-skeleton h-16 rounded-lg" />
                  <div className="dash-skeleton h-16 rounded-lg" />
                </div>
              ) : rooms.length === 0 ? (
                <div className="account-panel-inset flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-6">
                  <div>
                    <p className="font-display text-base tracking-wide text-[#fbf9ee] uppercase">No open account tables</p>
                    <p className="mt-0.5 text-xs text-[#a9e9df]/90">Open a room for invited players, or start a table vs bots.</p>
                  </div>
                  <Link to="/create" className="classic-btn classic-btn--tiny">
                    Open table
                  </Link>
                </div>
              ) : (
                <div className="space-y-2.5">
                  {rooms.map((r) => {
                    const mapped = mapAccountRoomToLobby(r);
                    const classification = classifyLobbyRoom(mapped);
                    return (
                      <RoomListingRow
                        key={mapped.id}
                        room={mapped}
                        classification={classification}
                        busy={busy}
                        onJoin={(target) => void join(target.code)}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <div className="mt-4">
              <PublicLobby onCreate={onCreatePractice} embedded hideCreateButton />
            </div>
          )}
        </section>

        <aside className="flex flex-col gap-4">
          <section className="classic-panel p-4 sm:p-5" aria-label="Join by room code">
            <p className="account-label text-[10px]">Direct invite</p>
            <h2 className="account-title mt-0.5 text-xl">Join by code</h2>
            <form
              className="mt-3 flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (joinCode.trim()) void join(joinCode.trim());
              }}
            >
              <input
                className="sunken-recess min-h-11 min-w-0 flex-1 rounded-lg px-3 font-mono text-sm text-white uppercase"
                placeholder="Room code"
                aria-label="Account room code"
                value={joinCode}
                onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
                maxLength={8}
                suppressHydrationWarning
              />
              <button
                type="submit"
                className="classic-btn min-h-11 shrink-0 px-3.5"
                disabled={busy || !joinCode.trim()}
              >
                Join
              </button>
            </form>
            {error ? (
              <p className="mt-2.5 text-xs text-[#ffb4a8]" role="alert">
                {error}
              </p>
            ) : null}
          </section>

          <section className="classic-panel p-4 sm:p-5" aria-label="Seat profile">
            <div className="flex items-center justify-between gap-2">
              <p className="account-label text-[10px]">Seat settings</p>
              {profileSaved ? <span className="font-mono text-[11px] text-[#8ef06a]">Saved</span> : null}
            </div>
            <label className="mt-2.5 block text-xs text-[#d9f3ec]">
              <span className="account-label text-[10px]">Table name</span>
              <input
                className="sunken-recess mt-1 min-h-11 w-full rounded-lg px-3 text-sm text-white"
                value={name}
                maxLength={18}
                onChange={(e) => setName(e.target.value)}
                onBlur={() => void persistIdentity()}
                suppressHydrationWarning
              />
            </label>
            <p className="account-label mt-3 text-[10px]">Game piece</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {TOKENS.map((t) => (
                <button
                  key={t}
                  type="button"
                  aria-label={TOKEN_LABEL[t]}
                  onClick={() => {
                    setToken(t);
                    void persistIdentity(name, t);
                  }}
                  className={`flex h-11 w-11 items-center justify-center rounded-full ${token === t ? "gold-ring" : "gold-ring-wait"}`}
                >
                  <TokenGlyph token={t} className="h-6 w-6" />
                </button>
              ))}
            </div>
          </section>
        </aside>
      </div>
    </main>
  );
}
