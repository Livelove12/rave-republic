import { useEffect, useRef, useState } from "react";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { buyEconomyFeature, getEconomyAccount, withdrawEconomyFunds } from "@/lib/economy/account-api.ts";
import { SolanaWallet } from "./solana-wallet.tsx";
import { BasketAccount } from "./basket-account.tsx";

type Account = Awaited<ReturnType<typeof getEconomyAccount>>;

export function EconomyAccount({ onMutated }: { onMutated?: () => void } = {}) {
  const { user, isPending } = useCurrentUserState();
  const [account, setAccount] = useState<Account | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [requestId, setRequestId] = useState<string | null>(null);
  const purchaseIds = useRef(new Map<string, string>());

  useEffect(() => {
    let active = true;
    setAccount(null);
    setError(null);
    if (!user || user.isDevFallback) return () => { active = false; };
    const pull = () => {
      void getEconomyAccount().then((next) => { if (active) { setAccount(next); setError(null); } })
        .catch((err: unknown) => { if (active) setError(err instanceof Error ? err.message : "Could not load winnings account"); });
    };
    pull();
    const timer = window.setInterval(pull, 15_000);
    return () => { active = false; window.clearInterval(timer); };
  }, [user?.id, user?.isDevFallback, refresh]);

  async function withdraw() {
    if (!account?.verifiedWallet || !account.payments.enabled || busy) return;
    setBusy(true);
    setError(null);
    const operationId = requestId ?? crypto.randomUUID();
    setRequestId(operationId); // Reuse after uncertain transport errors.
    try {
      await withdrawEconomyFunds({ data: { requestId: operationId, amount, destination: account.verifiedWallet } });
      setAmount("");
      setRequestId(null);
      setRefresh((n) => n + 1);
      onMutated?.();
    } catch (err) { setError(err instanceof Error ? err.message : "Withdrawal could not be requested. Refresh its status before retrying."); }
    finally { setBusy(false); }
  }

  async function buyFeature(feature: Account["features"][number]) {
    if (!account?.payments.enabled || !account.verifiedWallet || busy) return;
    const key = `${feature.featureId}:${feature.configurationVersion}`;
    const id = purchaseIds.current.get(key) ?? crypto.randomUUID();
    purchaseIds.current.set(key, id);
    setBusy(true);
    setError(null);
    try {
      await buyEconomyFeature({ data: { requestId: id, featureId: feature.featureId, configurationVersion: feature.configurationVersion } });
      purchaseIds.current.delete(key);
      setRefresh((n) => n + 1);
      onMutated?.();
    } catch (err) { setError(err instanceof Error ? err.message : "Purchase status is uncertain. Refresh before retrying."); }
    finally { setBusy(false); }
  }

  return (
    <section className="classic-panel p-5 sm:p-6" aria-labelledby="economy-account-title">
      <h2 id="economy-account-title" className="font-display text-2xl text-[#fbf9ee] uppercase">
        Verified winnings &amp; withdrawals
      </h2>
      <p className="mt-1 text-xs leading-relaxed text-[#d9f3ec]">
        Only independently verified SPL settlements can credit cleared accounts. Practice GC, virtual match cash, and host-reported wins do not qualify.
      </p>
      {isPending ? <p className="mt-3 text-sm text-[#a9e9df]" role="status">Checking sign-in…</p> : !user || user.isDevFallback ? (
        <p className="mt-3 text-sm text-[#a9e9df]">Sign in to view your cleared SPL account, feature purchases, and payout wallet.</p>
      ) : account ? (
        <div className="mt-4 space-y-4 text-sm text-[#d9f3ec]">
          <BasketAccount account={account.basket} verifiedWallet={account.verifiedWallet} enabled={account.payments.enabled} onRefresh={() => { setRefresh(n => n + 1); onMutated?.(); }} />
          <div className="account-panel-inset rounded-lg p-4">
            <h3 className="font-display text-lg text-[#fbf9ee] uppercase">Legacy single-mint economy account</h3>
            <dl className="mt-3 grid gap-3 sm:grid-cols-3 font-mono text-xs tabular-nums">
              <div><dt className="text-[#a9e9df]">Available base units</dt><dd className="mt-0.5 text-sm font-semibold text-[#fbf9ee]">{account.available}</dd></div>
              <div><dt className="text-[#a9e9df]">Eligible winnings</dt><dd className="mt-0.5 text-sm font-semibold text-[#8ef06a]">{account.eligibleWinnings}</dd></div>
              <div><dt className="text-[#a9e9df]">Reserved withdrawals</dt><dd className="mt-0.5 text-sm font-semibold text-[#fbf9ee]">{account.reserved}</dd></div>
            </dl>
            <p className="mt-3 text-xs text-[#a9e9df]">
              Eligible winnings come strictly from finished, settled game-room outcomes — never from Practice GC or direct deposits.
            </p>
            <p className="mt-2 font-mono text-xs text-[#d9f3ec]">{account.payments.reason}</p>
          </div>
          <div className="account-panel-inset rounded-lg p-4 space-y-3">
            <h3 className="font-display text-lg text-[#fbf9ee] uppercase">Use cleared winnings</h3>
            {!account.features.length ? <p className="text-xs text-[#a9e9df]">No feature contracts configured yet.</p> : (
              <ul className="space-y-2">{account.features.map((feature) => <li key={`${feature.featureId}:${feature.configurationVersion}`} className="flex flex-wrap items-center justify-between gap-2"><div><strong className="text-[#fbf9ee]">{feature.featureId} · {feature.price} base units</strong><p className="font-mono text-[11px] text-[#a9e9df]">Terms version: {feature.configurationVersion}</p></div><button type="button" className="classic-btn classic-btn--tiny" disabled={busy || !account.payments.enabled || !account.verifiedWallet} onClick={() => void buyFeature(feature)}>Use cleared winnings</button></li>)}</ul>
            )}
            {account.purchases.length ? <ul className="space-y-1 font-mono text-xs text-[#a9e9df]" aria-label="Feature purchase history">{account.purchases.map((purchase) => <li key={purchase.id}>{purchase.featureId} · {purchase.amount} base units · {purchase.status}</li>)}</ul> : null}
            <p className="font-mono text-xs text-[#a9e9df]">Verified payout wallet: <span className="text-[#fbf9ee]" style={{ overflowWrap: "anywhere" }}>{account.verifiedWallet ?? "Not verified"}</span></p>
            <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
              <div>
                <label htmlFor="economy-withdraw-amount" className="block font-mono text-[11px] text-[#a9e9df]">Withdraw amount (integer base units)</label>
                <input id="economy-withdraw-amount" className="sunken-recess mt-1 min-h-11 w-full rounded-md px-3 font-mono text-sm text-white" inputMode="numeric" maxLength={78} value={amount} disabled={busy || !account.payments.enabled}
                  onChange={(event) => { setAmount(event.target.value); setRequestId(null); }} />
              </div>
              <button type="button" className="classic-btn min-h-11" disabled={busy || !account.payments.enabled || !account.verifiedWallet || !/^[1-9]\d{0,77}$/.test(amount)} onClick={() => void withdraw()}>{busy ? "Requesting…" : "Request withdrawal"}</button>
            </div>
            {/^[1-9]\d{0,77}$/.test(amount) ? (() => {
              const gross = BigInt(amount), fee = gross * BigInt(account.basket.platformWithdrawalFeeBps) / 10_000n;
              return <p className="font-mono text-xs text-[#8ef06a]" aria-live="polite">You receive <strong>{(gross - fee).toString()} base units</strong> after the {(account.basket.platformWithdrawalFeeBps / 100).toFixed(2)}% payout fee ({fee.toString()} base units).</p>;
            })() : null}
            <div>
              <h4 className="font-display text-sm text-[#fbf9ee] uppercase">Withdrawal history</h4>
              {!account.withdrawals.length ? <p className="mt-1 text-xs text-[#a9e9df]">No single-mint withdrawals recorded.</p> : (
                <ul className="mt-1 space-y-1 font-mono text-xs text-[#a9e9df]">{account.withdrawals.map((item) => <li key={item.id}><strong className="text-[#fbf9ee]">{item.amount} requested · {item.netAtoms} net · fee {item.feeAtoms} · {item.status}</strong> — {item.destination}{item.signature ? ` (${item.signature})` : ""}</li>)}</ul>
              )}
            </div>
          </div>
        </div>
      ) : <p className="mt-3 text-sm text-[#a9e9df]" role="status">Loading cleared winnings account…</p>}
      {error ? <p className="mt-3 text-xs text-[#ffb4a8]" role="alert">{error}</p> : null}
      <div className="mt-4">
        <SolanaWallet wagerAsset={account?.basket.assets[0]} />
      </div>
    </section>
  );
}
