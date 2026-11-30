import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import type { Sql } from "../db.ts";
import {
  heliusWagerRpc,
  isWagerSignature,
  verifyFinalizedSplMovement,
  verifyWagerMint,
  verifyWagerNetwork,
  type WagerRpc,
} from "../solana/helius-wagers.server.ts";
import { isSolanaAddress } from "../solana/network.ts";
import {
  createAssociatedTokenAccountIdempotentIx,
  createMemoIx,
  createTransferCheckedIx,
  decodeBase58,
  deriveAssociatedTokenAddress,
  MAINNET_USDC_MINT,
  MEMO_PROGRAM_ID,
  parseSolanaSecretKey,
  SPL_TOKEN_PROGRAM_ID,
} from "../solana/spl-transfer.ts";
import { readWagerPrice } from "../solana/wager-prices.server.ts";
import { buildDirectEpochClaimTransaction, type AutomationAdapters, type DirectEpochClaimAdapter } from "./automation.server.ts";
import { withdrawalOperationHash, type BasketAdapters, type BasketWithdrawalOperation } from "./basket-settlement.server.ts";
import {
  buildExchangeBidAcceptReleaseTransaction,
  buildExchangeBidCancelRefundTransaction,
  type ExchangeBidEscrowAdapter,
} from "./boardwalk-exchange.server.ts";
import type { DirectPayoutAdapter } from "./direct-payout-worker.server.ts";
import type { DirectTreasurySettlementAdapter } from "./credit-bureau.server.ts";
import type { DirectBackingStakeAdapter } from "./player-backing.server.ts";
import { readLiveSplTokenBalanceServer } from "../solana/external-rpc.server.ts";
import { buildAndSponsorSplTransfer, shouldSponsorGas } from "../solana/embedded-signer.server.ts";
import { PAYMENT_BLOCKER } from "./readiness.ts";

export interface MainnetVaultConfig {
  vaultKeypair: Keypair;
  vaultPubkey: string;
  feeWalletPubkey: string;
  heliusApiKey: string;
  jupiterApiKey: string;
}

const TEXT_DECODER = new TextDecoder();

/**
 * Read Mainnet House-Vault adapter configuration from environment variables.
 * Strictly fails closed (returns `null`) unless all required secrets and
 * separation constraints are satisfied.
 */
export function readMainnetVaultConfig(
  env: Record<string, string | undefined> = process.env,
): MainnetVaultConfig | null {
  if (env.SOLANA_MAINNET_VAULT_ENABLED !== "true") return null;

  const heliusApiKey = env.HELIUS_API_KEY?.trim();
  const jupiterApiKey = env.JUPITER_API_KEY?.trim();
  const rawSecret = env.SOLANA_VAULT_SECRET_KEY?.trim();
  const feeWalletPubkey = env.SOLANA_FEE_WALLET_ADDRESS?.trim();

  if (!heliusApiKey || !jupiterApiKey || !rawSecret || !feeWalletPubkey) {
    return null;
  }
  if (!isSolanaAddress(feeWalletPubkey)) {
    return null;
  }

  let vaultKeypair: Keypair;
  try {
    const secretBytes = parseSolanaSecretKey(rawSecret);
    vaultKeypair = Keypair.fromSecretKey(secretBytes);
  } catch {
    return null;
  }

  const vaultPubkey = vaultKeypair.publicKey.toBase58();
  if (vaultPubkey === feeWalletPubkey) {
    throw new Error("SOLANA_FEE_WALLET_ADDRESS must be distinct from the vault wallet address");
  }

  return {
    vaultKeypair,
    vaultPubkey,
    feeWalletPubkey,
    heliusApiKey,
    jupiterApiKey,
  };
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendVaultTransaction(
  rpc: WagerRpc,
  tx: Transaction,
  signer: Keypair,
): Promise<{ signature: string }> {
  const { value } = await rpc<{ value: { blockhash: string } }>("getLatestBlockhash", [
    { commitment: "finalized" },
  ]);
  tx.feePayer = signer.publicKey;
  tx.recentBlockhash = value.blockhash;
  tx.sign(signer);
  const rawBase64 = bytesToBase64(tx.serialize());
  const signature = await rpc<string>("sendTransaction", [
    rawBase64,
    { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3 },
  ]);
  if (!isWagerSignature(signature)) {
    throw new Error("RPC returned an invalid transaction signature");
  }
  return { signature };
}

type ParsedMemoInstruction = {
  programId?: string;
  parsed?: unknown;
  data?: string;
};

type ParsedChainTx = {
  slot: number;
  transaction: {
    signatures: string[];
    message: {
      instructions: ParsedMemoInstruction[];
    };
  };
  meta: { err: unknown; logMessages?: string[] | null } | null;
};

async function checkTransactionFinality(
  rpc: WagerRpc,
  signature: string,
): Promise<{ status: "confirmed" | "failed" | "pending"; slot: number | null }> {
  if (!isWagerSignature(signature)) {
    return { status: "failed", slot: null };
  }
  const statusRes = await rpc<{
    value: Array<{
      slot: number;
      err: unknown;
      confirmationStatus: "processed" | "confirmed" | "finalized" | null;
    } | null>;
  }>("getSignatureStatuses", [[signature], { searchTransactionHistory: true }]);

  const entry = statusRes.value?.[0] ?? null;
  if (!entry) {
    return { status: "pending", slot: null };
  }
  if (entry.err !== null) {
    return { status: "failed", slot: entry.slot };
  }
  if (entry.confirmationStatus !== "finalized") {
    return { status: "pending", slot: entry.slot };
  }
  const tx = await rpc<ParsedChainTx | null>("getTransaction", [
    signature,
    { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0 },
  ]);
  if (!tx?.meta || tx.meta.err !== null || !Number.isSafeInteger(tx.slot) || tx.slot < 1) {
    return { status: "pending", slot: null };
  }
  return { status: "confirmed", slot: tx.slot };
}

async function verifyTransactionMemo(
  rpc: WagerRpc,
  signature: string,
  expectedMemo: string,
): Promise<void> {
  const tx = await rpc<ParsedChainTx | null>("getTransaction", [
    signature,
    { encoding: "jsonParsed", commitment: "finalized", maxSupportedTransactionVersion: 0 },
  ]);
  if (!tx?.meta || tx.meta.err !== null) {
    throw new Error("Finalized deposit transaction required");
  }
  const instructions = tx.transaction?.message?.instructions ?? [];
  for (const ix of instructions) {
    if (ix.programId !== MEMO_PROGRAM_ID) continue;
    if (typeof ix.parsed === "string" && ix.parsed === expectedMemo) return;
    if (typeof ix.data === "string") {
      try {
        const decoded = TEXT_DECODER.decode(decodeBase58(ix.data));
        if (decoded === expectedMemo) return;
      } catch {
        // Ignore malformed memo instruction data and keep scanning.
      }
    }
  }
  throw new Error("Deposit transaction memo does not match quoted entry ID");
}

async function resolveMintTokenProgram(rpc: WagerRpc, mint: string, decimals: number): Promise<string> {
  try {
    return await verifyWagerMint(rpc, mint, decimals);
  } catch (err) {
    throw err instanceof Error ? err : new Error("Invalid SPL mint metadata");
  }
}

/** Build active Mainnet House-Vault adapters wired to Helius RPC + Jupiter Pricing + Vault Keypair. */
export function createMainnetVaultAdapters(
  cfg: MainnetVaultConfig,
  transaction: <T>(work: (sql: Sql) => Promise<T>) => Promise<T>,
): AutomationAdapters {
  const rpc = heliusWagerRpc("mainnet-beta", { apiKey: cfg.heliusApiKey });
  const unsupported = async (): Promise<never> => {
    throw new Error(PAYMENT_BLOCKER);
  };

  const baskets: BasketAdapters = {
    enabled: true,
    network: "mainnet-beta",
    escrowProgram: cfg.vaultPubkey,
    onchainIdempotency: true,
    rpc,
    transaction,
    readPrice: (token, now) => readWagerPrice(token, rpc, now, { apiKey: cfg.jupiterApiKey }),
    feeCustody: (mint) => ({
      owner: cfg.feeWalletPubkey,
      account: deriveAssociatedTokenAddress(cfg.feeWalletPubkey, mint, SPL_TOKEN_PROGRAM_ID),
    }),
    verifySettlement: async ({ plan, planHash, eventHash }) => {
      await verifyWagerNetwork(rpc, "mainnet-beta");
      const memo = `rave:settle:${plan.matchId}:${planHash.slice(0, 16)}`;
      const tx = new Transaction();
      tx.add(createMemoIx(memo, cfg.vaultPubkey));
      const { signature } = await sendVaultTransaction(rpc, tx, cfg.vaultKeypair);

      // Poll up to 21s for finality so single-call serverless settlement commits cleanly.
      let slot: number | null = null;
      for (let i = 0; i < 14; i++) {
        await sleep(1500);
        const finality = await checkTransactionFinality(rpc, signature);
        if (finality.status === "failed") {
          throw new Error("Settlement receipt transaction failed on mainnet");
        }
        if (finality.status === "confirmed" && finality.slot) {
          slot = finality.slot;
          break;
        }
      }
      if (!slot) {
        throw new Error("Settlement receipt awaiting finality; retry scheduled");
      }

      return {
        source: "solana-basket-escrow",
        finalized: true,
        disposition: "retained-in-escrow",
        exclusiveAllocations: true,
        matchId: plan.matchId,
        roomId: plan.roomId,
        planHash,
        stateHash: plan.stateHash,
        eventHash,
        revision: plan.revision,
        network: "mainnet-beta",
        escrowProgram: cfg.vaultPubkey,
        signature,
        slot,
        lots: plan.pools.map((p) => ({
          depositId: p.lot.id,
          retainedAtoms: p.lot.tokenAtoms,
        })),
      };
    },
    submitWithdrawal: async (op: BasketWithdrawalOperation) => {
      if (op.network !== "mainnet-beta" || op.escrowProgram !== cfg.vaultPubkey) {
        throw new Error("Mainnet withdrawal vault mismatch");
      }
      const tokenProgram = await resolveMintTokenProgram(rpc, op.mint, op.decimals);
      const gross = BigInt(op.amount);
      const fee = BigInt(op.feeAtoms);
      const net = gross - fee;
      if (net <= 0n || fee < 0n) throw new Error("Invalid payout amounts");

      const vaultAta = deriveAssociatedTokenAddress(cfg.vaultPubkey, op.mint, tokenProgram);
      const destAta = deriveAssociatedTokenAddress(op.destination, op.mint, tokenProgram);
      const feeAta = deriveAssociatedTokenAddress(cfg.feeWalletPubkey, op.mint, tokenProgram);

      const tx = new Transaction();
      tx.add(
        createAssociatedTokenAccountIdempotentIx({
          payer: cfg.vaultPubkey,
          owner: op.destination,
          mint: op.mint,
          tokenProgram,
        }),
        createTransferCheckedIx({
          source: vaultAta,
          mint: op.mint,
          destination: destAta,
          owner: cfg.vaultPubkey,
          amount: net,
          decimals: op.decimals,
          tokenProgram,
        }),
      );
      if (fee > 0n) {
        tx.add(
          createAssociatedTokenAccountIdempotentIx({
            payer: cfg.vaultPubkey,
            owner: cfg.feeWalletPubkey,
            mint: op.mint,
            tokenProgram,
          }),
          createTransferCheckedIx({
            source: vaultAta,
            mint: op.mint,
            destination: feeAta,
            owner: cfg.vaultPubkey,
            amount: fee,
            decimals: op.decimals,
            tokenProgram,
          }),
        );
      }
      tx.add(createMemoIx(`rave:withdraw:${op.operationId}`, cfg.vaultPubkey));
      return sendVaultTransaction(rpc, tx, cfg.vaultKeypair);
    },
    confirmWithdrawal: async (op: BasketWithdrawalOperation) => {
      if (!op.signature) return { status: "pending" };
      const finality = await checkTransactionFinality(rpc, op.signature);
      if (finality.status === "pending") return { status: "pending" };
      if (finality.status === "failed" || !finality.slot) {
        return { status: "failed", terminal: true, operationId: op.operationId };
      }
      return {
        status: "confirmed",
        source: "solana-basket-escrow",
        finalized: true,
        operationId: op.operationId,
        operationHash: withdrawalOperationHash(op),
        signature: op.signature,
        slot: finality.slot,
      };
    },
  };

  const directPayouts: DirectPayoutAdapter = {
    enabled: true,
    network: "mainnet-beta",
    transaction,
    broadcastDirectPayout: async (op) => {
      await verifyWagerNetwork(rpc, "mainnet-beta");
      const tokenProgram = op.tokenProgram || (await resolveMintTokenProgram(rpc, op.mint, op.decimals));
      const blockhashRes = await rpc<{ value: { blockhash: string } }>("getLatestBlockhash", [
        { commitment: "finalized" },
      ]);
      const actionType = op.actionType ?? "match_payout";
      const sponsorGas = shouldSponsorGas(actionType);
      const built = buildAndSponsorSplTransfer({
        actionType,
        idempotencyKey: op.idempotencyKey,
        sourceOwner: cfg.vaultPubkey,
        destinationOwner: op.destinationEmbeddedPubkey,
        amountAtoms: op.netPayoutAtoms,
        label: actionType,
        mint: op.mint,
        decimals: op.decimals,
        tokenProgram,
        recentBlockhash: blockhashRes.value.blockhash,
        sponsorGas,
        relayerKeypair: sponsorGas ? cfg.vaultKeypair : null,
        memoExtra: { match: op.matchId },
      });
      built.transaction.sign(cfg.vaultKeypair);
      const rawBase64 = bytesToBase64(built.transaction.serialize());
      const signature = await rpc<string>("sendTransaction", [
        rawBase64,
        { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3 },
      ]);
      if (!isWagerSignature(signature)) {
        throw new Error("RPC returned an invalid direct payout signature");
      }
      return { signature };
    },
    confirmDirectPayout: async (op) => {
      if (!op.txSignature) return { status: "pending" };
      for (let attempt = 0; attempt < 6; attempt++) {
        if (attempt > 0) await sleep(1500);
        const finality = await checkTransactionFinality(rpc, op.txSignature);
        if (finality.status === "failed") {
          return { status: "failed", terminal: true };
        }
        if (finality.status === "confirmed" && finality.slot) {
          return {
            status: "confirmed",
            signature: op.txSignature,
            slot: finality.slot,
          };
        }
      }
      return { status: "pending" };
    },
  };

  const epochClaimMint = process.env.SOLANA_ECONOMY_MINT?.trim();
  const directEpochClaims: DirectEpochClaimAdapter = {
    enabled: true,
    mint: epochClaimMint && isSolanaAddress(epochClaimMint) ? epochClaimMint : MAINNET_USDC_MINT,
    decimals: 6,
    tokenProgram: SPL_TOKEN_PROGRAM_ID,
    epochTreasuryPubkey: cfg.vaultPubkey,
    transaction,
    broadcastAndConfirmEpochClaim: async (req) => {
      await verifyWagerNetwork(rpc, "mainnet-beta");
      const tokenProgram = req.tokenProgram || (await resolveMintTokenProgram(rpc, req.mint, req.decimals));
      const blockhashRes = await rpc<{ value: { blockhash: string } }>("getLatestBlockhash", [
        { commitment: "finalized" },
      ]);
      const built = buildDirectEpochClaimTransaction({
        epochTreasuryPubkey: cfg.vaultPubkey,
        recipientEmbeddedPubkey: req.recipientEmbeddedPubkey,
        mint: req.mint,
        decimals: req.decimals,
        tokenProgram,
        amountAtoms: req.amountAtoms,
        idempotencyKey: req.idempotencyKey,
        recentBlockhash: blockhashRes.value.blockhash,
        protocolRelayerPubkey: cfg.vaultPubkey,
        relayerKeypair: cfg.vaultKeypair,
      });
      built.transaction.sign(cfg.vaultKeypair);
      const rawBase64 = bytesToBase64(built.transaction.serialize());
      const signature = await rpc<string>("sendTransaction", [
        rawBase64,
        { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3 },
      ]);
      if (!isWagerSignature(signature)) {
        throw new Error("RPC returned an invalid direct epoch claim signature");
      }
      for (let attempt = 0; attempt < 14; attempt++) {
        await sleep(1500);
        const finality = await checkTransactionFinality(rpc, signature);
        if (finality.status === "failed") {
          throw new Error("Epoch rent claim transaction failed on mainnet");
        }
        if (finality.status === "confirmed" && finality.slot) {
          return { txSignature: signature, slot: finality.slot };
        }
      }
      throw new Error("Epoch rent claim awaiting finality; please retry");
    },
  };

  const exchangeBidEscrow: ExchangeBidEscrowAdapter = {
    enabled: true,
    network: "mainnet-beta",
    bidEscrowPubkey: cfg.vaultPubkey,
    epochTreasuryPubkey: cfg.vaultPubkey,
    mint: directEpochClaims.mint,
    decimals: 6,
    tokenProgram: SPL_TOKEN_PROGRAM_ID,
    transaction,
    readLiveSplBalance: async (embeddedPubkey, mint) =>
      readLiveSplTokenBalanceServer({ address: embeddedPubkey, mint, network: "mainnet-beta" }),
    broadcastAndConfirmBidEscrowDeposit: async () => {
      throw new Error("Buyer embedded wallet signature required for escrowed bid deposit");
    },
    releaseBidEscrowSplit: async (req) => {
      await verifyWagerNetwork(rpc, "mainnet-beta");
      const tokenProgram = req.tokenProgram || (await resolveMintTokenProgram(rpc, req.mint, req.decimals));
      const blockhashRes = await rpc<{ value: { blockhash: string } }>("getLatestBlockhash", [
        { commitment: "finalized" },
      ]);
      const built = buildExchangeBidAcceptReleaseTransaction({
        idempotencyKey: req.idempotencyKey,
        bidId: req.bidId,
        bidEscrowPubkey: cfg.vaultPubkey,
        sellerEmbeddedPubkey: req.sellerEmbeddedPubkey,
        epochTreasuryPubkey: cfg.vaultPubkey,
        mint: req.mint,
        decimals: req.decimals,
        tokenProgram,
        bidPriceAtoms: req.bidPriceAtoms,
        assetKey: req.assetKey,
        recentBlockhash: blockhashRes.value.blockhash,
        protocolRelayerPubkey: cfg.vaultPubkey,
        relayerKeypair: cfg.vaultKeypair,
      });
      built.transaction.sign(cfg.vaultKeypair);
      const rawBase64 = bytesToBase64(built.transaction.serialize());
      const signature = await rpc<string>("sendTransaction", [
        rawBase64,
        { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3 },
      ]);
      if (!isWagerSignature(signature)) {
        throw new Error("RPC returned an invalid bid acceptance release signature");
      }
      for (let attempt = 0; attempt < 14; attempt++) {
        await sleep(1500);
        const finality = await checkTransactionFinality(rpc, signature);
        if (finality.status === "failed") {
          throw new Error("Bid acceptance release transaction failed on mainnet");
        }
        if (finality.status === "confirmed" && finality.slot) {
          return { txSignature: signature, slot: finality.slot };
        }
      }
      throw new Error("Bid acceptance release awaiting finality; please retry");
    },
    refundCancelledBidEscrow: async (req) => {
      await verifyWagerNetwork(rpc, "mainnet-beta");
      const tokenProgram = req.tokenProgram || (await resolveMintTokenProgram(rpc, req.mint, req.decimals));
      const blockhashRes = await rpc<{ value: { blockhash: string } }>("getLatestBlockhash", [
        { commitment: "finalized" },
      ]);
      const built = buildExchangeBidCancelRefundTransaction({
        idempotencyKey: req.idempotencyKey,
        bidId: req.bidId,
        bidEscrowPubkey: cfg.vaultPubkey,
        buyerEmbeddedPubkey: req.buyerEmbeddedPubkey,
        mint: req.mint,
        decimals: req.decimals,
        tokenProgram,
        bidPriceAtoms: req.bidPriceAtoms,
        assetKey: req.assetKey,
        recentBlockhash: blockhashRes.value.blockhash,
        protocolRelayerPubkey: cfg.vaultPubkey,
        userSolBalanceLamports: req.userSolBalanceLamports,
        splFeeOffset: req.splFeeOffset,
      });
      if (built.gasPolicy.mode !== "user_spl_fee_offset") {
        throw new Error("Buyer SOL gas signature required when cancelling an open bid without SPL fee offset");
      }
      built.transaction.sign(cfg.vaultKeypair);
      const rawBase64 = bytesToBase64(built.transaction.serialize());
      const signature = await rpc<string>("sendTransaction", [
        rawBase64,
        { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 3 },
      ]);
      if (!isWagerSignature(signature)) {
        throw new Error("RPC returned an invalid bid cancel refund signature");
      }
      for (let attempt = 0; attempt < 14; attempt++) {
        await sleep(1500);
        const finality = await checkTransactionFinality(rpc, signature);
        if (finality.status === "failed") {
          throw new Error("Bid cancel refund transaction failed on mainnet");
        }
        if (finality.status === "confirmed" && finality.slot) {
          return { txSignature: signature, slot: finality.slot, gasSponsored: false };
        }
      }
      throw new Error("Bid cancel refund awaiting finality; please retry");
    },
  };

  const directTreasury: DirectTreasurySettlementAdapter = {
    mint: directEpochClaims.mint,
    decimals: 6,
    tokenProgram: SPL_TOKEN_PROGRAM_ID,
    centralBankTreasuryPubkey: cfg.vaultPubkey,
    transaction,
    readLiveSplBalance: async (embeddedPubkey, mint) =>
      readLiveSplTokenBalanceServer({ address: embeddedPubkey, mint, network: "mainnet-beta" }),
    broadcastAndConfirmTransfer: async () => {
      throw new Error("Embedded wallet signature session required for direct treasury settlement");
    },
  };

  const directBacking: DirectBackingStakeAdapter = {
    enabled: true,
    mint: directEpochClaims.mint,
    decimals: 6,
    tokenProgram: SPL_TOKEN_PROGRAM_ID,
    roomBackingEscrowPubkey: cfg.vaultPubkey,
    transaction,
    readLiveSplBalance: async (embeddedPubkey, mint) =>
      readLiveSplTokenBalanceServer({ address: embeddedPubkey, mint, network: "mainnet-beta" }),
    broadcastAndConfirmStake: async () => {
      throw new Error("Embedded wallet signature session required for direct backing stake");
    },
  };

  return {
    enabled: true,
    asset: {
      network: "mainnet-beta",
      mint: cfg.vaultPubkey,
      escrowProgram: cfg.vaultPubkey,
    },
    onchainIdempotency: true,
    transaction,
    verifySettlement: unsupported,
    submitWithdrawal: unsupported,
    confirmWithdrawal: unsupported,
    discoverSettlements: unsupported,
    overdrafts: {
      enabled: false,
      asset: null,
      onchainIdempotency: false,
      submit: unsupported,
      confirm: unsupported,
      transaction,
    },
    baskets,
    directPayouts,
    directEpochClaims,
    exchangeBidEscrow,
    directTreasury,
    directBacking,
    wagering: {
      enabled: true,
      network: "mainnet-beta",
      escrowProgram: cfg.vaultPubkey,
      supportsMultiAssetEscrow: true,
      rpc,
      onchainIdempotency: true,
      transaction,
      readPrice: (token, now) => readWagerPrice(token, rpc, now, { apiKey: cfg.jupiterApiKey }),
      verifyDeposit: async (quote, signature) => {
        if (quote.terms.network !== "mainnet-beta" || quote.terms.escrow_program !== cfg.vaultPubkey) {
          throw new Error("Mainnet wager vault mismatch");
        }
        const sourceTokenAccount = deriveAssociatedTokenAddress(
          quote.wallet,
          quote.token.mint,
          quote.token.token_program,
        );
        const vaultTokenAccount = deriveAssociatedTokenAddress(
          cfg.vaultPubkey,
          quote.token.mint,
          quote.token.token_program,
        );
        const { slot, blockTime } = await verifyFinalizedSplMovement(rpc, {
          network: "mainnet-beta",
          mint: quote.token.mint,
          decimals: quote.token.decimals,
          atoms: quote.tokenAtoms,
          wallet: quote.wallet,
          sourceTokenAccount,
          vaultTokenAccount,
          vaultOwner: cfg.vaultPubkey,
          signature,
          issuedAt: quote.issuedAt,
          expiresAt: quote.expiresAt,
          tokenProgram: quote.token.token_program,
        });
        await verifyTransactionMemo(rpc, signature, `rave:entry:${quote.id}`);
        return {
          source: "helius-finalized-escrow",
          finalized: true,
          custody: "retained-in-escrow",
          operationId: quote.id,
          roomId: quote.roomId,
          userId: quote.userId,
          wallet: quote.wallet,
          network: "mainnet-beta",
          mint: quote.token.mint,
          decimals: quote.token.decimals,
          tokenAtoms: quote.tokenAtoms,
          escrowProgram: cfg.vaultPubkey,
          signature,
          slot,
          blockTime,
          sourceTokenAccount,
          vaultTokenAccount,
          vaultOwner: new PublicKey(cfg.vaultPubkey).toBase58(),
        };
      },
      submitRefund: async (op) => {
        if (op.network !== "mainnet-beta") throw new Error("Mainnet refund required");
        const tokenProgram = await resolveMintTokenProgram(rpc, op.mint, op.decimals);
        const vaultAta = deriveAssociatedTokenAddress(cfg.vaultPubkey, op.mint, tokenProgram);
        const destAta = deriveAssociatedTokenAddress(op.destination, op.mint, tokenProgram);
        const tx = new Transaction();
        tx.add(
          createAssociatedTokenAccountIdempotentIx({
            payer: cfg.vaultPubkey,
            owner: op.destination,
            mint: op.mint,
            tokenProgram,
          }),
          createTransferCheckedIx({
            source: vaultAta,
            mint: op.mint,
            destination: destAta,
            owner: cfg.vaultPubkey,
            amount: op.amount,
            decimals: op.decimals,
            tokenProgram,
          }),
          createMemoIx(`rave:refund:${op.operationId}`, cfg.vaultPubkey),
        );
        return sendVaultTransaction(rpc, tx, cfg.vaultKeypair);
      },
      confirmRefund: async (op) => {
        if (!op.signature) return "pending";
        const finality = await checkTransactionFinality(rpc, op.signature);
        return finality.status;
      },
    },
  };
}
