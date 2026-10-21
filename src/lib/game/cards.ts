export type CardDeck = "chance" | "chest";

export type CardEffect =
  | { kind: "advance"; dest: number; collectGo: boolean }
  | { kind: "nearest_railroad" }
  | { kind: "nearest_utility" }
  | { kind: "money"; amount: number }
  | { kind: "jail_free" }
  | { kind: "back"; steps: number }
  | { kind: "jail" }
  | { kind: "repairs"; house: number; hotel: number }
  | { kind: "reading_rr" }
  | { kind: "chairman" }
  | { kind: "birthday"; amount: number }
  | { kind: "collect_each"; amount: number };

export interface CardDef {
  id: string;
  deck: CardDeck;
  title: string;
  body: string;
  effect: CardEffect;
}

export const CARDS: CardDef[] = [
  { id: "ch-boardwalk", deck: "chance", title: "Advance to Boardwalk", body: "Take a stroll down the premium strip. If you pass GO, collect $200.", effect: { kind: "advance", dest: 39, collectGo: true } },
  { id: "ch-go", deck: "chance", title: "Advance to GO", body: "Collect $200. The printers are humming.", effect: { kind: "advance", dest: 0, collectGo: true } },
  { id: "ch-illinois", deck: "chance", title: "Advance to Illinois Avenue", body: "If you pass GO, collect $200.", effect: { kind: "advance", dest: 24, collectGo: true } },
  { id: "ch-stcharles", deck: "chance", title: "Advance to St. Charles Place", body: "If you pass GO, collect $200.", effect: { kind: "advance", dest: 11, collectGo: true } },
  { id: "ch-rr-1", deck: "chance", title: "Advance to the nearest Railroad", body: "If unowned you may buy it. If owned, pay the owner twice the rental.", effect: { kind: "nearest_railroad" } },
  { id: "ch-rr-2", deck: "chance", title: "Advance to the nearest Railroad", body: "If unowned you may buy it. If owned, pay the owner twice the rental.", effect: { kind: "nearest_railroad" } },
  { id: "ch-util", deck: "chance", title: "Advance to the nearest Utility", body: "If unowned you may buy it. If owned, throw dice and pay 10× the amount thrown.", effect: { kind: "nearest_utility" } },
  { id: "ch-div", deck: "chance", title: "Bank pays you dividend of $50", body: "Yield is yield.", effect: { kind: "money", amount: 50 } },
  { id: "ch-goojf", deck: "chance", title: "Get Out of Jail Free", body: "Keep this card until you need it. Your lawyer cooked.", effect: { kind: "jail_free" } },
  { id: "ch-back3", deck: "chance", title: "Go back 3 spaces", body: "Rewind. Hope it isn't tax.", effect: { kind: "back", steps: 3 } },
  { id: "ch-jail", deck: "chance", title: "Go directly to Jail", body: "Do not pass GO. Do not collect $200. The SEC wants a word.", effect: { kind: "jail" } },
  { id: "ch-repairs", deck: "chance", title: "Make general repairs", body: "Pay $25 per house and $100 per hotel.", effect: { kind: "repairs", house: 25, hotel: 100 } },
  { id: "ch-speeding", deck: "chance", title: "Speeding fine $15", body: "You yellow-lighted a whole boulevard.", effect: { kind: "money", amount: -15 } },
  { id: "ch-reading", deck: "chance", title: "Take a trip to Reading Railroad", body: "If you pass GO, collect $200.", effect: { kind: "reading_rr" } },
  { id: "ch-chair", deck: "chance", title: "Elected Chairman of the Board", body: "Pay each player $50.", effect: { kind: "chairman" } },
  { id: "ch-loan", deck: "chance", title: "Your building loan matures", body: "Collect $150.", effect: { kind: "money", amount: 150 } },

  { id: "cc-go", deck: "chest", title: "Advance to GO", body: "Collect $200. Seed round closed.", effect: { kind: "advance", dest: 0, collectGo: true } },
  { id: "cc-seed", deck: "chest", title: "Seed round allocation", body: "Collect $200.", effect: { kind: "money", amount: 200 } },
  { id: "cc-cented", deck: "chest", title: "You bought a cented play", body: "Pay $50. Charts went red immediately.", effect: { kind: "money", amount: -50 } },
  { id: "cc-pump", deck: "chest", title: "Profit from a pumpfun coin", body: "Get $50. You sold the top for once.", effect: { kind: "money", amount: 50 } },
  { id: "cc-goojf", deck: "chest", title: "Get Out of Jail Free", body: "Keep this card until you need it. Bail, but make it fashion.", effect: { kind: "jail_free" } },
  { id: "cc-jail", deck: "chest", title: "Go to Jail", body: "Do not pass GO. Do not collect $200.", effect: { kind: "jail" } },
  { id: "cc-mcap", deck: "chest", title: "Dropped a 3k mcap token in TG", body: "Collect $50 from every player.", effect: { kind: "collect_each", amount: 50 } },
  { id: "cc-mega", deck: "chest", title: "MegaETH ICO unstake", body: "Receive $100.", effect: { kind: "money", amount: 100 } },
  { id: "cc-cashback", deck: "chest", title: "Pumpfun cashback", body: "Collect $20.", effect: { kind: "money", amount: 20 } },
  { id: "cc-bday", deck: "chest", title: "It is your birthday", body: "Collect $10 from every player.", effect: { kind: "birthday", amount: 10 } },
  { id: "cc-jup", deck: "chest", title: "JUP ASR", body: "Collect $100.", effect: { kind: "money", amount: 100 } },
  { id: "cc-rug1", deck: "chest", title: "Rugged on a telegram call", body: "Pay $50.", effect: { kind: "money", amount: -50 } },
  { id: "cc-rug2", deck: "chest", title: "Rugged by a KOL", body: "Pay $50. At least the banner was fire.", effect: { kind: "money", amount: -50 } },
  { id: "cc-consult", deck: "chest", title: "Receive $25 consultancy fee", body: "You told them to buy the dip. They did.", effect: { kind: "money", amount: 25 } },
  { id: "cc-street", deck: "chest", title: "Street repairs", body: "Pay $40 per house and $115 per hotel.", effect: { kind: "repairs", house: 40, hotel: 115 } },
  { id: "cc-beauty", deck: "chest", title: "Second prize in a beauty contest", body: "Collect $10.", effect: { kind: "money", amount: 10 } },
  { id: "cc-airdrop", deck: "chest", title: "Airdrop from staked gecko", body: "Collect $100.", effect: { kind: "money", amount: 100 } },
];

export const CARD_BY_ID: Record<string, CardDef> = Object.fromEntries(CARDS.map((c) => [c.id, c]));

export function deckIds(deck: CardDeck): string[] {
  return CARDS.filter((c) => c.deck === deck).map((c) => c.id);
}
