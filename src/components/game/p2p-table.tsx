/**
 * P2P demo table for the no-account flow.
 *
 * The room creator (the peer whose URL carries ?host=1) is the single
 * authority: guests send actions across the mesh, the host applies them with
 * the engine, then broadcasts the resulting state. Everyone reaches the room
 * through /api/rtc signaling until data channels open; game play is direct.
 */
import { usePracticeRelay } from "@/lib/multiplayer/use-practice-relay.ts";
import { publishPracticeRoom, touchPracticeRoom } from "@/lib/multiplayer/practice-rooms.ts";
import { reduce } from "@/lib/game/engine.ts";
import { DEMO_RULES, toEngineRules } from "@/lib/game/house-rules.ts";
import { localSelfId, roomCode, useSession } from "@/lib/game/session.ts";
import { TOKENS, type Action, type BotSkill, type GameState, type TokenId } from "@/lib/game/types.ts";
import { loadProfile, saveProfile, type Profile } from "@/lib/profile.ts";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Table } from "./table.tsx";
import { ClassicLogo } from "./classic/classic-chrome.tsx";
import { TokenGlyph, TOKEN_LABEL } from "./token-glyph.tsx";

interface LobbySeat {
  id: string;
  name: string;
  pref?: TokenId;
  token: TokenId;
  isBot: boolean;
  skill: BotSkill;
}

interface LobbyMsg {
  code: string;
  limit: number;
  bots: number;
  started: boolean;
  /** Set when the table is full: epoch ms at which the host deals everyone in. */
  dealAt?: number;
  seats: LobbySeat[];
}

type Wire =
  | { t: "state"; state: GameState }
  | { t: "action"; action: Action; actorId: string }
  | { t: "hello"; name: string; token: TokenId }
  | { t: "pick"; token: TokenId }
  | { t: "lobby"; lobby: LobbyMsg }
  | { t: "rejected"; reason: string }
  | { t: "ended" };

const BOT_NAMES = ["Vega", "Orion", "Nyx", "Helix"];
const BOT_SKILLS: BotSkill[] = ["dealer", "rookie", "tycoon", "dealer"];
/** How long a full table waits before dealing in, leaving a beat to repick. */
const DEAL_DELAY_MS = 8000;

function freeToken(pref: TokenId | undefined, used: Set<TokenId>): TokenId {
  if (pref && !used.has(pref)) return pref;
  return TOKENS.find((t) => !used.has(t)) ?? "shoe";
}

export function P2PTable({
  code,
  host,
  limit: initialLimit,
  onQuit,
}: {
  code: string;
  host: boolean;
  limit: number;
  onQuit: () => void;
}) {
  const selfId = useMemo(() => localSelfId(), []);
  const [profile, setProfile] = useState<Profile>(() => loadProfile());
  const [lobby, setLobby] = useState<LobbyMsg>(() => ({
    code,
    limit: Math.min(5, Math.max(2, initialLimit || 4)),
    bots: 0,
    started: false,
    seats: [],
  }));
  const roomKey = useMemo(() => `demo-${code || roomCode()}`, [code]);
  const { joined, peers, roomClosed, send, onMessage } = usePracticeRelay({ room: roomKey, name: profile.username, selfId });
  const hydrate = useSession((s) => s.hydrate);
  const setTransport = useSession((s) => s.setTransport);
  const state = useSession((s) => s.state);
  const stateRef = useRef(state);
  stateRef.current = state;
  const seats = lobby.seats;
  const seatsRef = useRef(seats);
  seatsRef.current = seats;
  const lobbyRef = useRef(lobby);
  lobbyRef.current = lobby;
  const [hostGone, setHostGone] = useState(false);
  const [joinError, setJoinError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const startedRef = useRef(false);

  const joinLink = typeof window === "undefined" ? `/demo/${lobby.code}` : `${window.location.origin}/demo/${lobby.code}`;
  const humans = seats.filter((s) => !s.isBot).length;

  // Publish host-confirmed occupancy, never a browser-local room list.
  useEffect(() => {
    if (!host || hostGone || roomClosed) return;
    const controller = new AbortController();
    let pending = false;
    const publish = async () => {
      if (pending) return;
      pending = true;
      const current = lobbyRef.current;
      try {
        // The host already occupies a seat while the shared relay initializes.
        const status = await publishPracticeRoom(code, Math.max(1, current.seats.length + current.bots), current.started ? "playing" : "open", controller.signal);
        if (status === "closed") setHostGone(true);
      } catch (err) {
        if (!controller.signal.aborted) console.warn("Room listing could not refresh", err);
      } finally { pending = false; }
    };
    void publish();
    const timer = window.setInterval(() => void publish(), 10_000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [host, code, lobby.seats.length, lobby.bots, lobby.started, hostGone, roomClosed]);

  // Real room interactions count; relay polling and directory heartbeats do not.
  // No additional countdown: the existing polls enforce the server deadline.
  useEffect(() => {
    if (!host || lobby.started || hostGone || roomClosed) return;
    const activity = (event: Event) => {
      if (!event.isTrusted || !(event.target instanceof Element) || !event.target.closest(".classic-waits")) return;
      if (lobbyRef.current.started) return;
      void touchPracticeRoom(code).catch(() => {});
    };
    window.addEventListener("pointerdown", activity);
    window.addEventListener("keydown", activity);
    return () => {
      window.removeEventListener("pointerdown", activity);
      window.removeEventListener("keydown", activity);
    };
  }, [host, code, lobby.started, hostGone, roomClosed]);

  // Guest role: every action is forwarded to the host; the host's next state
  // broadcast resolves the transport promise.
  useEffect(() => {
    if (host) return;
    let last = stateRef.current;
    let waits: Array<(s: GameState) => void> = [];

    const nextBroadcast = (): Promise<GameState> =>
      new Promise<GameState>((resolve, reject) => {
        let done = false;
        waits.push((s) => {
          if (!done) {
            done = true;
            resolve(s);
          }
        });
        window.setTimeout(() => {
          if (!done) {
            done = true;
            reject(new Error("The table did not respond"));
          }
        }, 8000);
      });

    setTransport({
      push: async (action: Action) => {
        send({ t: "action", action, actorId: selfId });
        return await nextBroadcast();
      },
      // Bots are played by the host; guests just await the next broadcast.
      tick: async () => {
        try {
          return await Promise.race([
            nextBroadcast(),
            new Promise<GameState>((resolve) => window.setTimeout(() => resolve(last ?? stateRef.current!), 900)),
          ]);
        } catch {
          return last ?? stateRef.current!;
        }
      },
    });

    return onMessage((_from, data) => {
      const msg = data as Wire;
      if (!msg || typeof msg !== "object") return;
      if (msg.t === "state") {
        last = msg.state;
        hydrate(msg.state, selfId);
        const flush = waits;
        waits = [];
        for (const fn of flush) fn(msg.state);
        return;
      }
      if (msg.t === "lobby") setLobby(msg.lobby);
      if (msg.t === "rejected") setJoinError(msg.reason);
      if (msg.t === "ended") setHostGone(true);
    });
  }, [host, send, onMessage, selfId, hydrate, setTransport]);

  // Host role: seat the expected guests, answer their hellos, apply actions.
  useEffect(() => {
    if (!host) return;
    return onMessage((from, data) => {
      const msg = data as Wire;
      if (!msg || typeof msg !== "object") return;
      if (msg.t === "hello") {
        const current = lobbyRef.current;
        const alreadySeated = current.seats.some((s) => s.id === from);
        if (!alreadySeated && (current.started || current.seats.length + current.bots >= current.limit)) {
          send({ t: "rejected", reason: current.started ? "This game has already started. Choose another room in the lobby." : "This room is full. Choose another room in the lobby." }, from);
          return;
        }
        setLobby((l) => {
          if (l.started) return l;
          const existing = l.seats.find((s) => s.id === from);
          if (existing) {
            return { ...l, seats: l.seats.map((s) => (s.id === from ? { ...s, name: (msg.name || s.name).slice(0, 18), pref: msg.token } : s)) };
          }
          const humansSoFar = l.seats.filter((s) => !s.isBot).length;
          if (humansSoFar >= l.limit - l.bots) return l;
          const used = new Set(l.seats.filter((s) => s.id !== from).map((s) => s.pref ?? s.token));
          return {
            ...l,
            seats: [...l.seats, { id: from, name: (msg.name || "Guest").slice(0, 18), pref: msg.token, token: freeToken(msg.token, used), isBot: false, skill: "dealer" }],
          };
        });
        if (stateRef.current) send({ t: "state", state: stateRef.current }, from);
        return;
      }
      if (msg.t === "pick") {
        setLobby((l) => {
          if (l.started) return l;
          const existing = l.seats.find((s) => s.id === from);
          if (!existing) return l;
          // First come, first served: a claimed character sticks.
          if (l.seats.some((s) => s.id !== from && s.token === msg.token)) return l;
          return { ...l, seats: l.seats.map((s) => (s.id === from ? { ...s, pref: msg.token, token: msg.token } : s)) };
        });
        return;
      }
      if (msg.t === "action") {
        const cur = stateRef.current;
        if (!cur) return;
        // Never let a guest claim another seat via a client-supplied actor ID.
        const actorId = from;
        const r = reduce(cur, msg.action, { actorId, now: Date.now() });
        if (r.ok) hydrate(r.state, selfId);
        // Rebroadcast either way: an unchanged state acks the guest's waiters.
        send({ t: "state", state: r.ok ? r.state : cur });
        return;
      }
      if (msg.t === "ended") setHostGone(true);
    });
  }, [host, send, onMessage, selfId, hydrate]);

  // Mirror the host's identity into their lobby seat.
  useEffect(() => {
    if (!host && lobby.seats.some((s) => s.id === selfId && (s.name !== profile.username || s.pref !== profile.token))) {
      send({ t: "hello", name: profile.username, token: profile.token });
    }
  }, [host, profile.username, profile.token, selfId, lobby.seats, send]);

  // Host joins their own lobby under their peer id.
  useEffect(() => {
    if (!host) return;
    setLobby((l) => {
      if (l.started || l.seats.length) {
        if (!l.seats.length) {
          const token = profile.token;
          return { ...l, seats: [{ id: selfId, name: profile.username, pref: token, token, isBot: false, skill: "dealer" }] };
        }
        return l;
      }
      return { ...l, seats: [{ id: selfId, name: profile.username, pref: profile.token, token: profile.token, isBot: false, skill: "dealer" }] };
    });
  }, [host, profile, selfId]);

  // Introduce ourselves: the host and guests say hello once signaling is up,
  // and guests keep retrying until a seat exists (channels key on first poll,
  // so the first hello can outrun the data channel itself).
  useEffect(() => {
    if (!joined) return;
    send({ t: "hello", name: profile.username, token: profile.token });
  }, [joined, profile.username, profile.token, send]);

  useEffect(() => {
    if (host || !joined || lobby.started) return;
    let rounds = 0;
    const hello = () => send({ t: "hello", name: profile.username, token: profile.token });
    hello();
    const id = window.setInterval(() => {
      rounds += 1;
      if (seatsRef.current.some((s) => s.id === selfId)) {        window.clearInterval(id);
        return;
      }
      hello();
      if (rounds > 24) window.clearInterval(id);
    }, 2500);
    return () => window.clearInterval(id);
  }, [host, joined, lobby.started, profile.username, profile.token, send, selfId]);

  const peersKey = peers.map((p) => `${p.id}:${p.connectionState}`).join(",");

  // Re-send the current state when a late data connection becomes ready too.
  useEffect(() => {
    if (!host || !state) return;
    send({ t: "state", state });
  }, [host, send, state?.seq, state, peersKey]);

  // Lobby snapshots go out so late/laggy peers converge. Re-broadcasting on
  // every peer connection is what turns "connecting" peers into seats even
  // when the initial state channel was too cold to take the first copy.
  useEffect(() => {
    if (!host) return;
    send({ t: "lobby", lobby });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, lobby, send, joined, peersKey]);

  // Fallback seating for peers that connected without a hello.
  useEffect(() => {
    if (!host || lobby.started) return;
    const rostered = new Set(lobby.seats.map((s) => s.id));
    for (const p of peers) {
      if (p.connectionState !== "connected") continue;
      if (rostered.has(p.id)) continue;
      setLobby((l) => {
        if (l.started || l.seats.some((s) => s.id === p.id)) return l;
        const humansSoFar = l.seats.filter((s) => !s.isBot).length;
        if (humansSoFar >= l.limit - l.bots) return l;
        const used = new Set(l.seats.map((s) => s.pref ?? s.token));
        return { ...l, seats: [...l.seats, { id: p.id, name: (p.name || "Guest").slice(0, 18), token: freeToken(undefined, used), isBot: false, skill: "dealer" }] };
      });
    }
  }, [host, lobby.started, lobby.seats, peers]);

  // If the host vanishes from the roster mid-match, the table is closed.
  useEffect(() => {
    if (!host && joined && lobby.started && peers.length === 0) {
      setHostGone(true);
    }
  }, [host, joined, peers.length, lobby.started]);

  function setBots(count: number) {
    setLobby((l) => ({ ...l, bots: Math.max(0, Math.min(l.limit - l.seats.filter((s) => !s.isBot).length, count)) }));
  }

  function begin() {
    if (startedRef.current || hostGone || roomClosed) return;
    const l = lobbyRef.current;
    const cur = seatsRef.current;
    const total = cur.length + l.bots;
    if (total < 2 || total > 5) return;
    startedRef.current = true;
    const bots = cur.filter((s) => s.isBot);
    const order = [...cur, ...bots];
    for (let i = 0; i < l.bots - bots.length; i++) {
      const used = new Set(order.map((s) => s.pref ?? s.token));
      order.push({
        id: `hbot-${i}`,
        name: BOT_NAMES[i] ?? `Bot ${i + 1}`,
        token: freeToken(undefined, used),
        isBot: true,
        skill: BOT_SKILLS[i] ?? "dealer",
      });
    }
    const tokenSet = new Set<TokenId>();
    const seeded = order.map((s) => {
      const token = freeToken(s.pref, tokenSet);
      tokenSet.add(token);
      return { ...s, token };
    });
    const hostSeat = seeded[0]!;
    saveProfile({ ...loadProfile(), username: hostSeat.name || profile.username, token: hostSeat.token });
    setLobby((x) => ({ ...x, started: true, dealAt: undefined, seats: seeded }));
    useSession.getState().startSolo({
      selfId,
      name: hostSeat.name || profile.username,
      token: hostSeat.token,
      wallet: "demo",
      bots: 0,
      mode: "normal",
      houseRules: toEngineRules(DEMO_RULES),
      room: l.code,
      seats: seeded.map((s) => ({ id: s.id, name: s.name, token: s.token, human: !s.isBot, skill: s.skill })),
    });
  }

  // The deal follows the invite: the moment every seat is claimed, a short
  // countdown starts so guests still get a beat to pick their character, then
  // the host deals everyone in using the latest picks. The host can also start
  // early with the green button, or fill the last seats with house players.
  const NEEDLE_FULL = lobby.limit >= 2 && seats.length + lobby.bots >= lobby.limit;
  useEffect(() => {
    if (!host || lobby.started || startedRef.current) return;
    if (NEEDLE_FULL) {
      setLobby((l) => (l.dealAt ? l : { ...l, dealAt: Date.now() + DEAL_DELAY_MS }));
      const id = window.setTimeout(begin, DEAL_DELAY_MS);
      return () => window.clearTimeout(id);
    }
    if (lobby.dealAt) setLobby((l) => (l.dealAt ? { ...l, dealAt: undefined } : l));
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [host, lobby.started, NEEDLE_FULL]);

  function leave() {
    if (host) void publishPracticeRoom(code, 0, "closed").catch(() => {});
    if (host) send({ t: "ended" });
    setTransport(null);
    useSession.getState().quit();
    onQuit();
  }

  async function copyLink() {
    try {
      await navigator.clipboard.writeText(joinLink);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      window.prompt("Copy the invite link", joinLink);
    }
  }

  if (hostGone || roomClosed || joinError) {
    return (
      <main className="classic-waits">
        <div className="classic-waits-card">
          <ClassicLogo variant="bar" />
            <p className="classic-waits-title">{joinError ? "Room unavailable" : roomClosed ? "Room cancelled" : "The host closed the table"}</p>
          <p className="classic-waits-copy">
            {joinError || (lobby.started ? "The match ended when the host left the room." : "The invite is no longer open. Waiting rooms close after five minutes without creator activity.")}
          </p>
          <button type="button" className="classic-btn" onClick={leave}>
            Back home
          </button>
        </div>
      </main>
    );
  }

  if (state) {
    return (
      <div className="relative">
        <p className="classic-room-chip">
          Room {lobby.code} · {peers.length + 1} linked{host ? " · host" : ""}
        </p>
        <Table onQuit={leave} />
      </div>
    );
  }

  const startReady = humans + lobby.bots >= 2;

  return (
    <div className="classic-waits">
      <header className="classic-waits-head">
        <ClassicLogo variant="bar" />
        <p className="classic-waits-kicker">
          {host ? `You are hosting · up to ${lobby.limit} seats` : joined ? "You are in the room" : "Dialing in…"}
        </p>
      </header>

      <main className="classic-waits-main">
        <section className="classic-waits-card">
          <div className="classic-waits-row">
            <div className="classic-waits-codeblock">
              <span className="classic-waits-label">Room</span>
              <span className="classic-waits-code">{lobby.code}</span>
            </div>
            <div className="classic-invite">
              <span className="classic-waits-label">Invite link</span>
              <div className="classic-invite-row">
                <input readOnly value={joinLink} onFocus={(e) => e.currentTarget.select()} aria-label="Invite link" />
                <button type="button" className="classic-btn classic-btn--tiny" onClick={() => void copyLink()}>
                  {copied ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
          </div>

          <p className="classic-waits-note">
            {lobby.dealAt
              ? "Table full — dealing everyone in…"
              : host
                ? "Send this link anywhere. Friends open it, pick a character, and claim a seat — the game starts the moment the table fills. Or deal everyone in now."
                : "Pick a character to claim your seat. The game starts the moment the table fills."}{" "}
            Seats claimed: {seats.length}/{lobby.limit}
          </p>

          <div className="classic-waits-seats" style={{ "--seat-count": lobby.limit } as CSSProperties}>
            {seats.map((seat, i) => (
              <article key={seat.id} className={`classic-waits-seat ${seat.id === selfId ? "is-you" : ""}`}>
                <div className="classic-seat-arch" aria-hidden="true">
                  <TokenGlyph token={seat.token} className="classic-seat-arch-glyph" />
                </div>
                <p className="classic-waits-seat-name">{seat.name}</p>
                <p className="classic-waits-seat-role">
                  {i === 0 ? (host ? "You · Host" : `${lobby.seats[0]?.name || "Host"} · Host`) : seat.isBot ? "House" : seat.id === selfId ? "You" : "Player"}
                </p>
              </article>
            ))}
            {Array.from({ length: lobby.limit - seats.length }).map((_, i) => (
              <div key={`open-${i}`} className="classic-waits-seat is-open">
                <div className="classic-seat-arch classic-seat-arch--dim" aria-hidden="true" />
                <p className="classic-waits-seat-name">Open seat</p>
                <p className="classic-waits-seat-role">{i < lobby.bots ? "House" : "Waiting"}</p>
              </div>
            ))}

            {!host && lobby.bots > 0 ? (
              <p className="classic-waits-note">The host will add {lobby.bots} house player{lobby.bots === 1 ? "" : "s"}.</p>
            ) : null}
          </div>

          {host ? (
            <div className="classic-waits-controls">
              <label className="classic-waits-picker">
                <span className="classic-waits-label">House bots</span>
                <div className="classic-waits-stepper">
                  <button
                    type="button"
                    className="classic-btn classic-btn--tiny"
                    onClick={() => setBots(lobby.bots - 1)}
                    disabled={lobby.bots === 0}
                    aria-label="Fewer bots"
                  >
                    −
                  </button>
                  <span>{lobby.bots}</span>
                  <button
                    type="button"
                    className="classic-btn classic-btn--tiny"
                    onClick={() => setBots(lobby.bots + 1)}
                    disabled={humans + lobby.bots >= lobby.limit}
                    aria-label="More bots"
                  >
                    +
                  </button>
                </div>
              </label>
              <label className="classic-waits-picker classic-waits-picker--wide">
                <span className="classic-waits-label">Your name</span>
                <input
                  value={profile.username}
                  maxLength={18}
                  onChange={(e) => setProfile({ ...profile, username: e.target.value })}
                />
              </label>
              <button type="button" className="classic-btn classic-btn--green" disabled={!startReady} onClick={begin}>
                Deal everyone in
              </button>
            </div>
          ) : (
            <div className="classic-waits-controls">
              <label className="classic-waits-picker">
                <span className="classic-waits-label">Your name</span>
                <input
                  value={profile.username}
                  maxLength={18}
                  onChange={(e) => setProfile({ ...profile, username: e.target.value })}
                  onBlur={(e) => saveProfile({ ...profile, username: e.target.value })}
                />
              </label>
              <div className="classic-waits-picker classic-waits-chars">
                <span className="classic-waits-label">Pick a character</span>
                <div className="classic-invite-chars" role="group" aria-label="Pick a character">
                  {TOKENS.map((t) => {
                    const mine = (seats.find((s) => s.id === selfId)?.token ?? profile.token) === t;
                    const taken = seats.some((s) => s.id !== selfId && s.token === t);
                    return (
                      <button
                        key={t}
                        type="button"
                        className={`classic-invite-char ${mine ? "is-on" : ""}`}
                        disabled={taken && !mine}
                        aria-pressed={mine}
                        aria-label={TOKEN_LABEL[t]}
                        onClick={() => {
                          send({ t: "pick", token: t });
                          saveProfile({ ...profile, token: t });
                        }}
                      >
                        <TokenGlyph token={t} className="classic-invite-char-glyph" />
                        <span>{TOKEN_LABEL[t]}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </section>

        <button type="button" className="classic-btn classic-btn--red classic-waits-leave" onClick={leave}>
          Leave room
        </button>
      </main>
    </div>
  );
}
