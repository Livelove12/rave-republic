import { isSolanaAddress, type SolanaNetwork } from "./network.ts";

export interface AssetMarketQuote {
  mint: string;
  usdPrice: number;
  priceChange24h: number | null;
}

export interface MarketQuotesResult {
  available: boolean;
  reason?: string;
  quotes: Record<string, AssetMarketQuote>;
}

const QUOTE_TTL_MS = 20_000;
const quoteCache = new Map<string, { expiresAt: number; result: MarketQuotesResult }>();

/**
 * Read-only USD market quotes for mainnet Solana assets only.
 * Devnet tokens have no real USD market value and never borrow mainnet prices.
 */
export async function readMainnetMarketQuotes(
  network: SolanaNetwork,
  mints: string[],
  options: { apiKey?: string; fetcher?: typeof fetch } = {},
): Promise<MarketQuotesResult> {
  if (network !== "mainnet-beta") {
    return { available: false, reason: "Devnet assets have no USD market value", quotes: {} };
  }
  const key = (options.apiKey ?? process.env.JUPITER_API_KEY)?.trim();
  if (!key) {
    return { available: false, reason: "Market pricing not configured", quotes: {} };
  }
  const unique = Array.from(new Set(mints.map((m) => m.trim()).filter((m) => isSolanaAddress(m)))).slice(0, 10);
  if (!unique.length) {
    return { available: false, reason: "No valid token mints", quotes: {} };
  }
  const cacheKey = unique.slice().sort().join(",");
  if (!options.fetcher && !options.apiKey) {
    const cached = quoteCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.result;
    }
  }
  try {
    const url = new URL("https://api.jup.ag/price/v3");
    url.searchParams.set("ids", unique.join(","));
    const response = await (options.fetcher ?? fetch)(url, {
      headers: { "x-api-key": key },
      signal: AbortSignal.timeout(8_000),
      redirect: "error",
      cache: "no-store",
    });
    if (!response.ok) {
      return { available: false, reason: `Market pricing unavailable (${response.status})`, quotes: {} };
    }
    const body = (await response.json()) as Record<string, { usdPrice?: unknown; priceChange24h?: unknown } | undefined>;
    const quotes: Record<string, AssetMarketQuote> = {};
    for (const mint of unique) {
      const row = body?.[mint];
      if (!row || typeof row.usdPrice !== "number" || !Number.isFinite(row.usdPrice) || row.usdPrice <= 0) continue;
      const change = typeof row.priceChange24h === "number" && Number.isFinite(row.priceChange24h)
        ? row.priceChange24h
        : null;
      quotes[mint] = { mint, usdPrice: row.usdPrice, priceChange24h: change };
    }
    const result: MarketQuotesResult = {
      available: Object.keys(quotes).length > 0,
      ...(Object.keys(quotes).length ? {} : { reason: "No verified USD quotes returned" }),
      quotes,
    };
    if (!options.fetcher && !options.apiKey && result.available) {
      quoteCache.set(cacheKey, { expiresAt: Date.now() + QUOTE_TTL_MS, result });
    }
    return result;
  } catch {
    return { available: false, reason: "Market pricing unavailable", quotes: {} };
  }
}
