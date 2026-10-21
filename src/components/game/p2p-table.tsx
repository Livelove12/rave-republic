import { useP2PRoom } from "@/lib/multiplayer/use-p2p-room.ts";
import { reduce } from "@/lib/game/engine.ts";
import type { Action, GameState, TokenId } from "@/lib/game/types.ts";
import { useSession } from "@/lib/game/session.ts";
import type { Profile } from "@/lib/profile.ts";
import { useEffect, useRef } from "react";
import { Table } from "./table.tsx";

type Wire =
  | { t: "state"; state: GameState }
  | { t: "action"; action: Action; actorId: string }
  | { t: "hello"; name: string; token: TokenId; wallet: string };

export function P2PTable({
  room,
  profile,
  selfId,
  host,
  onQuit,
}: {
  room: string;
  profile: Profile;
  selfId: string;
  host: boolean;
  onQuit: () => void;
}) {
  const p2p = useP2PRoom({ room, name: profile.username, selfId, enabled: true });
  const hydrate = useSession((s) => s.hydrate);
  const dispatchLocal = useSession((s) => s.dispatch);
  const state = useSession((s) => s.state);
  const stateRef = useRef(state);
  stateRef.current = state;

  useEffect(() => {
    return p2p.onMessage((from, data) => {
      const msg = data as Wire;
      if (!msg || typeof msg !== "object") return;
      if (msg.t === "state") {
        hydrate(msg.state, selfId);
        return;
      }
      if (!host) return;
      if (msg.t === "hello") {
        dispatchLocal(
          {
            type: "replace_slot",
            playerId: from,
            name: msg.name,
            token: msg.token,
            wallet: msg.wallet,
          },
          selfId,
        );
        const next = useSession.getState().state;
        if (next) p2p.send({ t: "state", state: next });
        return;
      }
      if (msg.t === "action") {
        const cur = stateRef.current;
        if (!cur) return;
        const r = reduce(cur, msg.action, { actorId: msg.actorId, now: Date.now() });
        if (r.ok) {
          hydrate(r.state, selfId);
          p2p.send({ t: "state", state: r.state });
        }
      }
    });
  }, [p2p, hydrate, selfId, host, dispatchLocal]);

  useEffect(() => {
    if (host) return;
    if (!p2p.joined) return;
    p2p.send({ t: "hello", name: profile.username, token: profile.token, wallet: profile.wallet });
  }, [host, p2p, p2p.joined, profile]);

  useEffect(() => {
    if (!host || !state) return;
    p2p.send({ t: "state", state });
  }, [host, p2p, state?.seq, state]);

  if (!state) {
    return (
      <div className="flex min-h-dvh flex-col items-center justify-center gap-4 bg-felt text-ink">
        <p className="font-display text-3xl tracking-[0.2em] uppercase">Tycoon</p>
        <p className="font-mono tracking-[0.3em] text-gold">{room}</p>
        <p className="text-sm text-muted">{p2p.joined ? "Waiting for the host to deal…" : "Linking the table…"}</p>
        <button type="button" className="bar-btn rounded-lg px-5 py-2" onClick={onQuit}>
          Leave
        </button>
      </div>
    );
  }

  return (
    <div className="relative">
      <p className="absolute top-2 left-1/2 z-20 -translate-x-1/2 rounded-full bg-felt-2 px-3 py-1 font-mono text-[10px] tracking-[0.25em] text-gold uppercase">
        Room {room} · {p2p.peers.length + 1} linked
      </p>
      <Table onQuit={onQuit} />
    </div>
  );
}
