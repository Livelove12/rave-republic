import { z } from "zod";
import { actionSchema } from "../game/action-validation.ts";
import { reduce } from "../game/engine.ts";
import type { GameState } from "../game/types.ts";

export const practiceRequest = z.object({ actionId: z.string().uuid(), expectedRevision: z.number().int().nonnegative(), action: actionSchema }).strict();
export type PracticeRequest = z.infer<typeof practiceRequest>;
export type PracticeReceipts = Record<string, { payload: string; ok: boolean; error?: string }>;

/** Host processes synchronously against the latest store, never a React render.
 * Receipt and snapshot are persisted together by the host before broadcasting. */
export function applyPracticeRequest(state: GameState, actorId: string, input: unknown, receipts: PracticeReceipts, now: number) {
  const parsed = practiceRequest.safeParse(input);
  if (!parsed.success) return { state, ok: false, error: "Invalid action request" };
  const request = parsed.data;
  const key = `${actorId}:${request.actionId}`;
  const payload = JSON.stringify(request);
  const receipt = receipts[key];
  if (receipt) return receipt.payload === payload ? { state, ok: receipt.ok, error: receipt.error } : { state, ok: false, error: "Action ID conflict" };
  if (!state.players.some((p) => p.id === actorId && !p.isBot)) return { state, ok: false, error: "Not seated" };
  if (request.expectedRevision !== (state.revision ?? 0)) return { state, ok: false, error: "Stale match revision; refresh before acting" };
  const result = reduce(state, request.action, { actorId, now });
  receipts[key] = { payload, ok: result.ok, ...(result.error ? { error: result.error } : {}) };
  return result;
}

export function isOlderSnapshot(current: GameState | null, next: GameState) {
  return !!current && current.roomCode === next.roomCode && current.startedAt === next.startedAt && (next.revision ?? 0) < (current.revision ?? 0);
}
