import { useEffect, useMemo, useRef, useState } from "react";
import { usePracticeRelay } from "@/lib/multiplayer/use-practice-relay.ts";
import { useSession } from "@/lib/game/session.ts";
import { isOlderSnapshot } from "@/lib/multiplayer/match-protocol.ts";
import type { GameState } from "@/lib/game/types.ts";
import { Table } from "./table.tsx";

export function PracticeSpectator({ code }: { code: string }) {
  const selfId = useMemo(() => `watch-${crypto.randomUUID()}`, []);
  const { send, onMessage, roomClosed } = usePracticeRelay({ room: `demo-${code}`, name: "Spectator", selfId });
  const authority = useRef<string | null>(null);
  const [ready, setReady] = useState(false);
  const [ended, setEnded] = useState(false);
  useEffect(() => {
    useSession.setState({ state: null, transport: null, pending: false });
    const off = onMessage((from, data) => {
      const msg = data as { t: string; state?: GameState; lobby?: { seats: Array<{ id: string }> } };
      if (!msg || typeof msg !== "object") return;
      if (!authority.current && msg.t === "lobby" && msg.lobby?.seats[0]?.id === from) authority.current = from;
      if (!authority.current && msg.t === "state" && msg.state?.hostId === from) authority.current = from;
      if (from !== authority.current) return;
      if (msg.t === "ended") setEnded(true);
      if (msg.t === "state" && msg.state && !isOlderSnapshot(useSession.getState().state, msg.state)) {
        useSession.getState().hydrate(msg.state, selfId);
        setReady(true);
      }
    });
    const ask = () => send({ t: "watch" }, authority.current ?? undefined);
    ask();
    const timer = window.setInterval(ask, 3000);
    return () => { off(); window.clearInterval(timer); useSession.setState({ state: null, transport: null }); };
  }, [code, onMessage, send, selfId]);
  return <div>
    <div className="account-panel p-3 flex flex-wrap items-center gap-3"><strong>Watching {code} · read only</strong><a href="/lobby" className="classic-btn classic-btn--tiny">Back to lobby</a></div>
    {roomClosed || ended ? <p role="status" className="p-6">The host closed this table.</p> : ready ? <Table spectator onQuit={() => window.location.assign("/lobby")} /> : <p role="status" className="p-6">Waiting for the host’s live table…</p>}
  </div>;
}
