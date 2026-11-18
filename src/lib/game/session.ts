import { create } from "zustand";
import { isOlderSnapshot } from "../multiplayer/match-protocol.ts";
import { reduce } from "./engine.ts";
import { clearGame, loadGame, saveGame } from "./save.ts";
import { TOKENS, type Action, type BotSkill, type GameMode, type GameState, type HouseRules, type TokenId } from "./types.ts";

export { botAction, botActor } from "./bots.ts";

function newId(prefix: string): string {
  return `${prefix}-${Math.random().toString(36).slice(2, 8)}`;
}

export function roomCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let s = "";
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

export function localSelfId(): string {
  if (typeof window === "undefined") return "p-ssr";
  const key = "tycoon_pid";
  let id = sessionStorage.getItem(key);
  if (!id) {
    id = newId("p");
    sessionStorage.setItem(key, id);
  }
  return id;
}

const BOT_NAMES = ["Vega", "Orion", "Nyx", "Helix"];

export interface StartOpts {
  selfId: string;
  name: string;
  token: TokenId;
  wallet: string;
  bots: number;
  mode: GameMode;
  timedMinutes?: number;
  houseRules: HouseRules;
  room: string;
  /** When set, these seats replace the default bot fill. First human should be you. */
  seats?: Array<{ id?: string; name: string; token: TokenId; human: boolean; skill?: BotSkill }>;
}

export type Transport = {
  push: (action: Action) => Promise<GameState>;
  tick: () => Promise<GameState>;
};

interface Session {
  state: GameState | null;
  selfId: string;
  selectedSpace: number | null;
  lastError: string | null;
  displayed: Record<string, number>;
  animating: boolean;
  pending: boolean;
  transport: Transport | null;
  dispatch: (action: Action, actorId?: string) => boolean;
  startSolo: (opts: StartOpts) => void;
  hydrate: (state: GameState, selfId: string) => void;
  setSelected: (id: number | null) => void;
  setDisplayed: (id: string, pos: number) => void;
  setAnimating: (v: boolean) => void;
  setTransport: (t: Transport | null) => void;
  tickRemote: () => void;
  quit: () => void;
}

function applyState(prevDisplayed: Record<string, number>, state: GameState) {
  const displayed = { ...prevDisplayed };
  for (const p of state.players) {
    if (displayed[p.id] == null) displayed[p.id] = p.position;
  }
  // Keep whatever deed the player opened. Landing auto-opened a panel that
  // covered the board centre on every move; seating it behind an explicit
  // click matches the reference table and keeps the centre scene visible.
  return { displayed };
}

export const useSession = create<Session>((set, get) => ({
  state: null,
  selfId: "p-local",
  selectedSpace: null,
  lastError: null,
  displayed: {},
  animating: false,
  pending: false,
  transport: null,
  dispatch: (action, actorId) => {
    const { state, selfId, transport } = get();
    if (!state || get().pending) return false;
    if (transport) {
      set({ pending: true, lastError: null });
      void transport
        .push(action)
        .then((next) => {
          if (get().transport !== transport) return;
          if (isOlderSnapshot(get().state, next)) { set({ pending: false }); return; }
          const patch = applyState(get().displayed, next);
          set({ state: next, pending: false, lastError: null, ...patch });
        })
        .catch((err: unknown) => {
          if (get().transport !== transport) return;
          set({ pending: false, lastError: err instanceof Error ? err.message : "Rejected" });
        });
      return true;
    }
    const r = reduce(state, action, { actorId: actorId ?? selfId, now: Date.now() });
    if (!r.ok) {
      set({ lastError: r.error ?? "That move is not legal" });
      return false;
    }
    const patch = applyState(get().displayed, r.state);
    set({ state: r.state, lastError: null, ...patch });
    if (r.state.phase !== "lobby") saveGame(r.state);
    return true;
  },
  startSolo: (opts) => {
    const used = new Set<TokenId>([opts.token]);
    const extras = TOKENS.filter((t) => !used.has(t));
    const players = opts.seats
      ? opts.seats.map((seat, i) => ({
          id: seat.id ?? (seat.human && i === opts.seats!.findIndex((s) => s.human) ? opts.selfId : newId(seat.human ? "p" : "bot")),
          name: seat.name,
          token: seat.token,
          isBot: !seat.human,
          wallet: seat.human ? opts.wallet : `bot${i}`,
          skill: seat.human ? undefined : seat.skill,
        }))
      : [
          {
            id: opts.selfId,
            name: opts.name,
            token: opts.token,
            isBot: false,
            wallet: opts.wallet,
            skill: undefined,
          },
        ];
    if (!opts.seats) {
      for (let i = 0; i < opts.bots; i++) {
        const token = extras[i] ?? TOKENS[(i + 1) % TOKENS.length]!;
        players.push({
          id: newId("bot"),
          name: BOT_NAMES[i] ?? `Bot ${i + 1}`,
          token,
          isBot: true,
          wallet: `bot${i}`,
          skill: "dealer",
        });
      }
    }
    const dummy = reduce(
      {
        version: 1,
        phase: "lobby",
        players: [],
        currentPlayerIndex: 0,
        lots: [],
        doublesCount: 0,
        extraRoll: false,
        lastDice: null,
        lastDiceTotal: 0,
        pendingDebt: null,
        pendingCard: null,
        landedSpaceId: null,
        auction: null,
        trade: null,
        chanceDeck: [],
        chestDeck: [],
        housesBank: 32,
        hotelsBank: 12,
        pot: 0,
        log: [],
        rng: 1,
        seq: 0,
        mode: "normal",
        timedEndsAt: null,
        startedAt: Date.now(),
        winnerId: null,
        houseRules: opts.houseRules,
        hostId: opts.selfId,
        roomCode: opts.room,
        lastUpdated: Date.now(),
        rentFlags: {},
        lastPath: null,
        forceMoveAfterDebt: false,
      },
      {
        type: "start",
        players,
        mode: opts.mode,
        timedMinutes: opts.timedMinutes,
        houseRules: opts.houseRules,
        hostId: opts.selfId,
        roomCode: opts.room,
      },
      { actorId: opts.selfId, now: Date.now() },
    );
    const displayed: Record<string, number> = {};
    for (const p of dummy.state.players) displayed[p.id] = 0;
    set({
      state: dummy.state,
      selfId: opts.selfId,
      displayed,
      selectedSpace: null,
      lastError: dummy.ok ? null : dummy.error ?? null,
      animating: false,
      pending: false,
      transport: null,
    });
    if (dummy.ok) saveGame(dummy.state);
  },
  hydrate: (state, selfId) => {
    if (isOlderSnapshot(get().state, state)) return;
    const current = get().state;
    if (current?.roomCode === state.roomCode && current.startedAt === state.startedAt && current.seq === state.seq) {
      set({ state, selfId });
      return;
    }
    const displayed: Record<string, number> = {};
    for (const p of state.players) displayed[p.id] = p.position;
    set({ state, selfId, displayed, selectedSpace: null, animating: false });
  },
  setSelected: (id) => set({ selectedSpace: id }),
  setDisplayed: (id, pos) => set((s) => ({ displayed: { ...s.displayed, [id]: pos } })),
  setAnimating: (v) => set({ animating: v }),
  setTransport: (t) => set({ transport: t, pending: false }),
  tickRemote: () => {
    const { transport, pending, animating } = get();
    if (!transport || pending || animating) return;
    set({ pending: true });
    void transport
      .tick()
      .then((next) => {
        if (get().transport !== transport) return;
        if (isOlderSnapshot(get().state, next)) { set({ pending: false }); return; }
        const patch = applyState(get().displayed, next);
        set({ state: next, pending: false, lastError: null, ...patch });
      })
      .catch((err: unknown) => {
        if (get().transport !== transport) return;
        set({ pending: false, lastError: err instanceof Error ? err.message : "Rejected" });
      });
  },
  quit: () => {
    clearGame();
    set({
      state: null,
      selectedSpace: null,
      lastError: null,
      displayed: {},
      animating: false,
      pending: false,
      transport: null,
    });
  },
}));

export function tryResume(): { state: GameState; selfId: string } | null {
  if (typeof window === "undefined") return null;
  const state = loadGame();
  if (!state || state.phase === "lobby" || state.phase === "game_over") return null;
  return { state, selfId: localSelfId() };
}
