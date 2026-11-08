import { STARTING_CASH, type GameState } from "../game/types.ts";
import { integer, parseUsd, positive, USD_SCALE } from "./wager-values.ts";

/** One room rate, never a separate gameplay balance/rate for each mint. USD
 * numerators are millionths, with the denominator retained even below a cent. */
export interface GameUsdReference {
  numeratorMicros: string;
  denominator: string;
  display: string;
}
export type GameBalances = Record<string, string>;
export interface GameMoneyPosting { account: string; units: string; usd: GameUsdReference }
export const playerAccount = (id: string) => `player:${id}`;

export function gameUsdReference(units: string, entryUsdMicros: string): GameUsdReference {
  if (!/^-?(0|[1-9]\d{0,77})$/.test(units) || units === "-0") throw new Error("Invalid Monopoly amount");
  const numerator = BigInt(units) * positive(entryUsdMicros);
  const denominator = BigInt(STARTING_CASH);
  const absolute = numerator < 0n ? -numerator : numerator;
  // Display rounding only. All attribution retains the exact numerator below.
  const centsDenominator = denominator * (USD_SCALE / 100n);
  const cents = (absolute + centsDenominator / 2n) / centsDenominator;
  const approximate = absolute % centsDenominator !== 0n ? "≈" : "";
  return {
    numeratorMicros: numerator.toString(), denominator: denominator.toString(),
    display: `${approximate}${numerator < 0n ? "−" : ""}$${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`,
  };
}

/** Used for accounting/tests, not an extra player payment or conversion route. */
export function monopolyUnitsForUsd(usd: string, entryUsdMicros: string): string {
  const numerator = BigInt(parseUsd(usd)) * BigInt(STARTING_CASH);
  const rate = positive(entryUsdMicros);
  if (numerator % rate) throw new Error("USD value is not a whole Monopoly unit at this game's rate");
  return (numerator / rate).toString();
}

/** Cash only: deeds/net worth are NOT silently turned into cash or entitlement. */
export function gameplayBalances(state: GameState): GameBalances {
  const balances: GameBalances = { "free-parking": cash(state.pot) };
  for (const player of state.players) {
    const key = playerAccount(player.id);
    if (!player.id || key in balances) throw new Error("Invalid game account identity");
    balances[key] = cash(player.cash);
  }
  return balances;
}
function cash(value: number): string {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid Monopoly balance");
  return String(value);
}
export function sameBalances(a: GameBalances, b: GameBalances): boolean {
  const keys = Object.keys(a).sort();
  return keys.length === Object.keys(b).length && keys.every(key => a[key] === b[key]);
}
export function openingGameBalances(state: GameState): GameBalances {
  const balances = gameplayBalances(state);
  if (state.players.some(player => player.isBot || player.cash !== STARTING_CASH)) throw new Error("Funded games require equal standard human starting balances");
  balances["entry-funding"] = (-BigInt(STARTING_CASH) * BigInt(state.players.length)).toString();
  balances.bank = (-integer(balances["free-parking"]!)).toString();
  return balances;
}
export function nextGameBalances(previous: GameBalances, before: GameState, after: GameState): GameBalances {
  const source = gameplayBalances(before), target = gameplayBalances(after);
  if (!sameBalances(source, Object.fromEntries(Object.keys(source).map(key => [key, previous[key]!])))) throw new Error("Game ledger is out of sync");
  if (Object.keys(source).sort().join("\n") !== Object.keys(target).sort().join("\n")) throw new Error("Funded game identities cannot change");
  let bankChange = 0n;
  for (const key of Object.keys(target)) bankChange -= BigInt(target[key]!) - BigInt(source[key]!);
  return { ...target, "entry-funding": previous["entry-funding"]!, bank: (BigInt(previous.bank!) + bankChange).toString() };
}
/** A balanced, per-action NET journal. The linked action retains gross trade
 * legs; GO and rent in one roll remain one atomic multi-account transaction. */
export function gameMoneyPostings(before: GameBalances, after: GameBalances, entryUsdMicros: string): GameMoneyPosting[] {
  const postings = Object.keys(after).sort().flatMap(account => {
    const units = (BigInt(after[account]!) - BigInt(before[account] ?? "0")).toString();
    return units === "0" ? [] : [{ account, units, usd: gameUsdReference(units, entryUsdMicros) }];
  });
  if (postings.reduce((sum, posting) => sum + BigInt(posting.units), 0n) !== 0n) throw new Error("Unbalanced Monopoly journal");
  return postings;
}
