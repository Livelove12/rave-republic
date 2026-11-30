import { Table } from "@/components/game/table.tsx";
import { useSession } from "@/lib/game/session.ts";
import { matchRequestSchema, playActionSchema } from "@/lib/game/action-validation.ts";
import type { Action } from "@/lib/game/types.ts";
import { createRematchRoom, getMatch, playAction, tickBots } from "@/lib/rave/api.ts";
import { useNavigate } from "@tanstack/react-router";
import type { Payout } from "@/lib/rave/settlement.ts";
import { useEffect, useRef, useState } from "react";
import type { MatchView } from "@/lib/rave/types.ts";
import { GameWallet } from "./game-wallet.tsx";
import { BankBackingSeal } from "@/components/game/bank-backing-seal.tsx";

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
  const [reconnecting, setReconnecting] = useState(false);
  const [wagerEntry, setWagerEntry] = useState<string | null>(null);
  const [gameWallet, setGameWallet] = useState<MatchView["gameWallet"]>(null);
  const [clearingReceipt, setClearingReceipt] = useState<MatchView["clearingReceipt"]>(null);
  const [hasExchangeJailCard, setHasExchangeJailCard] = useState(false);
  const [rematchError, setRematchError] = useState<string | null>(null);
  const ready = useRef(false);
  const revision = useRef(0);
  const matchId = useRef<string | null>(null);
  const rematchBusy = useRef(false);
  const nav = useNavigate();

  useEffect(() => {
    let cancelled = false;
    ready.current = false;
    revision.current = 0;
    setGameWallet(null);
    setWagerEntry(null);
    setClearingReceipt(null);
    setHasExchangeJailCard(false);
    // Persist the ID AND original revision before sending. A lost response must
    // retry the identical request, not roll again under a fresh action ID.
    const send = async (kind: "play" | "tick", action?: Action) => {
      if (!ready.current) throw new Error("Loading match…");
      const key = `rave-action:${selfId}:${roomId}:${kind}`;
      const stored = sessionStorage.getItem(key);
      const candidate = { roomId, actionId: crypto.randomUUID(), expectedRevision: revision.current, ...(kind === "play" ? { action } : {}) };
      const request = kind === "play"
        ? playActionSchema.parse(stored ? JSON.parse(stored) : candidate)
        : matchRequestSchema.parse(stored ? JSON.parse(stored) : candidate);
      if (kind === "play" && stored && JSON.stringify("action" in request ? request.action : null) !== JSON.stringify(action)) {
        throw new Error("Retry your previous move first; its response was interrupted");
      }
      sessionStorage.setItem(key, JSON.stringify(request));
      const invoke = () => kind === "play"
        ? playAction({ data: playActionSchema.parse(request) })
        : tickBots({ data: matchRequestSchema.parse(request) });
      // Transport errors are safe to retry with this same persisted identity.
      const res = await invoke().catch(() => invoke());
      if (cancelled) throw new Error("Left match");
      sessionStorage.removeItem(key);
      if (!res.ok) {
        const fresh = await getMatch({ data: { roomId } });
        if (!cancelled && fresh.ok && fresh.match.actionRevision >= revision.current) {
          revision.current = fresh.match.actionRevision;
          setGameWallet(fresh.match.gameWallet);
          if (fresh.match.clearingReceipt !== undefined) setClearingReceipt(fresh.match.clearingReceipt);
          if (typeof fresh.match.hasExchangeJailCard === "boolean") {
            setHasExchangeJailCard(fresh.match.hasExchangeJailCard);
          }
          hydrate(fresh.match.state, selfId);
        }
        throw new Error(res.error);
      }
      if (res.payouts) setPayouts(res.payouts);
      if ("clearingReceipt" in res && res.clearingReceipt !== undefined) setClearingReceipt(res.clearingReceipt);
      if ("hasExchangeJailCard" in res && typeof res.hasExchangeJailCard === "boolean") {
        setHasExchangeJailCard(res.hasExchangeJailCard);
      }
      setHouseCut(res.house);
      setPot(res.pot);
      // A recovered receipt can be older than a state already seen by polling.
      if (res.actionRevision < revision.current) {
        const fresh = await getMatch({ data: { roomId } });
        if (!fresh.ok) throw new Error(fresh.error);
        if (cancelled) throw new Error("Left match");
        if (fresh.match.actionRevision < revision.current) return useSession.getState().state!;
        revision.current = fresh.match.actionRevision;
        setGameWallet(fresh.match.gameWallet);
        if (fresh.match.clearingReceipt !== undefined) setClearingReceipt(fresh.match.clearingReceipt);
        if (typeof fresh.match.hasExchangeJailCard === "boolean") {
          setHasExchangeJailCard(fresh.match.hasExchangeJailCard);
        }
        return fresh.match.state;
      }
      revision.current = res.actionRevision;
      setGameWallet(res.gameWallet);
      return res.state;
    };
    setTransport({
      push: (action) => send("play", action),
      tick: () => send("tick"),
    });
    const recover = async () => {
      if (cancelled || !ready.current || useSession.getState().pending) return;
      for (const kind of ["play", "tick"] as const) {
        const raw = sessionStorage.getItem(`rave-action:${selfId}:${roomId}:${kind}`);
        if (!raw) continue;
        useSession.setState({ pending: true });
        try {
          const stored = kind === "play" ? playActionSchema.parse(JSON.parse(raw)) : matchRequestSchema.parse(JSON.parse(raw));
          const next = await send(kind, "action" in stored ? (stored.action as Action) : undefined);
          if (!cancelled) hydrate(next, selfId);
        } catch (err) {
          if (!cancelled) useSession.setState({ lastError: err instanceof Error ? err.message : "Recovery interrupted" });
        } finally { if (!cancelled) useSession.setState({ pending: false }); }
      }
    };
    void getMatch({ data: { roomId } }).then((res) => {
      if (cancelled) return;
      if (!res.ok) {
        setError(res.error);
        return;
      }
      if (res.match.actionRevision < revision.current) return;
      revision.current = res.match.actionRevision;
      matchId.current = res.match.id;
      setWagerEntry(res.match.room.wager?.entryUsd ?? null);
      setGameWallet(res.match.gameWallet);
      if (res.match.clearingReceipt !== undefined) setClearingReceipt(res.match.clearingReceipt);
      setHasExchangeJailCard(Boolean(res.match.hasExchangeJailCard));
      hydrate(res.match.state, selfId);
      if (res.match.payouts) setPayouts(res.match.payouts);
      if (typeof res.match.house === "number") setHouseCut(res.match.house);
      if (typeof res.match.pot === "number") setPot(res.match.pot);
      ready.current = true;
      setError(null);
      void recover();
    }).catch((err: unknown) => {
      if (!cancelled) setError(err instanceof Error ? err.message : "Could not load match");
    });
    const t = window.setInterval(() => {
      void getMatch({ data: { roomId } }).then((res) => {
         if (cancelled) return;
         if (!res.ok) { setReconnecting(true); return; }
        const cur = useSession.getState();
        if (cur.pending || cur.animating) return;
        if (res.match.actionRevision < revision.current) return;
        if (res.match.actionRevision !== revision.current || res.match.state.seq !== cur.state?.seq) hydrate(res.match.state, selfId);
        revision.current = res.match.actionRevision;
        matchId.current = res.match.id;
        setGameWallet(res.match.gameWallet);
        if (res.match.clearingReceipt !== undefined) setClearingReceipt(res.match.clearingReceipt);
        if (typeof res.match.hasExchangeJailCard === "boolean") {
          setHasExchangeJailCard(res.match.hasExchangeJailCard);
        }
        ready.current = true;
         setError(null);
         setReconnecting(false);
         void recover();
        if (res.match.payouts) setPayouts(res.match.payouts);
        if (typeof res.match.house === "number") setHouseCut(res.match.house);
        if (typeof res.match.pot === "number") setPot(res.match.pot);
       }).catch(() => { if (!cancelled) setReconnecting(true); });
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

  async function startRematch() {
    const id = matchId.current;
    if (!id || rematchBusy.current) return;
    rematchBusy.current = true;
    setRematchError(null);
    try {
      const res = await createRematchRoom({ data: { matchId: id } });
      if (!res.ok) {
        setRematchError(res.error);
        return;
      }
      quit();
      await nav({ to: "/room/$code", params: { code: res.room.id } });
    } catch (err) {
      setRematchError(err instanceof Error ? err.message : "Could not create the rematch");
    } finally {
      rematchBusy.current = false;
    }
  }

  return (
    <>
      {reconnecting ? <p role="status">Reconnecting… showing the last confirmed match state.</p> : null}
      {wagerEntry ? (
        <div className="classic-clearing-hud">
          <p className="font-mono text-xs text-[#d9f3ec]" role="status">
            Verified entry {wagerEntry} each · all players start with $1,500 virtual game money. Final token settlement requires independent escrow verification.
          </p>
          <BankBackingSeal state={state} />
        </div>
      ) : null}
      {gameWallet ? <GameWallet wallet={gameWallet} selfId={selfId} /> : null}
      {rematchError ? (
        <p role="alert" className="classic-clearing-hud font-mono text-xs text-[#ffb4a8]">
          {rematchError}
        </p>
      ) : null}
      <Table
        wagerEntryUsd={wagerEntry ?? undefined}
        hasExchangeJailCard={Boolean(wagerEntry && hasExchangeJailCard)}
        clearingReceipt={clearingReceipt}
        payouts={payouts}
        houseCut={houseCut}
        pot={pot}
        onQuit={() => {
          quit();
          onQuit();
        }}
        onRematch={wagerEntry ? null : startRematch}
      />
    </>
  );
}
