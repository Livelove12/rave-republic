/** Real, read-only Solana access. Never imports the practice ledger. */
export type SolanaNetwork = "devnet" | "mainnet-beta";

const GENESIS: Record<SolanaNetwork, string> = {
  devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  "mainnet-beta": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
};

export interface NetworkConfig {
  network: SolanaNetwork;
  rpcUrl: string;
  mint: string | null;
  symbol: string;
}

// Decode rather than accepting arbitrary 32–44 character base58 strings.
export function isSolanaAddress(value: string): boolean {
  if (value.length < 32 || value.length > 44) return false;
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n;
  for (const char of value) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) return false;
    n = n * 58n + BigInt(digit);
  }
  let bytes = 0;
  while (n > 0n) { bytes++; n >>= 8n; }
  const leadingZeros = value.match(/^1*/)?.[0].length ?? 0;
  return bytes + leadingZeros === 32;
}

export function networkConfig(env: Record<string, unknown>): NetworkConfig {
  const name = env.VITE_SOLANA_NETWORK ?? "devnet";
  if (name !== "devnet" && name !== "mainnet-beta") throw new Error("Unsupported Solana network");
  const rpcUrl = String(env.VITE_SOLANA_RPC_URL || `https://api.${name}.solana.com`);
  const url = new URL(rpcUrl);
  if (url.protocol !== "https:") throw new Error("Solana RPC must use HTTPS");
  const mint = String(env.VITE_SOLANA_TOKEN_MINT || "").trim() || null;
  if (mint && !isSolanaAddress(mint)) throw new Error("Invalid Solana token mint");
  return { network: name, rpcUrl, mint, symbol: String(env.VITE_SOLANA_TOKEN_SYMBOL || "TOKEN").slice(0, 12) };
}

export function formatUnits(amount: bigint, decimals: number): string {
  if (amount < 0n || !Number.isInteger(decimals) || decimals < 0 || decimals > 255) throw new Error("Invalid token amount");
  if (decimals === 0) return amount.toString();
  const digits = amount.toString().padStart(decimals + 1, "0");
  const fraction = digits.slice(-decimals).replace(/0+$/, "");
  return `${digits.slice(0, -decimals)}${fraction ? `.${fraction}` : ""}`;
}

export function explorerAddress(address: string, network: SolanaNetwork): string {
  if (!isSolanaAddress(address)) throw new Error("Invalid Solana address");
  return `https://explorer.solana.com/address/${address}${network === "devnet" ? "?cluster=devnet" : ""}`;
}

export function explorerTx(signature: string, network: SolanaNetwork): string {
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,96}$/.test(signature)) throw new Error("Invalid Solana transaction signature");
  return `https://explorer.solana.com/tx/${signature}${network === "devnet" ? "?cluster=devnet" : ""}`;
}

export interface ChainBalances {
  sol: string;
  token: string | null;
  slot: number;
}

export interface ChainTransactionSummary {
  signature: string;
  slot: number;
  blockTime: number | null;
  ok: boolean;
  memo: string | null;
}

async function solanaRpc<T>(config: NetworkConfig, method: string, params: unknown[], signal?: AbortSignal): Promise<T> {
  const response = await fetch(config.rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`Solana RPC unavailable (${response.status}). Try refreshing.`);
  const body = await response.json() as { error?: { message: string }; result?: T };
  if (body.error || body.result === undefined) throw new Error(body.error?.message || "Invalid Solana RPC response");
  return body.result;
}

async function verifyGenesis(config: NetworkConfig, signal?: AbortSignal): Promise<void> {
  // Don't trust a provider URL or label alone: prove which chain it serves.
  const genesis = await solanaRpc<string>(config, "getGenesisHash", [], signal);
  if (genesis !== GENESIS[config.network]) throw new Error("RPC network mismatch. Wallet balances were not loaded.");
}

export async function readChainBalances(config: NetworkConfig, owner: string, signal?: AbortSignal): Promise<ChainBalances> {
  if (!isSolanaAddress(owner)) throw new Error("Invalid wallet address");
  await verifyGenesis(config, signal);
  const balance = await solanaRpc<{ context: { slot: number }; value: number }>(
    config, "getBalance", [owner, { commitment: "confirmed" }], signal,
  );
  if (!Number.isSafeInteger(balance.value) || balance.value < 0) throw new Error("Invalid SOL balance");
  let token: string | null = null;
  if (config.mint) {
    type TokenAccount = { account: { data: { parsed: { info: { mint: string; owner: string; tokenAmount: { amount: string; decimals: number } } } } } };
    const accounts = await solanaRpc<{ value: TokenAccount[] }>(
      config, "getTokenAccountsByOwner", [owner, { mint: config.mint }, { encoding: "jsonParsed", commitment: "confirmed" }], signal,
    );
    let total = 0n;
    let decimals: number | null = null;
    for (const entry of accounts.value) {
      const info = entry.account.data.parsed.info;
      if (info.owner !== owner || info.mint !== config.mint || !/^\d+$/.test(info.tokenAmount.amount)) throw new Error("Invalid token account");
      if (decimals !== null && decimals !== info.tokenAmount.decimals) throw new Error("Token decimals mismatch");
      decimals = info.tokenAmount.decimals;
      total += BigInt(info.tokenAmount.amount);
    }
    token = formatUnits(total, decimals ?? 0);
  }
  return { sol: formatUnits(BigInt(balance.value), 9), token, slot: balance.context.slot };
}

export async function readRecentSignatures(
  config: NetworkConfig, owner: string, limit = 10, signal?: AbortSignal,
): Promise<ChainTransactionSummary[]> {
  if (!isSolanaAddress(owner)) throw new Error("Invalid wallet address");
  await verifyGenesis(config, signal);
  type RpcSignatureRow = { signature: string; slot: number; blockTime?: number | null; err: unknown; memo?: string | null };
  const bounded = Math.max(1, Math.min(20, Math.floor(limit)));
  const rows = await solanaRpc<RpcSignatureRow[]>(
    config, "getSignaturesForAddress", [owner, { limit: bounded, commitment: "confirmed" }], signal,
  );
  return rows.map((row) => ({
    signature: row.signature,
    slot: row.slot,
    blockTime: row.blockTime ?? null,
    ok: row.err === null,
    memo: typeof row.memo === "string" && row.memo.trim() ? row.memo.trim() : null,
  }));
}

/** Intentionally fail closed until an audited escrow + verifier is integrated. */
export function assertWageringEnabled(): never {
  throw new Error("Token wagers are not live. No escrow deposits or payouts are enabled. Practice play remains available.");
}
