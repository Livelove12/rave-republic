import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { listPracticeRooms, type PublicPracticeRoom } from "@/lib/multiplayer/practice-rooms.ts";

export function PublicLobby({ onCreate }: { onCreate: () => void }) {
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
        if (!controller.signal.aborted) { setRooms(next); setError(null); }
      } catch (err) {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Could not load rooms");
      } finally {
        pending = false;
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void pull();
    const timer = window.setInterval(() => void pull(), 4000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [refresh]);

  async function join(room: PublicPracticeRoom) {
    setJoining(room.code);
    setError(null);
    try {
      // Recheck capacity immediately before entering, not just at poll time.
      const fresh = (await listPracticeRooms()).find((r) => r.code === room.code);
      if (!fresh || fresh.status !== "open" || fresh.occupied >= fresh.limit) throw new Error("That room is no longer open. Choose another table.");
      await nav({ to: "/demo/$code", params: { code: room.code }, search: { host: false, limit: fresh.limit } });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not join room");
    } finally { setJoining(null); }
  }

  const visible = rooms.filter((r) => (filter === "all" || (r.status === "open" && r.occupied < r.limit)) && `${r.code} ${r.hostName}`.toLowerCase().includes(query.toLowerCase()));

  return (
    <section className="public-lobby" aria-label="Game lobby">
      <header className="public-lobby-head">
        <div><h1>Game lobby</h1><p>Find a table. Pick a character. Play with people.</p></div>
        <button type="button" className="classic-btn classic-btn--green" onClick={onCreate}>Create room</button>
      </header>
      <div className="public-lobby-tools">
        <label>Find a room<input type="search" placeholder="Host name or room code" value={query} onChange={(e) => setQuery(e.target.value)} /></label>
        <label>Show<select value={filter} onChange={(e) => setFilter(e.target.value as "open" | "all")}><option value="open">Open seats</option><option value="all">All rooms</option></select></label>
        <button type="button" className="classic-btn classic-btn--tiny" onClick={() => setRefresh((n) => n + 1)}>Refresh</button>
      </div>
      <p className="public-lobby-note">Public practice rooms · free entry · no account needed · no token wagers</p>
      {error ? <p className="public-lobby-message" role="alert">{error}</p> : null}
      {loading ? <p className="public-lobby-message" role="status">Finding tables…</p> : !visible.length ? (
        <div className="public-lobby-message"><h2>{query ? "No matching rooms" : "No open tables yet"}</h2><p>{query ? "Try a different host name or code." : "Create a room and it will appear here for everyone. No fake rooms or hidden bots."}</p></div>
      ) : (
        <div className="public-lobby-rooms">
          {visible.map((room) => {
            const full = room.occupied >= room.limit;
            const playable = room.status === "open" && !full;
            return (
              <article key={room.code} className="public-room">
                <div><h2>{room.hostName}’s table</h2><p className="public-room-code">{room.code} · Classic board</p></div>
                <div><strong>{room.occupied} / {room.limit}</strong><p>{room.status === "playing" ? "Playing" : full ? "Full · starting soon" : `${room.limit - room.occupied} open seat${room.limit - room.occupied === 1 ? "" : "s"}`}</p></div>
                <div><strong>Free</strong><p>Practice chips</p></div>
                <button type="button" className="classic-btn" disabled={!playable || joining !== null} onClick={() => void join(room)}>{joining === room.code ? "Joining…" : room.status === "playing" ? "In game" : full ? "Full" : "Join room"}</button>
              </article>
            );
          })}
        </div>
      )}
      <p className="public-lobby-note">Updates automatically. The host must keep the room open. Started or abandoned rooms cannot accept new players.</p>
    </section>
  );
}
