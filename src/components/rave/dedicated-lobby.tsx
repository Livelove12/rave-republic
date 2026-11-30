import { withAdvance } from "@/components/rave/advance.ts";
import {
  classifyLobbyRoom,
  filterLobbyRooms,
  mapAccountRoomToLobby,
  mapPracticeRoomToLobby,
  type LobbyRoom,
  type LobbyScopeFilter,
  type LobbyStatusFilter,
} from "@/components/rave/lobby-rooms.ts";
import { RoomListingRow } from "@/components/rave/room-listing.tsx";
import { listPracticeRooms } from "@/lib/multiplayer/practice-rooms.ts";
import { joinRoom, listRooms } from "@/lib/rave/api.ts";
import type { RoomView, SeatView, WalletView } from "@/lib/rave/types.ts";
import { Link, useNavigate } from "@tanstack/react-router";
import { Plus, RefreshCw, Search } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { PlayerBackingSeatStats, PlayerBackingSlipDialog } from "./player-backing-slip.tsx";

export function DedicatedLobby({
  wallet,
}: {
  wallet: WalletView | null;
}) {
  const nav = useNavigate();
  const signedIn = Boolean(wallet);

  const [rooms, setRooms] = useState<LobbyRoom[]>([]);
  const [accountRooms, setAccountRooms] = useState<RoomView[]>([]);
  const [backingSelection, setBackingSelection] = useState<{ room: RoomView; seat: SeatView } | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [joinError, setJoinError] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<LobbyStatusFilter>("open");
  const [scope, setScope] = useState<LobbyScopeFilter>("all");
  const [seats, setSeats] = useState(0);

  const [joiningId, setJoiningId] = useState<string | null>(null);
  const [inviteCode, setInviteCode] = useState("");
  const [inviteBusy, setInviteBusy] = useState(false);

  const [refreshTick, setRefreshTick] = useState(0);

  const fetchAllRooms = useCallback(
    async (signal?: AbortSignal) => {
      const practicePromise = listPracticeRooms(signal);
      const accountPromise = signedIn ? listRooms() : Promise.resolve([]);
      const [practiceRes, accountRes] = await Promise.allSettled([practicePromise, accountPromise]);

      const merged: LobbyRoom[] = [];
      let rawAccountRooms: RoomView[] = [];
      let anySucceeded = false;

      if (accountRes.status === "fulfilled") {
        anySucceeded = true;
        rawAccountRooms = accountRes.value;
        for (const r of accountRes.value) {
          merged.push(mapAccountRoomToLobby(r));
        }
      }
      if (practiceRes.status === "fulfilled") {
        anySucceeded = true;
        for (const r of practiceRes.value) {
          merged.push(mapPracticeRoomToLobby(r));
        }
      }

      if (!anySucceeded) {
        const firstErr =
          accountRes.status === "rejected"
            ? accountRes.reason
            : practiceRes.status === "rejected"
              ? practiceRes.reason
              : null;
        throw firstErr instanceof Error ? firstErr : new Error("Could not load game rooms.");
      }

      return { merged, rawAccountRooms };
    },
    [signedIn],
  );

  useEffect(() => {
    const controller = new AbortController();
    let pending = false;

    async function pull(force = false) {
      if (pending || (!force && typeof document !== "undefined" && document.hidden)) return;
      pending = true;
      try {
        const next = await fetchAllRooms(controller.signal);
        if (!controller.signal.aborted) {
          setRooms(next.merged);
          setAccountRooms(next.rawAccountRooms);
          setError(null);
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(err instanceof Error ? err.message : "Could not load game rooms.");
        }
      } finally {
        pending = false;
        if (!controller.signal.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    }

    const onVisibility = () => {
      if (!document.hidden) void pull(true);
    };

    void pull(true);
    const timer = window.setInterval(() => void pull(false), 5000);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [fetchAllRooms, refreshTick]);

  async function handleJoin(room: LobbyRoom) {
    setJoiningId(room.id);
    setJoinError(null);
    try {
      if (room.kind === "demo") {
        const fresh = (await listPracticeRooms()).find((r) => r.code === room.code);
        if (!fresh || fresh.status !== "open" || fresh.occupied >= fresh.limit) {
          throw new Error(`Room ${room.code} is no longer open. Pick another open table.`);
        }
        await nav({ to: "/demo/$code", params: { code: room.code }, search: { host: false, limit: fresh.limit } });
        return;
      }

      if (!wallet) throw new Error("Sign in to join an account room.");
      const res = await joinRoom({
        data: withAdvance({ id: room.code, name: wallet.name, token: wallet.token }, false),
      });
      if (!res.ok) {
        throw new Error(res.error);
      }
      if (res.room.status === "live") {
        await nav({ to: "/play/$code", params: { code: res.room.id } });
      } else {
        await nav({ to: "/room/$code", params: { code: res.room.id } });
      }
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : "Could not join room.");
    } finally {
      setJoiningId(null);
    }
  }

  async function handleJoinByCode(event: React.FormEvent) {
    event.preventDefault();
    const clean = inviteCode.trim().toUpperCase();
    if (!clean) return;
    setInviteBusy(true);
    setJoinError(null);
    try {
      const existing = rooms.find((r) => r.code.toUpperCase() === clean);
      if (existing) {
        await handleJoin(existing);
        return;
      }
      if (wallet) {
        const res = await joinRoom({
          data: withAdvance({ id: clean, name: wallet.name, token: wallet.token }, false),
        });
        if (res.ok) {
          if (res.room.status === "live") await nav({ to: "/play/$code", params: { code: res.room.id } });
          else await nav({ to: "/room/$code", params: { code: res.room.id } });
          return;
        }
      }
      const practice = (await listPracticeRooms()).find((r) => r.code.toUpperCase() === clean);
      if (!practice) {
        throw new Error(`Room ${clean} was not found or is no longer active.`);
      }
      if (practice.status !== "open" || practice.occupied >= practice.limit) {
        throw new Error(`Room ${clean} is full or already in progress.`);
      }
      await nav({ to: "/demo/$code", params: { code: practice.code }, search: { host: false, limit: practice.limit } });
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : "Could not join room code.");
    } finally {
      setInviteBusy(false);
    }
  }

  function resetFilters() {
    setQuery("");
    setStatus("open");
    setScope("all");
    setSeats(0);
  }

  // Compute live counts across scoped rooms for clear discovery pills.
  const scopedRooms = rooms.filter((r) => scope === "all" || r.kind === scope);
  let waitingCount = 0;
  let fillingCount = 0;
  let activeCount = 0;
  for (const room of scopedRooms) {
    const cls = classifyLobbyRoom(room);
    if (cls.state === "waiting") waitingCount++;
    else if (cls.state === "filling") fillingCount++;
    else if (cls.state === "active") activeCount++;
  }
  const openCount = waitingCount + fillingCount;

  const visible = filterLobbyRooms(rooms, { query, status, scope, seats });
  const hasFilters = Boolean(query.trim()) || status !== "open" || scope !== "all" || seats !== 0;
  const openFundedRooms = accountRooms.filter(
    (r) => Boolean(r.wager) && r.status === "open" && r.seats.some((s) => !s.isBot),
  );

  return (
    <main className="mx-auto max-w-5xl space-y-5 px-3 py-5 sm:py-7">
      {/* Header + Primary Create / Code Join Controls */}
      <section className="classic-panel p-5 sm:p-6" aria-label="Lobby header">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <p className="account-label text-[11px]">Live room directory</p>
            <h1 className="account-title mt-0.5 text-3xl leading-none sm:text-4xl">Lobby</h1>
            <p className="mt-2 font-mono text-xs text-[#a9e9df]/90 tabular-nums">
              {openCount} open ({fillingCount} filling fast) · {activeCount} active
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <form className="flex items-center gap-2" onSubmit={handleJoinByCode}>
              <input
                className="sunken-recess min-h-11 w-32 rounded-lg px-3 font-mono text-xs text-white uppercase sm:w-36"
                placeholder="Room code"
                aria-label="Join by room code"
                value={inviteCode}
                onChange={(e) => {
                  setInviteCode(e.target.value.toUpperCase());
                  setJoinError(null);
                }}
                maxLength={10}
              />
              <button
                type="submit"
                className="classic-btn min-h-11 px-3.5"
                disabled={inviteBusy || !inviteCode.trim()}
              >
                {inviteBusy ? "…" : "Join"}
              </button>
            </form>

            <Link
              to="/create"
              className="classic-btn classic-btn--green min-h-11 gap-1.5"
            >
              <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Create room</span>
            </Link>
          </div>
        </div>
      </section>

      {/* Main Discovery Surface */}
      <section className="classic-panel p-4 sm:p-6" aria-label="Available rooms">
        {/* Search + Dropdown Filters */}
        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
          <label className="block min-w-0">
            <span className="account-label text-[10px]">Search rooms</span>
            <div className="relative mt-1">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-[#a9e9df]/80"
                aria-hidden="true"
              />
              <input
                type="search"
                aria-label="Search rooms"
                className="sunken-recess min-h-11 w-full rounded-lg pr-3 pl-9 text-sm text-white"
                placeholder="Host, code, mode, or rules…"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          </label>

          {signedIn ? (
            <label className="block">
              <span className="account-label text-[10px]">Table type</span>
              <select
                aria-label="Table type"
                className="sunken-recess mt-1 min-h-11 w-full rounded-lg px-3 text-sm text-white"
                value={scope}
                onChange={(e) => setScope(e.target.value as LobbyScopeFilter)}
              >
                <option value="all">All tables</option>
                <option value="account">Account &amp; Mainnet</option>
                <option value="demo">Free demo</option>
              </select>
            </label>
          ) : null}

          <label className="block">
            <span className="account-label text-[10px]">Seats</span>
            <select
              aria-label="Seat capacity"
              className="sunken-recess mt-1 min-h-11 w-full rounded-lg px-3 text-sm text-white"
              value={seats}
              onChange={(e) => setSeats(Number(e.target.value))}
            >
              <option value={0}>Any seats</option>
              <option value={2}>2 players</option>
              <option value={3}>3 players</option>
              <option value={4}>4 players</option>
              <option value={5}>5 players</option>
            </select>
          </label>
        </div>

        {/* Status Chips + Refresh */}
        <div className="lobby-filter-bar mt-4 border-b border-[#8ed8d1]/25 pb-4">
          <div className="lobby-chip-group" role="group" aria-label="Room status filter">
            <button
              type="button"
              className={`lobby-chip ${status === "open" ? "is-active" : ""}`}
              aria-pressed={status === "open"}
              onClick={() => setStatus("open")}
            >
              Open ({openCount})
            </button>
            <button
              type="button"
              className={`lobby-chip ${status === "filling" ? "is-active" : ""}`}
              aria-pressed={status === "filling"}
              onClick={() => setStatus("filling")}
            >
              Filling fast ({fillingCount})
            </button>
            <button
              type="button"
              className={`lobby-chip ${status === "active" ? "is-active" : ""}`}
              aria-pressed={status === "active"}
              onClick={() => setStatus("active")}
            >
              In game ({activeCount})
            </button>
            <button
              type="button"
              className={`lobby-chip ${status === "all" ? "is-active" : ""}`}
              aria-pressed={status === "all"}
              onClick={() => setStatus("all")}
            >
              All ({scopedRooms.length})
            </button>
          </div>

          <button
            type="button"
            className="classic-btn classic-btn--tiny min-h-9 gap-1.5 px-3"
            disabled={refreshing}
            onClick={() => {
              setRefreshing(true);
              setRefreshTick((n) => n + 1);
            }}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} aria-hidden="true" />
            <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
          </button>
        </div>

        {error || joinError ? (
          <div
            className="account-panel-inset mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-3 text-sm text-[#ffb4a8]"
            role="alert"
          >
            <span>{joinError || error}</span>
            <button
              type="button"
              className="classic-btn classic-btn--tiny"
              onClick={() => {
                setJoinError(null);
                setError(null);
                setRefreshTick((n) => n + 1);
              }}
            >
              Retry
            </button>
          </div>
        ) : null}

        {/* Room List / Loading / Empty States */}
        {loading ? (
          <div className="mt-4 space-y-2.5" role="status" aria-label="Loading lobby rooms">
            <div className="dash-skeleton h-20 rounded-xl" />
            <div className="dash-skeleton h-20 rounded-xl" />
            <div className="dash-skeleton h-20 rounded-xl" />
          </div>
        ) : visible.length === 0 ? (
          <div className="account-panel-inset mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl px-4 py-6">
            <div>
              <p className="font-display text-lg tracking-wide text-[#fbf9ee] uppercase">
                {hasFilters ? "No matching rooms" : "No open rooms right now"}
              </p>
              <p className="mt-1 text-xs text-[#a9e9df]/90">
                {hasFilters
                  ? "Try clearing your search or switching to All to inspect active or full tables."
                  : "Open a new room to host players on your terms."}
              </p>
            </div>
            {hasFilters ? (
              <button type="button" className="classic-btn classic-btn--tiny" onClick={resetFilters}>
                Reset filters
              </button>
            ) : (
              <Link to="/create" className="classic-btn classic-btn--green">
                Create room
              </Link>
            )}
          </div>
        ) : (
          <div className="mt-4 space-y-2.5">
            {visible.map(({ room, classification }) => (
              <RoomListingRow
                key={room.id}
                room={room}
                classification={classification}
                busy={joiningId !== null || inviteBusy}
                joining={joiningId === room.id}
                onJoin={(target) => void handleJoin(target)}
              />
            ))}
          </div>
        )}
      </section>

      {/* Player Backing Markets for Open Funded Clearing Rooms */}
      {signedIn && openFundedRooms.length > 0 ? (
        <section
          className="classic-panel p-4 sm:p-6"
          aria-label="Player Backing Markets"
          data-testid="lobby-player-backing"
        >
          <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[#8ed8d1]/25 pb-3">
            <div>
              <p className="account-label text-[10px]">Pre-Match Cleared Funds Staking</p>
              <h2 className="account-title mt-0.5 text-2xl">
                Player Backing · Open Clearing Rooms
              </h2>
              <p className="mt-1 text-xs text-[#a9e9df]/90">
                Back (LONG) or fade (SHORT) seated human players before match start using cleared winnings. 5% House Rake · 7.5% Captain&apos;s Cut on Long wins.
              </p>
            </div>
            <span className="lobby-chip is-active !min-h-7 !px-3 !text-[11px]">
              {openFundedRooms.length} Open Table{openFundedRooms.length === 1 ? "" : "s"}
            </span>
          </div>

          <div className="mt-4 space-y-4">
            {openFundedRooms.map((room) => (
              <div key={room.id} className="account-panel-inset rounded-xl p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="lobby-code-chip">{room.id}</span>
                    <span className="font-display text-base tracking-wide text-[#fbf9ee] uppercase">
                      {room.wager?.entryUsd} Clearing Entry
                    </span>
                    <span className="font-mono text-[11px] text-[#a9e9df] tabular-nums">
                      {room.seats.length}/{room.playerLimit} seated
                    </span>
                  </div>
                  <Link
                    to="/room/$code"
                    params={{ code: room.id }}
                    className="classic-btn classic-btn--tiny"
                  >
                    Open Waiting Room
                  </Link>
                </div>

                <ul className="wait-seat-grid">
                  {room.seats
                    .filter((s) => !s.isBot)
                    .map((seat) => (
                      <li key={seat.userId} className="wait-seat-card">
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="truncate font-display text-base tracking-wider text-[#fbf9ee] uppercase">
                              {seat.name}
                            </p>
                            {seat.userId === room.creatorId ? (
                              <span className="wallet-pill">Host</span>
                            ) : null}
                            {seat.username ? (
                              <span className="font-mono text-xs text-[#a9e9df]/85">
                                @{seat.username}
                              </span>
                            ) : null}
                          </div>

                          <PlayerBackingSeatStats
                            seat={seat}
                            showLeveraged={Boolean(seat.isLeveragedEntry)}
                            showBackAction={true}
                            onOpenBacking={() => setBackingSelection({ room, seat })}
                          />
                        </div>
                      </li>
                    ))}
                </ul>
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <PlayerBackingSlipDialog
        open={backingSelection !== null}
        roomId={backingSelection?.room.id ?? ""}
        seat={backingSelection?.seat ?? null}
        entryUsd={backingSelection?.room.wager?.entryUsd}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setBackingSelection(null);
        }}
        onBetPlaced={() => setRefreshTick((n) => n + 1)}
      />
    </main>
  );
}
