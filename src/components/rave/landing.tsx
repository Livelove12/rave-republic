import { useEffect, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { LogIn, Play, Plus, X } from "lucide-react";
import { RaveBaron } from "@/components/game/classic/mascot.tsx";
import { nextCheckpoint } from "@/lib/economy/ledger.ts";
import { getPublicEconomyStats, type PublicEconomyStats } from "@/lib/economy/public-stats-api.ts";
import { listPracticeRooms } from "@/lib/multiplayer/practice-rooms.ts";
import { PublicLobby } from "./public-lobby.tsx";
import "./landing.css";

function ClassicDie({ pips, className }: { pips: Array<[number, number]>; className?: string }) {
  return (
    <svg
      viewBox="0 0 48 48"
      className={`h-11 w-11 drop-shadow-[0_8px_12px_rgba(4,24,22,0.55)] ${className ?? ""}`}
      aria-hidden="true"
    >
      <rect x="3" y="3" width="42" height="42" rx="9" fill="#fffdf4" stroke="#13231b" strokeWidth="3" />
      <rect x="6" y="6" width="36" height="16" rx="6" fill="#ffffff" opacity="0.6" />
      {pips.map(([cx, cy], idx) => (
        <circle key={idx} cx={cx} cy={cy} r="3.7" fill="#13231b" />
      ))}
    </svg>
  );
}

function formatAtomsCompact(raw: string): string {
  try {
    const val = BigInt(raw);
    if (val >= 1_000_000_000n) return `${(Number(val) / 1_000_000_000).toFixed(1)}B`;
    if (val >= 1_000_000n) return `${(Number(val) / 1_000_000).toFixed(0)}M`;
    return val.toLocaleString();
  } catch {
    return raw;
  }
}

export function Landing({ onDemo, onCreate }: { onDemo: () => void; onCreate: () => void }) {
  const nav = useNavigate();
  const [stats, setStats] = useState<PublicEconomyStats | null>(null);
  const [now, setNow] = useState<number | null>(null);
  const [demoHubOpen, setDemoHubOpen] = useState(false);
  const [code, setCode] = useState("");
  const [joinBusy, setJoinBusy] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);

  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    let active = true;
    void getPublicEconomyStats()
      .then((res) => {
        if (active) setStats(res);
      })
      .catch(() => {
        // Fallback defaults render cleanly
      });
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!demoHubOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDemoHubOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [demoHubOpen]);

  async function joinByCode() {
    const clean = code.trim().toUpperCase();
    if (!clean) return;
    setJoinBusy(true);
    setJoinError(null);
    try {
      const rooms = await listPracticeRooms();
      const match = rooms.find((r) => r.code.toUpperCase() === clean);
      if (!match) {
        setJoinError(`Demo room ${clean} was not found among active public tables.`);
        return;
      }
      if (match.status !== "open" || match.occupied >= match.limit) {
        setJoinError(`Demo room ${clean} is no longer accepting seats.`);
        return;
      }
      setDemoHubOpen(false);
      await nav({ to: "/demo/$code", params: { code: match.code }, search: { host: false, limit: match.limit } });
    } catch (err) {
      setJoinError(err instanceof Error ? err.message : "Could not check room code.");
    } finally {
      setJoinBusy(false);
    }
  }

  const reserveHealth = stats?.reserveHealthPct ?? 100;
  const reserveLabel = formatAtomsCompact(stats?.reserveAvailableAtoms ?? "300000000");
  const freeParkingPot = formatAtomsCompact(stats?.freeParkingPotAtoms ?? "0");
  const freeParkingMeta = stats?.freeParkingRoundId
    ? `Round #${stats.freeParkingRoundId} · ${stats.freeParkingTickets} tix`
    : "60% Pot · 35% Divs";
  const rightsActive = stats?.activeBankRights ?? 0;
  const rightsMax = stats?.maxBankRights ?? 100;

  const countdown = (() => {
    if (now === null) return "5h 00m 00s";
    const target = stats?.nextEpochAt ?? nextCheckpoint(now);
    const secs = Math.max(0, Math.ceil((target - now) / 1000));
    const h = Math.floor(secs / 3600);
    const m = String(Math.floor((secs % 3600) / 60)).padStart(2, "0");
    const s = String(secs % 60).padStart(2, "0");
    return `${h}h ${m}m ${s}s`;
  })();

  return (
    <main className="rr-board-landing" data-testid="rave-landing">
      <section className="rr-board-frame" aria-labelledby="landing-hero-title">
        {/* Decorative Classic 2011 Monopoly Board Top Edge */}
        <div className="rr-board-top-rail" aria-hidden="true">
          <div className="rr-tile rr-tile--corner">
            <span className="rr-corner-sub">Free</span>
            <span className="rr-corner-big">Parking</span>
          </div>
          <div className="rr-tile rr-tile--hide-sm">
            <div className="rr-tile-band rr-tile-band--emerald" />
            <span className="rr-tile-label">Central Bank</span>
          </div>
          <div className="rr-tile rr-tile--hide-sm">
            <div className="rr-tile-band rr-tile-band--gold" />
            <span className="rr-tile-label">Apex Right</span>
          </div>
          <div className="rr-tile">
            <div className="rr-tile-band rr-tile-band--navy" />
            <span className="rr-tile-label">Boardwalk</span>
          </div>
          <div className="rr-tile rr-tile--hide-sm">
            <div className="rr-tile-band rr-tile-band--crimson" />
            <span className="rr-tile-label">Epoch Hall</span>
          </div>
          <div className="rr-tile rr-tile--corner rr-tile--corner-go">
            <span className="rr-corner-sub">Collect</span>
            <span className="rr-corner-big">GO →</span>
          </div>
        </div>

        {/* Petrol-Teal Enamel Tabletop Center */}
        <div className="rr-board-center">
          <div className="rr-center-stage">
            <div className="min-w-0">
              <span className="rr-crest-pill">
                <span className="rr-crest-dot" aria-hidden="true" />
                Solana Property Clearinghouse
              </span>

              <h1 id="landing-hero-title" className="rr-title-main">
                Rave <span className="rr-title-accent">Republic</span>
              </h1>

              <p className="rr-tagline">Roll the board. Own the economy.</p>

              <div className="rr-cta-row">
                <button
                  type="button"
                  id="play-demo"
                  className="classic-btn classic-btn--green dash-cta-primary min-h-12 gap-2 px-6 text-sm"
                  onClick={() => setDemoHubOpen(true)}
                >
                  <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                  <span>Play Demo</span>
                </button>
                <Link to="/login" className="classic-btn min-h-12 gap-2 px-6 text-sm">
                  <LogIn className="h-4 w-4" aria-hidden="true" />
                  <span>Sign In / Login</span>
                </Link>
              </div>
            </div>

            <div className="rr-art-cluster" aria-hidden="true">
              <div className="rr-dice-pair">
                <ClassicDie
                  className="rr-die-a"
                  pips={[
                    [14, 14],
                    [34, 14],
                    [24, 24],
                    [14, 34],
                    [34, 34],
                  ]}
                />
                <ClassicDie
                  className="rr-die-b"
                  pips={[
                    [14, 14],
                    [34, 14],
                    [14, 24],
                    [34, 24],
                    [14, 34],
                    [34, 34],
                  ]}
                />
              </div>
              <div className="rr-baron-pedestal">
                <RaveBaron className="h-48 w-auto drop-shadow-[0_14px_22px_rgba(0,0,0,0.56)] sm:h-56" />
                <div className="rr-pedestal-ring" />
              </div>
            </div>
          </div>

          {/* Live Economy Statistics Rail */}
          <div className="rr-stats-rail" aria-label="Live Economy Statistics">
            <div className="rr-stats-head">
              <span className="font-mono text-[10px] font-semibold tracking-[0.16em] text-[#a9e9df] uppercase">
                Live Economy Statistics
              </span>
              <span className="font-mono text-[10px] text-[#7ee95b] uppercase">
                70% Bank · 10% Mayor · 10% Community · 10% House
              </span>
            </div>

            <div className="rr-stats-grid">
              <Link to="/economy" className="sunken-recess rr-stat-tile">
                <span className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                  Central Bank Reserve
                </span>
                <span className="font-display text-2xl text-[#7ee95b] tabular-nums">{reserveLabel}</span>
                <div className="rr-mini-bar" aria-hidden="true">
                  <div className="rr-mini-bar-fill" style={{ width: `${Math.max(4, reserveHealth)}%` }} />
                </div>
                <span className="font-mono text-[10px] text-[#d9f3ec] tabular-nums">
                  {reserveHealth.toFixed(1)}% Solvency
                </span>
              </Link>

              <Link to="/economy" className="sunken-recess rr-stat-tile">
                <span className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                  Next 5h Epoch
                </span>
                <span className="font-display text-2xl text-[#fbf9ee] tabular-nums" role="timer">
                  {countdown}
                </span>
                <span className="font-mono text-[10px] text-[#d9f3ec]">Settlement Checkpoint</span>
              </Link>

              <Link to="/economy" hash="free-parking" className="sunken-recess rr-stat-tile">
                <span className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                  Free Parking Pot
                </span>
                <span className="font-display text-2xl text-[#ffe66a] tabular-nums">{freeParkingPot}</span>
                <span className="font-mono text-[10px] text-[#d9f3ec]">{freeParkingMeta}</span>
              </Link>

              <Link to="/economy" className="sunken-recess rr-stat-tile">
                <span className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                  Bank Rights
                </span>
                <span className="font-display text-2xl text-[#fbf9ee] tabular-nums">
                  {rightsActive} / {rightsMax}
                </span>
                <span className="font-mono text-[10px] text-[#d9f3ec]">
                  {stats?.bankPoolSharePct ?? 70}% Bank Pool Share
                </span>
              </Link>
            </div>
          </div>
        </div>
      </section>

      {/* Play Demo Hub Modal: Join by Code, Open Demo Rooms, Create Your Own Room */}
      {demoHubOpen ? (
        <div
          className="rr-demo-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="demo-hub-title"
          data-testid="demo-hub-modal"
          onClick={(e) => {
            if (e.target === e.currentTarget) setDemoHubOpen(false);
          }}
        >
          <div className="classic-stage rr-demo-modal">
            <div className="classic-stage-inner space-y-5 p-5 sm:p-6">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="font-mono text-[11px] tracking-[0.14em] text-[#a9e9df] uppercase">
                    Demo Tables · Free Practice Floor
                  </p>
                  <h2 id="demo-hub-title" className="mt-0.5 font-display text-2xl text-[#fbf9ee] uppercase">
                    Play Demo
                  </h2>
                </div>
                <button
                  type="button"
                  className="classic-btn classic-btn--tiny min-h-9 px-2.5"
                  aria-label="Close demo menu"
                  onClick={() => setDemoHubOpen(false)}
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              </div>

              {/* Quick Create / Solo + Join Demo Room by Code */}
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="classic-panel flex flex-col justify-between p-4">
                  <div>
                    <p className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                      Start Instantly
                    </p>
                    <h3 className="mt-0.5 font-display text-lg text-[#fbf9ee] uppercase">
                      Create Your Own Room
                    </h3>
                  </div>
                  <div className="mt-4 flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="classic-btn classic-btn--green min-h-11 flex-1 gap-1.5 px-3 text-xs"
                      onClick={() => {
                        setDemoHubOpen(false);
                        onCreate();
                      }}
                    >
                      <Plus className="h-4 w-4" aria-hidden="true" />
                      <span>Create Demo Room</span>
                    </button>
                    <button
                      type="button"
                      className="classic-btn min-h-11 gap-1.5 px-3 text-xs"
                      onClick={() => {
                        setDemoHubOpen(false);
                        onDemo();
                      }}
                    >
                      <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                      <span>Solo vs Bots</span>
                    </button>
                  </div>
                </div>

                <div className="classic-panel p-4">
                  <p className="font-mono text-[10px] tracking-wider text-[#a9e9df] uppercase">
                    Demo Invite Only
                  </p>
                  <h3 className="mt-0.5 font-display text-lg text-[#fbf9ee] uppercase">
                    Join by Code
                  </h3>
                  <form
                    className="mt-3 flex gap-2"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void joinByCode();
                    }}
                  >
                    <input
                      className="sunken-recess min-h-11 min-w-0 flex-1 rounded-lg px-3 font-mono text-sm text-white uppercase"
                      placeholder="Demo room code"
                      aria-label="Demo room code"
                      value={code}
                      onChange={(e) => {
                        setCode(e.target.value.toUpperCase());
                        setJoinError(null);
                      }}
                      maxLength={10}
                    />
                    <button
                      type="submit"
                      className="classic-btn min-h-11 shrink-0 px-4 text-xs"
                      disabled={joinBusy || !code.trim()}
                    >
                      {joinBusy ? "…" : "Join"}
                    </button>
                  </form>
                  {joinError ? (
                    <p className="mt-2 text-xs text-[#ffb4a8]" role="alert">
                      {joinError}
                    </p>
                  ) : null}
                </div>
              </div>

              {/* Open Demo Rooms */}
              <div className="classic-panel p-4">
                <PublicLobby
                  onCreate={() => {
                    setDemoHubOpen(false);
                    onCreate();
                  }}
                  embedded
                  hideCreateButton
                />
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </main>
  );
}
