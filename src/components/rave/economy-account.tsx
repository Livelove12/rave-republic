import { useEffect, useRef, useState } from "react";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { buyEconomyFeature, getEconomyAccount, withdrawEconomyFunds } from "@/lib/economy/account-api.ts";
import { SolanaWallet } from "./solana-wallet.tsx";
import { BasketAccount } from "./basket-account.tsx";

type Account = Awaited<ReturnType<typeof getEconomyAccount>>;

export function EconomyAccount() {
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
    } catch (err) { setError(err instanceof Error ? err.message : "Purchase status is uncertain. Refresh before retrying."); }
    finally { setBusy(false); }
  }

  return (
    <section className="economy-panel" aria-labelledby="economy-account-title">
      <h2 id="economy-account-title">Verified winnings & rewards</h2>
      <p>Only independently verified token settlements can credit this account. Practice GC, virtual match cash, and host-reported wins do not qualify.</p>
      {isPending ? <p role="status">Checking sign-in…</p> : !user || user.isDevFallback ? (
        <p>Sign in to view your winnings account and verify a payout wallet. No token balance is created by signing in.</p>
      ) : account ? (
        <>
          <BasketAccount account={account.basket} verifiedWallet={account.verifiedWallet} enabled={account.payments.enabled} onRefresh={() => setRefresh(n => n + 1)} />
          <h3>Legacy single-mint account</h3>
          <dl className="economy-policy-split">
            <div><dt>Available token base units</dt><dd>{account.available}</dd></div>
            <div><dt>Played-through funds eligible for features</dt><dd>{account.eligibleWinnings}</dd></div>
            <div><dt>Reserved for pending withdrawals</dt><dd>{account.reserved}</dd></div>
          </dl>
          <p className="economy-note">Eligible funds are a restriction within available funds, not extra money: only money that has passed through a settled match — returned stake included — can buy cards, Banker tiers or staking positions. A fresh deposit, a cancelled-room refund or a practice credit does not qualify.</p>
          <p className="economy-note">Funded rewards are collected by the scheduled worker after five-hour checkpoints. No new revenue means no new reward. Withdrawal processing is separate.</p>
          <p className="economy-preview-banner">{account.payments.reason}</p>
          <h3>Use verified winnings</h3>
          {!account.features.length ? <p>No card prices or feature contracts are configured. Nothing can be purchased yet.</p> : (
            <ul>{account.features.map((feature) => <li key={`${feature.featureId}:${feature.configurationVersion}`}><strong>{feature.featureId} · {feature.price} base units</strong><p className="economy-note">Terms version: {feature.configurationVersion}</p><button type="button" className="classic-btn classic-btn--tiny" disabled={busy || !account.payments.enabled || !account.verifiedWallet} onClick={() => void buyFeature(feature)}>Use net winnings</button></li>)}</ul>
          )}
          {account.purchases.length ? <ul aria-label="Feature purchase history">{account.purchases.map((purchase) => <li key={purchase.id}>{purchase.featureId} · {purchase.amount} base units · {purchase.status}</li>)}</ul> : null}
          <p>Verified payout wallet: <span style={{ overflowWrap: "anywhere" }}>{account.verifiedWallet ?? "Not verified"}</span></p>
          <div className="economy-field">
            <label htmlFor="economy-withdraw-amount">Withdraw amount (integer token base units)</label>
            <input id="economy-withdraw-amount" inputMode="numeric" maxLength={78} value={amount} disabled={busy || !account.payments.enabled}
              onChange={(event) => { setAmount(event.target.value); setRequestId(null); }} />
          </div>
          <button type="button" className="classic-btn" disabled={busy || !account.payments.enabled || !account.verifiedWallet || !/^[1-9]\d{0,77}$/.test(amount)} onClick={() => void withdraw()}>{busy ? "Requesting…" : "Request withdrawal"}</button>
          {/^[1-9]\d{0,77}$/.test(amount) ? (() => {
            const gross = BigInt(amount), fee = gross * BigInt(account.basket.platformWithdrawalFeeBps) / 10_000n;
            return <p aria-live="polite">You receive <strong>{(gross - fee).toString()} base units</strong> after the {(account.basket.platformWithdrawalFeeBps / 100).toFixed(2)}% payout fee ({fee.toString()} base units).</p>;
          })() : null}
          <button type="button" className="classic-btn classic-btn--tiny" onClick={() => setRefresh((n) => n + 1)}>Refresh account</button>
          <h3>Withdrawal history</h3>
          <p className="economy-note">Payout fee: {(account.basket.platformWithdrawalFeeBps / 100).toFixed(2)}%, taken only when value leaves for a real-money wallet. Entering a wager is free and a verified win is credited in full. Network transaction costs are separate. This account is not the Monopoly cash balance or a combined multi-token pool.</p>
          {!account.withdrawals.length ? <p>No withdrawals. No payment has been submitted.</p> : (
            <ul>{account.withdrawals.map((item) => <li key={item.id}><strong>{item.amount} base units requested · {item.netAtoms} net · fee {item.feeAtoms} · {item.status}</strong><p className="economy-note">{item.destination}</p>{item.signature ? <p className="economy-note">Transaction: {item.signature}</p> : null}</li>)}</ul>
          )}
        </>
      ) : <p role="status">Loading winnings account…</p>}
      {error ? <p className="economy-error" role="alert">{error}</p> : null}
      <SolanaWallet wagerAsset={account?.basket.assets[0]} />
    </section>
  );
}
