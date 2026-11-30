import { SPACES } from "./board.ts";
import { legalActions, minAuctionBid } from "./engine.ts";
import { ownedSpaceIds, playerById, raisableCash } from "./rules.ts";
import { JAIL_FINE, type Action, type GameState, type Space } from "./types.ts";
import { proposeBotTrade } from "./bot-trades.ts";

function desirability(space: Space): number {
  if (space.kind === "railroad") return 0.85;
  if (space.kind === "utility") return 0.45;
  switch (space.color) {
    case "orange":
      return 0.95;
    case "red":
      return 0.9;
    case "lightblue":
      return 0.8;
    case "pink":
      return 0.75;
    case "darkblue":
      return 0.7;
    case "yellow":
      return 0.68;
    case "green":
      return 0.55;
    case "brown":
      return 0.5;
    default:
      return 0.4;
  }
}

function pick<T extends Action["type"]>(legal: Action[], t: T): Extract<Action, { type: T }> | undefined {
  return legal.find((a) => a.type === t) as Extract<Action, { type: T }> | undefined;
}

export function chooseAction(g: GameState, actorId: string): Action | null {
  const legal = legalActions(g, actorId);
  if (legal.length === 0) return null;
  const p = playerById(g, actorId);
  if (!p) return null;

  if (pick(legal, "acknowledge_card")) return { type: "acknowledge_card" };
  if (pick(legal, "pay_debt")) return { type: "pay_debt" };
  if (pick(legal, "mortgage_keep") || pick(legal, "mortgage_lift") || pick(legal, "mortgage_surrender")) {
    if (pick(legal, "mortgage_lift") && p.cash >= 400) return { type: "mortgage_lift" };
    if (pick(legal, "mortgage_keep")) return { type: "mortgage_keep" };
    return { type: "mortgage_surrender" };
  }

  const sell = pick(legal, "sell_building");
  if (g.phase === "awaiting_debt" && sell) return sell;
  if (g.phase === "awaiting_debt") {
    const morts = legal.filter((a): a is Extract<Action, { type: "mortgage" }> => a.type === "mortgage");
    morts.sort((a, b) => (SPACES[a.spaceId]?.price ?? 0) - (SPACES[b.spaceId]?.price ?? 0));
    if (morts[0]) return morts[0];
    return pick(legal, "declare_bankruptcy") ?? legal[0]!;
  }

  if (pick(legal, "buy")) {
    const space = SPACES[p.position]!;
    const price = space.price ?? 0;
    const want = desirability(space);
    const leftover = p.cash - price;
    if (p.skill === "rookie") return pick(legal, "decline_buy") ?? { type: "buy" };
    if (p.skill === "tycoon" && leftover >= 40) return { type: "buy" };
    if (want >= 0.8 && leftover >= 80) return { type: "buy" };
    if (leftover >= 220) return { type: "buy" };
    if (want >= 0.7 && leftover >= 120) return { type: "buy" };
    return pick(legal, "decline_buy") ?? { type: "buy" };
  }
  if (pick(legal, "decline_buy")) return { type: "decline_buy" };

  if (g.phase === "auction" && g.auction) {
    const space = SPACES[g.auction.spaceId]!;
    const skill = p.skill === "tycoon" ? 1.3 : p.skill === "rookie" ? 0.4 : 1;
    const max = Math.floor((space.price ?? 100) * (0.55 + desirability(space) * 0.5) * skill);
    const min = minAuctionBid(g);
    if (p.skill !== "rookie" && pick(legal, "auction_bid") && min <= max && min <= Math.floor(p.cash * (p.skill === "tycoon" ? 0.7 : 0.55))) {
      return { type: "auction_bid", amount: min };
    }
    return pick(legal, "auction_pass") ?? legal[0]!;
  }

  const accept = legal.find((a) => a.type === "respond_trade" && a.accept);
  const decline = legal.find((a) => a.type === "respond_trade" && !a.accept);
  if (accept && decline && g.trade) {
    const cardValue = g.houseRules.bail ?? 50;
    const incoming = g.trade.offerCash + g.trade.offerProps.reduce((s, id) => s + (SPACES[id]?.price ?? 0), 0) + (g.trade.offerJailCards ?? 0) * cardValue;
    const outgoing = g.trade.requestCash + g.trade.requestProps.reduce((s, id) => s + (SPACES[id]?.price ?? 0), 0) + (g.trade.requestJailCards ?? 0) * cardValue;
    return incoming >= outgoing ? accept : decline;
  }
  if (pick(legal, "cancel_trade")) return { type: "cancel_trade" };

  const proposal = proposeBotTrade(g, p);
  if (proposal) return proposal;

  if (pick(legal, "jail_pay") || pick(legal, "jail_roll") || pick(legal, "jail_use_card")) {
    const developed = ownedSpaceIds(g, p.id).length >= 4;
    if (developed && pick(legal, "jail_pay") && raisableCash(g, p.id) >= JAIL_FINE) {
      return { type: "jail_pay" };
    }
    if (developed && pick(legal, "jail_use_card")) return { type: "jail_use_card" };
    return pick(legal, "jail_roll") ?? legal[0]!;
  }

  if (p.cash > 280) {
    const builds = legal.filter((a): a is Extract<Action, { type: "build" }> => a.type === "build");
    builds.sort((a, b) => desirability(SPACES[b.spaceId]!) - desirability(SPACES[a.spaceId]!));
    const choice = builds[0];
    if (choice) {
      const cost = SPACES[choice.spaceId]?.houseCost ?? 0;
      if (p.cash - cost >= 150) return choice;
    }
  }

  if (pick(legal, "roll")) return { type: "roll" };
  if (pick(legal, "end_turn")) return { type: "end_turn" };
  return legal[0] ?? null;
}
