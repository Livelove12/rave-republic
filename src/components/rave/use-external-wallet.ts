import { useCurrentUserState } from "@/lib/auth/use-current-user";
import type { ExternalTokenHolding } from "@/lib/solana/external-rpc.server.ts";
import { getExternalWalletSnapshot } from "@/lib/solana/external-rpc.ts";
import { getExternalMarketQuotes, WSOL_MINT } from "@/lib/solana/market-quotes.ts";
import type { AssetMarketQuote } from "@/lib/solana/market-quotes.server.ts";
import {
  isSolanaAddress,
  networkConfig,
  readChainBalances,
  readRecentSignatures,
  type ChainBalances,
  type ChainTransactionSummary,
  type NetworkConfig,
} from "@/lib/solana/network.ts";
import { getPhantom, getVerifiedWallet, requestWalletChallenge, verifyWalletChallenge } from "@/lib/solana/phantom.ts";
import { useCallback, useEffect, useRef, useState } from "react";

export type ExternalWalletState = {
  config: NetworkConfig | null;
  configError: string | null;
  signedIn: boolean;
  authPending: boolean;
  address: string | null;
  verifiedWallet: string | null;
  balances: ChainBalances | null;
  tokenHoldings: ExternalTokenHolding[];
  balancesLoading: boolean;
  quotes: Record<string, AssetMarketQuote>;
  quotesAvailable: boolean;
  quotesLoading: boolean;
  transactions: ChainTransactionSummary[];
  txLoading: boolean;
  txError: string | null;
  busy: boolean;
  error: string | null;
  proofPending: boolean;
  proofStatus: string | null;
  connect: () => Promise<void>;
  disconnect: () => Promise<void>;
  refresh: () => void;
  verifyOwnership: () => Promise<void>;
};

export function useExternalWallet(options: { enabled?: boolean } = {}): ExternalWalletState {
  const enabled = options.enabled ?? true;
  const { user, isPending: authPending } = useCurrentUserState();
  const signedIn = !!user && !user.isDevFallback;

  const [address, setAddress] = useState<string | null>(null);
  const [verifiedWallet, setVerifiedWallet] = useState<string | null>(null);
  const [balances, setBalances] = useState<ChainBalances | null>(null);
  const [tokenHoldings, setTokenHoldings] = useState<ExternalTokenHolding[]>([]);
  const [balancesLoading, setBalancesLoading] = useState(false);
  const [quotes, setQuotes] = useState<Record<string, AssetMarketQuote>>({});
  const [quotesAvailable, setQuotesAvailable] = useState(false);
  const [quotesLoading, setQuotesLoading] = useState(false);
  const [transactions, setTransactions] = useState<ChainTransactionSummary[]>([]);
  const [txLoading, setTxLoading] = useState(false);
  const [txError, setTxError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [proofPending, setProofPending] = useState(false);
  const [proofStatus, setProofStatus] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const request = useRef(0);

  let config: NetworkConfig | null = null;
  let configError: string | null = null;
  try {
    config = networkConfig(import.meta.env);
  } catch (err) {
    configError = err instanceof Error ? err.message : "Invalid network configuration";
  }
  const network = config?.network;
  const rpcUrl = config?.rpcUrl;
  const mint = config?.mint;
  const symbol = config?.symbol;

  useEffect(() => {
    if (!signedIn) {
      setVerifiedWallet(null);
      return;
    }
    let live = true;
    void getVerifiedWallet()
      .then((res) => {
        if (live) setVerifiedWallet(res?.pubkey ?? null);
      })
      .catch(() => {
        if (live) setVerifiedWallet(null);
      });
    return () => {
      live = false;
    };
  }, [signedIn, proofStatus]);

  useEffect(() => {
    const provider = getPhantom();
    const initial = provider?.publicKey?.toString();
    if (initial && isSolanaAddress(initial)) {
      setAddress(initial);
    }
    const changed = (key?: { toString(): string } | null) => {
      request.current++;
      const value = key?.toString();
      setAddress(value && isSolanaAddress(value) ? value : null);
      setBalances(null);
      setTokenHoldings([]);
      setQuotes({});
      setQuotesAvailable(false);
      setTransactions([]);
      setBusy(false);
      setError(null);
      setTxError(null);
      setProofStatus(null);
    };
    const disconnected = () => changed(null);
    provider?.on?.("accountChanged", changed);
    provider?.on?.("disconnect", disconnected);
    return () => {
      provider?.removeListener?.("accountChanged", changed);
      provider?.removeListener?.("disconnect", disconnected);
    };
  }, []);

  useEffect(() => {
    if (!enabled || !address || !network || !rpcUrl || !symbol) return;
    const cfg: NetworkConfig = { network, rpcUrl, mint: mint ?? null, symbol };
    const controller = new AbortController();
    setBusy(true);
    setBalancesLoading(true);
    setTxLoading(true);
    setQuotesLoading(network === "mainnet-beta");
    setError(null);
    setTxError(null);

    void getExternalWalletSnapshot({
      data: {
        network,
        address,
        fallbackRpcUrl: rpcUrl,
        extraMint: mint ?? null,
        extraSymbol: symbol,
      },
    })
      .then((snapshot) => {
        if (controller.signal.aborted) return;
        setBalances({
          sol: snapshot.balances.sol,
          token: snapshot.balances.token,
          slot: snapshot.balances.slot,
        });
        setTokenHoldings(snapshot.balances.tokens);
        setTransactions(snapshot.transactions);
        setQuotes(snapshot.quotes);
        setQuotesAvailable(snapshot.quotesAvailable);
        setBalancesLoading(false);
        setTxLoading(false);
        setQuotesLoading(false);
        setBusy(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        // Fallback to direct read-only browser RPC if server proxy is unavailable.
        const balanceWork = readChainBalances(cfg, address, controller.signal)
          .then((next) => {
            if (!controller.signal.aborted) {
              setBalances(next);
              setTokenHoldings([]);
            }
          })
          .catch((err: unknown) => {
            if (!controller.signal.aborted) {
              setBalances(null);
              setTokenHoldings([]);
              setError(err instanceof Error ? err.message : "Could not read wallet balances");
            }
          })
          .finally(() => {
            if (!controller.signal.aborted) setBalancesLoading(false);
          });

        const txWork = readRecentSignatures(cfg, address, 10, controller.signal)
          .then((rows) => {
            if (!controller.signal.aborted) setTransactions(rows);
          })
          .catch((err: unknown) => {
            if (!controller.signal.aborted) {
              setTransactions([]);
              setTxError(err instanceof Error ? err.message : "Could not load recent transactions");
            }
          })
          .finally(() => {
            if (!controller.signal.aborted) setTxLoading(false);
          });

        const quoteWork =
          network === "mainnet-beta"
            ? getExternalMarketQuotes({ data: { network, mints: mint ? [WSOL_MINT, mint] : [WSOL_MINT] } })
                .then((res) => {
                  if (!controller.signal.aborted) {
                    setQuotes(res.quotes ?? {});
                    setQuotesAvailable(Boolean(res.available));
                  }
                })
                .catch(() => {
                  if (!controller.signal.aborted) {
                    setQuotes({});
                    setQuotesAvailable(false);
                  }
                })
                .finally(() => {
                  if (!controller.signal.aborted) setQuotesLoading(false);
                })
            : Promise.resolve().then(() => {
                if (!controller.signal.aborted) {
                  setQuotes({});
                  setQuotesAvailable(false);
                  setQuotesLoading(false);
                }
              });

        void Promise.allSettled([balanceWork, txWork, quoteWork]).then(() => {
          if (!controller.signal.aborted) setBusy(false);
        });
      });

    return () => controller.abort();
  }, [enabled, address, network, rpcUrl, mint, symbol, refreshTick]);

  const connect = useCallback(async () => {
    const attempt = ++request.current;
    setBusy(true);
    setError(null);
    try {
      const provider = getPhantom();
      if (!provider) {
        throw new Error(
          "No compatible Solana wallet found. Install a Solana wallet extension or open this page in your wallet’s browser.",
        );
      }
      const connection = await provider.connect();
      if (!isSolanaAddress(connection.publicKey.toString())) {
        throw new Error("Wallet returned an invalid Solana address");
      }
      if (attempt === request.current) setAddress(connection.publicKey.toString());
    } catch (err) {
      if (attempt === request.current) {
        setError(err instanceof Error ? err.message : "Wallet connection cancelled");
      }
    } finally {
      if (attempt === request.current) setBusy(false);
    }
  }, []);

  const disconnect = useCallback(async () => {
    request.current++;
    setAddress(null);
    setBalances(null);
    setTokenHoldings([]);
    setQuotes({});
    setQuotesAvailable(false);
    setTransactions([]);
    setBusy(false);
    setBalancesLoading(false);
    setTxLoading(false);
    setQuotesLoading(false);
    setError(null);
    setTxError(null);
    setProofStatus(null);
    try {
      await getPhantom()?.disconnect?.();
    } catch {
      setError("Wallet session cleared here. Disconnect this site inside your wallet if needed.");
    }
  }, []);

  const refresh = useCallback(() => {
    setRefreshTick((n) => n + 1);
  }, []);

  const verifyOwnership = useCallback(async () => {
    if (!address || !signedIn || proofPending) return;
    const attempt = request.current;
    setProofPending(true);
    setProofStatus(null);
    try {
      const provider = getPhantom();
      if (!provider?.signMessage) {
        throw new Error("This wallet does not support message signing. No transaction will be requested.");
      }
      const challenge = await requestWalletChallenge({ data: { pubkey: address } });
      if (attempt !== request.current || provider.publicKey?.toString() !== address) {
        throw new Error("Wallet changed. Please try again.");
      }
      const signed = await provider.signMessage(new TextEncoder().encode(challenge.message), "utf8");
      if (attempt !== request.current || signed.publicKey.toString() !== address) {
        throw new Error("Wallet changed. Please try again.");
      }
      if (signed.signature.length !== 64) throw new Error("Wallet returned an invalid signature");
      const signature = btoa(Array.from(signed.signature, (byte) => String.fromCharCode(byte)).join(""));
      const verified = await verifyWalletChallenge({ data: { challengeId: challenge.challengeId, signature } });
      if (attempt === request.current) {
        setVerifiedWallet(verified.pubkey);
        setProofStatus(`Wallet ownership verified: ${verified.pubkey}`);
      }
    } catch (err) {
      if (attempt === request.current) {
        setProofStatus(
          err instanceof Error
            ? err.message
            : "Message signing was denied or verification failed. You can try again.",
        );
      }
    } finally {
      setProofPending(false);
    }
  }, [address, signedIn, proofPending]);

  return {
    config,
    configError,
    signedIn,
    authPending,
    address,
    verifiedWallet,
    balances,
    tokenHoldings,
    balancesLoading,
    quotes,
    quotesAvailable,
    quotesLoading,
    transactions,
    txLoading,
    txError,
    busy,
    error,
    proofPending,
    proofStatus,
    connect,
    disconnect,
    refresh,
    verifyOwnership,
  };
}
