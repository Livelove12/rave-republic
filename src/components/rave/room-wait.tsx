import { TokenGlyph } from "@/components/game/token-glyph.tsx";
import { formatGc, seatAdvanceDrawn } from "@/components/rave/advance.ts";
import { ContextualHelp } from "@/components/rave/contextual-help.tsx";
import { HouseRulesSlide } from "@/components/rave/house-rules.tsx";
import { summarizeWaitingRoom } from "@/components/rave/waiting-room-state.ts";
import type { HouseRuleSettings } from "@/lib/game/house-rules.ts";
import { acceptHouseRules, fillBots, getRoom, leaveRoom, proposeHouseRules, startMatch, touchRoom } from "@/lib/rave/api.ts";
import { RULESETS, TIERS } from "@/lib/rave/constants.ts";
import type { RoomView, SeatView } from "@/lib/rave/types.ts";
import { Link, useNavigate } from "@tanstack/react-router";
import { Check, Copy, Link2, Play, ShieldCheck, UserPlus, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { PlayerBackingSeatStats, PlayerBackingSlipDialog } from "./player-backing-slip.tsx";
import { WagerEntry } from "./wager-entry.tsx";

export function RoomWait({ code }: { code: string }) {
  const nav = useNavigate();
  const [room, setRoom] = useState<RoomView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [backingTarget, setBackingTarget] = useState<SeatView | null>(null);
  const [copiedKind, setCopiedKind] = useState<"code" | "link" | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    let live = true;
    let inFlight = false;
    const pull = (force = false) => {
      if (inFlight || (!force && typeof document !== "undefined" && document.hidden)) return;
      inFlight = true;
      void getRoom({ data: { id: code } })
        .then((res) => {
          if (!live) return;
          if (!res.ok) {
            setError(res.error);
            return;
          }
          setRoom(res.room);
          if (res.room.status === "live") {
            void nav({ to: "/play/$code", params: { code: res.room.id } });
          }
        })
        .finally(() => {
          inFlight = false;
        });
    };
    const onVisibility = () => {
      if (!document.hidden) pull(true);
    };
    pull(true);
    const t = window.setInterval(() => pull(false), 2000);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      live = false;
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [code, nav]);

  // Smooth local countdown display without mutating room lifecycle timing.
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Preserve creator activity window while host interacts inside the waiting room.
  useEffect(() => {
    if (!room?.youHost || room.status !== "open") return;
    const activity = (event: Event) => {
      if (!event.isTrusted || !(event.target instanceof Element) || !event.target.closest("main")) return;
      void touchRoom({ data: { id: code } }).catch(() => {});
    };
    window.addEventListener("pointerdown", activity);
    window.addEventListener("keydown", activity);
    return () => {
      window.removeEventListener("pointerdown", activity);
      window.removeEventListener("keydown", activity);
    };
  }, [code, room?.youHost, room?.status]);

  async function copyInvite(kind: "code" | "link") {
    if (!room || typeof navigator === "undefined" || !navigator.clipboard) return;
    const text = kind === "link" ? `${window.location.origin}/room/${room.id}` : room.id;
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKind(kind);
      window.setTimeout(() => setCopiedKind(null), 1800);
    } catch {
      setCopiedKind(null);
    }
  }

  if (!room) {
    return (
      <main className="mx-auto max-w-5xl space-y-5 px-3 py-6" aria-busy={!error}>
        {error ? (
          <section className="classic-panel p-6 text-center" role="alert">
            <p className="account-label text-[11px]">Room unavailable</p>
            <p className="mt-2 text-sm text-[#ffb4a8]">{error}</p>
            <Link to="/lobby" className="classic-btn classic-btn--green mt-4">
              Back to lobby
            </Link>
          </section>
        ) : (
          <>
            <div className="classic-panel p-6">
              <div className="dash-skeleton h-8 w-44 rounded" />
              <div className="dash-skeleton mt-3 h-4 w-72 rounded" />
            </div>
            <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
              <div className="classic-panel p-6 space-y-3">
                <div className="dash-skeleton h-20 rounded-xl" />
                <div className="dash-skeleton h-20 rounded-xl" />
              </div>
              <div className="classic-panel p-6">
                <div className="dash-skeleton h-40 rounded-xl" />
              </div>
            </div>
          </>
        )}
      </main>
    );
  }

  if (room.status === "expired" || room.status === "cancelled") {
    return (
      <main className="mx-auto max-w-xl px-4 py-10">
        <section className="classic-panel p-6 sm:p-7">
          <p className="account-label text-[11px]">Waiting room</p>
          <h1 className="account-title mt-1 text-3xl">Room cancelled</h1>
          <p className="mt-3 text-sm leading-relaxed text-[#d9f3ec]">
            {room.wager
              ? "The room closed before starting. Exact-token refunds are queued for escrow reconciliation; this is not a completed payout."
              : "The room closed before starting. Waiting rooms cancel after five minutes without creator activity; practice entry funds are refunded."}
          </p>
          <div className="mt-5 flex flex-wrap gap-2.5">
            <Link to="/lobby" className="classic-btn classic-btn--green">
              Back to lobby
            </Link>
            <Link to="/create" className="classic-btn">
              Create room
            </Link>
          </div>
        </section>
      </main>
    );
  }

  const summary = summarizeWaitingRoom(room, now);
  const showAdvance = room.seats.some((s) => seatAdvanceDrawn(s));
  const hostLabel = room.creatorUsername ? `@${room.creatorUsername}` : room.creatorName;
  const rulesetLabel = RULESETS[room.ruleset]?.label ?? "Classic floor";

  const statusBadgeClass =
    summary.statusTone === "ready"
      ? "lobby-status lobby-status--waiting"
      : summary.statusTone === "filling"
        ? "lobby-status lobby-status--filling"
        : summary.statusTone === "closed"
          ? "lobby-status lobby-status--unavailable"
          : "lobby-status lobby-status--active";

  async function bots() {
    setBusy(true);
    setError(null);
    const res = await fillBots({ data: { id: room!.id } });
    setBusy(false);
    if (!res.ok) setError(res.error);
    else setRoom(res.room);
  }

  async function accept() {
    setBusy(true);
    setError(null);
    const res = await acceptHouseRules({ data: { id: room!.id } });
    setBusy(false);
    if (!res.ok) setError(res.error);
    else setRoom(res.room);
  }

  async function propose(rules: HouseRuleSettings) {
    setBusy(true);
    setError(null);
    const res = await proposeHouseRules({ data: { id: room!.id, rules } });
    setBusy(false);
    if (!res.ok) setError(res.error);
    else {
      setRoom(res.room);
      setRulesOpen(false);
    }
  }

  async function start() {
    setBusy(true);
    setError(null);
    const res = await startMatch({ data: { id: room!.id } });
    setBusy(false);
    if (!res.ok) setError(res.error);
    else await nav({ to: "/play/$code", params: { code: room!.id } });
  }

  async function leave() {
    setBusy(true);
    await leaveRoom({ data: { id: room!.id } });
    await nav({ to: "/lobby" });
  }

  return (
    <main className="mx-auto max-w-5xl space-y-5 px-3 py-5 sm:py-7">
      {/* Room Identity & Invitation Header */}
      <section className="classic-panel p-5 sm:p-6" aria-label="Room identity">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <p className="account-label text-[11px]">Waiting room</p>
              <span className={statusBadgeClass}>{summary.statusLabel}</span>
              {room.wager ? (
                <span className="lobby-chip is-active !min-h-6 !px-2.5 !py-0.5 !text-[10px]">
                  {room.wager.clearingMode === "friend_clearing"
                    ? "Friend Clearing (9% Fee)"
                    : "Public Clearing (5% Fee)"}
                </span>
              ) : null}
            </div>
            <h1 className="account-title mt-1 text-4xl tracking-[0.14em] leading-none sm:text-5xl">
              {room.id}
            </h1>
            <p className="mt-2 text-xs text-[#a9e9df]/90">
              Host: <strong className="text-[#fbf9ee]">{hostLabel}</strong> · {rulesetLabel} ·{" "}
              <span className="font-mono tabular-nums">
                {room.seats.length}/{room.playerLimit} seated
              </span>
            </p>
          </div>

          <div className="flex flex-col items-start gap-2.5 sm:items-end">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                className="classic-btn classic-btn--tiny min-h-9 gap-1.5 px-3"
                onClick={() => void copyInvite("link")}
              >
                {copiedKind === "link" ? (
                  <Check className="h-3.5 w-3.5 text-[#0d2b18]" aria-hidden="true" />
                ) : (
                  <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{copiedKind === "link" ? "Copied link" : "Copy invite"}</span>
              </button>
              <button
                type="button"
                className="classic-btn classic-btn--tiny min-h-9 gap-1.5 px-3"
                onClick={() => void copyInvite("code")}
              >
                {copiedKind === "code" ? (
                  <Check className="h-3.5 w-3.5 text-[#0d2b18]" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{copiedKind === "code" ? "Copied" : room.id}</span>
              </button>
            </div>
            <div className="flex items-center gap-1.5 font-mono text-xs text-[#a9e9df]/85 tabular-nums">
              <span>
                {summary.openSeats === 0
                  ? "Table full · Ready for launch"
                  : `Creator inactivity limit ${summary.countdownLabel}`}
              </span>
              {summary.openSeats > 0 ? (
                <ContextualHelp
                  label="About the 5-minute inactivity timer"
                  title="Unfilled room timer"
                  summary="Unfilled waiting rooms close automatically after 5 minutes without host activity. Interacting in the room resets the timer."
                  category="getting-started"
                  topic="creating-room"
                  newTab
                />
              ) : null}
            </div>
          </div>
        </div>
      </section>

      <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
        {/* Visual Focus: Player Roster & Vacant Seats */}
        <div className="space-y-5">
          <section className="classic-panel p-5 sm:p-6" aria-label="Players at the table">
            <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#8ed8d1]/25 pb-3">
              <div className="flex items-center gap-2">
                <Users className="h-4 w-4 text-[#8ef06a]" aria-hidden="true" />
                <h2 className="account-title text-2xl">
                  Players ({room.seats.length}/{room.playerLimit})
                </h2>
              </div>
              <span className="font-mono text-xs text-[#a9e9df]/90 tabular-nums">
                {summary.humanCount >= 2
                  ? `${summary.acceptedHumans}/${summary.humanCount} rules accepted`
                  : `${summary.openSeats} open seat${summary.openSeats === 1 ? "" : "s"}`}
              </span>
            </header>

            {room.wager ? (
              <div className="sunken-recess mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg px-3.5 py-2.5">
                <div className="flex items-center gap-2 text-xs text-[#fbf9ee]">
                  <ShieldCheck className="h-4 w-4 shrink-0 text-[#8ef06a]" aria-hidden="true" />
                  <span>Bots disabled in Clearing Rooms — Zero-Sum Human Play Only</span>
                </div>
                <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
                  <span className="text-[#a9e9df]/85">Locked SPL Escrow Pot:</span>
                  <strong className="font-semibold text-[#8ef06a]">
                    {room.wager.lockedEscrowPotUsd ?? "$0.00"}
                  </strong>
                  <span className="text-[#a9e9df]/75">
                    ({room.wager.fundedSeats ?? 0}/{room.playerLimit} funded)
                  </span>
                </div>
              </div>
            ) : null}

            <ul className="wait-seat-grid mt-4">
              {room.seats.map((s) => {
                const isRoomHost = s.userId === room.creatorId;
                const ready = s.isBot || Boolean(s.rulesAccepted);
                return (
                  <li key={s.userId} className="wait-seat-card">
                    <span
                      className={`flex h-12 w-12 shrink-0 items-center justify-center rounded-full ${
                        s.isBot ? "gold-ring-wait" : "gold-ring"
                      }`}
                    >
                      <TokenGlyph token={s.token} className="h-7 w-7" />
                    </span>

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <p className="truncate font-display text-lg tracking-wider text-[#fbf9ee] uppercase">
                          {s.name}
                        </p>
                        {isRoomHost ? <span className="wallet-pill">Host</span> : null}
                        {s.isBot ? <span className="wallet-pill">Bot</span> : null}
                      </div>

                      <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                        {!s.isBot && s.username ? (
                          <span className="font-mono text-[#a9e9df]/85">@{s.username}</span>
                        ) : null}
                        <span className={`wallet-pill ${ready ? "wallet-pill--ok" : "wallet-pill--warn"}`}>
                          {s.isBot ? "Ready (Bot)" : ready ? "Ready" : "Rules pending"}
                        </span>
                        {showAdvance && seatAdvanceDrawn(s) ? (
                          <span className="wallet-pill">Advance</span>
                        ) : null}
                      </div>

                      {!s.isBot && room.wager ? (
                        <PlayerBackingSeatStats
                          seat={s}
                          showLeveraged={Boolean(s.isLeveragedEntry)}
                          showBackAction={room.status === "open"}
                          onOpenBacking={() => setBackingTarget(s)}
                        />
                      ) : null}
                    </div>
                  </li>
                );
              })}

              {Array.from({ length: summary.openSeats }).map((_, i) => (
                <li key={`empty-${i}`} className="wait-seat-card is-vacant">
                  <span className="wait-vacant-icon" aria-hidden="true">
                    <UserPlus className="h-5 w-5" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="font-display text-base tracking-wider text-[#c3f6f0] uppercase">
                      Open seat · #{room.seats.length + i + 1}
                    </p>
                    <p className="mt-0.5 text-xs text-[#a9e9df]/75">
                      {room.wager
                        ? "Funded human seat · No bots allowed"
                        : room.youHost
                          ? "Waiting for a player or fill with bots"
                          : "Available for invited or lobby player"}
                    </p>
                  </div>
                </li>
              ))}
            </ul>

            <p
              className="account-panel-inset mt-4 rounded-lg px-3.5 py-2.5 text-xs leading-relaxed text-[#d9f3ec]"
              role="status"
            >
              {summary.botCount > 0
                ? room.youHost
                  ? `${summary.botCount} bot${summary.botCount === 1 ? "" : "s"} at the table · ${summary.humanCount}/${room.playerLimit} human player${summary.humanCount === 1 ? "" : "s"} seated.`
                  : `The host added ${summary.botCount} bot${summary.botCount === 1 ? "" : "s"} · ${summary.humanCount}/${room.playerLimit} human player${summary.humanCount === 1 ? "" : "s"} seated.`
                : room.wager
                  ? "Every seat in a clearing room requires a verified human SPL deposit."
                  : room.youHost
                    ? "Empty seats stay open for human players. You decide when to fill open seats with bots or start the match."
                    : "Waiting for players or for the host to start the match."}
            </p>
          </section>

          {room.wager ? <WagerEntry room={room} /> : null}
        </div>

        {/* Sidebar: Game Settings & Authorized Start Controls */}
        <aside className="classic-panel p-5 sm:p-6" aria-label="Game settings and controls">
          <h2 className="account-label text-[11px]">Game settings</h2>
          <dl className="mt-3 space-y-2.5 text-xs">
            <div className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/15 pb-2">
              <dt className="text-[#a9e9df]/80">Ruleset</dt>
              <dd className="font-semibold text-[#fbf9ee]">{rulesetLabel}</dd>
            </div>
            <div className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/15 pb-2">
              <dt className="text-[#a9e9df]/80">Entry</dt>
              <dd className="font-mono font-semibold text-[#8ef06a]">
                {room.wager
                  ? `USD ${room.wager.entryUsd}`
                  : `${TIERS[room.stakeTier].label} · ${room.entryGc ? `${formatGc(room.entryGc)} GC` : "Free"}`}
              </dd>
            </div>
            {room.wager ? (
              <div className="sunken-recess flex items-center justify-between gap-2 rounded-lg px-2.5 py-2">
                <dt className="font-display tracking-wide text-[#d9f3ec] uppercase">Locked SPL Escrow</dt>
                <dd className="font-mono font-semibold text-[#8ef06a] tabular-nums">
                  {room.wager.lockedEscrowPotUsd ?? "$0.00"}
                </dd>
              </div>
            ) : null}
            <div className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/15 pb-2">
              <dt className="text-[#a9e9df]/80">Starting cash</dt>
              <dd className="font-mono text-[#fbf9ee] tabular-nums">${room.houseRules.initialCash} MM</dd>
            </div>
            <div className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/15 pb-2">
              <dt className="text-[#a9e9df]/80">Free Parking</dt>
              <dd className="text-[#fbf9ee]">{summary.freeParkingLabel}</dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-[#a9e9df]/80">End rule</dt>
              <dd className="text-[#fbf9ee]">{summary.endConditionLabel}</dd>
            </div>
          </dl>

          {error ? (
            <p className="account-panel-inset mt-4 rounded-lg px-3 py-2 text-xs text-[#ffb4a8]" role="alert">
              {error}
            </p>
          ) : null}

          <div className="mt-5 flex flex-col gap-2.5">
            <button
              type="button"
              className={`classic-btn min-h-11 gap-2 ${
                room.youSeated && !room.youAccepted ? "classic-btn--green" : ""
              }`}
              disabled={busy}
              onClick={() => setRulesOpen(true)}
            >
              <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{room.youSeated && !room.youAccepted ? "Review & accept house rules" : "House rules"}</span>
            </button>

            {room.youHost && room.status === "open" ? (
              <>
                <button
                  type="button"
                  className="classic-btn classic-btn--green min-h-12 gap-2"
                  disabled={busy || !summary.canHostStart}
                  onClick={() => void start()}
                >
                  <Play className="h-4 w-4 shrink-0 fill-current" aria-hidden="true" />
                  <span>{summary.needsRulesAccept ? "Waiting on accepts" : "Start match"}</span>
                </button>

                {summary.startBlockReason ? (
                  <p className="text-center text-[11px] text-[#a9e9df]/85">{summary.startBlockReason}</p>
                ) : null}

                {room.wager ? (
                  <p className="sunken-recess rounded-lg px-3 py-2 text-center text-[11px] font-medium text-[#d9f3ec]">
                    Bots disabled in Clearing Rooms — Zero-Sum Human Play Only
                  </p>
                ) : (
                  <button
                    type="button"
                    className="classic-btn min-h-11"
                    disabled={busy || summary.openSeats === 0}
                    onClick={() => void bots()}
                  >
                    Fill with bots
                  </button>
                )}
              </>
            ) : (
              <p className="account-panel-inset rounded-lg px-3 py-2.5 text-xs leading-relaxed text-[#d9f3ec]">
                {room.rulesReady
                  ? `Everyone accepted. Waiting for ${hostLabel} to start.`
                  : "Waiting until every seated player accepts the house rules."}
              </p>
            )}

            <button
              type="button"
              className="classic-btn classic-btn--red mt-1 min-h-11"
              disabled={busy}
              onClick={() => void leave()}
            >
              Leave room
            </button>
          </div>
        </aside>
      </div>

      {rulesOpen ? (
        <HouseRulesSlide
          value={room.houseRules}
          canEdit={room.youHost}
          playerLimit={room.playerLimit}
          players={room.seats.map((s) => ({ name: s.name, human: !s.isBot, accepted: s.rulesAccepted }))}
          online={{
            youAccepted: room.youAccepted,
            onPropose: (rules) => void propose(rules),
            onAccept: () => {
              void accept().then(() => setRulesOpen(false));
            },
          }}
          onCancel={() => setRulesOpen(false)}
          onAccept={() => setRulesOpen(false)}
        />
      ) : null}

      <PlayerBackingSlipDialog
        open={backingTarget !== null}
        roomId={room.id}
        seat={backingTarget}
        entryUsd={room.wager?.entryUsd}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setBackingTarget(null);
        }}
        onBetPlaced={() => {
          void getRoom({ data: { id: code } }).then((res) => {
            if (res.ok) setRoom(res.room);
          });
        }}
      />
    </main>
  );
}
