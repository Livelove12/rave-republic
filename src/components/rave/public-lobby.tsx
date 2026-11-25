import { classifyLobbyRoom, mapPracticeRoomToLobby } from "@/components/rave/lobby-rooms.ts";
import { RoomListingRow } from "@/components/rave/room-listing.tsx";
import { listPracticeRooms, type PublicPracticeRoom } from "@/lib/multiplayer/practice-rooms.ts";
import { useNavigate } from "@tanstack/react-router";
import { RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";

export function PublicLobby({
  onCreate,
  embedded = false,
  hideCreateButton = false,
}: {
  onCreate: () => void;
  embedded?: boolean;
  hideCreateButton?: boolean;
}) {
  const nav = useNavigate();
  const [rooms, setRooms] = useState<PublicPracticeRoom[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<"open" | "all">("open");
  const [query, setQuery] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [joining, setJoining] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    async function pull() {
      if (pending) return;
      pending = true;
      try {
        const next = await listPracticeRooms(controller.signal);
        if (!controller.signal.aborted) {
          setRooms(next);
          setError(null);
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Could not load rooms");
      } finally {
        pending = false;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void pull();
    const timer = window.setInterval(() => void pull(), 4000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [refresh]);

  async function join(code: string) {
    setJoining(code);
    setError(null);
    try {
      // Recheck capacity immediately before entering, not just at poll time.
      const fresh = (await listPracticeRooms()).find((r) => r.code === code);
      if (!fresh || fresh.status !== "open" || fresh.occupied >= fresh.limit) {
        throw new Error("That room is no longer open. Choose another table.");
      }
      await nav({ to: "/demo/$code", params: { code }, search: { host: false, limit: fresh.limit } });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not join room");
    } finally {
      setJoining(null);
    }
  }

  const visible = rooms.filter(
    (r) =>
      (filter === "all" || (r.status === "open" && r.occupied < r.limit)) &&
      `${r.code} ${r.hostName}`.toLowerCase().includes(query.toLowerCase()),
  );

  return (
    <section
      className={embedded ? "public-lobby public-lobby--embedded" : "public-lobby"}
      aria-label="Game lobby"
    >
      <header className="public-lobby-head">
        <div>
          <p className="account-label text-[10px]">Public tables · Free practice</p>
          <h2 className="account-title mt-0.5 text-2xl">Game lobby</h2>
        </div>
        {!hideCreateButton ? (
          <button type="button" className="classic-btn classic-btn--green" onClick={onCreate}>
            Create room
          </button>
        ) : null}
      </header>

      <div className="public-lobby-tools">
        <label>
          <span className="account-label text-[10px]">Search</span>
          <input
            type="search"
            placeholder="Host name or code"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <label>
          <span className="account-label text-[10px]">Filter</span>
          <select value={filter} onChange={(e) => setFilter(e.target.value as "open" | "all")}>
            <option value="open">Open seats</option>
            <option value="all">All rooms</option>
          </select>
        </label>
        <button
          type="button"
          className="classic-btn classic-btn--tiny min-h-11 gap-1.5 px-3"
          aria-label="Refresh rooms"
          onClick={() => setRefresh((n) => n + 1)}
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Refresh</span>
        </button>
      </div>

      {error ? (
        <div className="account-panel-inset mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg px-3.5 py-2.5 text-sm text-[#ffb4a8]" role="alert">
          <span>{error}</span>
          <button type="button" className="classic-btn classic-btn--tiny" onClick={() => setRefresh((n) => n + 1)}>
            Retry
          </button>
        </div>
      ) : null}

      {loading ? (
        <div className="mt-4 space-y-2.5" role="status" aria-label="Loading public tables">
          <div className="dash-skeleton h-16 rounded-lg" />
          <div className="dash-skeleton h-16 rounded-lg" />
          <div className="dash-skeleton h-16 rounded-lg" />
        </div>
      ) : !visible.length ? (
        <div className="account-panel-inset mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg px-4 py-5">
          <div>
            <p className="font-display text-base tracking-wide text-[#fbf9ee] uppercase">
              {query ? "No matching tables" : "No open public tables"}
            </p>
            <p className="mt-0.5 text-xs text-[#a9e9df]/90">
              {query ? "Clear your search or switch to All rooms." : "Open a table to invite friends or wait for players."}
            </p>
          </div>
          {query ? (
            <button type="button" className="classic-btn classic-btn--tiny" onClick={() => setQuery("")}>
              Clear search
            </button>
          ) : (
            <button type="button" className="classic-btn classic-btn--tiny" onClick={onCreate}>
              Open table
            </button>
          )}
        </div>
      ) : (
        <div className="public-lobby-rooms">
          {visible.map((room) => {
            const mapped = mapPracticeRoomToLobby(room);
            const classification = classifyLobbyRoom(mapped);
            return (
              <RoomListingRow
                key={room.code}
                room={mapped}
                classification={classification}
                actionVariant="demo"
                busy={joining !== null}
                joining={joining === room.code}
                onJoin={(target) => void join(target.code)}
              />
            );
          })}
        </div>
      )}
    </section>
  );
}
