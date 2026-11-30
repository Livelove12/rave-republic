import { emptyLobby, reduce } from "./engine.ts";
import type { GameState } from "./types.ts";

/** Practice only. Keep revision monotonic so delayed moves cannot enter a new game. */
export function practiceRematch(previous: GameState, now: number, seed: number): GameState {
  if (previous.phase !== "game_over") throw new Error("Finish this match first");
  const result = reduce(emptyLobby({ hostId: previous.hostId, roomCode: previous.roomCode, now }), {
    type: "start",
    hostId: previous.hostId,
    roomCode: previous.roomCode,
    players: previous.players.map(p => ({
      id: p.id, name: p.name, token: p.token, wallet: p.wallet,
      isBot: p.isBot, skill: p.skill,
    })),
    mode: previous.mode,
    timedMinutes: previous.timedEndsAt == null ? undefined : (previous.timedEndsAt - previous.startedAt) / 60_000,
    houseRules: previous.houseRules,
    seed,
  }, { actorId: previous.hostId, now });
  if (!result.ok) throw new Error(result.error ?? "Could not start rematch");
  result.state.revision = (previous.revision ?? 0) + 1;
  result.state.seq = previous.seq + 1;
  return result.state;
}
