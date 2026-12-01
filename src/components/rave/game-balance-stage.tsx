import { Link } from "@tanstack/react-router";
import { ContextualHelp } from "@/components/rave/contextual-help.tsx";
import { useGameWallet } from "@/components/rave/game-wallet-provider";
import {
  computeInGamePortfolio,
  exactUsdToNumber,
} from "@/components/rave/game-wallet-holdings.ts";
import {
  ClearedAllowanceMeter,
  SolscanReceiptLink,
} from "@/components/rave/solscan-receipt-link.tsx";
import {
  AssetIcon,
  formatPct,
  formatUsd,
  formatUsdDelta,
  tokenDisplayName,
} from "@/components/rave/wallet-asset-icon.tsx";
import {
  sendFromEmbeddedWallet,
  type EmbeddedWalletOverviewPayload,
  type getBasketMarketValues,
} from "@/lib/economy/account-api.ts";
import type { BasketAccountView } from "@/lib/economy/basket-account.server.ts";
import type { ExactUsd } from "@/lib/economy/basket-values.ts";
import type { ApprovedWagerToken } from "@/lib/economy/wagers.server.ts";
import type { MatchHistoryEntry, WalletView } from "@/lib/rave/types.ts";
import { formatUnits, networkConfig, type SolanaNetwork } from "@/lib/solana/network.ts";
import { ArrowUpRight, Gamepad2, Landmark } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";

type BasketMark = Awaited<ReturnType<typeof getBasketMarketValues>>[number];

function shortRef(value: string): string {
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

function decimalToAtoms(raw: string, decimals: number): string | null {
  const cleaned = raw.trim();
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return null;
  const [whole = "0", frac = ""] = cleaned.split(".");
  if (frac.length > decimals) return null;
  const combined = `${whole}${frac.padEnd(decimals, "0")}`.replace(/^0+/, "");
  if (!combined || !/^[1-9]\d{0,19}$/.test(combined)) return null;
  return combined;
}

const ACTION_RECEIPT_LABEL: Record<string, string> = {
  match_payout: "Match Payout",
  exchange_trade: "Boardwalk Exchange Trade",
  exchange_instant_buy: "Boardwalk Instant Buy",
  exchange_bid_accept: "Boardwalk Bid Accepted",
  bank_right_buy: "Bank Right Purchase",
  mortgage_disburse: "Mortgage Disbursement",
  foreclosure: "Foreclosure Settlement",
  backing_bet: "Backing Escrow Stake",
  backing_payout: "Backing Settlement Payout",
  epoch_claim: "5h Epoch Rent Claim",
};

type MergedSplHolding = {
  key: string;
  network: SolanaNetwork;
  mint: string;
  symbol: string;
  name: string;
  decimals: number;
  house: boolean;
  availableAtoms: string;
  reservedAtoms: string;
  withdrawnAtoms: string;
  referenceUsd: ExactUsd | null;
  liveMark: BasketMark | null;
};

export function GameBalanceStage({
  accountSelector,
  wallet,
  basket,
  basketMarks,
  wlTokens,
  matches,
  embeddedOverview,
  connectedExternalAddress,
  onConnectExternalWallet,
  onEmbeddedTransferSuccess,
  isDevFallback,
  error,
}: {
  accountSelector: ReactNode;
  wallet: WalletView;
  basket: BasketAccountView | null;
  basketMarks: BasketMark[];
  wlTokens: ApprovedWagerToken[];
  matches: MatchHistoryEntry[];
  embeddedOverview?: EmbeddedWalletOverviewPayload | null;
  connectedExternalAddress?: string | null;
  onConnectExternalWallet?: () => void;
  onEmbeddedTransferSuccess?: () => void;
  isDevFallback: boolean;
  error: string | null;
}) {
  const gameWallet = useGameWallet();
  const [sendOpen, setSendOpen] = useState(false);
  const [sendMode, setSendMode] = useState<"connected_external" | "player">("connected_external");
  const [sendUsername, setSendUsername] = useState("");
  const [sendMint, setSendMint] = useState<string>(embeddedOverview?.primaryMint ?? "");
  const [sendAmountInput, setSendAmountInput] = useState("");
  const [sendBusy, setSendBusy] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sendSuccessTx, setSendSuccessTx] = useState<string | null>(null);
  const [sendSuccessLabel, setSendSuccessLabel] = useState<string | null>(null);

  let configuredNetwork: SolanaNetwork = embeddedOverview?.network ?? "devnet";
  if (!embeddedOverview?.network) {
    try {
      configuredNetwork = networkConfig(import.meta.env).network;
    } catch {
      configuredNetwork = "devnet";
    }
  }

  // Merge live on-chain SPL holdings from the user's embedded Solana wallet with allowlisted tokens.
  const rowsMap = new Map<string, MergedSplHolding>();
  for (const token of embeddedOverview?.tokens ?? []) {
    rowsMap.set(`${configuredNetwork}:${token.mint}`, {
      key: `${configuredNetwork}:${token.mint}`,
      network: configuredNetwork,
      mint: token.mint,
      symbol: token.symbol,
      name: token.name || tokenDisplayName(token.symbol),
      decimals: token.decimals,
      house: false,
      availableAtoms: token.amountAtoms,
      reservedAtoms: "0",
      withdrawnAtoms: "0",
      referenceUsd: null,
      liveMark: null,
    });
  }

  for (const asset of basket?.assets ?? []) {
    const key = `${asset.network}:${asset.mint}`;
    const existing = rowsMap.get(key);
    const mark =
      basketMarks.find(
        (m) =>
          m.network === asset.network &&
          m.mint === asset.mint &&
          m.availableAtoms === asset.availableAtoms,
      ) ?? null;
    if (existing) {
      existing.reservedAtoms = asset.reservedAtoms;
      existing.referenceUsd = existing.referenceUsd ?? asset.availableReferenceUsd;
      existing.liveMark = mark;
    } else {
      rowsMap.set(key, {
        key,
        network: asset.network,
        mint: asset.mint,
        symbol: asset.symbol,
        name: tokenDisplayName(asset.symbol),
        decimals: asset.decimals,
        house: false,
        availableAtoms: embeddedOverview?.liveRpcStatus === "ok" ? "0" : asset.availableAtoms,
        reservedAtoms: asset.reservedAtoms,
        withdrawnAtoms: asset.withdrawnAtoms,
        referenceUsd: asset.availableReferenceUsd,
        liveMark: mark,
      });
    }
  }

  for (const token of wlTokens) {
    if (token.network !== configuredNetwork) continue;
    const key = `${token.network}:${token.mint}`;
    const existing = rowsMap.get(key);
    if (existing) {
      existing.house = token.house;
    } else {
      rowsMap.set(key, {
        key,
        network: token.network,
        mint: token.mint,
        symbol: token.symbol,
        name: tokenDisplayName(token.symbol),
        decimals: token.decimals,
        house: token.house,
        availableAtoms: "0",
        reservedAtoms: "0",
        withdrawnAtoms: "0",
        referenceUsd: null,
        liveMark: null,
      });
    }
  }

  const splHoldings = [...rowsMap.values()];
  const { perfDeltaUsd, perfDeltaPct, hasReservedSpl, heroSplDisplay } = computeInGamePortfolio(
    splHoldings,
    basket,
  );
  const heroBalanceDisplay =
    embeddedOverview?.liveRpcStatus === "ok"
      ? embeddedOverview.totalOnChainUsdDisplay
      : heroSplDisplay;

  const walletReady = Boolean(embeddedOverview?.walletReady || gameWallet.state?.status === "ready");
  const activeSendMint =
    sendMint && splHoldings.some((h) => h.mint === sendMint)
      ? sendMint
      : embeddedOverview?.primaryMint || splHoldings[0]?.mint || "";
  const selectedSendHolding =
    splHoldings.find((h) => h.mint === activeSendMint) ?? splHoldings[0] ?? null;

  const gameWalletPill =
    gameWallet.state?.status === "ready"
      ? { label: "Self-Custody Ready", tone: "wallet-pill--ok" }
      : gameWallet.state && !gameWallet.state.providerConfigured
        ? { label: "Auto wallet: Off", tone: "" }
        : gameWallet.state?.status === "revoked"
          ? { label: "Auto wallet: Paused", tone: "wallet-pill--warn" }
          : gameWallet.failed || gameWallet.state?.status === "retry"
            ? { label: "Auto wallet: Retry", tone: "wallet-pill--warn" }
            : { label: "Auto wallet: Syncing", tone: "" };

  const onchainReceipts = embeddedOverview?.onchainReceipts ?? [];
  const hasActivity = onchainReceipts.length > 0 || matches.length > 0;
  const playerLabel = wallet.username ? `@${wallet.username}` : wallet.name;

  async function handleSend(e: FormEvent) {
    e.preventDefault();
    if (sendBusy || !walletReady || !selectedSendHolding) return;
    if (sendMode === "connected_external" && !connectedExternalAddress) {
      setSendError("Connect and verify your external wallet (Phantom / Solflare) first to send funds directly to it.");
      return;
    }
    const username = sendUsername.trim();
    if (sendMode === "player" && !username) {
      setSendError("Enter the player's @username.");
      return;
    }
    const atoms = decimalToAtoms(sendAmountInput, selectedSendHolding.decimals);
    if (!atoms) {
      setSendError(`Enter a valid ${selectedSendHolding.symbol} amount (up to ${selectedSendHolding.decimals} decimals).`);
      return;
    }
    setSendBusy(true);
    setSendError(null);
    setSendSuccessTx(null);
    setSendSuccessLabel(null);
    try {
      const mint = selectedSendHolding.mint;
      const decimals = selectedSendHolding.decimals;
      const res = await sendFromEmbeddedWallet({
        data:
          sendMode === "player"
            ? {
                target: { kind: "player", username },
                mint,
                amountAtoms: atoms,
                decimals,
                requestId: crypto.randomUUID(),
              }
            : {
                target: { kind: "connected_external" },
                mint,
                amountAtoms: atoms,
                decimals,
                requestId: crypto.randomUUID(),
              },
      });
      setSendSuccessTx(res.txSignature);
      setSendSuccessLabel(res.targetLabel);
      setSendAmountInput("");
      onEmbeddedTransferSuccess?.();
    } catch (err) {
      setSendError(
        err instanceof Error ? err.message : "Could not broadcast self-custody transfer.",
      );
    } finally {
      setSendBusy(false);
    }
  }

  return (
    <section className="classic-panel ext-wallet-shell p-5 sm:p-7" aria-label="Game Balance Wallet">
      {/* 1. Account selector + Game Wallet status */}
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {accountSelector}
          <ContextualHelp
            label="About Embedded Solana Wallet"
            title="Non-Custodial Embedded Wallet"
            summary="Your embedded Ed25519 Solana wallet holds live on-chain SPL tokens with 100% self-custody and zero withdrawal gate. Cleared match winnings also unlock Exchange, Rights, and Backing access."
            category="wallet"
            topic="game-balance-wallet"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {walletReady ? (
            <span
              className="wallet-pill wallet-pill--ok font-[family-name:var(--font-mono)]"
              data-testid="embedded-wallet-ready-pill"
            >
              Game Wallet Ready
            </span>
          ) : !isDevFallback && gameWalletPill.label !== "Self-Custody Ready" ? (
            <span className={`wallet-pill ${gameWalletPill.tone}`}>{gameWalletPill.label}</span>
          ) : (
            <span className="wallet-pill">In-game Solana</span>
          )}
        </div>
      </header>

      {/* 2. Live On-Chain Embedded Wallet Balance */}
      <div className="mt-5">
        <p className="font-[family-name:var(--font-mono)] text-[10px] tracking-[0.16em] text-[#a9e9df]/90 uppercase">
          Live On-Chain Embedded Wallet Balance
        </p>
        <p className="ext-hero-balance mt-0.5 tabular-nums" data-testid="embedded-hero-balance">
          {heroBalanceDisplay}
        </p>

        {/* 3. Live SOL / portfolio standing */}
        <div className="ext-perf-row mt-2.5">
          {perfDeltaUsd !== null && perfDeltaPct !== null ? (
            <>
              <span
                className={`font-[family-name:var(--font-mono)] text-sm font-semibold tabular-nums ${perfDeltaUsd >= 0 ? "ext-perf-value--up" : "ext-perf-value--down"}`}
              >
                {formatUsdDelta(perfDeltaUsd)}
              </span>
              <span
                className={`ext-perf-badge ${perfDeltaPct >= 0 ? "ext-perf-badge--up" : "ext-perf-badge--down"} tabular-nums`}
              >
                {formatPct(perfDeltaPct)}
              </span>
            </>
          ) : null}
          <p className="font-[family-name:var(--font-mono)] text-xs text-[#a9e9df]/90">
            {playerLabel} · {embeddedOverview ? `${embeddedOverview.solBalance} SOL · Zero Lockup` : "Self-Custody SPL"}
          </p>
          {hasReservedSpl ? (
            <span className="wallet-pill">In-flight match escrow</span>
          ) : null}
        </div>
      </div>

      {/* 4. Cleared Economy Allowance Meter inside .sunken-recess */}
      {!isDevFallback ? (
        <div className="mt-4">
          <ClearedAllowanceMeter
            onChainAtoms={embeddedOverview?.onChainPrimaryAtoms ?? "0"}
            clearedAllowanceAtoms={embeddedOverview?.clearedAllowanceAtoms ?? "0"}
            symbol={embeddedOverview?.primarySymbol ?? "USDC"}
            decimals={embeddedOverview?.primaryDecimals ?? 6}
            liveRpcStatus={embeddedOverview?.liveRpcStatus ?? "unprovisioned"}
          />
        </div>
      ) : null}

      {/* 5. Action row: Play, Economy, and self-custody Send */}
      <div className="ext-action-row mt-5 flex-wrap">
        <Link to="/" className="classic-btn classic-btn--green ext-action-pill gap-2">
          <Gamepad2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Play</span>
        </Link>
        <Link to="/economy" className="classic-btn ext-action-pill gap-2">
          <Landmark className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Economy</span>
        </Link>
        {!isDevFallback ? (
          <button
            type="button"
            className="classic-btn classic-btn--gold-orange ext-action-pill gap-2"
            disabled={!walletReady}
            onClick={() => {
              setSendOpen((prev) => !prev);
              setSendError(null);
            }}
            title="Send SPL to your connected external wallet or another player by @username"
            data-testid="open-external-send-btn"
          >
            <ArrowUpRight className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Send</span>
          </button>
        ) : null}
      </div>

      {/* Zero-Lockup Transfer Drawer */}
      {sendOpen && walletReady ? (
        <form
          onSubmit={(e) => void handleSend(e)}
          className="sunken-recess mt-4 space-y-3 rounded-lg border border-[#8ed8d1]/30 p-4"
          data-testid="external-self-custody-form"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="font-display text-sm tracking-wide text-[#fbf9ee] uppercase">
                Send In-Game SPL
              </h3>
              <p className="font-[family-name:var(--font-mono)] text-[11px] text-[#a9e9df]">
                Send to your own verified external wallet or directly to another player by @username. User-paid SOL gas · not relayer sponsored.
              </p>
            </div>
            <span className="wallet-pill wallet-pill--warn font-[family-name:var(--font-mono)]">User-Paid SOL Gas</span>
          </div>

          <div className="flex flex-wrap gap-2" role="group" aria-label="Send destination">
            <button
              type="button"
              className={`classic-btn classic-btn--tiny ${sendMode === "connected_external" ? "classic-btn--green" : ""}`}
              aria-pressed={sendMode === "connected_external"}
              onClick={() => {
                setSendMode("connected_external");
                setSendError(null);
              }}
            >
              My External Wallet
            </button>
            <button
              type="button"
              className={`classic-btn classic-btn--tiny ${sendMode === "player" ? "classic-btn--green" : ""}`}
              aria-pressed={sendMode === "player"}
              onClick={() => {
                setSendMode("player");
                setSendError(null);
              }}
            >
              Player (@username)
            </button>
          </div>

          {sendMode === "connected_external" ? (
            connectedExternalAddress ? (
              <div className="rounded border border-[#8ed8d1]/35 bg-[#072624] px-3 py-2 font-[family-name:var(--font-mono)] text-xs text-[#fbf9ee]">
                Connected external wallet: {shortRef(connectedExternalAddress)}
              </div>
            ) : (
              <div className="space-y-2 rounded border border-[#8ed8d1]/35 bg-[#072624] px-3 py-2">
                <p className="font-[family-name:var(--font-mono)] text-xs text-[#a9e9df]">
                  Connect and verify your external wallet (Phantom / Solflare) first to send funds directly to it.
                </p>
                <button
                  type="button"
                  className="classic-btn classic-btn--tiny"
                  onClick={() => onConnectExternalWallet?.()}
                >
                  Connect External Wallet
                </button>
              </div>
            )
          ) : (
            <div className="space-y-1">
              <label className="block">
                <span className="mb-1 block font-[family-name:var(--font-mono)] text-[10px] font-bold tracking-wider text-[#a9e9df] uppercase">
                  Player Username
                </span>
                <input
                  type="text"
                  value={sendUsername}
                  onChange={(e) => setSendUsername(e.target.value)}
                  placeholder="@username"
                  className="w-full rounded border border-[#8ed8d1]/35 bg-[#072624] px-3 py-2 font-[family-name:var(--font-mono)] text-xs text-[#fbf9ee] placeholder:text-[#a9e9df]/50"
                  required
                />
              </label>
              <p className="font-[family-name:var(--font-mono)] text-[11px] text-[#a9e9df]">
                Sends directly to another player's in-game wallet by @username.
              </p>
            </div>
          )}

          <label className="block">
            <span className="mb-1 block font-[family-name:var(--font-mono)] text-[10px] font-bold tracking-wider text-[#a9e9df] uppercase">
              Token &amp; Amount ({selectedSendHolding?.symbol ?? "USDC"})
            </span>
            <div className="flex gap-1.5">
              {splHoldings.length > 1 ? (
                <select
                  value={activeSendMint}
                  onChange={(e) => setSendMint(e.target.value)}
                  className="rounded border border-[#8ed8d1]/35 bg-[#072624] px-2 py-2 font-[family-name:var(--font-mono)] text-xs text-[#fbf9ee]"
                  aria-label="SPL token mint"
                >
                  {splHoldings.map((h) => (
                    <option key={h.mint} value={h.mint}>
                      {h.symbol}
                    </option>
                  ))}
                </select>
              ) : null}
              <input
                type="text"
                inputMode="decimal"
                value={sendAmountInput}
                onChange={(e) => setSendAmountInput(e.target.value)}
                placeholder="0.00"
                className="min-w-0 flex-1 rounded border border-[#8ed8d1]/35 bg-[#072624] px-3 py-2 font-[family-name:var(--font-mono)] text-xs text-[#fbf9ee] placeholder:text-[#a9e9df]/50"
                required
              />
            </div>
          </label>

          {sendError ? (
            <p className="font-[family-name:var(--font-mono)] text-xs text-[#ffb4a8]" role="alert">
              {sendError}
            </p>
          ) : null}

          {sendSuccessTx ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-[#7ee95b]/40 bg-[#0d2b18]/75 px-3 py-2 text-xs text-[#8ef06a]" role="status">
              <span>Transfer submitted to {sendSuccessLabel ?? "your destination"} on Solana.</span>
              <SolscanReceiptLink txSignature={sendSuccessTx} />
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2">
            <button
              type="button"
              className="classic-btn classic-btn--tiny"
              onClick={() => setSendOpen(false)}
            >
              Close
            </button>
            <button
              type="submit"
              className="classic-btn classic-btn--green classic-btn--tiny"
              disabled={
                sendBusy ||
                (sendMode === "connected_external" ? !connectedExternalAddress : !sendUsername.trim())
              }
            >
              {sendBusy
                ? "Signing & Sending…"
                : sendMode === "connected_external"
                  ? "Send to My Wallet"
                  : "Send to Player"}
            </button>
          </div>
        </form>
      ) : null}

      {error ? (
        <p className="mt-3 text-sm text-[#ffb4a8]" role="alert">
          {error}
        </p>
      ) : null}

      <hr className="ext-divider my-6" />

      {/* 6. Live On-Chain Embedded SPL Holdings */}
      <section aria-label="Game wallet holdings">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="account-label text-[11px]">Embedded wallet on-chain holdings</h2>
          <span className="font-[family-name:var(--font-mono)] text-[11px] text-[#a9e9df]/80">
            USDC, USDT &amp; WL SPL tokens
          </span>
        </div>

        <ul className="ext-list mt-2">
          {splHoldings.length === 0 ? (
            <li className="ext-row">
              <div className="min-w-0">
                <p className="font-display text-base tracking-wide text-[#fbf9ee] uppercase">
                  USDC / USDT / WL tokens
                </p>
                <p className="mt-0.5 text-xs text-[#a9e9df]/85">
                  Finish a Monopoly game room to receive SPL tokens directly in your embedded wallet.
                </p>
              </div>
              <span className="font-[family-name:var(--font-mono)] text-sm text-[#fbf9ee] tabular-nums">$0.00</span>
            </li>
          ) : (
            splHoldings.map((asset) => {
              const availableQty = formatUnits(BigInt(asset.availableAtoms), asset.decimals);
              const hasBalance = BigInt(asset.availableAtoms) > 0n;
              const hasReserved = BigInt(asset.reservedAtoms) > 0n;
              const reservedQty = hasReserved
                ? formatUnits(BigInt(asset.reservedAtoms), asset.decimals)
                : null;
              const liveUsdNum =
                asset.liveMark?.status === "fresh" && asset.liveMark.currentUsd
                  ? exactUsdToNumber(asset.liveMark.currentUsd)
                  : null;
              const refUsdNum = asset.referenceUsd ? exactUsdToNumber(asset.referenceUsd) : null;
              const assetDeltaPct =
                hasBalance && liveUsdNum !== null && refUsdNum !== null && refUsdNum > 0
                  ? ((liveUsdNum - refUsdNum) / refUsdNum) * 100
                  : null;

              const statusLabel = hasBalance
                ? "On-Chain"
                : hasReserved
                  ? "In-Flight"
                  : asset.house
                    ? "House WL"
                    : "WL · Ready";

              return (
                <li key={asset.key} className="ext-row">
                  <div className="flex min-w-0 items-center gap-3">
                    <AssetIcon ticker={asset.symbol} />
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="truncate font-display text-base tracking-wide text-[#fbf9ee] uppercase">
                          {asset.name}
                        </p>
                        <span className={`wallet-pill ${hasBalance ? "wallet-pill--ok" : ""}`}>
                          {statusLabel}
                        </span>
                      </div>
                      <p className="font-[family-name:var(--font-mono)] text-xs text-[#a9e9df]/90">
                        {asset.symbol} · {asset.network}
                      </p>
                    </div>
                  </div>

                  <div className="text-right">
                    <p className="font-[family-name:var(--font-mono)] text-sm font-semibold text-[#fbf9ee] tabular-nums">
                      {liveUsdNum !== null
                        ? formatUsd(liveUsdNum)
                        : asset.referenceUsd
                          ? asset.referenceUsd.display
                          : `${availableQty} ${asset.symbol}`}
                    </p>
                    <div className="mt-0.5 flex flex-wrap items-center justify-end gap-2 font-[family-name:var(--font-mono)] text-xs tabular-nums">
                      <span className="text-[#a9e9df]/90">
                        {availableQty} {asset.symbol}
                        {reservedQty ? ` · ${reservedQty} reserved` : ""}
                      </span>
                      {assetDeltaPct !== null ? (
                        <span className={assetDeltaPct >= 0 ? "ext-perf-value--up" : "ext-perf-value--down"}>
                          {formatPct(assetDeltaPct)}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </li>
              );
            })
          )}
        </ul>
      </section>

      <hr className="ext-divider my-6" />

      {/* 7. On-Chain Economy Receipts & Settled Match Activity */}
      <section aria-label="Game wallet activity">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="account-label text-[11px]">On-chain settlements &amp; match receipts</h2>
          <span className="font-[family-name:var(--font-mono)] text-[11px] text-[#a9e9df]/80">
            Solscan-verified receipts
          </span>
        </div>

        {!hasActivity ? (
          <p className="mt-3 py-2 text-sm text-[#a9e9df]/90">
            No on-chain settlement receipts yet. Finish a Monopoly game room to earn cleared SPL tokens directly into your wallet.
          </p>
        ) : (
          <ul className="ext-list mt-2">
            {onchainReceipts.slice(0, 10).map((r) => (
              <li key={r.receiptId} className="ext-row" data-testid={`onchain-receipt-${r.actionType}`}>
                <div className="min-w-0">
                  <p className="font-display text-sm tracking-wide text-[#fbf9ee] uppercase">
                    {ACTION_RECEIPT_LABEL[r.actionType] ?? r.actionType}
                  </p>
                  <p className="mt-0.5 flex flex-wrap items-center gap-2 font-[family-name:var(--font-mono)] text-xs text-[#a9e9df]/85">
                    <span>{BigInt(r.amountAtoms).toLocaleString()} atoms</span>
                    <span>·</span>
                    <SolscanReceiptLink txSignature={r.txSignature} />
                  </p>
                </div>
                <span className="wallet-pill wallet-pill--ok font-[family-name:var(--font-mono)]">
                  Slot {r.slot.toLocaleString()}
                </span>
              </li>
            ))}

            {matches.slice(0, 10).map((m) => {
              const statusLabel =
                m.status === "live"
                  ? "Live"
                  : m.won
                    ? "Won"
                    : m.forfeited
                      ? "Forfeited"
                      : m.rank
                        ? `#${m.rank}`
                        : "Settled";
              const pillClass = m.won ? "wallet-pill--ok" : m.forfeited ? "wallet-pill--warn" : "";

              return (
                <li key={m.matchId} className="ext-row">
                  <div className="min-w-0">
                    <p className="font-display text-sm tracking-wide text-[#fbf9ee] uppercase">
                      Room {m.roomId} · {m.stakeTier}
                    </p>
                    <p className="mt-0.5 break-words text-xs text-[#a9e9df]/90">
                      {m.players
                        .map((p) => `${p.name}${p.username ? ` (@${p.username})` : ""}${p.isBot ? " [Bot]" : ""}`)
                        .join(", ")}
                    </p>
                    <div className="mt-0.5 flex flex-wrap items-center gap-2 font-[family-name:var(--font-mono)] text-[11px] text-[#a9e9df]/75">
                      <time dateTime={m.endedAt ?? m.startedAt}>
                        {new Date(m.endedAt ?? m.startedAt).toLocaleString()}
                      </time>
                      {m.winnerName
                        ? `· Winner ${m.winnerName}${m.winnerUsername ? ` (@${m.winnerUsername})` : ""}`
                        : ""}
                      {m.payoutTxSignature ? <SolscanReceiptLink txSignature={m.payoutTxSignature} /> : null}
                    </div>
                  </div>

                  <div className="shrink-0 text-right">
                    <span className={`wallet-pill ${pillClass}`}>{statusLabel}</span>
                    {m.status === "live" ? (
                      <div className="mt-1">
                        <Link to="/play/$code" params={{ code: m.roomId }} className="text-xs text-[#c3f6f0] underline">
                          Rejoin
                        </Link>
                      </div>
                    ) : null}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </section>
  );
}
