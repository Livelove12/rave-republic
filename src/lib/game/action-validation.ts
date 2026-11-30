import { z } from "zod";
import type { Action, GameState } from "./types.ts";

const money = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const space = z.number().int().min(0).max(39);
const props = z.array(space).max(40).refine((ids) => new Set(ids).size === ids.length, "Duplicate deeds");
const simple = ["roll", "buy", "decline_buy", "auction_pass", "acknowledge_card", "jail_pay", "jail_use_card", "jail_roll", "cancel_trade", "end_turn", "pay_debt", "declare_bankruptcy", "mortgage_keep", "mortgage_lift", "mortgage_surrender", "shot_clock"] as const;

// Never strip unknown fields: injected dice, actor identities, and state must fail closed.
export const actionSchema = z.union([
  z.object({ type: z.literal("forfeit") }).strict(),
  z.object({ type: z.literal("use_exchange_jail_card") }).strict(),
  z.object({ type: z.literal("react"), reaction: z.enum(["applause", "surprise", "respect", "unlucky"]) }).strict(),
  ...simple.map((type) => z.object({ type: z.literal(type) }).strict()),
  z.object({ type: z.literal("auction_bid"), amount: money.positive() }).strict(),
  ...(["build", "sell_building", "mortgage", "unmortgage"] as const).map((type) =>
    z.object({ type: z.literal(type), spaceId: space }).strict()),
  z.object({ type: z.literal("propose_trade"), toId: z.string().min(1).max(256), offerCash: money, offerProps: props, requestCash: money, requestProps: props, offerJailCards: z.number().int().min(0).max(2).optional(), requestJailCards: z.number().int().min(0).max(2).optional() }).strict(),
  z.object({ type: z.literal("respond_trade"), accept: z.boolean() }).strict(),
  z.object({ type: z.literal("rename"), name: z.string().min(1).max(18) }).strict(),
]) satisfies z.ZodType<Action>;

export const matchRequestSchema = z.object({
  roomId: z.string().regex(/^[A-Z0-9]{1,8}$/),
  actionId: z.uuid(),
  expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict();

export const playActionSchema = matchRequestSchema.extend({ action: actionSchema }).strict();

export function replayDecision(
  currentRevision: number,
  expectedRevision: number,
  requestHash: string,
  receipt?: { request_hash: string; actor_id: string },
  actorId?: string,
): "retry" | "conflict" | "stale" | "apply" {
  if (receipt) return receipt.request_hash === requestHash && receipt.actor_id === actorId ? "retry" : "conflict";
  return currentRevision === expectedRevision ? "apply" : "stale";
}

/** Client-compatible state, without the server's future random stream or cards. */
export function publicMatchState(state: GameState): GameState {
  return { ...state, rng: 0, chanceDeck: [], chestDeck: [] };
}
