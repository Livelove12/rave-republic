import {
  formatUnits,
  isSolanaAddress,
  type ChainTransactionSummary,
  type SolanaNetwork,
} from "./network.ts";
import { readMainnetMarketQuotes, type AssetMarketQuote } from "./market-quotes.server.ts";
import { WSOL_MINT } from "./market-quotes.ts";
import {
  MAINNET_USDC_MINT,
  MAINNET_USDT_MINT,
  SPL_TOKEN_PROGRAM_ID,
} from "./spl-transfer.ts";

const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

const GENESIS_HASH_BY_NETWORK: Record<SolanaNetwork, string> = {
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  "mainnet-beta": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
};

const VERIFIED_GENESIS_CACHE = new Set<string>();

export interface ExternalTokenHolding {
  mint: string;
  symbol: string;
  name: string;
  decimals: number;
  amountAtoms: string;
  quantity: string;
  usdValue: number | null;
}

export interface ExternalWalletSnapshot {
  balances: {
    sol: string;
    token: string | null;
    slot: number;
    tokens: ExternalTokenHolding[];
  };
  transactions: ChainTransactionSummary[];
  quotes: Record<string, AssetMarketQuote>;
  quotesAvailable: boolean;
}

const KNOWN_MAINNET_TOKENS: Record<string, { symbol: string; name: string; decimals: number }> = {
  [MAINNET_USDC_MINT]: { symbol: "USDC", name: "USD Coin", decimals: 6 },
  [MAINNET_USDT_MINT]: { symbol: "USDT", name: "Tether USD", decimals: 6 },
};

const KNOWN_DEVNET_TOKENS: Record<string, { symbol: string; name: string; decimals: number }> = {
  "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU": { symbol: "USDC", name: "USD Coin", decimals: 6 },
  E93QG5hCWT3aEzU1gxQRyWhWCr6Ld4kGu8xi3LiT1F9L: { symbol: "USDT", name: "Tether USD", decimals: 6 },
};

function shortMint(mint: string): string {
  return `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

/** Resolve the best server-side RPC URL (preferring secret Helius API key when set). */
export function resolveServerSolanaRpcUrl(network: SolanaNetwork, fallbackRpcUrl?: string): string {
  const heliusKey = process.env.HELIUS_API_KEY?.trim();
  if (heliusKey) {
    return `https://${network === "devnet" ? "devnet" : "mainnet"}.helius-rpc.com/?api-key=${encodeURIComponent(heliusKey)}`;
  }
  const url = fallbackRpcUrl?.trim() || `https://api.${network}.solana.com`;
  return url;
}

async function serverRpcCall<T>(rpcUrl: string, method: string, params: unknown[]): Promise<T> {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
    cache: "no-store",
  });
  if (!response.ok) throw new Error(`Solana RPC unavailable (${response.status})`);
  const body = (await response.json()) as { result?: T; error?: { message?: string } };
  if (body.error || body.result === undefined) {
    throw new Error(body.error?.message || "Invalid Solana RPC response");
  }
  return body.result;
}

async function ensureVerifiedGenesis(network: SolanaNetwork, rpcUrl: string): Promise<void> {
  const cacheKey = `${network}:${rpcUrl}`;
  if (VERIFIED_GENESIS_CACHE.has(cacheKey)) return;
  const genesis = await serverRpcCall<string>(rpcUrl, "getGenesisHash", []);
  if (genesis !== GENESIS_HASH_BY_NETWORK[network]) {
    throw new Error("RPC network mismatch. Wallet balances were not loaded.");
  }
  VERIFIED_GENESIS_CACHE.add(cacheKey);
}

/**
 * Read outside-the-game SOL + all SPL & Token-2022 balances (always including USDC & USDT
 * on mainnet plus any held tokens) and recent confirmed signatures server-side.
 */
export async function readExternalWalletSnapshotServer(input: {
  network: SolanaNetwork;
  address: string;
  fallbackRpcUrl?: string;
  extraMint?: string | null;
  extraSymbol?: string | null;
}): Promise<ExternalWalletSnapshot> {
  if (!isSolanaAddress(input.address)) throw new Error("Invalid wallet address");

  const rpcUrl = resolveServerSolanaRpcUrl(input.network, input.fallbackRpcUrl);

  // Load any DB-approved wager tokens as extra symbol metadata when Postgres is available.
  const metadata = new Map<string, { symbol: string; name: string; decimals: number }>(
    Object.entries(input.network === "mainnet-beta" ? KNOWN_MAINNET_TOKENS : KNOWN_DEVNET_TOKENS),
  );
  if (input.extraMint && isSolanaAddress(input.extraMint) && !metadata.has(input.extraMint)) {
    const sym = (input.extraSymbol ?? "TOKEN").trim() || "TOKEN";
    metadata.set(input.extraMint, { symbol: sym, name: sym, decimals: 6 });
  }
  const metadataPromise = (async () => {
    try {
      const { getSql } = await import("@/lib/db");
      const { supportedWagerTokens } = await import("@/lib/economy/wagers.server.ts");
      const approved = await supportedWagerTokens(await getSql(), input.network);
      for (const t of approved) {
        metadata.set(t.mint, {
          symbol: t.symbol,
          name: t.symbol === "USDC" ? "USD Coin" : t.symbol === "USDT" ? "Tether USD" : t.symbol,
          decimals: t.decimals,
        });
      }
    } catch {
      // Allow snapshot to succeed cleanly even when DATABASE_URL is absent.
    }
  })();

  type ParsedTokenAccount = {
    account: {
      data: {
        parsed: {
          info: {
            mint: string;
            owner: string;
            tokenAmount: { amount: string; decimals: number };
          };
        };
      };
    };
  };
  type RpcSignatureRow = { signature: string; slot: number; blockTime?: number | null; err: unknown; memo?: string | null };

  const baseQuoteMints =
    input.network === "mainnet-beta"
      ? [
          WSOL_MINT,
          MAINNET_USDC_MINT,
          MAINNET_USDT_MINT,
          ...(input.extraMint && isSolanaAddress(input.extraMint) ? [input.extraMint] : []),
        ]
      : [];

  const [, balanceRes, splAccountsRes, t22AccountsResult, sigRows, initialMarketRes] = await Promise.all([
    metadataPromise.then(() => ensureVerifiedGenesis(input.network, rpcUrl)),
    serverRpcCall<{ context: { slot: number }; value: number }>(rpcUrl, "getBalance", [
      input.address,
      { commitment: "confirmed" },
    ]),
    serverRpcCall<{ value: ParsedTokenAccount[] }>(rpcUrl, "getTokenAccountsByOwner", [
      input.address,
      { programId: SPL_TOKEN_PROGRAM_ID },
      { encoding: "jsonParsed", commitment: "confirmed" },
    ]),
    Promise.allSettled([
      serverRpcCall<{ value: ParsedTokenAccount[] }>(rpcUrl, "getTokenAccountsByOwner", [
        input.address,
        { programId: TOKEN_2022_PROGRAM_ID },
        { encoding: "jsonParsed", commitment: "confirmed" },
      ]),
    ]).then((r) => (r[0].status === "fulfilled" ? r[0].value.value : [])),
    serverRpcCall<RpcSignatureRow[]>(rpcUrl, "getSignaturesForAddress", [
      input.address,
      { limit: 12, commitment: "confirmed" },
    ]),
    input.network === "mainnet-beta"
      ? readMainnetMarketQuotes("mainnet-beta", baseQuoteMints)
      : Promise.resolve({ available: false, quotes: {} as Record<string, AssetMarketQuote> }),
  ]);

  if (!Number.isSafeInteger(balanceRes.value) || balanceRes.value < 0) {
    throw new Error("Invalid SOL balance");
  }

  const transactions: ChainTransactionSummary[] = sigRows.map((row) => ({
    signature: row.signature,
    slot: row.slot,
    blockTime: row.blockTime ?? null,
    ok: row.err === null,
    memo: typeof row.memo === "string" && row.memo.trim() ? row.memo.trim() : null,
  }));

  const byMint = new Map<string, { atoms: bigint; decimals: number }>();
  for (const row of [...splAccountsRes.value, ...t22AccountsResult]) {
    const info = row.account?.data?.parsed?.info;
    if (!info || info.owner !== input.address || !isSolanaAddress(info.mint)) continue;
    if (!/^\d+$/.test(info.tokenAmount?.amount ?? "")) continue;
    const prev = byMint.get(info.mint);
    const nextAtoms = BigInt(info.tokenAmount.amount);
    byMint.set(info.mint, {
      atoms: (prev?.atoms ?? 0n) + nextAtoms,
      decimals: info.tokenAmount.decimals,
    });
  }

  const extraHeld = input.extraMint ? byMint.get(input.extraMint) : undefined;
  const legacyToken = input.extraMint
    ? formatUnits(extraHeld?.atoms ?? 0n, extraHeld?.decimals ?? metadata.get(input.extraMint)?.decimals ?? 0)
    : null;

  // Always show canonical USDC & USDT rows on mainnet so the player sees ready stablecoin slots.
  const holdingsMap = new Map<string, ExternalTokenHolding>();
  if (input.network === "mainnet-beta") {
    for (const [mint, meta] of Object.entries(KNOWN_MAINNET_TOKENS)) {
      const held = byMint.get(mint);
      const atoms = held?.atoms ?? 0n;
      const decimals = held?.decimals ?? meta.decimals;
      holdingsMap.set(mint, {
        mint,
        symbol: meta.symbol,
        name: meta.name,
        decimals,
        amountAtoms: atoms.toString(),
        quantity: formatUnits(atoms, decimals),
        usdValue: null,
      });
    }
  }

  for (const [mint, held] of byMint.entries()) {
    if (held.atoms === 0n && !holdingsMap.has(mint) && mint !== input.extraMint) continue;
    const meta = metadata.get(mint);
    const symbol = meta?.symbol ?? shortMint(mint);
    const name = meta?.name ?? `${symbol} Token`;
    holdingsMap.set(mint, {
      mint,
      symbol,
      name,
      decimals: held.decimals,
      amountAtoms: held.atoms.toString(),
      quantity: formatUnits(held.atoms, held.decimals),
      usdValue: null,
    });
  }

  // Merge initial quotes and fetch only additional unquoted mainnet held mints if any.
  let quotes: Record<string, AssetMarketQuote> = { ...initialMarketRes.quotes };
  let quotesAvailable = initialMarketRes.available;
  if (input.network === "mainnet-beta") {
    const baseSet = new Set(baseQuoteMints);
    const unquotedMints = [...holdingsMap.keys()].filter((m) => !baseSet.has(m)).slice(0, 6);
    if (unquotedMints.length > 0) {
      const extraMarket = await readMainnetMarketQuotes("mainnet-beta", unquotedMints);
      quotes = { ...quotes, ...extraMarket.quotes };
      quotesAvailable = quotesAvailable || extraMarket.available;
    }
    for (const holding of holdingsMap.values()) {
      const quote = quotes[holding.mint];
      const qtyNum = Number(holding.quantity);
      if (quote && Number.isFinite(qtyNum)) {
        holding.usdValue = qtyNum * quote.usdPrice;
      }
    }
  }

  const tokens = [...holdingsMap.values()]
    .sort((a, b) => {
      const aKnown = a.symbol === "USDC" ? 2 : a.symbol === "USDT" ? 1 : 0;
      const bKnown = b.symbol === "USDC" ? 2 : b.symbol === "USDT" ? 1 : 0;
      const aHeld = BigInt(a.amountAtoms) > 0n ? 1 : 0;
      const bHeld = BigInt(b.amountAtoms) > 0n ? 1 : 0;
      if (aHeld !== bHeld) return bHeld - aHeld;
      if (aKnown !== bKnown) return bKnown - aKnown;
      return (b.usdValue ?? 0) - (a.usdValue ?? 0);
    })
    .slice(0, 25);

  return {
    balances: {
      sol: formatUnits(BigInt(balanceRes.value), 9),
      token: legacyToken,
      slot: balanceRes.context.slot,
      tokens,
    },
    transactions,
    quotes,
    quotesAvailable,
  };
}

/** Read latest finalized Solana blockhash via Helius/configured RPC. */
export async function readRecentBlockhashServer(network: SolanaNetwork) {
  const rpcUrl = resolveServerSolanaRpcUrl(network);
  const res = await serverRpcCall<{ value: { blockhash: string; lastValidBlockHeight: number } }>(
    rpcUrl,
    "getLatestBlockhash",
    [{ commitment: "finalized" }],
  );
  return res.value;
}

/** Check single signature status (safe for polling until finalized without serverless timeout). */
export async function readSignatureStatusServer(network: SolanaNetwork, signature: string) {
  const rpcUrl = resolveServerSolanaRpcUrl(network);
  const res = await serverRpcCall<{
    value: Array<{
      slot: number;
      err: unknown;
      confirmationStatus: "processed" | "confirmed" | "finalized" | null;
    } | null>;
  }>(rpcUrl, "getSignatureStatuses", [[signature], { searchTransactionHistory: true }]);
  const row = res.value?.[0] ?? null;
  if (!row) {
    return { status: "pending" as const, slot: null, err: null };
  }
  if (row.err !== null) {
    return {
      status: "failed" as const,
      slot: row.slot,
      err: typeof row.err === "string" ? row.err : "Transaction failed on-chain",
    };
  }
  if (row.confirmationStatus === "finalized") {
    return { status: "finalized" as const, slot: row.slot, err: null };
  }
  return { status: "confirmed" as const, slot: row.slot, err: null };
}

/**
 * Read exact live on-chain SPL Token + Token-2022 balance (in base integer atoms) held by `address`
 * for `mint`, after verifying network genesis hash via Helius / configured RPC.
 * Strictly call outside SQL transactions.
 */
export async function readLiveSplTokenBalanceServer(input: {
  network?: SolanaNetwork;
  address: string;
  mint: string;
  fallbackRpcUrl?: string;
}): Promise<bigint> {
  if (!isSolanaAddress(input.address) || !isSolanaAddress(input.mint)) {
    throw new Error("Invalid Solana wallet or mint address");
  }

  const network = input.network ?? "mainnet-beta";
  const rpcUrl = resolveServerSolanaRpcUrl(network, input.fallbackRpcUrl);

  type ParsedTokenAccount = {
    account?: {
      data?: {
        parsed?: {
          info?: {
            mint?: string;
            owner?: string;
            state?: string;
            tokenAmount?: { amount?: string };
          };
        };
      };
    };
  };

  await ensureVerifiedGenesis(network, rpcUrl);
  const [splAccountsRes, t22Accounts] = await Promise.all([
    serverRpcCall<{ value?: ParsedTokenAccount[] }>(rpcUrl, "getTokenAccountsByOwner", [
      input.address,
      { programId: SPL_TOKEN_PROGRAM_ID },
      { encoding: "jsonParsed", commitment: "confirmed" },
    ]),
    Promise.allSettled([
      serverRpcCall<{ value?: ParsedTokenAccount[] }>(rpcUrl, "getTokenAccountsByOwner", [
        input.address,
        { programId: TOKEN_2022_PROGRAM_ID },
        { encoding: "jsonParsed", commitment: "confirmed" },
      ]),
    ]).then((r) => (r[0].status === "fulfilled" ? (r[0].value.value ?? []) : [])),
  ]);

  let totalAtoms = 0n;
  for (const row of [...(splAccountsRes.value ?? []), ...t22Accounts]) {
    const info = row.account?.data?.parsed?.info;
    if (!info || info.owner !== input.address || info.mint !== input.mint) continue;
    if (info.state && info.state !== "initialized") continue;
    const raw = info.tokenAmount?.amount;
    if (typeof raw === "string" && /^\d{1,78}$/.test(raw)) {
      totalAtoms += BigInt(raw);
    }
  }
  return totalAtoms;
}
