import { RaveBaron } from "@/components/game/classic/mascot.tsx";
import { listPracticeRooms } from "@/lib/multiplayer/practice-rooms.ts";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowRight, Play, Plus, Wallet } from "lucide-react";
import { useState } from "react";
import { PublicLobby } from "./public-lobby.tsx";

export function Landing({ onDemo, onCreate }: { onDemo: () => void; onCreate: () => void }) {
  const nav = useNavigate();
  const [code, setCode] = useState("");
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  async function joinByCode() {
    const clean = code.trim().toUpperCase();
    if (!clean) return;
    setJoinBusy(true);
    setJoinError(null);
    try {
      const rooms = await listPracticeRooms();
      const match = rooms.find((r) => r.code.toUpperCase() === clean);
      if (!match) {
        setJoinError(`Room ${clean} was not found among active public tables.`);
        return;
      }
      if (match.status !== "open" || match.occupied >= match.limit) {
        setJoinError(`Room ${clean} is no longer accepting seats.`);
        return;
      }
      await nav({ to: "/demo/$code", params: { code: match.code }, search: { host: false, limit: match.limit } });
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : "Could not check room code.");
    } finally {
      setJoinBusy(false);
    }
  }

  return (
    <main className="mx-auto max-w-5xl space-y-5 px-3 py-5 sm:py-7">
      <section className="classic-panel dash-hero p-5 sm:p-7" aria-label="Welcome and quick play">
        <div className="min-w-0">
          <p className="account-label text-[11px]">Property trading floor</p>
          <h1 className="account-title mt-1 text-4xl leading-none sm:text-5xl">Rave Republic</h1>
          <p className="mt-2.5 max-w-md text-sm leading-relaxed text-[#d9f3ec]">
            Pick a seat and deal. Play solo vs bots right now, or join a live table.
          </p>
          <div className="mt-5 flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              id="play-demo"
              className="classic-btn classic-btn--green dash-cta-primary min-h-12 gap-2 px-5"
              onClick={onDemo}
            >
              <Play className="h-4 w-4 fill-current" aria-hidden="true" />
              <span>Play vs bots</span>
            </button>
            <button type="button" className="classic-btn min-h-12 gap-1.5" onClick={onCreate}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              <span>Create room</span>
            </button>
            <Link to="/login" className="classic-btn min-h-12 gap-1.5">
              <span>Sign in</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </div>
        </div>

        <div className="hidden shrink-0 items-end justify-center md:flex" aria-hidden="true">
          <RaveBaron className="h-44 w-auto drop-shadow-[0_10px_18px_rgba(0,0,0,0.45)]" />
        </div>
      </section>

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_280px]">
        <div className="classic-panel p-4 sm:p-5">
          <PublicLobby onCreate={onCreate} embedded hideCreateButton />
          <div className="mt-4 flex justify-end border-t border-[#8ed8d1]/20 pt-3">
            <Link to="/lobby" className="text-xs font-semibold tracking-wider text-[#a9e9df] uppercase underline underline-offset-4 hover:text-[#fbf9ee]">
              Open full lobby
            </Link>
          </div>
        </div>

        <aside className="flex flex-col gap-4">
          <section className="classic-panel p-4 sm:p-5" aria-label="Join by room code">
            <p className="account-label text-[10px]">Direct invite</p>
            <h2 className="account-title mt-0.5 text-xl">Join by code</h2>
            <form
              className="mt-3 flex gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                void joinByCode();
              }}
            >
              <input
                className="sunken-recess min-h-11 min-w-0 flex-1 rounded-lg px-3 font-mono text-sm text-white uppercase"
                placeholder="Room code"
                aria-label="Room code"
                value={code}
                onChange={(e) => {
                  setCode(e.target.value.toUpperCase());
                  setJoinError(null);
                }}
                maxLength={10}
              />
              <button
                type="submit"
                className="classic-btn min-h-11 shrink-0 px-3.5"
                disabled={joinBusy || !code.trim()}
              >
                {joinBusy ? "…" : "Join"}
              </button>
            </form>
            {joinError ? (
              <p className="mt-2.5 text-xs text-[#ffb4a8]" role="alert">
                {joinError}
              </p>
            ) : null}
          </section>

          <section className="classic-panel p-4 sm:p-5" aria-label="Player account and wallet">
            <div className="flex items-center gap-2 text-[#a9e9df]">
              <Wallet className="h-4 w-4 shrink-0" aria-hidden="true" />
              <p className="account-label text-[10px]">Player wallet</p>
            </div>
            <h2 className="account-title mt-1 text-xl">Keep your progress</h2>
            <p className="mt-1.5 text-xs leading-relaxed text-[#d9f3ec]">
              Sign in with Google or email to claim a @username, track rankings, and access your Game Balance Wallet.
            </p>
            <div className="mt-4 flex flex-col gap-2">
              <Link to="/wallet" className="classic-btn classic-btn--green min-h-11 w-full">
                Open wallet
              </Link>
              <Link to="/economy" className="classic-btn min-h-11 w-full">
                Economy overview
              </Link>
            </div>
          </section>
        </aside>
      </div>
    </main>
  );
}
