import { useState } from "react";
import { getBasketMarketValues, syncMainnetSettlements, withdrawBasketFunds } from "@/lib/economy/account-api.ts";
import type { BasketAccountView } from "@/lib/economy/basket-account.server.ts";
import { parseBasketAmount } from "@/lib/economy/basket-values.ts";
import { formatUnits } from "@/lib/solana/network.ts";

export function BasketAccount({ account, verifiedWallet, enabled, onRefresh }: {
  account: BasketAccountView; verifiedWallet: string | null; enabled: boolean; onRefresh: () => void;
}) {
  const [selected, setSelected] = useState("");
  const [amount, setAmount] = useState("");
  const [requestId, setRequestId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [marks, setMarks] = useState<Awaited<ReturnType<typeof getBasketMarketValues>>>([]);
  const asset = account.assets.find(a => `${a.network}:${a.mint}` === selected) ?? account.assets[0];
  let atoms: string | null = null;
  try { if (asset) atoms = parseBasketAmount(amount, asset.decimals); } catch { /* Input is validated again on the server. */ }
  async function withdraw() {
    if (!asset || !atoms || !verifiedWallet || !enabled || busy || asset.network !== "mainnet-beta") return;
    setBusy(true); setError(null);
    const id = requestId ?? crypto.randomUUID(); setRequestId(id);
    try {
      await withdrawBasketFunds({ data: { requestId: id, network: "mainnet-beta", mint: asset.mint, amount: atoms, destination: verifiedWallet } });
      await syncMainnetSettlements().catch(() => null);
      setAmount(""); setRequestId(null); setMarks([]); onRefresh();
    } catch (err) { setError(err instanceof Error ? err.message : "Withdrawal status is uncertain. Refresh before retrying."); }
    finally { setBusy(false); }
  }
  async function refreshPrices() {
    setBusy(true); setError(null);
    try { setMarks(await getBasketMarketValues()); }
    catch (err) { setError(err instanceof Error ? err.message : "Current market values unavailable"); }
    finally { setBusy(false); }
  }
  return <section aria-label="Mixed-token payout wallet" className="my-5 border-y border-current py-4">
    <h3>Mixed-token payout wallet</h3>
    <p>Only verified, escrow-backed settlement claims appear here. You may receive any token in the game pool, not just your original deposit token. These balances are separate from Monopoly cash and the legacy single-mint account.</p>
    <p>Available payout reference: <strong>{account.availableReferenceUsd.display}</strong> at original accepted entry rates. This can include returned stake; it is not all net profit or feature-eligible winnings.</p>
    {!account.assets.length ? <p>No verified mixed-token payout balances yet.</p> : <>
      <ul aria-label="Available SPL payout balances">{account.assets.map(a => {
        const mark = marks.find(m => m.network === a.network && m.mint === a.mint && m.availableAtoms === a.availableAtoms);
        const fresh = mark?.status === "fresh" && mark.publishedAt !== null && Date.now() - mark.publishedAt <= 30_000;
        return <li className="my-3 break-words" key={`${a.network}:${a.mint}`}>
          <strong>{a.symbol}: {formatUnits(BigInt(a.availableAtoms), a.decimals)} available</strong>
          <p>{formatUnits(BigInt(a.reservedAtoms), a.decimals)} reserved · {formatUnits(BigInt(a.withdrawnAtoms), a.decimals)} withdrawn · entry-rate reference {a.availableReferenceUsd.display}</p>
          <p>Current market value: {fresh ? `${mark.currentUsd?.display} · observed ${new Date(mark.publishedAt!).toLocaleTimeString()}` : "unavailable / not refreshed"}. Entry-rate accounting is never repriced.</p>
          <small>{a.network} · {a.mint}</small>
        </li>;
      })}</ul>
      <button type="button" className="classic-btn classic-btn--tiny" disabled={busy} onClick={() => void refreshPrices()}>Refresh current market values</button>
      <label className="mt-3 block">Payout token
        <select aria-label="Payout token" className="sunken-recess min-h-11 w-full rounded-md px-2" disabled={busy || !enabled} value={asset ? `${asset.network}:${asset.mint}` : ""}
          onChange={event => { setSelected(event.target.value); setAmount(""); setRequestId(null); }}>
          {account.assets.map(a => <option key={`${a.network}:${a.mint}`} value={`${a.network}:${a.mint}`}>{a.symbol} · {a.mint}</option>)}
        </select>
      </label>
      <label className="mt-3 block">Quantity to withdraw ({asset?.symbol})
        <input aria-label="Token quantity to withdraw" className="sunken-recess min-h-11 w-full rounded-md px-2" inputMode="decimal" autoComplete="off" value={amount} disabled={busy || !enabled}
          onChange={event => { setAmount(event.target.value); setRequestId(null); }} />
      </label>
      <button type="button" className="classic-btn mt-3" disabled={busy || !enabled || !verifiedWallet || !asset || !atoms || BigInt(atoms) > BigInt(asset.availableAtoms)} onClick={() => void withdraw()}>Withdraw selected SPL token</button>
      {asset && atoms ? <p aria-live="polite">You receive <strong>{formatUnits(BigInt(atoms) - (BigInt(atoms) * BigInt(account.platformWithdrawalFeeBps) / 10_000n), asset.decimals)} {asset.symbol}</strong> after the {account.platformWithdrawalFeeBps / 100}% payout fee ({formatUnits(BigInt(atoms) * BigInt(account.platformWithdrawalFeeBps) / 10_000n, asset.decimals)} {asset.symbol}).</p> : null}
    </>}
    <p>Payout fee: <strong>{(account.platformWithdrawalFeeBps / 100).toFixed(2)}%</strong>, taken only when value leaves for a real-money wallet. Entering a wager is free and a win is credited to your in-game wallet in full. Network costs are separate. {!enabled ? "Real payouts remain disabled until the reviewed escrow verifier and signer are configured." : "Withdrawals go only to your verified linked Solana wallet."}</p>
    <h4>Mixed-token withdrawal history</h4>
    {!account.withdrawals.length ? <p>No mixed-token withdrawals.</p> : <ul>{account.withdrawals.map(w => <li className="break-words" key={w.id}>{formatUnits(BigInt(w.amount), w.decimals)} requested · {formatUnits(BigInt(w.netAtoms), w.decimals)} net · fee {formatUnits(BigInt(w.feeAtoms), w.decimals)} · {w.mint} · {w.status}{w.signature ? ` · ${w.signature}` : ""}</li>)}</ul>}
    {error ? <p role="alert" className="economy-error">{error}</p> : null}
  </section>;
}
