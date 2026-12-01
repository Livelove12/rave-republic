import { Keypair } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import { isSolanaAddress, networkConfig, type SolanaNetwork } from "../solana/network.ts";
import {
  MAINNET_USDC_MINT,
  SPL_TOKEN_PROGRAM_ID,
  buildSplEntryTransaction,
  deriveAssociatedTokenAddress,
  parseSolanaSecretKey,
} from "../solana/spl-transfer.ts";
import {
  isWagerSignature,
  verifyFinalizedSplMovement,
  type WagerRpc,
} from "../solana/helius-wagers.server.ts";
import {
  buildSplSplitTransaction,
  createEmbeddedWalletAdapter,
  readGasRelayerConfig,
  resolvePlayerEmbeddedWallet,
  signEmbeddedSplitTransaction,
  type EmbeddedWalletSignerAdapter,
} from "../solana/embedded-signer.server.ts";
import {
  buyFreeParkingTickets,
  calculateTicketBatchCostAtoms,
  claimFreeParkingDividends,
  computeClaimableDividendsAtoms,
  ensureActiveFreeParkingRound,
  readFreeParkingOverview,
  settleExpiredFreeParkingRound,
  type FreeParkingOverview,
} from "./free-parking.server.ts";
import { getUsableClearedAllowance } from "./provenance-allowance.server.ts";

export const DEVNET_USDC_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

type Db = Pick<Sql, "query">;
export type SqlTxRunner = <T>(work: (sql: Db) => Promise<T>) => Promise<T>;

export interface FreeParkingTransferStatus {
  enabled: boolean;
  reason: string | null;
  network: SolanaNetwork;
  mint: string;
  decimals: number | null;
  vaultConfigured: boolean;
  embeddedSignerConfigured: boolean;
}

export interface FreeParkingSettlementRuntime {
  network: SolanaNetwork;
  mint: string;
  decimals: number;
  tokenProgram?: string;
  vaultOwner: string;
  vaultKeypair: Keypair;
  relayerKeypair: Keypair;
  rpc: WagerRpc;
  embeddedAdapter: EmbeddedWalletSignerAdapter;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveFreeParkingNetwork(env: Record<string, string | undefined> = process.env): SolanaNetwork {
  try {
    return networkConfig(env).network;
  } catch {
    return env.SOLANA_MAINNET_VAULT_ENABLED === "true" ? "mainnet-beta" : "devnet";
  }
}

export function resolveFreeParkingMint(env: Record<string, string | undefined> = process.env): string {
  const configured = env.SOLANA_ECONOMY_MINT?.trim();
  if (configured && isSolanaAddress(configured)) return configured;
  return resolveFreeParkingNetwork(env) === "devnet" ? DEVNET_USDC_MINT : MAINNET_USDC_MINT;
}

export function resolveFreeParkingDecimals(
  mint: string,
  env: Record<string, string | undefined> = process.env,
): number | null {
  if (mint === MAINNET_USDC_MINT || mint === DEVNET_USDC_MINT) return 6;
  const raw = env.SOLANA_FREE_PARKING_TOKEN_DECIMALS?.trim();
  if (!raw) return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 18) return null;
  return parsed;
}

function parseVaultKeypair(env: Record<string, string | undefined>): {
  keypair: Keypair | null;
  error: string | null;
} {
  const secretRaw =
    env.SOLANA_FREE_PARKING_VAULT_SECRET_KEY?.trim() ||
    env.SOLANA_MAINNET_VAULT_SECRET_KEY?.trim() ||
    "";
  if (!secretRaw) {
    return {
      keypair: null,
      error: "Free Parking vault signer is not configured (set SOLANA_FREE_PARKING_VAULT_SECRET_KEY).",
    };
  }
  try {
    const keypair = Keypair.fromSecretKey(parseSolanaSecretKey(secretRaw));
    const expectedAddr = env.SOLANA_FREE_PARKING_VAULT_ADDRESS?.trim();
    if (expectedAddr && (!isSolanaAddress(expectedAddr) || expectedAddr !== keypair.publicKey.toBase58())) {
      return {
        keypair: null,
        error: "SOLANA_FREE_PARKING_VAULT_ADDRESS does not match the configured vault signer keypair.",
      };
    }
    return { keypair, error: null };
  } catch {
    return {
      keypair: null,
      error: "Configured Free Parking vault secret key is malformed.",
    };
  }
}

export function getFreeParkingTransferStatus(
  env: Record<string, string | undefined> = process.env,
): FreeParkingTransferStatus {
  const network = resolveFreeParkingNetwork(env);
  const mint = resolveFreeParkingMint(env);
  const decimals = resolveFreeParkingDecimals(mint, env);
  if (decimals === null) {
    return {
      enabled: false,
      reason: "Configure integer SOLANA_FREE_PARKING_TOKEN_DECIMALS (0-18) for the selected economy mint.",
      network,
      mint,
      decimals: null,
      vaultConfigured: false,
      embeddedSignerConfigured: false,
    };
  }

  const vault = parseVaultKeypair(env);
  let embeddedSignerConfigured = false;
  let embeddedError: string | null = null;
  try {
    const adapter = createEmbeddedWalletAdapter({ env });
    if (adapter) {
      embeddedSignerConfigured = true;
    } else {
      embeddedError = "Embedded wallet signer provider is not configured.";
    }
  } catch (err) {
    embeddedError = err instanceof Error ? err.message : "Embedded wallet signer provider is not configured.";
  }

  if (!vault.keypair) {
    return {
      enabled: false,
      reason: vault.error,
      network,
      mint,
      decimals,
      vaultConfigured: false,
      embeddedSignerConfigured,
    };
  }

  if (!embeddedSignerConfigured) {
    return {
      enabled: false,
      reason: embeddedError,
      network,
      mint,
      decimals,
      vaultConfigured: true,
      embeddedSignerConfigured: false,
    };
  }

  return {
    enabled: true,
    reason: null,
    network,
    mint,
    decimals,
    vaultConfigured: true,
    embeddedSignerConfigured: true,
  };
}

export function resolveFreeParkingRuntimeFromEnv(
  rpc: WagerRpc,
  env: Record<string, string | undefined> = process.env,
): FreeParkingSettlementRuntime {
  const status = getFreeParkingTransferStatus(env);
  if (!status.enabled || status.decimals === null) {
    throw new Error(
      status.reason ?? "Free Parking verified SPL token transfers are not configured in this environment.",
    );
  }
  const vault = parseVaultKeypair(env);
  if (!vault.keypair) {
    throw new Error(vault.error ?? "Free Parking vault signer is not configured.");
  }
  const embeddedAdapter = createEmbeddedWalletAdapter({ env });
  if (!embeddedAdapter) {
    throw new Error("Embedded wallet signer provider is not configured.");
  }
  const gasRelayer = readGasRelayerConfig(env);
  const relayerKeypair = gasRelayer?.keypair ?? vault.keypair;

  return {
    network: status.network,
    mint: status.mint,
    decimals: status.decimals,
    tokenProgram: SPL_TOKEN_PROGRAM_ID,
    vaultOwner: vault.keypair.publicKey.toBase58(),
    vaultKeypair: vault.keypair,
    relayerKeypair,
    rpc,
    embeddedAdapter,
  };
}

async function waitForFinalizedSplMovement(
  runtime: FreeParkingSettlementRuntime,
  params: {
    sourceOwner: string;
    destinationOwner: string;
    amountAtoms: bigint;
    signature: string;
    issuedAt: number;
  },
): Promise<{ slot: number; blockTime: number }> {
  const tokenProgram = runtime.tokenProgram ?? SPL_TOKEN_PROGRAM_ID;
  const sourceTokenAccount = deriveAssociatedTokenAddress(params.sourceOwner, runtime.mint, tokenProgram);
  const vaultTokenAccount = deriveAssociatedTokenAddress(params.destinationOwner, runtime.mint, tokenProgram);
  const maxAttempts = Math.max(1, runtime.maxPollAttempts ?? 12);
  const pollIntervalMs = runtime.pollIntervalMs ?? 1500;
  let lastError: unknown = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await sleep(pollIntervalMs);
    try {
      return await verifyFinalizedSplMovement(runtime.rpc, {
        network: runtime.network,
        mint: runtime.mint,
        decimals: runtime.decimals,
        atoms: params.amountAtoms.toString(),
        wallet: params.sourceOwner,
        sourceTokenAccount,
        vaultTokenAccount,
        vaultOwner: params.destinationOwner,
        signature: params.signature,
        issuedAt: params.issuedAt - 60_000,
        expiresAt: Math.max(params.issuedAt, Date.now()) + 180_000,
      });
    } catch (err) {
      lastError = err;
    }
  }

  throw new Error(
    `Free Parking SPL transfer ${params.signature} has not reached finalized verification: ${
      lastError instanceof Error ? lastError.message : "unknown RPC error"
    }`,
  );
}

async function broadcastSignedBase64(rpc: WagerRpc, signedBase64: string): Promise<string> {
  const signature = await rpc<string>("sendTransaction", [
    signedBase64,
    { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3 },
  ]);
  if (!isWagerSignature(signature)) {
    throw new Error("Solana RPC returned an invalid transaction signature.");
  }
  return signature;
}

async function sendAndVerifyVaultPayout(
  runtime: FreeParkingSettlementRuntime,
  params: {
    destinationOwner: string;
    amountAtoms: bigint;
    memo: string;
    now: number;
  },
): Promise<{ signature: string; slot: number; blockTime: number }> {
  const blockhashRes = await runtime.rpc<{ value: { blockhash: string } }>("getLatestBlockhash", [
    { commitment: "finalized" },
  ]);
  const tx = buildSplEntryTransaction({
    payer: runtime.vaultOwner,
    owner: runtime.vaultOwner,
    mint: runtime.mint,
    decimals: runtime.decimals,
    tokenProgram: runtime.tokenProgram ?? SPL_TOKEN_PROGRAM_ID,
    amountAtoms: params.amountAtoms,
    vaultOwner: params.destinationOwner,
    memo: params.memo,
    recentBlockhash: blockhashRes.value.blockhash,
  });
  tx.sign(runtime.vaultKeypair);
  const signature = await broadcastSignedBase64(runtime.rpc, bytesToBase64(tx.serialize()));
  const proof = await waitForFinalizedSplMovement(runtime, {
    sourceOwner: runtime.vaultOwner,
    destinationOwner: params.destinationOwner,
    amountAtoms: params.amountAtoms,
    signature,
    issuedAt: params.now,
  });
  return { signature, slot: proof.slot, blockTime: proof.blockTime };
}

/**
 * End-to-end verified Free Parking ticket purchase:
 * 1. Pre-flight DB check (short tx, zero RPC inside): active round, ready embedded wallet,
 *    and sufficient Cleared Provenance Allowance.
 * 2. Off-DB embedded-wallet SPL transfer to the Free Parking vault + finalized Helius proof.
 * 3. Atomic DB commit recording the finalized tx signature and deducting exact cleared allowance.
 */
export async function executeVerifiedFreeParkingPurchase(
  withTx: SqlTxRunner,
  runtime: FreeParkingSettlementRuntime,
  input: { userId: string; quantity: number; requestId: string; now: number },
): Promise<{
  receipt: {
    roundId: number;
    quantity: number;
    totalPaidAtoms: string;
    potAtoms: string;
    dividendPoolAtoms: string;
    endsAt: number;
    txSignature: string;
    slot: number;
    network: SolanaNetwork;
  };
  overview: FreeParkingOverview;
}> {
  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 25) {
    throw new Error("Ticket quantity must be an integer between 1 and 25");
  }

  // Phase 1: Short SQL pre-flight (no RPC inside)
  const preflight = await withTx(async (sql) => {
    const wallet = await resolvePlayerEmbeddedWallet(sql, input.userId);
    const round = await ensureActiveFreeParkingRound(sql, runtime.mint, input.now);
    if (input.now >= Number(round.ends_at)) {
      throw new Error("Current Free Parking round has ended — settle it to start the next round.");
    }
    const totalPaidAtoms = calculateTicketBatchCostAtoms(
      BigInt(round.base_ticket_price_atoms),
      Number(round.price_increment_bps),
      Number(round.total_tickets),
      input.quantity,
    );
    const allowance = await getUsableClearedAllowance(sql, input.userId, runtime.mint);
    if (allowance.usableAllowanceAtoms < totalPaidAtoms) {
      throw new Error(
        `Insufficient cleared economy allowance (${allowance.usableAllowanceAtoms.toString()} available, ${totalPaidAtoms.toString()} required).`,
      );
    }
    return {
      wallet,
      roundId: Number(round.round_id),
      totalPaidAtoms,
    };
  });

  // Phase 2: Off-DB embedded-wallet SPL transfer + finalized proof verification
  const blockhashRes = await runtime.rpc<{ value: { blockhash: string } }>("getLatestBlockhash", [
    { commitment: "finalized" },
  ]);
  const built = buildSplSplitTransaction({
    actionType: "economy_feature_buy",
    idempotencyKey: input.requestId,
    sourceOwner: preflight.wallet.address,
    mint: runtime.mint,
    decimals: runtime.decimals,
    tokenProgram: runtime.tokenProgram ?? SPL_TOKEN_PROGRAM_ID,
    recentBlockhash: blockhashRes.value.blockhash,
    protocolRelayerPubkey: runtime.relayerKeypair.publicKey.toBase58(),
    splits: [
      {
        recipientOwner: runtime.vaultOwner,
        amountAtoms: preflight.totalPaidAtoms,
        label: "free_parking_vault",
      },
    ],
    expectedTotalAtoms: preflight.totalPaidAtoms,
    memoExtra: {
      activity: "free_parking",
      round: preflight.roundId,
      qty: input.quantity,
    },
  });

  const signed = await signEmbeddedSplitTransaction({
    wallet: preflight.wallet,
    built,
    adapter: runtime.embeddedAdapter,
    relayerKeypair: runtime.relayerKeypair,
    network: runtime.network,
    idempotencyKey: input.requestId,
  });

  const signature = await broadcastSignedBase64(runtime.rpc, signed.signedTransactionBase64);
  const proof = await waitForFinalizedSplMovement(runtime, {
    sourceOwner: preflight.wallet.address,
    destinationOwner: runtime.vaultOwner,
    amountAtoms: preflight.totalPaidAtoms,
    signature,
    issuedAt: input.now,
  });

  // Phase 3: Atomic DB commit with verified finalized signature
  const commitNow = Math.max(input.now, Date.now());
  return withTx(async (sql) => {
    const receipt = await buyFreeParkingTickets(sql, {
      userId: input.userId,
      mint: runtime.mint,
      quantity: input.quantity,
      txSignature: signature,
      now: commitNow,
      expectedTotalPaidAtoms: preflight.totalPaidAtoms,
    });
    const overview = await readFreeParkingOverview(sql, input.userId, runtime.mint, commitNow);
    return {
      receipt: {
        ...receipt,
        slot: proof.slot,
        network: runtime.network,
      },
      overview,
    };
  });
}

/**
 * End-to-end verified Free Parking dividend claim:
 * 1. Pre-flight DB check (no RPC inside) for exact claimable dividend atoms.
 * 2. Off-DB vault -> player SPL payout + finalized proof verification.
 * 3. Atomic DB commit recording claimed dividends and crediting cleared inflow.
 */
export async function executeVerifiedFreeParkingDividendClaim(
  withTx: SqlTxRunner,
  runtime: FreeParkingSettlementRuntime,
  input: { userId: string; roundId: number; requestId: string; now: number },
): Promise<{
  roundId: number;
  claimedAtoms: string;
  txSignature: string;
  slot: number;
  network: SolanaNetwork;
}> {
  const preflight = await withTx(async (sql) => {
    const [round] = await sql.query<{
      mint: string;
      dividend_pool_atoms: string;
      total_tickets: string;
    }>(
      `SELECT mint, dividend_pool_atoms::text AS dividend_pool_atoms, total_tickets::text AS total_tickets
         FROM free_parking_rounds
        WHERE round_id = $1`,
      [input.roundId],
    );
    if (!round) throw new Error("Free Parking round not found");
    if (round.mint !== runtime.mint) throw new Error("Free Parking round mint mismatch");

    const [ticket] = await sql.query<{
      ticket_count: string;
      dividend_debt_atoms: string;
      claimed_dividends_atoms: string;
      embedded_pubkey: string;
    }>(
      `SELECT ticket_count::text AS ticket_count,
              dividend_debt_atoms::text AS dividend_debt_atoms,
              claimed_dividends_atoms::text AS claimed_dividends_atoms,
              embedded_pubkey
         FROM free_parking_tickets
        WHERE round_id = $1 AND user_id = $2`,
      [input.roundId, input.userId],
    );
    if (!ticket) throw new Error("No claimable Free Parking dividends yet.");

    const claimableAtoms = computeClaimableDividendsAtoms({
      dividendPoolAtoms: BigInt(round.dividend_pool_atoms),
      totalTickets: Number(round.total_tickets),
      userTickets: Number(ticket.ticket_count),
      dividendDebtAtoms: BigInt(ticket.dividend_debt_atoms),
      claimedDividendsAtoms: BigInt(ticket.claimed_dividends_atoms),
    });
    if (claimableAtoms <= 0n) throw new Error("No claimable Free Parking dividends yet.");

    return {
      claimableAtoms,
      destinationOwner: ticket.embedded_pubkey,
    };
  });

  const payout = await sendAndVerifyVaultPayout(runtime, {
    destinationOwner: preflight.destinationOwner,
    amountAtoms: preflight.claimableAtoms,
    memo: `free_parking:dividend:r${input.roundId}:${input.requestId}`,
    now: input.now,
  });

  const commitNow = Math.max(input.now, Date.now());
  const claimed = await withTx((sql) =>
    claimFreeParkingDividends(sql, {
      userId: input.userId,
      roundId: input.roundId,
      now: commitNow,
      expectedClaimAtoms: preflight.claimableAtoms,
    }),
  );

  return {
    ...claimed,
    txSignature: payout.signature,
    slot: payout.slot,
    network: runtime.network,
  };
}

/**
 * End-to-end verified Free Parking expired round settlement:
 * 1. Pre-flight DB check (no RPC inside) confirming round expiry and pot winner.
 * 2. If pot > 0, off-DB vault -> winner SPL payout + finalized proof verification.
 * 3. Atomic DB commit settling the round and rolling over to the next round.
 */
export async function executeVerifiedFreeParkingSettlement(
  withTx: SqlTxRunner,
  runtime: FreeParkingSettlementRuntime,
  input: { roundId: number; requestId: string; now: number },
): Promise<{
  settledRoundId: number;
  potPaidAtoms: string;
  winnerUserId: string | null;
  nextRoundId: number;
  payoutTxSignature: string | null;
  slot: number | null;
  network: SolanaNetwork;
}> {
  const preflight = await withTx(async (sql) => {
    const [round] = await sql.query<{
      mint: string;
      status: string;
      ends_at: string;
      pot_atoms: string;
      total_tickets: string;
      last_buyer_embedded_pubkey: string | null;
    }>(
      `SELECT mint, status, ends_at::text AS ends_at, pot_atoms::text AS pot_atoms,
              total_tickets::text AS total_tickets, last_buyer_embedded_pubkey
         FROM free_parking_rounds
        WHERE round_id = $1`,
      [input.roundId],
    );
    if (!round) throw new Error("Free Parking round not found");
    if (round.mint !== runtime.mint) throw new Error("Free Parking round mint mismatch");
    if (round.status === "settled") throw new Error("Free Parking round is already settled");
    if (input.now < Number(round.ends_at)) throw new Error("Free Parking round has not ended yet");

    return {
      potAtoms: BigInt(round.pot_atoms),
      totalTickets: Number(round.total_tickets),
      winnerPubkey: round.last_buyer_embedded_pubkey,
    };
  });

  let payoutSignature: string | null = null;
  let slot: number | null = null;

  if (preflight.totalTickets > 0 && preflight.potAtoms > 0n) {
    if (!preflight.winnerPubkey || !isSolanaAddress(preflight.winnerPubkey)) {
      throw new Error("Free Parking round winner wallet is invalid.");
    }
    const payout = await sendAndVerifyVaultPayout(runtime, {
      destinationOwner: preflight.winnerPubkey,
      amountAtoms: preflight.potAtoms,
      memo: `free_parking:settle:r${input.roundId}:${input.requestId}`,
      now: input.now,
    });
    payoutSignature = payout.signature;
    slot = payout.slot;
  }

  const commitNow = Math.max(input.now, Date.now());
  const settled = await withTx((sql) =>
    settleExpiredFreeParkingRound(sql, {
      roundId: input.roundId,
      payoutTxSignature: payoutSignature,
      now: commitNow,
    }),
  );

  return {
    ...settled,
    payoutTxSignature: payoutSignature,
    slot,
    network: runtime.network,
  };
}
