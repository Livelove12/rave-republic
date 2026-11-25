export type HelpCategoryId = "getting-started" | "wallet" | "gameplay" | "account";

export interface HelpCategory {
  id: HelpCategoryId;
  label: string;
  tagline: string;
}

export interface HelpArticle {
  id: string;
  category: HelpCategoryId;
  title: string;
  summary: string;
  steps: string[];
  tip?: string;
  action?: {
    to: "/" | "/lobby" | "/create" | "/wallet" | "/economy" | "/profile" | "/rankings" | "/settings";
    label: string;
  };
  keywords: string[];
}

export const HELP_CATEGORIES: HelpCategory[] = [
  {
    id: "getting-started",
    label: "Getting Started",
    tagline: "Rooms, quick demo play, and how the game connects to the economy.",
  },
  {
    id: "wallet",
    label: "Wallet",
    tagline: "External Wallet vs Game Balance Wallet, live performance, and activity.",
  },
  {
    id: "gameplay",
    label: "Gameplay",
    tagline: "Board spaces, dice, property auctions, turn clocks, and table rules.",
  },
  {
    id: "account",
    label: "Account",
    tagline: "Player profiles, match standings, settings, and quick answers.",
  },
];

export const HELP_ARTICLES: HelpArticle[] = [
  // Getting Started
  {
    id: "understanding-platform",
    category: "getting-started",
    title: "Understanding the platform",
    summary:
      "Demo tables are always free and unlimited. Real earning activities unlock only through tokens won in finished Monopoly matches.",
    steps: [
      "Play free Demo tables anytime vs bots or friends with zero wallet setup.",
      "Playing a funded Monopoly match is the skill-and-risk gate into the economy so outside whales cannot bypass gameplay.",
      "Tokens earned from finished matches settle into your Game Balance Wallet.",
    ],
    tip: "Demo table chips (MM) reset after every match and stay separate from wallet assets.",
    action: { to: "/lobby", label: "Open Lobby" },
    keywords: ["overview", "demo", "economy", "whales", "how it works", "start"],
  },
  {
    id: "joining-room",
    category: "getting-started",
    title: "Joining a room",
    summary:
      "Browse open seats in the Lobby or enter a six-to-eight character invite code directly.",
    steps: [
      "Open Lobby to filter tables by Waiting, Filling fast, In game, or player capacity.",
      "Click Join room on an open seat, or paste an invite code into Join by room code.",
      "Review the house rules in the waiting room to mark yourself ready before the host starts.",
    ],
    action: { to: "/lobby", label: "Browse Rooms" },
    keywords: ["join", "invite", "code", "filter", "seats", "filling fast"],
  },
  {
    id: "creating-room",
    category: "getting-started",
    title: "Creating a room",
    summary:
      "Set up room identity, player count, piece, and ruleset in the guided Create Room studio.",
    steps: [
      "Open Create room from the Lobby or dashboard.",
      "Choose Account room (when signed in) or Public demo room, set 2–5 seats, and pick your piece.",
      "Review the summary card and click Confirm & create room to open the waiting room.",
    ],
    tip: "Unfilled waiting rooms cancel automatically after 5 minutes without host activity.",
    action: { to: "/create", label: "Create Room" },
    keywords: ["create", "host", "5 minute", "inactivity", "setup", "ruleset"],
  },
  {
    id: "navigating-game",
    category: "getting-started",
    title: "Navigating the game",
    summary:
      "Switch smoothly between Floor, Lobby, Economy, Wallet, and Help from the top navigation bar.",
    steps: [
      "Floor is your home dashboard with instant Solo vs Bots play and active room alerts.",
      "Lobby shows every open and live table; Create room opens table setup.",
      "Help opens a quick reference anytime without interrupting an active board or waiting room.",
    ],
    action: { to: "/", label: "Go to Floor" },
    keywords: ["navigation", "topbar", "floor", "shortcuts", "menu"],
  },

  // Wallet
  {
    id: "external-wallet",
    category: "wallet",
    title: "Understanding External Wallet",
    summary:
      "Your connected personal Solana wallet (Phantom, Solflare, etc.) stays strictly outside the game.",
    steps: [
      "Click Connect wallet inside External Wallet to read confirmed SOL, USDC, USDT, and SPL holdings.",
      "Optionally sign a one-time message with Verify wallet ownership to link your payout address.",
      "Balances shown here live on-chain in your personal wallet and are never mixed with Game Balance Wallet totals.",
    ],
    tip: "Rave Republic never moves funds automatically from your external wallet without your signature.",
    action: { to: "/wallet", label: "Open Wallet" },
    keywords: ["external", "phantom", "solflare", "connect wallet", "verify ownership", "sol"],
  },
  {
    id: "game-balance-wallet",
    category: "wallet",
    title: "Understanding Game Balance Wallet",
    summary:
      "Your in-game Solana wallet holds allowlisted USDC, USDT, and WL tokens earned through finished Monopoly matches.",
    steps: [
      "There is no direct deposit or points top-up into Game Balance Wallet.",
      "When a funded Monopoly room settles, eligible SPL payouts credit into your Game Balance Wallet.",
      "Only funds that have passed through a finished match unlock Economy actions and withdrawals.",
    ],
    action: { to: "/wallet", label: "View Game Wallet" },
    keywords: ["game balance wallet", "usdc", "usdt", "wl", "spl", "auto wallet", "privy"],
  },
  {
    id: "displayed-balances",
    category: "wallet",
    title: "Understanding displayed balances",
    summary:
      "Hero totals reflect real holdings per selected account, with portfolio performance shown strictly for in-game assets.",
    steps: [
      "In Game Balance Wallet, the USD total tracks live values of won SPL holdings (or entry-rate reference USD when marks are unavailable).",
      "Portfolio delta (+$ / %) compares current mainnet market value against match-entry rates for in-game assets only.",
      "External Wallet shows outside-the-game balances without mixing them into in-game portfolio performance.",
    ],
    action: { to: "/wallet", label: "Inspect Balances" },
    keywords: ["balance", "portfolio", "performance", "usd", "delta", "reserved"],
  },
  {
    id: "transaction-history",
    category: "wallet",
    title: "Understanding transaction history",
    summary:
      "Each wallet shows only its own verified history — finished matches & SPL payouts vs outside on-chain signatures.",
    steps: [
      "Game wallet activity lists finished Monopoly rooms and SPL payout settlements (Queued, Submitted, Confirmed).",
      "External Wallet activity lists confirmed Solana RPC signatures for your connected outside address.",
      "Click any Solana signature reference to inspect the transaction directly on Solana Explorer.",
    ],
    action: { to: "/wallet", label: "Check Activity" },
    keywords: ["activity", "transactions", "explorer", "payout", "confirmed", "signature"],
  },

  // Gameplay
  {
    id: "understanding-board",
    category: "gameplay",
    title: "Understanding the board",
    summary:
      "A 40-space tabletop loop of color-coded property groups, railroads, utilities, taxes, Chance, and Community Chest.",
    steps: [
      "Pass or land on GO to collect $200 MM salary.",
      "Own all properties in a color group to double base rent and unlock building houses and hotels.",
      "Inspect any deed directly on the board to see rent tiers, mortgage value, and building costs.",
    ],
    keywords: ["board", "go", "deeds", "railroads", "utilities", "spaces"],
  },
  {
    id: "dice-movement",
    category: "gameplay",
    title: "Dice and movement",
    summary:
      "Roll two six-sided dice each turn; doubles grant an immediate bonus roll up to three in a row.",
    steps: [
      "Click Roll dice on your turn to move clockwise around the board.",
      "Rolling doubles lets you roll again after resolving your landing space.",
      "Three consecutive doubles sends your piece straight to Jail without collecting GO salary.",
    ],
    keywords: ["dice", "roll", "doubles", "jail", "movement"],
  },
  {
    id: "properties",
    category: "gameplay",
    title: "Properties, auctions & building",
    summary:
      "Buy unowned deeds or send them to auction, build houses evenly across monopolies, and trade between turns.",
    steps: [
      "Land on an unowned property to buy it at listed price, or pass to start an immediate $5-step auction.",
      "With Even Build active, houses must be added and sold evenly across all deeds in a color group.",
      "Propose trades during your turn to swap properties, cash (MM), or Get Out of Jail Free cards.",
    ],
    keywords: ["property", "buy", "auction", "trade", "house", "hotel", "mortgage"],
  },
  {
    id: "player-turns",
    category: "gameplay",
    title: "Player turns & shot clock",
    summary:
      "Every active turn decision uses a 90-second shot clock so multiplayer tables stay crisp.",
    steps: [
      "Watch the active turn timer bar while deciding on buys, auctions, debts, or end-turn.",
      "If a player misses decisions at expiry, automatic turn handling resolves that step cleanly.",
      "Returning players regain manual control immediately on their next decision.",
    ],
    keywords: ["turn", "timer", "clock", "90", "auto", "inactivity"],
  },
  {
    id: "game-rules",
    category: "gameplay",
    title: "Game rules & winning",
    summary:
      "Last solvent player wins standard tables; timed or bankruptcy-limit tables end cleanly by highest net worth.",
    steps: [
      "Classic floor uses standard $1,500 MM starting cash, 10% mortgage lift interest, and open auctions.",
      "Afters jackpot collects Income & Luxury taxes in the Free Parking pot for the next player who lands there.",
      "Players who cannot cover debt liquidate buildings and deeds, or forfeit cleanly to creditors.",
    ],
    keywords: ["rules", "jackpot", "classic", "bankruptcy", "win", "net worth"],
  },

  // Account
  {
    id: "profile",
    category: "account",
    title: "Profile & @username",
    summary:
      "Set your unique @username and default board piece on your Profile or Settings page.",
    steps: [
      "Open Profile to update your display name and preferred board piece.",
      "Open Settings -> Account to claim or update your permanent @username.",
      "Your match history and rankings stay linked permanently to your account ID across renames.",
    ],
    action: { to: "/profile", label: "Open Profile" },
    keywords: ["profile", "username", "token", "piece", "name"],
  },
  {
    id: "rankings",
    category: "account",
    title: "Rankings & reputation",
    summary:
      "Games played, wins, win rate, and reputation track cleanly across completed Account matches.",
    steps: [
      "Completed Account matches update Games, Wins, and Rep automatically.",
      "Open Rankings to compare Reputation, Most wins, and Win rate standings.",
      "Public Demo matches are unlimited practice and do not alter account rankings.",
    ],
    action: { to: "/rankings", label: "Open Rankings" },
    keywords: ["rankings", "wins", "rep", "reputation", "stats", "standing"],
  },
  {
    id: "settings",
    category: "account",
    title: "Sign-in & recovery settings",
    summary:
      "Manage Google OAuth, email recovery, audio cues, sessions, and connected wallets inside Settings.",
    steps: [
      "Open Settings -> Security to link sign-in methods, toggle wallet login, or revoke sessions.",
      "Your automatic Game Balance Wallet recovers alongside your verified player account.",
      "Keep at least one active sign-in method linked at all times.",
    ],
    action: { to: "/settings", label: "Open Settings" },
    keywords: ["settings", "login", "google", "email", "recovery", "security"],
  },
  {
    id: "common-questions",
    category: "account",
    title: "Common questions",
    summary:
      "Quick answers about free Demo rooms, waiting room expirations, and Mainnet assets.",
    steps: [
      "Are Demo rooms limited? No — demo games are completely free and unlimited.",
      "Why did an empty room close? Unfilled waiting rooms cancel after 5 minutes without host activity.",
      "How do tokens enter my Game Balance Wallet? Only through finished funded Monopoly matches.",
    ],
    action: { to: "/lobby", label: "Explore Lobby" },
    keywords: ["faq", "questions", "cancelled", "free", "demo", "tokens"],
  },
];

/** Filter Help Centre articles by search query and category tab. */
export function filterHelpArticles(
  query: string,
  category: HelpCategoryId | "all",
): HelpArticle[] {
  const cleanQuery = query.trim().toLowerCase();
  return HELP_ARTICLES.filter((article) => {
    if (category !== "all" && article.category !== category) return false;
    if (!cleanQuery) return true;
    const haystack = [
      article.title,
      article.summary,
      article.tip ?? "",
      ...article.steps,
      ...article.keywords,
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(cleanQuery);
  });
}

/** Find a specific article by its topic ID for deep-linking from contextual help. */
export function findHelpArticle(topic?: string): HelpArticle | undefined {
  if (!topic) return undefined;
  return HELP_ARTICLES.find((a) => a.id === topic);
}
