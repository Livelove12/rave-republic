import { TokenGlyph } from "@/components/game/token-glyph.tsx";
import { formatGc, seatAdvanceDrawn } from "@/components/rave/advance.ts";
import { HouseRulesSlide } from "@/components/rave/house-rules.tsx";
import { acceptHouseRules, fillBots, getRoom, leaveRoom, proposeHouseRules, startMatch, touchRoom } from "@/lib/rave/api.ts";
import { TIERS } from "@/lib/rave/constants.ts";
import type { RoomView } from "@/lib/rave/types.ts";
import type { HouseRuleSettings } from "@/lib/game/house-rules.ts";
import { WagerEntry } from "./wager-entry.tsx";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";

export function RoomWait({ code }: { code: string }) {
  const nav = useNavigate();
  const [room, setRoom] = useState<RoomView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);

  useEffect(() => {
    let live = true;
    const pull = () => {
      void getRoom({ data: { id: code } }).then((res) => {
        if (!live) return;
        if (!res.ok) {
          setError(res.error);
          return;
        }
        setRoom(res.room);
        if (res.room.status === "live") {
          void nav({ to: "/play/$code", params: { code: res.room.id } });
        }
      });
    };
    pull();
    const t = window.setInterval(pull, 1200);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [code, nav]);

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

  if (!room) {
    return (
      <main className="grid min-h-[60dvh] place-items-center px-4">
        <p className="text-sm text-muted">{error ?? "Loading room…"}</p>
      </main>
    );
  }

  const remaining = Math.max(0, new Date(room.expiryAt).getTime() - Date.now());
  const mins = Math.floor(remaining / 60000);
  const secs = Math.floor((remaining % 60000) / 1000);
  const showAdvance = room.seats.some((s) => seatAdvanceDrawn(s));
  const botCount = room.seats.filter((s) => s.isBot).length;
  const humanCount = room.seats.length - botCount;

  if (room.status === "expired" || room.status === "cancelled") return (
    <main className="mx-auto max-w-xl px-4 py-10">
      <h1 className="font-display text-3xl">Room cancelled</h1>
      <p>{room.wager ? "The room closed before starting. Exact-token refunds are queued for escrow reconciliation; this is not a completed payout." : "The room closed before starting. Waiting rooms cancel after five minutes without creator activity; practice entry funds are refunded."}</p>
      <button type="button" className="classic-btn" onClick={() => void nav({ to: "/" })}>Back to lobby</button>
    </main>
  );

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
    await nav({ to: "/" });
  }

  return (
    <main className="mx-auto max-w-xl px-4 py-10">
      <header className="classic-page-head">
        <p className="text-xs tracking-[0.35em] text-gold uppercase">Waiting room</p>
        <h1 className="font-display mt-2 text-4xl tracking-[0.18em] uppercase">{room.id}</h1>
        <p className="mt-2 text-sm text-muted">
          {room.wager ? `USD entry ${room.wager.entryUsd}` : `${TIERS[room.stakeTier].label} · ${room.entryGc ? `${formatGc(room.entryGc)} GC door` : "Street drip"}`} · {room.seats.length}/{room.playerLimit}{" "}
          seated
        </p>
        <p className="mt-1 text-sm text-muted">
          {!room.wager ? `Vault ${formatGc(room.vaultGc)} GC · ` : ""}{room.seats.length >= room.playerLimit ? "Table full — ready for the existing start process" : `Creator inactivity limit ${mins}:${String(secs).padStart(2, "0")}`}
        </p>
      </header>
      {room.wager ? <WagerEntry room={room} /> : null}
      <section className="account-panel mt-6 rounded-2xl p-5">
        <p className="account-panel-inset rounded-lg px-3 py-2 text-xs leading-relaxed text-[#c9f0e6]" role="status">
          {botCount > 0
            ? room.youHost
              ? `${botCount} bot${botCount === 1 ? "" : "s"} at the table · ${humanCount}/${room.playerLimit} human player${humanCount === 1 ? "" : "s"} seated`
              : `The host added ${botCount} bot${botCount === 1 ? "" : "s"} · ${humanCount}/${room.playerLimit} human player${humanCount === 1 ? "" : "s"} seated`
            : room.youHost
              ? "Empty seats stay open for players. Only you, the host, can fill them with bots."
              : "Waiting for players or for the host to fill empty seats with bots."}
        </p>
        <ul className="mt-4 space-y-2">
          {room.seats.map((s) => (
            <li key={s.userId} className="flex items-center gap-3 rounded-2xl bg-felt-2 px-4 py-3">
              <span className={`flex h-10 w-10 items-center justify-center rounded-full ${s.isBot ? "gold-ring-wait" : "gold-ring"}`}>
                <TokenGlyph token={s.token} className="h-6 w-6" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block font-display tracking-widest uppercase">{s.name}</span>
                <span className="text-xs text-[#a9d9cf]">
                  {!s.isBot && s.username ? `@${s.username} · ` : ""}
                  {s.isBot ? "Bot · filled by the host" : s.rulesAccepted ? "Accepted the rules" : "Has not accepted"}
                </span>
              </span>
              {showAdvance && seatAdvanceDrawn(s) ? (
                <span className="rounded-full bg-gold px-2 py-1 text-[10px] tracking-wide text-felt uppercase">Advance</span>
              ) : null}
            </li>
          ))}
          {Array.from({ length: Math.max(0, room.playerLimit - room.seats.length) }).map((_, i) => (
            <li key={`empty-${i}`} className="rounded-2xl border border-dashed border-[#8ed8d1]/40 px-4 py-3 text-sm text-[#a9d9cf]">
              Open seat{room.youHost ? " · fill with bots below" : ""}
            </li>
          ))}
        </ul>
        {error ? <p className="mt-4 text-sm text-[#ffb4a8]" role="alert">{error}</p> : null}
        <div className="mt-6 flex flex-col gap-2">
          <button type="button" className="slate-btn min-h-11 rounded-lg py-3" disabled={busy} onClick={() => setRulesOpen(true)}>
            {room.youSeated && !room.youAccepted ? "Review & accept house rules" : "House rules"}
          </button>
          {room.youHost && room.status === "open" ? (
            <>
              <button type="button" className="slate-btn min-h-11 rounded-lg py-3" disabled={busy || !!room.wager} onClick={() => void bots()}>
                Fill with bots
              </button>
              <button
                type="button"
                className="aqua-btn min-h-11 rounded-lg py-3"
                disabled={busy || room.seats.length < 2 || (room.seats.filter((s) => !s.isBot).length >= 2 && !room.rulesReady)}
                onClick={() => void start()}
              >
                {room.seats.filter((s) => !s.isBot).length >= 2 && !room.rulesReady ? "Waiting on accepts" : "Start match"}
              </button>
            </>
          ) : (
            <p className="text-sm text-[#c9f0e6]">
              {room.rulesReady ? "Everyone accepted. Waiting for the host to start." : "Waiting until every player accepts the rules."}
            </p>
          )}
          <button type="button" className="bar-end min-h-11 rounded-lg py-3" disabled={busy} onClick={() => void leave()}>
            Leave room
          </button>
        </div>
      </section>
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
    </main>
  );
}
