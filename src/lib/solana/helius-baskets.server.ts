import { integer } from "../economy/wager-values.ts";
import { PublicKey } from "@solana/web3.js";
import { isSolanaAddress, type SolanaNetwork } from "./network.ts";
import { isWagerSignature, verifyWagerMint, verifyWagerNetwork, type WagerRpc } from "./helius-wagers.server.ts";

type ChainTx = { slot: number; transaction: { signatures: string[]; message: { accountKeys: Array<{ pubkey: string }> } };
  meta: { err: unknown; preTokenBalances: Balance[]; postTokenBalances: Balance[] } | null };
type Balance = { accountIndex: number; mint: string; owner: string; uiTokenAmount: { amount: string; decimals: number } };

/** Canonical escrow-controlled fee custody, never supplied by the recipient. */
export function basketFeeCustody(program: string, mint: string): { account: string; owner: string } {
  const programKey = new PublicKey(program);
  return {
    account: PublicKey.findProgramAddressSync([Buffer.from("fee-vault"), new PublicKey(mint).toBuffer()], programKey)[0].toBase58(),
    owner: PublicKey.findProgramAddressSync([Buffer.from("config")], programKey)[0].toBase58(),
  };
}
export async function finalizedBasketTransaction(rpc: WagerRpc, signature: string, network: SolanaNetwork, program: string): Promise<ChainTx> {
  if (!isWagerSignature(signature) || !isSolanaAddress(program)) throw new Error("Invalid basket chain identity");
  await verifyWagerNetwork(rpc, network);
  const tx = await rpc<ChainTx | null>("getTransaction", [signature, { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0 }]);
  if (!tx?.meta || tx.meta.err !== null || tx.transaction.signatures[0] !== signature || !Number.isSafeInteger(tx.slot) || tx.slot < 1
    || !tx.transaction.message.accountKeys.some(key => key.pubkey === program)) throw new Error("Successful finalized escrow operation required");
  return tx;
}
export async function verifyBasketCustody(rpc: WagerRpc, request: {
  network: SolanaNetwork; signature: string; slot: number; program: string;
  vaults: Array<{ mint: string; decimals: number; account: string; owner: string; atoms: string }>;
}): Promise<void> {
  const tx = await finalizedBasketTransaction(rpc, request.signature, request.network, request.program);
  if (tx.slot !== request.slot) throw new Error("Settlement finality slot mismatch");
  const grouped = new Map<string, typeof request.vaults[number]>();
  for (const vault of request.vaults) {
    if (![vault.account, vault.owner, vault.mint].every(isSolanaAddress)) throw new Error("Invalid basket vault");
    const previous = grouped.get(vault.account);
    if (previous && (previous.mint !== vault.mint || previous.decimals !== vault.decimals || previous.owner !== vault.owner)) throw new Error("Conflicting vault metadata");
    grouped.set(vault.account, { ...vault, atoms: (BigInt(previous?.atoms ?? "0") + integer(vault.atoms)).toString() });
  }
  for (const vault of grouped.values()) {
    const tokenProgram = await verifyWagerMint(rpc, vault.mint, vault.decimals);
    const value = await rpc<{ context: { slot: number }; value: { owner: string; data: { parsed: { type: string; info: {
      mint: string; owner: string; state: string; tokenAmount: { amount: string; decimals: number };
    } } } } | null }>("getAccountInfo", [vault.account, { encoding: "jsonParsed", commitment: "finalized", minContextSlot: request.slot }]);
    const account = value.value, info = account?.data.parsed.info;
    if (!Number.isSafeInteger(value.context.slot) || value.context.slot < request.slot || !account || account.owner !== tokenProgram || account.data.parsed.type !== "account"
      || info?.mint !== vault.mint || info.owner !== vault.owner || info.state !== "initialized" || info.tokenAmount.decimals !== vault.decimals || integer(info.tokenAmount.amount) < integer(vault.atoms)) throw new Error("Insufficient finalized escrow backing or wrong vault asset");
  }
}

/** The reviewed program decoder must ALSO bind operation ID and allocation
 * items. Net token evidence alone does not authorize spending an entitlement. */
export async function verifyBasketWithdrawalMovement(rpc: WagerRpc, request: {
  network: SolanaNetwork; signature: string; slot: number; program: string; mint: string; decimals: number;
  amount: string; feeAtoms: string; destination: string; vaults: Array<{ account: string; owner: string; atoms: string }>;
  feeCustodyOverride?: { account: string; owner: string };
}): Promise<void> {
  const tx = await finalizedBasketTransaction(rpc, request.signature, request.network, request.program);
  if (tx.slot !== request.slot || !isSolanaAddress(request.destination)) throw new Error("Withdrawal finality/identity mismatch");
  await verifyWagerMint(rpc, request.mint, request.decimals);
  const feeCustody = request.feeCustodyOverride ?? basketFeeCustody(request.program, request.mint);
  if (request.destination === feeCustody.owner) throw new Error("Withdrawal destination cannot be fee custody");
  const grouped = new Map<string, { owner: string; atoms: bigint }>();
  for (const vault of request.vaults) {
    if (![vault.account, vault.owner].every(isSolanaAddress) || vault.owner === request.destination || vault.account === feeCustody.account) throw new Error("Invalid withdrawal custody");
    const previous = grouped.get(vault.account);
    if (previous && previous.owner !== vault.owner) throw new Error("Conflicting withdrawal source");
    grouped.set(vault.account, { owner: vault.owner, atoms: (previous?.atoms ?? 0n) + integer(vault.atoms) });
  }
  function source(rows: Balance[], account: string, owner: string): bigint {
    const index = tx.transaction.message.accountKeys.findIndex(k => k.pubkey === account);
    if (index < 0) throw new Error("Missing withdrawal source account");
    const values = rows.filter(b => b.accountIndex === index);
    if (values.length > 1) throw new Error("Ambiguous withdrawal evidence");
    const value = values[0];
    if (!value) return 0n;
    if (value.mint !== request.mint || value.owner !== owner || value.uiTokenAmount.decimals !== request.decimals) throw new Error("Withdrawal source asset mismatch");
    return integer(value.uiTokenAmount.amount);
  }
  function destination(rows: Balance[]): bigint {
    const seen = new Set<number>();
    return rows.filter(b => b.owner === request.destination && b.mint === request.mint).reduce((sum, b) => {
      if (seen.has(b.accountIndex) || b.uiTokenAmount.decimals !== request.decimals) throw new Error("Ambiguous withdrawal recipient evidence");
      seen.add(b.accountIndex); return sum + integer(b.uiTokenAmount.amount);
    }, 0n);
  }
  let debited = 0n;
  for (const [account, vault] of grouped) {
    const delta = source(tx.meta!.preTokenBalances, account, vault.owner) - source(tx.meta!.postTokenBalances, account, vault.owner);
    if (delta !== vault.atoms) throw new Error("Withdrawal escrow debit mismatch");
    debited += delta;
  }
  // Entry is free; the payout fee is taken only on the way out. The vault must
  // lose the full reserved amount, the destination must gain exactly the net,
  // and the exact canonical escrow fee vault must gain the recorded fee.
  const gross = integer(request.amount), fee = integer(request.feeAtoms), net = gross - fee;
  if (fee < 0n || net <= 0n) throw new Error("Invalid payout fee");
  if (debited !== gross || destination(tx.meta!.postTokenBalances) - destination(tx.meta!.preTokenBalances) !== net) throw new Error("Withdrawal must deliver the reserved amount net of the recorded payout fee");
  if (fee > 0n && source(tx.meta!.postTokenBalances, feeCustody.account, feeCustody.owner)
    - source(tx.meta!.preTokenBalances, feeCustody.account, feeCustody.owner) !== fee) throw new Error("Withdrawal fee must remain in canonical escrow fee custody");
}
