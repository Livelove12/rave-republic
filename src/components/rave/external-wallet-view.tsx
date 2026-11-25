import * as Dialog from "@radix-ui/react-dialog";
import { ContextualHelp } from "@/components/rave/contextual-help.tsx";
import type { ExternalWalletState } from "@/components/rave/use-external-wallet.ts";
import { AssetIcon, formatUsd, tokenDisplayName } from "@/components/rave/wallet-asset-icon.tsx";
import { WSOL_MINT } from "@/lib/solana/market-quotes.ts";
import { explorerAddress, explorerTx } from "@/lib/solana/network.ts";
import { Check, Copy, ExternalLink, Plus, RefreshCw, Send, ShieldCheck, Unplug, Wallet } from "lucide-react";
import { useState, type ReactNode } from "react";

function shortRef(value: string): string {
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

type AssetRow = {
  id: string;
  name: string;
  ticker: string;
  quantity: string | null;
  usdValue: number | null;
};

export function ExternalWalletView({
  ext,
  accountSelector,
  onSwitchToGame,
}: {
  ext: ExternalWalletState;
  accountSelector: ReactNode;
  onSwitchToGame: () => void;
}) {
  const [modalMode, setModalMode] = useState<"send" | "deposit" | null>(null);
  const [copied, setCopied] = useState(false);

  const network = ext.config?.network ?? "devnet";
  const networkLabel = network === "mainnet-beta" ? "Mainnet-Beta" : "Devnet";
  const isVerified = Boolean(ext.address && ext.verifiedWallet && ext.verifiedWallet === ext.address);

  // Build real asset rows from confirmed RPC balances + optional mainnet quotes.
  const holdings: AssetRow[] = [];
  if (ext.address) {
    const solQuote = ext.quotes[WSOL_MINT];
    const solQtyNum = ext.balances ? Number(ext.balances.sol) : NaN;
    const solUsd = solQuote && Number.isFinite(solQtyNum) ? solQtyNum * solQuote.usdPrice : null;
    holdings.push({
      id: "sol",
      name: "Solana",
      ticker: "SOL",
      quantity: ext.balances?.sol ?? null,
      usdValue: solUsd,
    });

    if (ext.tokenHoldings.length > 0) {
      for (const token of ext.tokenHoldings) {
        holdings.push({
          id: token.mint,
          name: token.name,
          ticker: token.symbol,
          quantity: token.quantity,
          usdValue: token.usdValue,
        });
      }
    } else if (ext.config?.mint) {
      const tokenQuote = ext.quotes[ext.config.mint];
      const tokenQtyNum = ext.balances?.token ? Number(ext.balances.token) : NaN;
      const tokenUsd = tokenQuote && Number.isFinite(tokenQtyNum) ? tokenQtyNum * tokenQuote.usdPrice : null;
      holdings.push({
        id: ext.config.mint,
        name: tokenDisplayName(ext.config.symbol),
        ticker: ext.config.symbol,
        quantity: ext.balances?.token ?? null,
        usdValue: tokenUsd,
      });
    }
  }

  const pricedHoldings = holdings.filter((h) => h.usdValue !== null);
  const hasUsdTotal = ext.quotesAvailable && pricedHoldings.length > 0 && ext.balances !== null;
  const totalUsd = hasUsdTotal ? pricedHoldings.reduce((sum, h) => sum + (h.usdValue ?? 0), 0) : null;

  async function copyAddress() {
    if (!ext.address || typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(ext.address);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div data-wallet-view="external">
      <section className="classic-panel ext-wallet-shell p-5 sm:p-7" aria-label="External Wallet">
        {/* 1. Account selector at the top */}
        <header className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {accountSelector}
            <ContextualHelp
              label="About External Wallet holdings"
              title="External Wallet"
              summary="Read-only view of SOL, USDC, USDT, and SPL tokens held in your outside Solana wallet."
              category="wallet"
              topic="external-wallet"
            />
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="wallet-pill">{networkLabel}</span>
            {ext.address ? (
              <>
                <button
                  type="button"
                  className="classic-btn classic-btn--tiny"
                  disabled={ext.busy}
                  aria-label="Refresh external wallet"
                  onClick={ext.refresh}
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${ext.busy ? "animate-spin" : ""}`} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="classic-btn classic-btn--tiny"
                  aria-label="Disconnect wallet"
                  onClick={() => void ext.disconnect()}
                >
                  <Unplug className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </>
            ) : (
              <button
                type="button"
                className="classic-btn classic-btn--tiny classic-btn--green"
                disabled={ext.busy || !!ext.configError}
                onClick={() => void ext.connect()}
              >
                {ext.busy ? "Connecting…" : "Connect wallet"}
              </button>
            )}
          </div>
        </header>

        {/* 2. Large outside-the-game balance immediately underneath */}
        <div className="mt-5">
          <p className="ext-hero-balance tabular-nums">
            {!ext.address
              ? "Not connected"
              : ext.balancesLoading && !ext.balances
                ? "Loading…"
                : totalUsd !== null
                  ? formatUsd(totalUsd)
                  : ext.balances
                    ? `${ext.balances.sol} SOL`
                    : "Unavailable"}
          </p>

          {/* 3. Clean outside-the-game status line (no external portfolio performance %) */}
          <div className="ext-perf-row mt-2.5">
            {ext.address ? (
              <p className="font-mono text-xs text-[#a9e9df]/90">
                {shortRef(ext.address)}
                {ext.balances ? ` · Slot ${ext.balances.slot}` : ""}
              </p>
            ) : (
              <p className="text-xs text-[#a9e9df]/90">
                Connect wallet to read outside-the-game balances and activity.
              </p>
            )}
          </div>
        </div>

        {/* 4. Two large rounded primary action buttons side by side: Send | Deposit */}
        <div className="ext-action-row mt-6">
          <button
            type="button"
            className="classic-btn classic-btn--green ext-action-pill gap-2"
            onClick={() => setModalMode("send")}
          >
            <Send className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Send</span>
          </button>
          <button
            type="button"
            className="classic-btn ext-action-pill gap-2"
            onClick={() => setModalMode("deposit")}
          >
            <Plus className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Deposit</span>
          </button>
        </div>

        {/* Minimal inline status / ownership verification bar */}
        {(ext.address || ext.verifiedWallet || ext.error || ext.configError || ext.proofStatus) ? (
          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex flex-wrap items-center gap-2">
              {ext.address ? (
                <button
                  type="button"
                  className="classic-btn classic-btn--tiny gap-1.5"
                  disabled={!ext.signedIn || ext.authPending || ext.proofPending || !!ext.configError}
                  onClick={() => void ext.verifyOwnership()}
                >
                  <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>{ext.proofPending ? "Verifying…" : isVerified ? "Ownership verified" : "Verify wallet ownership"}</span>
                </button>
              ) : null}
              {ext.verifiedWallet && ext.config ? (
                <a
                  href={explorerAddress(ext.verifiedWallet, ext.config.network)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-[#8ef06a] underline underline-offset-4"
                >
                  <span>Linked: {shortRef(ext.verifiedWallet)}</span>
                  <ExternalLink className="h-3 w-3" aria-hidden="true" />
                </a>
              ) : null}
            </div>

            {ext.address && ext.config ? (
              <a
                href={explorerAddress(ext.address, ext.config.network)}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 font-mono text-[#c3f6f0] underline underline-offset-4 hover:text-[#fbf9ee]"
              >
                <span>Explorer</span>
                <ExternalLink className="h-3 w-3" aria-hidden="true" />
              </a>
            ) : null}
          </div>
        ) : null}

        {ext.error || ext.configError ? (
          <p className="mt-3 text-sm text-[#ffb4a8]" role="alert">
            {ext.configError || ext.error}
          </p>
        ) : null}
        {ext.proofStatus ? (
          <p className="mt-2 break-words text-xs text-[#c3f6f0]" role="status">
            {ext.proofStatus}
          </p>
        ) : null}

        <hr className="ext-divider my-6" />

        {/* 5. External asset holdings underneath */}
        <section aria-label="Asset holdings">
          <div className="flex items-center justify-between gap-2">
            <h2 className="account-label text-[11px]">Asset holdings</h2>
            {ext.config ? <span className="font-mono text-[11px] text-[#a9e9df]/80">{networkLabel}</span> : null}
          </div>

          {!ext.address ? (
            <p className="mt-3 py-2 text-sm text-[#d9f3ec]">
              Connect your wallet above to view outside-the-game SOL and SPL token holdings.
            </p>
          ) : ext.balancesLoading && !ext.balances ? (
            <div className="mt-3 space-y-2.5" role="status" aria-label="Loading asset holdings">
              <div className="dash-skeleton h-14 rounded-lg" />
              <div className="dash-skeleton h-14 rounded-lg" />
            </div>
          ) : (
            <ul className="ext-list mt-2">
              {holdings.map((asset) => (
                <li key={asset.id} className="ext-row">
                  <div className="flex min-w-0 items-center gap-3">
                    <AssetIcon ticker={asset.ticker} />
                    <div className="min-w-0">
                      <p className="truncate font-display text-base tracking-wide text-[#fbf9ee] uppercase">
                        {asset.name}
                      </p>
                      <p className="font-mono text-xs text-[#a9e9df]/90">{asset.ticker}</p>
                    </div>
                  </div>

                  <div className="text-right">
                    <p className="font-mono text-sm font-semibold text-[#fbf9ee] tabular-nums">
                      {asset.usdValue !== null
                        ? formatUsd(asset.usdValue)
                        : asset.quantity !== null
                          ? `${asset.quantity} ${asset.ticker}`
                          : "—"}
                    </p>
                    {asset.usdValue !== null && asset.quantity !== null ? (
                      <p className="mt-0.5 font-mono text-xs text-[#a9e9df]/85 tabular-nums">
                        {asset.quantity} {asset.ticker}
                      </p>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <hr className="ext-divider my-6" />

        {/* 6. Transaction activity below the holdings */}
        <section aria-label="Transaction activity">
          <div className="flex items-center justify-between gap-2">
            <h2 className="account-label text-[11px]">Transaction activity</h2>
            {ext.address ? (
              <button
                type="button"
                className="text-xs text-[#a9e9df] underline underline-offset-4 hover:text-[#fbf9ee]"
                disabled={ext.txLoading}
                onClick={ext.refresh}
              >
                {ext.txLoading ? "Loading…" : "Refresh"}
              </button>
            ) : null}
          </div>

          {!ext.address ? (
            <p className="mt-3 py-2 text-sm text-[#a9e9df]/90">Connect wallet to see recent confirmed on-chain activity.</p>
          ) : ext.txError ? (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3 py-2 text-sm text-[#ffb4a8]" role="alert">
              <span>{ext.txError}</span>
              <button type="button" className="classic-btn classic-btn--tiny" onClick={ext.refresh}>
                Retry
              </button>
            </div>
          ) : ext.txLoading && ext.transactions.length === 0 ? (
            <div className="mt-3 space-y-2.5" role="status" aria-label="Loading transactions">
              <div className="dash-skeleton h-12 rounded-lg" />
              <div className="dash-skeleton h-12 rounded-lg" />
            </div>
          ) : ext.transactions.length === 0 ? (
            <p className="mt-3 py-2 text-sm text-[#a9e9df]/90">No recent transactions on {networkLabel}.</p>
          ) : (
            <ul className="ext-list mt-2">
              {ext.transactions.map((tx) => (
                <li key={tx.signature} className="ext-row">
                  <div className="min-w-0">
                    <p className="truncate font-display text-sm tracking-wide text-[#fbf9ee] uppercase">
                      {tx.memo ? "Memo transaction" : "Solana transaction"}
                    </p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-xs text-[#a9e9df]/90">
                      {ext.config ? (
                        <a
                          href={explorerTx(tx.signature, ext.config.network)}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-[#c3f6f0] underline underline-offset-2 hover:text-[#fbf9ee]"
                        >
                          <span>{shortRef(tx.signature)}</span>
                          <ExternalLink className="h-3 w-3 shrink-0" aria-hidden="true" />
                        </a>
                      ) : (
                        <span>{shortRef(tx.signature)}</span>
                      )}
                      {tx.memo ? <span className="max-w-44 truncate text-[#a9e9df]/70">· {tx.memo}</span> : null}
                    </p>
                  </div>

                  <div className="text-right">
                    <span className={`wallet-pill ${tx.ok ? "wallet-pill--ok" : "wallet-pill--warn"}`}>
                      {tx.ok ? "Confirmed" : "Failed"}
                    </span>
                    <p className="mt-1 font-mono text-[11px] text-[#a9e9df]/80">
                      {tx.blockTime ? new Date(tx.blockTime * 1000).toLocaleString() : `Slot ${tx.slot}`}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </section>

      {/* Safe Read-Only Action Dialog for Send / Deposit */}
      <Dialog.Root open={modalMode !== null} onOpenChange={(open) => { if (!open) setModalMode(null); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="classic-dialog-overlay" />
          <Dialog.Content className="classic-dialog-content classic-panel max-w-md p-5 sm:p-6">
            <div className="flex items-center justify-between gap-3 border-b border-[#8ed8d1]/30 pb-3">
              <div>
                <p className="account-label text-[10px]">External Wallet · {networkLabel}</p>
                <Dialog.Title className="account-title mt-0.5 text-2xl">
                  {modalMode === "send" ? "Send on-chain assets" : "Deposit to external wallet"}
                </Dialog.Title>
              </div>
              <Dialog.Close asChild>
                <button type="button" className="classic-btn classic-btn--tiny">
                  Close
                </button>
              </Dialog.Close>
            </div>

            {modalMode === "send" ? (
              <div className="mt-4 space-y-4 text-sm leading-relaxed text-[#d9f3ec]">
                <p>
                  Direct on-chain transfers from Rave Republic are not enabled. External wallet connections are read-only and never initiate asset transfers.
                </p>
                <p className="text-xs text-[#a9e9df]/90">
                  To inspect tokens earned through finished Monopoly matches, switch to your Game Balance Wallet.
                </p>
                <div className="flex flex-wrap justify-end gap-2 pt-1">
                  <button
                    type="button"
                    className="classic-btn classic-btn--green"
                    onClick={() => {
                      setModalMode(null);
                      onSwitchToGame();
                    }}
                  >
                    Switch to Game Balance Wallet
                  </button>
                </div>
              </div>
            ) : (
              <div className="mt-4 space-y-4 text-sm leading-relaxed text-[#d9f3ec]">
                {ext.address ? (
                  <>
                    <p>Your connected outside-the-game Solana address on {networkLabel}:</p>
                    <div className="account-panel-inset rounded-lg p-3">
                      <p className="break-all font-mono text-xs text-[#fbf9ee]">{ext.address}</p>
                    </div>
                    <p className="text-xs text-[#a9e9df]/90">
                      This displays your external wallet address. Receiving tokens here stays outside the game and does not add tokens to your Game Balance Wallet.
                    </p>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <button type="button" className="classic-btn classic-btn--green gap-1.5" onClick={() => void copyAddress()}>
                        {copied ? <Check className="h-4 w-4" aria-hidden="true" /> : <Copy className="h-4 w-4" aria-hidden="true" />}
                        <span>{copied ? "Copied" : "Copy address"}</span>
                      </button>
                      {ext.config ? (
                        <a
                          href={explorerAddress(ext.address, ext.config.network)}
                          target="_blank"
                          rel="noreferrer"
                          className="classic-btn gap-1.5"
                        >
                          <span>Explorer</span>
                          <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                        </a>
                      ) : null}
                    </div>
                  </>
                ) : (
                  <>
                    <p>Connect your Solana wallet to view and copy its public receiving address.</p>
                    <div className="flex justify-end pt-1">
                      <button
                        type="button"
                        className="classic-btn classic-btn--green gap-1.5"
                        disabled={ext.busy || !!ext.configError}
                        onClick={() => void ext.connect()}
                      >
                        <Wallet className="h-4 w-4" aria-hidden="true" />
                        <span>{ext.busy ? "Connecting…" : "Connect wallet"}</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}
