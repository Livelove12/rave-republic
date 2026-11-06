import { useCallback, useEffect, useRef, useState } from "react";
import type { PeerInfo, RtcPollResponse } from "./p2p.ts";

/** Ordered database relay for practice tables. No NAT/TURN requirements.
 * This is not a trusted match-result oracle and must not settle token wagers.
 */
export function usePracticeRelay({ room, selfId, name }: { room: string; selfId: string; name: string }) {
  const [peers, setPeers] = useState<PeerInfo[]>([]);
  const [joined, setJoined] = useState(false);
  const [roomClosed, setRoomClosed] = useState(false);
  const targets = useRef<PeerInfo[]>([]);
  const listeners = useRef(new Set<(from: string, data: unknown) => void>());
  const queues = useRef(new Map<string, Promise<void>>());
  const active = useRef(false);

  useEffect(() => {
    active.current = true;
    setRoomClosed(false);
    const controller = new AbortController();
    let cursor = 0;
    let timer: number;
    const seen = new Set<string>();
    async function poll() {
      try {
        const params = new URLSearchParams({ room, peer: selfId, name, since: String(cursor) });
        const response = await fetch(`/api/rtc?${params}`, { signal: controller.signal, cache: "no-store" });
        if (response.status === 410) {
          setRoomClosed(true);
          setJoined(false);
          active.current = false;
          targets.current = [];
          queues.current.clear();
          controller.abort();
          return;
        }
        if (!response.ok) throw new Error("Practice relay unavailable");
        const result = await response.json() as RtcPollResponse;
        if (controller.signal.aborted) return;
        const next: PeerInfo[] = result.peers.filter((p) => p.id !== selfId).map((p) => ({ ...p, connectionState: "connected", candidateType: null, rttMs: null }));
        targets.current = next;
        setPeers((old) => JSON.stringify(old) === JSON.stringify(next) ? old : next);
        setJoined(true);
        for (const message of result.signals) {
          cursor = Math.max(cursor, message.id);
          if (message.kind !== "data" || !next.some((peer) => peer.id === message.from)) continue;
          const payload = message.payload as { id?: string; data?: unknown } | null;
          if (!payload || typeof payload.id !== "string") continue;
          const key = `${message.from}:${payload.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          if (seen.size > 1024) seen.delete(seen.values().next().value!);
          for (const listener of listeners.current) listener(message.from, payload.data);
        }
      } catch {
        if (!controller.signal.aborted) setJoined(false);
      } finally {
        if (!controller.signal.aborted) timer = window.setTimeout(() => void poll(), 750);
      }
    }
    void poll();
    return () => {
      active.current = false;
      controller.abort();
      window.clearTimeout(timer);
      targets.current = [];
      queues.current.clear();
      void fetch("/api/rtc", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op: "leave", room, peer: selfId }), keepalive: true }).catch(() => {});
    };
  }, [room, selfId, name]);

  const send = useCallback((data: unknown, peerId?: string) => {
    const recipients = peerId ? [peerId] : targets.current.map((p) => p.id);
    const payload = { id: crypto.randomUUID(), data };
    for (const to of recipients) {
      const previous = queues.current.get(to) ?? Promise.resolve();
      const next = previous.then(async () => {
        if (!active.current) return;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const response = await fetch("/api/rtc", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ op: "signal", room, from: selfId, to, kind: "data", payload }), signal: AbortSignal.timeout(8000) });
            if (!response.ok) throw new Error("Practice message not delivered");
            return;
          } catch (err) {
            if (!active.current) return;
            if (attempt === 2) console.warn("Practice relay delivery failed", err);
          }
        }
      });
      queues.current.set(to, next.catch(() => {}));
    }
  }, [room, selfId]);

  const onMessage = useCallback((listener: (from: string, data: unknown) => void) => {
    listeners.current.add(listener);
    return () => { listeners.current.delete(listener); };
  }, []);
  return { peers, joined, roomClosed, send, onMessage };
}
