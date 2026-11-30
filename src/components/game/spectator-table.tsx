import { useEffect, useState } from "react";
import { useSession } from "@/lib/game/session.ts";
import { Table } from "./table.tsx";

export function SpectatorTable({ code }: { code: string }) {
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let pending = false;
    useSession.setState({ state: null, transport: null, pending: false });
    setReady(false);
    const pull = async () => {
      if (pending) return;
      pending = true;
      try {
        const response = await fetch(`/api/watch?room=${encodeURIComponent(code)}`, { signal: controller.signal, cache: "no-store" });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error);
        if (!controller.signal.aborted) {
          useSession.getState().hydrate(data.state, "spectator");
          setReady(true); setError("");
        }
      } catch (e) { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "Reconnecting…"); }
      finally { pending = false; }
    };
    void pull();
    const timer = window.setInterval(() => void pull(), 2000);
    return () => { controller.abort(); window.clearInterval(timer); useSession.setState({ state: null, transport: null }); };
  }, [code]);
  return <div>
    <div className="account-panel p-3 flex flex-wrap items-center gap-3">
      <strong>Watching {code} · read only</strong>
      <a className="classic-btn classic-btn--tiny" href="/lobby">Back to lobby</a>
      {error ? <p role="status">{error}</p> : null}
    </div>
    {ready ? <Table spectator onQuit={() => window.location.assign("/lobby")} /> : <p role="status" className="p-6">Waiting for the public table…</p>}
  </div>;
}
