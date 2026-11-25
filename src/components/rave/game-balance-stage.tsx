import { Link } from "@tanstack/react-router";
import { ContextualHelp } from "@/components/rave/contextual-help.tsx";
import { useGameWallet } from "@/components/rave/game-wallet-provider";
import {
  computeInGamePortfolio,
  exactUsdToNumber,
  formatWithdrawalStatus,
} from "@/components/rave/game-wallet-holdings.ts";
import {
  AssetIcon,
  formatPct,
  formatUsd,
  formatUsdDelta,
  tokenDisplayName,
} from "@/components/rave/wallet-asset-icon.tsx";
import type { getBasketMarketValues } from "@/lib/economy/account-api.ts";
import type { BasketAccountView } from "@/lib/economy/basket-account.server.ts";
import type { ExactUsd } from "@/lib/economy/basket-values.ts";
import type { ApprovedWagerToken } from "@/lib/economy/wagers.server.ts";
import type { MatchHistoryEntry, WalletView } from "@/lib/rave/types.ts";
import { explorerTx, formatUnits, networkConfig, type SolanaNetwork } from "@/lib/solana/network.ts";
import { ExternalLink, Gamepad2, Landmark } from "lucide-react";
import type { ReactNode } from "react";

type BasketMark = Awaited<ReturnType<typeof getBasketMarketValues>>[number];

function shortRef(value: string): string {
  return `${value.slice(0, 6)}…${value.slice(-4)}`;
}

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
  isDevFallback,
  error,
}: {
  accountSelector: ReactNode;
  wallet: WalletView;
  basket: BasketAccountView | null;
  basketMarks: BasketMark[];
  wlTokens: ApprovedWagerToken[];
  matches: MatchHistoryEntry[];
  isDevFallback: boolean;
  error: string | null;
}) {
  const gameWallet = useGameWallet();

  let configuredNetwork: SolanaNetwork = "devnet";
  try {
    configuredNetwork = networkConfig(import.meta.env).network;
  } catch {
    configuredNetwork = "devnet";
  }

  // Merge allowlisted SPL tokens earned through finished Monopoly matches.
  const rowsMap = new Map<string, MergedSplHolding>();
  for (const asset of basket?.assets ?? []) {
    const mark =
      basketMarks.find(
        (m) =>
          m.network === asset.network &&
          m.mint === asset.mint &&
          m.availableAtoms === asset.availableAtoms,
      ) ?? null;
    rowsMap.set(`${asset.network}:${asset.mint}`, {
      key: `${asset.network}:${asset.mint}`,
      network: asset.network,
      mint: asset.mint,
      symbol: asset.symbol,
      name: tokenDisplayName(asset.symbol),
      decimals: asset.decimals,
      house: false,
      availableAtoms: asset.availableAtoms,
      reservedAtoms: asset.reservedAtoms,
      withdrawnAtoms: asset.withdrawnAtoms,
      referenceUsd: asset.availableReferenceUsd,
      liveMark: mark,
    });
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

  const gameWalletPill =
    gameWallet.state?.status === "ready"
      ? { label: "Auto wallet: Ready", tone: "wallet-pill--ok" }
      : gameWallet.state && !gameWallet.state.providerConfigured
        ? { label: "Auto wallet: Off", tone: "" }
        : gameWallet.state?.status === "revoked"
          ? { label: "Auto wallet: Paused", tone: "wallet-pill--warn" }
          : gameWallet.failed || gameWallet.state?.status === "retry"
            ? { label: "Auto wallet: Retry", tone: "wallet-pill--warn" }
            : { label: "Auto wallet: Syncing", tone: "" };

  const withdrawals = basket?.withdrawals ?? [];
  const hasActivity = withdrawals.length > 0 || matches.length > 0;
  const playerLabel = wallet.username ? `@${wallet.username}` : wallet.name;

  return (
    <section className="classic-panel ext-wallet-shell p-5 sm:p-7" aria-label="Game Balance Wallet">
      {/* 1. Account selector at top (no Refresh button) */}
      <header className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {accountSelector}
          <ContextualHelp
            label="About Game Balance Wallet"
            title="Game Balance Wallet"
            summary="Holds allowlisted USDC, USDT, and WL tokens settled from finished Monopoly matches. Outside funds never mix in here."
            category="wallet"
            topic="game-balance-wallet"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {!isDevFallback && gameWalletPill.label !== "Auto wallet: Ready" ? (
            <span className={`wallet-pill ${gameWalletPill.tone}`}>{gameWalletPill.label}</span>
          ) : (
            <span className="wallet-pill">In-game Solana</span>
          )}
        </div>
      </header>

      {/* 2. Prominent in-game SPL portfolio balance */}
      <div className="mt-5">
        <p className="ext-hero-balance tabular-nums">{heroSplDisplay}</p>

        {/* 3. In-game portfolio performance & grounded game-room entry status */}
        <div className="ext-perf-row mt-2.5">
          {perfDeltaUsd !== null && perfDeltaPct !== null ? (
            <>
              <span
                className={`font-mono text-sm font-semibold tabular-nums ${perfDeltaUsd >= 0 ? "ext-perf-value--up" : "ext-perf-value--down"}`}
              >
                {formatUsdDelta(perfDeltaUsd)}
              </span>
              <span
                className={`ext-perf-badge ${perfDeltaPct >= 0 ? "ext-perf-badge--up" : "ext-perf-badge--down"} tabular-nums`}
              >
                {formatPct(perfDeltaPct)}
              </span>
              <span className="font-mono text-xs text-[#a9e9df]/85">· vs match entry</span>
            </>
          ) : null}
          <p className="font-mono text-xs text-[#a9e9df]/90">
            {playerLabel} · Match-settled SPL
          </p>
          {hasReservedSpl ? (
            <span className="wallet-pill">Reserved payout pending</span>
          ) : null}
        </div>
      </div>

      {/* 4. Two equal-width rounded primary action buttons side by side */}
      <div className="ext-action-row mt-6">
        <Link to="/" className="classic-btn classic-btn--green ext-action-pill gap-2">
          <Gamepad2 className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Play</span>
        </Link>
        <Link to="/economy" className="classic-btn ext-action-pill gap-2">
          <Landmark className="h-4 w-4 shrink-0" aria-hidden="true" />
          <span>Economy</span>
        </Link>
      </div>

      {error ? (
        <p className="mt-3 text-sm text-[#ffb4a8]" role="alert">
          {error}
        </p>
      ) : null}

      <hr className="ext-divider my-6" />

      {/* 5. In-game SPL holdings earned through finished Monopoly matches */}
      <section aria-label="Game wallet holdings">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="account-label text-[11px]">Game wallet holdings</h2>
          <span className="font-mono text-[11px] text-[#a9e9df]/80">USDC, USDT &amp; WL tokens</span>
        </div>

        <ul className="ext-list mt-2">
          {splHoldings.length === 0 ? (
            <li className="ext-row">
              <div className="min-w-0">
                <p className="font-display text-base tracking-wide text-[#fbf9ee] uppercase">
                  USDC / USDT / WL tokens
                </p>
                <p className="mt-0.5 text-xs text-[#a9e9df]/85">
                  Finish a Monopoly game room to earn allowlisted SPL tokens into this wallet.
                </p>
              </div>
              <span className="font-mono text-sm text-[#fbf9ee] tabular-nums">$0.00</span>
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
                ? "Won"
                : hasReserved
                  ? "Reserved"
                  : asset.house
                    ? "House WL"
                    : "WL · Allowed";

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
                      <p className="font-mono text-xs text-[#a9e9df]/90">
                        {asset.symbol} · {asset.network}
                      </p>
                    </div>
                  </div>

                  <div className="text-right">
                    <p className="font-mono text-sm font-semibold text-[#fbf9ee] tabular-nums">
                      {liveUsdNum !== null
                        ? formatUsd(liveUsdNum)
                        : asset.referenceUsd
                          ? asset.referenceUsd.display
                          : `${availableQty} ${asset.symbol}`}
                    </p>
                    <div className="mt-0.5 flex flex-wrap items-center justify-end gap-2 font-mono text-xs tabular-nums">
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

      {/* 6. Game wallet activity (finished game rooms & SPL payouts only) */}
      <section aria-label="Game wallet activity">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="account-label text-[11px]">Game wallet activity</h2>
          <span className="font-mono text-[11px] text-[#a9e9df]/80">Finished games &amp; payouts</span>
        </div>

        {!hasActivity ? (
          <p className="mt-3 py-2 text-sm text-[#a9e9df]/90">
            No game wallet activity yet. Finish a Monopoly game room to earn tokens into this wallet.
          </p>
        ) : (
          <ul className="ext-list mt-2">
            {withdrawals.slice(0, 8).map((w) => {
              const ws = formatWithdrawalStatus(w.status);
              const pillClass =
                ws.tone === "ok"
                  ? "wallet-pill--ok"
                  : ws.tone === "warn"
                    ? "wallet-pill--warn"
                    : "";
              return (
                <li key={`w-${w.id}`} className="ext-row">
                  <div className="min-w-0">
                    <p className="font-display text-sm tracking-wide text-[#fbf9ee] uppercase">
                      SPL payout · {formatUnits(BigInt(w.netAtoms), w.decimals)} net
                    </p>
                    <p className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-xs text-[#a9e9df]/85">
                      <span>To {shortRef(w.destination)}</span>
                      {w.signature ? (
                        <a
                          href={explorerTx(w.signature, w.network)}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-[#c3f6f0] underline"
                        >
                          <span>{shortRef(w.signature)}</span>
                          <ExternalLink className="h-3 w-3" aria-hidden="true" />
                        </a>
                      ) : null}
                    </p>
                  </div>
                  <span className={`wallet-pill ${pillClass}`}>{ws.label}</span>
                </li>
              );
            })}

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
                    <p className="mt-0.5 font-mono text-[11px] text-[#a9e9df]/75">
                      <time dateTime={m.endedAt ?? m.startedAt}>
                        {new Date(m.endedAt ?? m.startedAt).toLocaleString()}
                      </time>
                      {m.winnerName
                        ? ` · Winner ${m.winnerName}${m.winnerUsername ? ` (@${m.winnerUsername})` : ""}`
                        : ""}
                    </p>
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
