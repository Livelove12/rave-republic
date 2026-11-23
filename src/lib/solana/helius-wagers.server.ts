import { isSolanaAddress, type SolanaNetwork } from "./network.ts";
import { integer } from "../economy/wager-values.ts";

export const SPL_TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
export const SUPPORTED_TOKEN_PROGRAMS = [SPL_TOKEN_PROGRAM, TOKEN_2022_PROGRAM] as const;
export type TokenProgramId = (typeof SUPPORTED_TOKEN_PROGRAMS)[number];
/** Token-2022 is accepted only for extension-free mints; see docs/ACCEPTED-TOKENS.md. */
export function isSupportedTokenProgram(value: unknown): value is TokenProgramId {
  return typeof value === "string" && (SUPPORTED_TOKEN_PROGRAMS as readonly string[]).includes(value);
}
const GENESIS = { "mainnet-beta": "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", devnet: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" };
export type WagerRpc = <T>(method: string, params: unknown[]) => Promise<T>;
export function heliusWagerRpc(network: SolanaNetwork, options: { apiKey?: string; fetcher?: typeof fetch } = {}): WagerRpc {
  if (!(network in GENESIS)) throw new Error("Unsupported network");
  const key = options.apiKey ?? process.env.HELIUS_API_KEY;
  if (!key?.trim()) throw new Error("Helius verification is not configured");
  const url = new URL(`https://${network === "devnet" ? "devnet" : "mainnet"}.helius-rpc.com/`);
  url.searchParams.set("api-key", key);
  return async <T>(method: string, params: unknown[]): Promise<T> => {
    const response = await (options.fetcher ?? fetch)(url, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(15_000), redirect: "error", cache: "no-store" });
    if (!response.ok) throw new Error(`Helius verification unavailable (${response.status})`);
    const body = await response.json() as { result?: T; error?: unknown };
    if (body.error || body.result === undefined) throw new Error("Helius RPC verification failed");
    return body.result;
  };
}
export async function verifyWagerNetwork(rpc: WagerRpc, network: SolanaNetwork): Promise<void> {
  if (await rpc<string>("getGenesisHash", []) !== GENESIS[network]) throw new Error("Wager network mismatch");
}
export async function verifyWagerMint(rpc: WagerRpc, mint: string, decimals: number, tokenProgram?: string): Promise<TokenProgramId> {
  if (!isSolanaAddress(mint)) throw new Error("Invalid approved mint");
  if (tokenProgram !== undefined && !isSupportedTokenProgram(tokenProgram)) throw new Error("Unsupported token program");
  const result = await rpc<{ value: { owner: string; data: { parsed: { type: string; info: { decimals: number; isInitialized: boolean } } } } | null }>(
    "getAccountInfo", [mint, { encoding: "jsonParsed", commitment: "finalized" }]);
  if (!result.value || !isSupportedTokenProgram(result.value.owner) || result.value.data.parsed.type !== "mint"
    || !result.value.data.parsed.info.isInitialized || result.value.data.parsed.info.decimals !== decimals
    || (tokenProgram !== undefined && result.value.owner !== tokenProgram)) throw new Error("Approved mint/program/decimals mismatch");
  return result.value.owner;
}
export function isWagerSignature(signature: string): boolean {
  if (typeof signature !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) return false;
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let n = 0n, length = signature.match(/^1*/)?.[0].length ?? 0;
  for (const c of signature) n = n * 58n + BigInt(alphabet.indexOf(c));
  while (n) { length++; n >>= 8n; }
  return length === 64;
}

export interface SplDepositExpectation {
  network: SolanaNetwork; mint: string; decimals: number; atoms: string; wallet: string;
  sourceTokenAccount: string; vaultTokenAccount: string; vaultOwner: string;
  signature: string; issuedAt: number; expiresAt: number;
  /** When supplied, the mint must be owned by exactly this token program. */
  tokenProgram?: string;
}
/** Additional chain evidence for the reviewed escrow decoder, NOT a replacement
 * for it. A plain SPL transfer, memo or balance change is not an escrow receipt. */
export async function verifyFinalizedSplMovement(rpc: WagerRpc, expected: SplDepositExpectation): Promise<{ slot: number; blockTime: number }> {
  if (!isWagerSignature(expected.signature) || ![expected.wallet, expected.sourceTokenAccount, expected.vaultTokenAccount, expected.vaultOwner].every(isSolanaAddress)) throw new Error("Invalid deposit identity");
  if (expected.sourceTokenAccount === expected.vaultTokenAccount || expected.wallet === expected.vaultOwner) throw new Error("Invalid escrow custody");
  await verifyWagerNetwork(rpc, expected.network);
  await verifyWagerMint(rpc, expected.mint, expected.decimals, expected.tokenProgram);
  type Balance = { accountIndex: number; mint: string; owner: string; uiTokenAmount: { amount: string; decimals: number } };
  const tx = await rpc<{
    slot: number; blockTime: number | null;
    transaction: { signatures: string[]; message: { accountKeys: Array<{ pubkey: string; signer: boolean }> } };
    meta: { err: unknown; preTokenBalances: Balance[]; postTokenBalances: Balance[] } | null;
  } | null>("getTransaction", [expected.signature, { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0 }]);
  if (!tx?.meta || tx.meta.err !== null || tx.transaction.signatures[0] !== expected.signature || !Number.isSafeInteger(tx.slot) || tx.slot < 1 || !Number.isSafeInteger(tx.blockTime)) throw new Error("Successful finalized deposit transaction required");
  const blockTime = tx.blockTime! * 1000;
  if (blockTime < Math.floor(expected.issuedAt / 1000) * 1000 || blockTime > expected.expiresAt) throw new Error("Deposit is outside its locked price window");
  const accounts = tx.transaction.message.accountKeys;
  if (!accounts.some(k => k.pubkey === expected.wallet && k.signer)) throw new Error("Verified wallet did not sign the deposit");
  function balance(rows: Balance[], account: string, owner: string): bigint {
    const index = accounts.findIndex(k => k.pubkey === account);
    if (index < 0) throw new Error("Missing deposit token account");
    const values = rows.filter(b => b.accountIndex === index);
    if (values.length > 1) throw new Error("Ambiguous token balance evidence");
    const row = values[0];
    if (!row) return 0n;
    if (row.mint !== expected.mint || row.owner !== owner || row.uiTokenAmount.decimals !== expected.decimals) throw new Error("Token custody/mint mismatch");
    return integer(row.uiTokenAmount.amount);
  }
  const atoms = integer(expected.atoms);
  if (!atoms || balance(tx.meta.preTokenBalances, expected.sourceTokenAccount, expected.wallet) - balance(tx.meta.postTokenBalances, expected.sourceTokenAccount, expected.wallet) !== atoms
    || balance(tx.meta.postTokenBalances, expected.vaultTokenAccount, expected.vaultOwner) - balance(tx.meta.preTokenBalances, expected.vaultTokenAccount, expected.vaultOwner) !== atoms) throw new Error("Net on-chain deposit does not equal the quoted amount");
  return { slot: tx.slot, blockTime };
}
