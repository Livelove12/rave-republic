import { useEffect, useRef, useState } from "react";
import { getPhantom } from "@/lib/solana/phantom.ts";
import { explorerAddress, isSolanaAddress, networkConfig, readChainBalances, type ChainBalances } from "@/lib/solana/network.ts";

// Hallmark · component: wallet panel · existing game palette and type preserved.
// Pre-emit critique: P4 H4 E4 S5 R5 V3
export function SolanaWallet() {
  const [address, setAddress] = useState<string | null>(null);
  const [balances, setBalances] = useState<ChainBalances | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const request = useRef(0);
  let config;
  let configError: string | null = null;
  try { config = networkConfig(import.meta.env); }
  catch (err) { configError = err instanceof Error ? err.message : "Invalid network configuration"; }
  const network = config?.network;
  const rpcUrl = config?.rpcUrl;
  const mint = config?.mint;
  const symbol = config?.symbol;

  useEffect(() => {
    const provider = getPhantom();
    const changed = (key?: { toString(): string } | null) => {
      request.current++;
      const value = key?.toString();
      setAddress(value && isSolanaAddress(value) ? value : null);
      setBalances(null);
      setBusy(false);
      setError(null);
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
    if (!address || !network || !rpcUrl || !symbol) return;
    const controller = new AbortController();
    setBusy(true);
    setBalances(null);
    setError(null);
    void readChainBalances({ network, rpcUrl, mint: mint ?? null, symbol }, address, controller.signal)
      .then((next) => { if (!controller.signal.aborted) setBalances(next); })
      .catch((err: unknown) => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "Could not read wallet"); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [address, network, rpcUrl, mint, symbol, refresh]);

  async function connect() {
    const attempt = ++request.current;
    setBusy(true);
    setError(null);
    try {
      const provider = getPhantom();
      if (!provider) throw new Error("Phantom not found. Install it or open this page in Phantom’s browser.");
      const connection = await provider.connect();
      if (!isSolanaAddress(connection.publicKey.toString())) throw new Error("Wallet returned an invalid Solana address");
      if (attempt === request.current) setAddress(connection.publicKey.toString());
    } catch (err) {
      if (attempt === request.current) setError(err instanceof Error ? err.message : "Wallet connection cancelled");
    } finally {
      if (attempt === request.current) setBusy(false);
    }
  }

  async function disconnect() {
    request.current++;
    setAddress(null);
    setBalances(null);
    setBusy(false);
    try { await getPhantom()?.disconnect?.(); }
    catch { setError("Wallet session cleared here. Disconnect this site inside Phantom if needed."); }
  }

  return (
    <section className="pod-panel min-w-0 rounded-2xl p-5" aria-label="Solana wallet">
      <h2 className="text-lg font-bold text-slate-100">Solana wallet · {network ?? "Configuration error"}</h2>
      <p className="mt-2 text-sm leading-relaxed text-slate-200">
        {network === "mainnet-beta" ? "Mainnet balances are read-only. Token wagers are not live." : "Devnet uses test tokens with no monetary value. Token wagers are not live."}
      </p>
      {address && config ? (
        <>
          <a className="mt-3 block break-all text-sm text-cyan-100 underline" href={explorerAddress(address, config.network)} target="_blank" rel="noreferrer">{address}</a>
          <dl className="sunken-recess mt-3 grid grid-cols-2 gap-3 rounded-lg p-3 text-slate-100" aria-live="polite">
            <div><dt className="text-xs">SOL · network fees</dt><dd className="break-all font-mono">{balances?.sol ?? "—"}</dd></div>
            <div><dt className="text-xs">{symbol} · configured mint</dt><dd className="break-all font-mono">{balances?.token ?? "—"}</dd></div>
          </dl>
          {balances ? <p className="mt-2 text-xs text-slate-200">Confirmed RPC balance · slot {balances.slot}</p> : null}
          <div className="mt-3 flex flex-wrap gap-2">
            <button type="button" className="classic-btn classic-btn--tiny" disabled={busy} onClick={() => setRefresh((n) => n + 1)}>{busy ? "Refreshing…" : "Refresh"}</button>
            <button type="button" className="classic-btn classic-btn--tiny" onClick={() => void disconnect()}>Disconnect</button>
          </div>
        </>
      ) : (
        <button type="button" className="classic-btn mt-4" disabled={busy || !!configError} onClick={() => void connect()}>{busy ? "Connecting…" : "Connect Phantom"}</button>
      )}
      {!mint ? <p className="mt-3 text-xs text-slate-200">Project token mint not configured. No token purchase or deposit is available.</p> : null}
      {error || configError ? <p className="mt-3 text-sm text-slate-100" role="alert">{configError || error}</p> : null}
      <p className="mt-3 text-xs leading-relaxed text-slate-200">Connecting only shares your public address. This panel never requests a transfer, signature, or seed phrase. Practice GC is not an SPL token.</p>
    </section>
  );
}
