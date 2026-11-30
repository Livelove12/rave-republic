export type TokenId = "shoe" | "hat" | "car" | "dog" | "cat" | "rocket" | "diamond" | "skull";

export const TOKENS: TokenId[] = ["shoe", "car", "dog", "hat", "cat", "rocket", "diamond", "skull"];

export type SpaceKind =
  | "go"
  | "property"
  | "railroad"
  | "utility"
  | "tax"
  | "chance"
  | "chest"
  | "jail"
  | "free_parking"
  | "go_to_jail";

export type ColorGroup =
  | "brown"
  | "lightblue"
  | "pink"
  | "orange"
  | "red"
  | "yellow"
  | "green"
  | "darkblue";

export type Edge = "bottom" | "left" | "top" | "right";

export type GameMode = "normal" | "timed";

export type GamePhase =
  | "lobby"
  | "awaiting_roll"
  | "awaiting_buy"
  | "auction"
  | "awaiting_debt"
  | "card_drawn"
  | "jail_turn"
  | "post_move"
  | "trading"
  | "mortgage_decision"
  | "game_over";

export interface Space {
  id: number;
  name: string;
  kind: SpaceKind;
  price?: number;
  color?: ColorGroup;
  /** [base, 1 house, 2, 3, 4, hotel] */
  rents?: readonly [number, number, number, number, number, number];
  houseCost?: number;
  tax?: number;
}

export interface Lot {
  ownerId: string | null;
  houses: number;
  mortgaged: boolean;
}

export type BotSkill = "rookie" | "dealer" | "tycoon";

export interface HoldingsSnapshot {
  capturedAt: number;
  cash: number;
  total: number;
  jailFreeCards: number;
  deeds: Array<{ spaceId: number; houses: number; mortgaged: boolean }>;
}

export interface PlayerInactivity {
  consecutiveAutoTurns: number;
  holdings: HoldingsSnapshot;
  forfeitedAt?: number;
  /** Original sequence valuation, never recalculated from auto-played assets. */
  forfeitedHoldings?: number;
}

export interface Player {
  id: string;
  name: string;
  /** Current player account handle when backed by `player_accounts`. Never an ownership key. */
  username?: string;
  token: TokenId;
  cash: number;
  position: number;
  inJail: boolean;
  jailTurns: number;
  jailFreeCards: number;
  jailFreeFrom?: Array<"chance" | "chest">;
  bankrupt: boolean;
  isBot: boolean;
  wallet: string;
  /** Computer seats only. Missing means the regular brain. */
  skill?: BotSkill;
  inactivity?: PlayerInactivity;
  forfeited?: boolean;
  voluntaryForfeit?: {
    holdings: HoldingsSnapshot;
    recipientIds: string[];
    share: number;
    bankShare: number;
    remainder: number;
  };
}

export interface AuctionState {
  spaceId: number;
  highBid: number;
  highBidderId: string | null;
  awaitingId: string;
  remaining: string[];
}

export interface TradeState {
  id: string;
  fromId: string;
  toId: string;
  offerCash: number;
  offerProps: number[];
  requestCash: number;
  requestProps: number[];
  offerJailCards?: number;
  requestJailCards?: number;
  returnPhase?: "awaiting_roll" | "jail_turn" | "post_move";
}

export interface PendingDebt {
  playerId: string;
  amount: number;
  creditorId: string | "bank" | "pot" | "split";
  reason: string;
  /** Rent provenance only; card/tax/jail obligations never earn a deed income. */
  spaceId?: number;
}

export type PropertyActivity = { id: number; at: number } & (
  | { kind: "rent"; amount: number; fromId: string; toId: string; fromName: string; toName: string; recovered: boolean }
  | { kind: "owner"; fromId: string | null; toId: string | null; fromName: string; toName: string; via: Action["type"] }
  | { kind: "buildings"; before: number; after: number }
  | { kind: "mortgage"; mortgaged: boolean }
);

export interface PropertyHistory {
  /** Each new match resets this entire structure, independently of accounts. */
  trackingSince: number;
  fromStart: boolean;
  nextId: number;
  spaces: Record<number, { rentCollected: number; paymentCount: number; activity: PropertyActivity[] }>;
}

export interface MortgageChoice {
  playerId: string;
  spaceId: number;
}

export interface PendingCard {
  deck: "chance" | "chest";
  cardId: string;
}

export interface RentFlags {
  doubleRailroad?: boolean;
  utilityTen?: boolean;
}

export interface HouseRules {
  freeParkingJackpot: boolean;
  auctions: boolean;
  /** Salary for landing exactly on GO is doubled. Passing still pays the base. */
  doubleGo?: boolean;
  housesPerHotel?: 4 | 5;
  totalHouses?: number;
  totalHotels?: number;
  /** 0 none, 250/500 a bank payout, "tax" collects the tax pot. */
  freeParking?: 0 | 250 | 500 | "tax";
  initialCash?: number;
  salary?: number;
  incomeTaxRate?: number;
  incomeTaxAmount?: number;
  luxuryTax?: number;
  maxJailTurns?: number;
  bail?: number;
  /** Unmortgage interest, percent. */
  mortgageRate?: number;
  dealtAtStart?: 0 | 2 | 4 | "all";
  bidToStart?: boolean;
  evenBuild?: boolean;
  auctionBankrupt?: boolean;
  forcedAuctions?: boolean;
  /** 0 means play until one player is left. */
  turnLimit?: number;
  /** 0 / absent: last player standing. Otherwise end after N eliminations. */
  bankruptcyLimit?: number;
  /** Fifteen minutes, two opening deeds per seat, mandatory auctions. */
  speedBlitz?: boolean;
}

export interface LogEntry {
  id: number;
  at: number;
  text: string;
}

export interface GameState {
  /** Monotonic reducer revision, including social actions; older saves start at zero. */
  revision?: number;
  insights?: import("./match-insights.ts").MatchInsights;
  version: 1;
  phase: GamePhase;
  players: Player[];
  currentPlayerIndex: number;
  lots: Array<Lot | null>;
  propertyHistory?: PropertyHistory;
  doublesCount: number;
  extraRoll: boolean;
  lastDice: [number, number] | null;
  lastDiceTotal: number;
  pendingDebt: PendingDebt | null;
  pendingCard: PendingCard | null;
  /** Space the current player just landed on (buy/deed). */
  landedSpaceId: number | null;
  auction: AuctionState | null;
  trade: TradeState | null;
  chanceDeck: string[];
  chestDeck: string[];
  housesBank: number;
  hotelsBank: number;
  pot: number;
  /** Monopoly money retained by the bank on voluntary forfeits; never Free Parking. */
  forfeitureBankCash?: number;
  log: LogEntry[];
  rng: number;
  seq: number;
  mode: GameMode;
  timedEndsAt: number | null;
  startedAt: number;
  winnerId: string | null;
  houseRules: HouseRules;
  hostId: string;
  roomCode: string;
  lastUpdated: number;
  rentFlags: RentFlags;
  /** Set after a move so the view can animate. */
  lastPath: number[] | null;
  /** After paying a forced jail fine, walk the last roll. */
  forceMoveAfterDebt: boolean;
  /** Players who still owe a collect-from-each card, in order. */
  debtQueue?: PendingDebt[];
  /** Deeds waiting on a bank-bankruptcy auction, board order. */
  auctionQueue?: number[];
  /** Player whose elimination resumes after mortgage choices and bank auctions. */
  eliminationPlayerId?: string | null;
  /** Mortgaged deeds the new owner must keep, lift, or surrender. */
  mortgageQueue?: MortgageChoice[];
  /** Resume the interrupted trade phase after inherited mortgage choices/auctions. */
  managementReturnPhase?: "awaiting_roll" | "jail_turn" | "post_move";
  /** Epoch ms when the current decision times out. */
  turnDeadline?: number | null;
  /** Completed turns. Used when a turn limit is set. */
  turnsPlayed?: number;
  /** Control of this turn only, granted by the existing expired shot clock. */
  automaticTurn?: { playerId: string; turn: number } | null;
  /** Durable anti-spam cooldown for bot-initiated offers. */
  botTradeTurns?: Record<string, number>;
}

export type Action =
  | { type: "react"; reaction: import("./match-insights.ts").Reaction }
  | {
      type: "start";
      players: Array<
        Pick<Player, "id" | "name" | "token" | "isBot" | "wallet"> & {
          username?: string;
          startingCash?: number;
          skill?: BotSkill;
        }
      >;
      mode: GameMode;
      timedMinutes?: number;
      houseRules?: Partial<HouseRules>;
      seed?: number;
      hostId: string;
      roomCode: string;
    }
  | { type: "roll" }
  | { type: "buy" }
  | { type: "decline_buy" }
  | { type: "auction_bid"; amount: number }
  | { type: "auction_pass" }
  | { type: "acknowledge_card" }
  | { type: "jail_pay" }
  | { type: "jail_use_card" }
  | { type: "use_exchange_jail_card" }
  | { type: "jail_roll" }
  | { type: "build"; spaceId: number }
  | { type: "sell_building"; spaceId: number }
  | { type: "mortgage"; spaceId: number }
  | { type: "unmortgage"; spaceId: number }
  | { type: "propose_trade"; toId: string; offerCash: number; offerProps: number[]; requestCash: number; requestProps: number[]; offerJailCards?: number; requestJailCards?: number }
  | { type: "respond_trade"; accept: boolean }
  | { type: "cancel_trade" }
  | { type: "end_turn" }
  | { type: "pay_debt" }
  | { type: "declare_bankruptcy" }
  | { type: "forfeit" }
  | { type: "mortgage_keep" }
  | { type: "mortgage_lift" }
  | { type: "mortgage_surrender" }
  | { type: "shot_clock" }
  | { type: "rename"; name: string }
  | { type: "replace_slot"; playerId: string; name: string; token: TokenId; wallet: string };

export interface ReduceCtx {
  actorId: string;
  now: number;
  /** Tests only — skip the RNG and use these faces. */
  diceOverride?: [number, number];
}

export interface ReduceResult {
  state: GameState;
  ok: boolean;
  error?: string;
}

export const STARTING_CASH = 1500;
export const GO_SALARY = 200;
export const JAIL_FINE = 50;
export const HOUSES_IN_BANK = 32;
export const HOTELS_IN_BANK = 12;
export const SHOT_CLOCK_MS = 90_000;
export const SAVE_VERSION = 1;
