import { fraction, positive, type Fraction } from "../economy/wager-values.ts";
import { verifyWagerMint, verifyWagerNetwork, type WagerRpc } from "./helius-wagers.server.ts";
import type { SolanaNetwork } from "./network.ts";

export interface WagerPrice {
  source: "jupiter-v3"; mint: string; price: Fraction; sourceSlot: number; publishedAt: number;
}
export const MAX_WAGER_PRICE_AGE_MS = 30_000;
export function validateWagerPrice(value: WagerPrice, mint: string, now: number): void {
  if (value.source !== "jupiter-v3" || value.mint !== mint) throw new Error("Price mint/source mismatch");
  positive(value.price.numerator); positive(value.price.denominator);
  if (!Number.isSafeInteger(value.sourceSlot) || value.sourceSlot < 1 || !Number.isSafeInteger(value.publishedAt)
    || value.publishedAt > now || now - value.publishedAt > MAX_WAGER_PRICE_AGE_MS) throw new Error("Stale or future market price");
}

function decimalPrice(value: string): Fraction {
  if (!/^[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?\d{1,2})?$/.test(value) || value.length > 100) throw new Error("Invalid exact market price");
  const [mantissa, exponent = "0"] = value.toLowerCase().split("e");
  const [whole, part = ""] = mantissa!.split(".");
  const shift = Number(exponent) - part.length;
  if (Math.abs(shift) > 36) throw new Error("Unsupported price precision");
  const n = positive(`${whole}${part}`.replace(/^0+(?=\d)/, ""));
  return fraction(shift >= 0 ? n * 10n ** BigInt(shift) : n, shift < 0 ? 10n ** BigInt(-shift) : 1n);
}

/** Jupiter is the market source; Helius validates chain, mint decimals and the
 * price's block time. They are not represented as two independent price feeds.
 * Devnet tokens have no real USD market value and cannot borrow mainnet prices. */
export async function readWagerPrice(token: { network: SolanaNetwork; mint: string; decimals: number }, rpc: WagerRpc,
  now: number | (() => number) = Date.now, options: { apiKey?: string; fetcher?: typeof fetch } = {}): Promise<WagerPrice> {
  if (token.network !== "mainnet-beta") throw new Error("Live USD wagering prices require mainnet assets");
  await verifyWagerNetwork(rpc, token.network);
  await verifyWagerMint(rpc, token.mint, token.decimals);
  const key = options.apiKey ?? process.env.JUPITER_API_KEY;
  if (!key?.trim()) throw new Error("Production Jupiter pricing is not configured");
  const url = new URL("https://api.jup.ag/price/v3");
  url.searchParams.set("ids", token.mint);
  const response = await (options.fetcher ?? fetch)(url, { headers: { "x-api-key": key }, signal: AbortSignal.timeout(10_000), redirect: "error", cache: "no-store" });
  if (!response.ok) throw new Error(`Live USD pricing unavailable (${response.status})`);
  // Node 24's JSON reviver context retains the provider's decimal lexeme rather
  // than rounding usdPrice through a JS double. Refuse unsupported runtimes.
  const parse = JSON.parse as (text: string, reviver: (key: string, value: unknown, context?: { source?: string }) => unknown) => unknown;
  const body = parse(await response.text(), (name, value, context) => {
    if (name !== "usdPrice") return value;
    if (typeof value !== "number" || !context?.source) throw new Error("Exact price decoding is unavailable");
    return context.source;
  }) as Record<string, { usdPrice: string; decimals: number; blockId: number }>;
  const row = body[token.mint];
  if (!row || row.decimals !== token.decimals || !Number.isSafeInteger(row.blockId) || row.blockId < 1) throw new Error("Approved token has no reliable market price");
  const [published, current] = await Promise.all([rpc<number | null>("getBlockTime", [row.blockId]), rpc<number>("getSlot", [{ commitment: "confirmed" }])]);
  if (!Number.isSafeInteger(published) || !Number.isSafeInteger(current) || row.blockId > current || current - row.blockId > 100) throw new Error("Market price source slot is stale or unverified");
  const result: WagerPrice = { source: "jupiter-v3", mint: token.mint, price: decimalPrice(row.usdPrice), sourceSlot: row.blockId, publishedAt: published! * 1000 };
  // RPC and pricing may span several blocks. Compare against completion time,
  // not the instant before those requests; numeric clocks support fixed tests.
  validateWagerPrice(result, token.mint, typeof now === "function" ? now() : now);
  return result;
}
