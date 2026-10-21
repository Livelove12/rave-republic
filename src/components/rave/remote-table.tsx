import { Table } from "@/components/game/table.tsx";
import { useSession } from "@/lib/game/session.ts";
import { getMatch, playAction, tickBots } from "@/lib/rave/api.ts";
import type { Payout } from "@/lib/rave/settlement.ts";
import { useEffect, useRef, useState } from "react";

export function RemoteTable({
  roomId,
  selfId,
  onQuit,
}: {
  roomId: string;
  selfId: string;
  onQuit: () => void;
}) {
  const hydrate = useSession((s) => s.hydrate);
  const setTransport = useSession((s) => s.setTransport);
  const quit = useSession((s) => s.quit);
  const state = useSession((s) => s.state);
  const [payouts, setPayouts] = useState<Payout[] | undefined>();
  const [houseCut, setHouseCut] = useState<number | undefined>();
  const [pot, setPot] = useState<number | undefined>();
  const [error, setError] = useState<string | null>(null);
  const ready = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setTransport({
      push: async (action) => {
        const res = await playAction({ data: { roomId, action } });
        if (!res.ok) throw new Error(res.error);
        if (res.payouts) setPayouts(res.payouts);
        if (typeof res.house === "number") setHouseCut(res.house);
        if (typeof res.pot === "number") setPot(res.pot);
        return res.state;
      },
      tick: async () => {
        const res = await tickBots({ data: { roomId } });
        if (!res.ok) throw new Error(res.error);
        if (res.payouts) setPayouts(res.payouts);
        if (typeof res.house === "number") setHouseCut(res.house);
        if (typeof res.pot === "number") setPot(res.pot);
        return res.state;
      },
    });
    void getMatch({ data: { roomId } }).then((res) => {
      if (cancelled) return;
      if (!res.ok) {
        setError(res.error);
        return;
      }
      hydrate(res.match.state, selfId);
      if (res.match.payouts) setPayouts(res.match.payouts);
      if (typeof res.match.house === "number") setHouseCut(res.match.house);
      if (typeof res.match.pot === "number") setPot(res.match.pot);
      ready.current = true;
    });
    const t = window.setInterval(() => {
      void getMatch({ data: { roomId } }).then((res) => {
        if (cancelled || !res.ok) return;
        const cur = useSession.getState();
        if (cur.pending || cur.animating) return;
        if (res.match.state.seq !== cur.state?.seq) hydrate(res.match.state, selfId);
        if (res.match.payouts) setPayouts(res.match.payouts);
        if (typeof res.match.house === "number") setHouseCut(res.match.house);
        if (typeof res.match.pot === "number") setPot(res.match.pot);
      });
    }, 1200);
    return () => {
      cancelled = true;
      window.clearInterval(t);
      setTransport(null);
    };
  }, [roomId, selfId, hydrate, setTransport]);

  if (error) {
    return (
      <div className="grid min-h-dvh place-items-center bg-felt p-6 text-ink">
        <div className="max-w-sm text-center">
          <p className="font-display text-2xl uppercase">Match unavailable</p>
          <p className="mt-2 text-sm text-muted">{error}</p>
          <button type="button" className="bar-btn mt-6 min-h-11 rounded-lg px-5 py-3" onClick={onQuit}>
            Back
          </button>
        </div>
      </div>
    );
  }

  if (!state) {
    return <div className="grid min-h-dvh place-items-center bg-felt text-sm text-muted">Dealing the table…</div>;
  }

  return (
    <Table
      payouts={payouts}
      houseCut={houseCut}
      pot={pot}
      onQuit={() => {
        quit();
        onQuit();
      }}
    />
  );
}
