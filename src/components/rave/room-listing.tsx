import { Link } from "@tanstack/react-router";
import type { LobbyRoom, RoomClassification } from "@/components/rave/lobby-rooms.ts";

/**
 * Distinctive, scannable Classic Monopoly tabletop room strip.
 * Preserves `.public-room` class when `actionVariant === "demo"` so existing
 * public-lobby selectors keep matching.
 */
export function RoomListingRow({
  room,
  classification,
  busy = false,
  joining = false,
  actionVariant = "unified",
  onJoin,
}: {
  room: LobbyRoom;
  classification: RoomClassification;
  busy?: boolean;
  joining?: boolean;
  actionVariant?: "demo" | "unified";
  onJoin: (room: LobbyRoom) => void;
}) {
  const statusPillClass =
    classification.state === "filling"
      ? "lobby-status lobby-status--filling"
      : classification.state === "waiting"
        ? "lobby-status lobby-status--waiting"
        : classification.state === "active"
          ? "lobby-status lobby-status--active"
          : "lobby-status lobby-status--unavailable";

  const joinLabel = joining
    ? "Joining…"
    : actionVariant === "demo"
      ? "Join room"
      : room.kind === "demo"
        ? "Join demo"
        : "Join room";

  const disabledLabel =
    classification.state === "active"
      ? "In game"
      : classification.label === "Full"
        ? "Full"
        : "Closed";

  return (
    <article
      className={`lobby-room-row ${actionVariant === "demo" ? "public-room" : ""}`}
      data-room-state={classification.state}
      data-room-code={room.code}
    >
      {/* Zone 1: Code, Room Title, Host & Key Settings */}
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="lobby-code-chip">{room.code}</span>
          <h3 className="truncate font-display text-lg tracking-wide text-[#fbf9ee]">
            {room.title}
          </h3>
        </div>
        <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#a9e9df]/90">
          <span>Host: {room.hostLabel}</span>
          {room.settingsChips.map((chip) => (
            <span key={chip} className="lobby-meta-sep">
              · {chip}
            </span>
          ))}
        </p>
      </div>

      {/* Zone 2: Visual Seat Pips & Occupancy */}
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className="lobby-pips" aria-hidden="true">
            {Array.from({ length: room.limit }).map((_, index) => (
              <span
                key={index}
                className={`lobby-pip ${index < room.occupied ? "is-filled" : ""}`}
              />
            ))}
          </span>
          <strong className="font-mono text-sm font-semibold text-[#fbf9ee] tabular-nums">
            {room.occupied} / {room.limit}
          </strong>
        </div>
        <p className="mt-1 text-xs text-[#a9e9df]/85">{classification.detail}</p>
      </div>

      {/* Zone 3: Room Status & Entry Mode */}
      <div className="flex flex-col items-start gap-1">
        <span className={statusPillClass}>{classification.label}</span>
        <span
          className={`font-mono text-xs tabular-nums ${
            room.isFunded ? "text-[#ffe66a]" : "text-[#a9e9df]/90"
          }`}
        >
          {room.entryLabel}
        </span>
      </div>

      {/* Zone 4: Clear Primary / Feedback Action */}
      <div className="flex justify-end">
        {room.youSeated ? (
          <Link
            to={room.rawStatus === "live" ? "/play/$code" : "/room/$code"}
            params={{ code: room.code }}
            className="classic-btn classic-btn--green"
          >
            Rejoin
          </Link>
        ) : classification.joinable ? (
          <button
            type="button"
            className="classic-btn classic-btn--green"
            disabled={busy || joining}
            onClick={() => onJoin(room)}
          >
            {joinLabel}
          </button>
        ) : room.kind === "account" && classification.state === "active" ? (
          <Link
            to="/play/$code"
            params={{ code: room.code }}
            className="classic-btn"
          >
            Watch
          </Link>
        ) : (
          <button
            type="button"
            className="classic-btn"
            disabled
            title={classification.reason ?? undefined}
          >
            {disabledLabel}
          </button>
        )}
      </div>
    </article>
  );
}
