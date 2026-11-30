import type { HouseRuleSettings } from "@/lib/game/house-rules.ts";
import type { GameState, TokenId } from "@/lib/game/types.ts";
import type { Payout } from "./settlement.ts";
import type { Ruleset, StakeTier } from "./constants.ts";
import type { GameWalletView } from "../economy/game-currency.server.ts";

export interface WalletView {
  userId: string;
  username?: string;
  name: string;
  token: TokenId;
  gc: number;
  locked: number;
  borrowed: number;
  lifetimeGc: number;
  reputation: number;
  bankerTier: number;
  totalGames: number;
  wins: number;
  pubkey: string;
  linkedWallet: string | null;
  cluster: string;
  programId: string;
  mint: string;
  treasury: string;
  advancePrincipal: number;
  advanceFee: number;
  advanceUnlockAt: number;
  advanceMaxBps: number;
  advanceFeeBps: number;
}

export interface SeatBackingMarketView {
  marketId: string;
  targetTier: "grow_25" | "dominate_60" | "shark_100";
  targetProgressBps: number;
  isLeveragedEntry: boolean;
  longPoolAtoms: string;
  shortPoolAtoms: string;
  houseBackstopAtoms: string;
  status: "open" | "locked" | "settled" | "voided";
}

export interface SeatView {
  userId: string;
  username?: string;
  name: string;
  token: TokenId;
  isBot: boolean;
  seat: number;
  advancePrincipal?: number;
  extraMm?: number;
  rulesAccepted?: boolean;
  bankerTier?: number;
  bankerTierName?: string;
  reputationScore?: number;
  wins?: number;
  totalGames?: number;
  winRatePct?: number;
  isLeveragedEntry?: boolean;
  backingMarket?: SeatBackingMarketView | null;
}

export interface RoomView {
  id: string;
  pubkey: string;
  creatorId: string;
  creatorName: string;
  creatorUsername?: string;
  stakeTier: StakeTier;
  playerLimit: number;
  minPlayers: number;
  status: string;
  expiryAt: string;
  ruleset: Ruleset;
  entryGc: number;
  vaultGc: number;
  seats: SeatView[];
  youSeated: boolean;
  youHost: boolean;
  houseRules: HouseRuleSettings;
  rulesStamp: string;
  rulesReady: boolean;
  youAccepted: boolean;
  wager?: {
    entryUsd: string; entryUsdMicros?: string; network: "devnet" | "mainnet-beta";
    clearingMode?: "public_clearing" | "friend_clearing";
    clearingFeeBps?: number;
    fundedSeats?: number;
    lockedEscrowPotUsd?: string;
    escrowStatus?: "funding" | "locked" | "settled" | "refunded" | "voided";
    startingBalanceUsd: string;
    tokens: Array<{ network: "devnet" | "mainnet-beta"; mint: string; version: string; symbol: string; decimals: number; token_program: string; house: boolean }>;
    deposit: { symbol: string; quantity: string; entryUsd: string; signature: string; acceptedAt: number } | null;
  } | null;
}

export interface ChainTxView {
  signature: string;
  slot: number;
  ix: string;
  signer: string;
  memo: string;
  gcDelta: number;
  createdAt: string;
  roomId: string | null;
}

export interface TxLogView {
  id: number;
  txType: string;
  amount: number;
  before: number;
  after: number;
  roomId: string | null;
  createdAt: string;
  metadata: Record<string, string | number | boolean | null>;
}

export interface ClearingReceiptView {
  clearingMode: "public_clearing" | "friend_clearing";
  clearingFeeBps: number;
  clearingFeePercent: number;
  totalEscrowedPotUsd: string;
  clearingFeeUsd: string;
  netDistributableUsd: string;
  outcomeStatus: "credited" | "awaiting-verifier" | "voided-early-forfeit";
  completedRounds: number;
  requiredRounds: number;
  refundQueuedCount: number;
  entitlements: Array<{ userId: string; symbol: string; quantity: string; referenceUsd: string }>;
  userEntitlements: Array<{ symbol: string; quantity: string; referenceUsd: string }>;
  centralBankStatement?: {
    startingUnits: number;
    tokenSymbol: string;
    exchangeRateTokens: string;
    escrowedPotDisplay: string;
    finalBoardNetWorthDisplay: string;
    finalBoardUnits: number;
    activeBoardQualified: boolean;
    outcome: "players_beat_bank" | "bank_collected" | "even" | "stalling_fallback";
    deltaDisplay: string;
    solvencyCapApplied: boolean;
    maxMatchTopupPercent: number;
  } | null;
}

export interface MatchView {
  id: string;
  actionRevision: number;
  currencyMode: "practice_gc" | "spl_wager";
  gameWallet: GameWalletView | null;
  room: RoomView;
  state: GameState;
  status: string;
  payouts: Payout[] | null;
  pot: number;
  house: number;
  sig: string | null;
  clearingReceipt?: ClearingReceiptView | null;
  hasExchangeJailCard?: boolean;
}

export interface MatchHistoryPlayer {
  userId: string;
  name: string;
  username?: string;
  isBot: boolean;
  bankrupt: boolean;
  forfeited: boolean;
  rank: number;
  netWorth: number;
}

export interface MatchHistoryEntry {
  matchId: string;
  roomId: string;
  status: string;
  stakeTier: StakeTier;
  mode: "normal" | "timed";
  currencyMode: "practice_gc" | "spl_wager";
  startedAt: string;
  endedAt: string | null;
  winnerId: string | null;
  winnerName: string | null;
  winnerUsername: string | null;
  won: boolean;
  rank: number | null;
  gcPayout: number;
  forfeited: boolean;
  bankrupt: boolean;
  players: MatchHistoryPlayer[];
  payoutTxSignature?: string | null;
  payoutStatus?: string | null;
}

export type ApiOk<T> = { ok: true } & T;
export type ApiErr = { ok: false; error: string; code?: string };
export type Api<T> = ApiOk<T> | ApiErr;
