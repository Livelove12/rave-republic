import { getMySecurityEvents } from "@/lib/player/api.ts";
import { useEffect, useState } from "react";

export function SecurityActivity({ playerId }: { playerId: string }) {
  const [events, setEvents] = useState<Awaited<ReturnType<typeof getMySecurityEvents>> | null>(null);
  const [error, setError] = useState("");
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    setEvents(null); setError("");
    void getMySecurityEvents().then(rows => { if (active) setEvents(rows); })
      .catch(() => { if (active) setError("Activity could not load. Please retry."); });
    return () => { active = false; };
  }, [playerId, revision]);
  return <section className="account-panel mt-5 rounded-xl p-4" aria-labelledby="security-activity-heading">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 id="security-activity-heading" className="account-title">Security Activity</h2>
      <button type="button" className="classic-btn classic-btn--tiny" onClick={() => refresh(n => n + 1)}>Refresh activity</button>
    </div>
    {error ? <p role="alert">{error}</p> : events == null ? <p role="status">Loading activity…</p> : events.length === 0 ? <p>No security events yet.</p> : <ul className="mt-3 space-y-2">
      {events.map(event => <li key={event.id} className="account-panel-inset rounded p-3 text-sm">
        <p className="capitalize">{event.kind.replaceAll("-", " ")}</p>
        <time dateTime={event.createdAt} className="text-xs tabular-nums opacity-80">{new Date(event.createdAt).toLocaleString()}</time>
      </li>)}
    </ul>}
    <p className="mt-2 text-xs opacity-80">Latest 50 account events.</p>
  </section>;
}
