import { emptyLobby } from "./engine.ts";
import type { GameState } from "./types.ts";

const KEY = "tycoon_save_v1";

export function saveGame(state: GameState) {
  try {
    const blob = JSON.stringify({ version: 1, state });
    const prev = localStorage.getItem(KEY);
    if (prev) localStorage.setItem(`${KEY}_bak`, prev);
    localStorage.setItem(KEY, blob);
  } catch {
    /* private mode / quota */
  }
}

export function loadGame(): GameState | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { version?: number; state?: GameState };
    if (!parsed?.state || parsed.state.version !== 1) return null;
    const s = parsed.state;
    s.forceMoveAfterDebt ??= false;
    s.debtQueue ??= [];
    s.auctionQueue ??= [];
    s.mortgageQueue ??= [];
    s.turnDeadline ??= null;
    s.rentFlags ??= {};
    s.houseRules ??= { freeParkingJackpot: true, auctions: true };
    return s;
  } catch {
    return null;
  }
}

export function clearGame() {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}

export function defaultState(now: number): GameState {
  return emptyLobby({ hostId: "local", roomCode: "SOLO", now });
}
