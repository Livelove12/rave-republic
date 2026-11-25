import { createFileRoute, Link } from "@tanstack/react-router";
import { EmbeddedWallet } from "@/components/rave/embedded-wallet";
import { ExternalWalletView } from "@/components/rave/external-wallet-view.tsx";
import { GameBalanceStage } from "@/components/rave/game-balance-stage.tsx";
import { PlayerIdentity } from "@/components/rave/player-identity";
import { Shell } from "@/components/rave/shell.tsx";
import { SignInSettings } from "@/components/rave/sign-in-settings";
import { useExternalWallet } from "@/components/rave/use-external-wallet.ts";
import { WalletAccountSelector, type WalletAccountKind } from "@/components/rave/wallet-account-selector.tsx";
import { RedirectToSignIn } from "@/lib/auth/gates";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { getBasketMarketValues, getEconomyAccount, syncMainnetSettlements } from "@/lib/economy/account-api.ts";
import type { BasketAccountView } from "@/lib/economy/basket-account.server.ts";
import { getWagerConfiguration } from "@/lib/economy/wager-api.ts";
import type { ApprovedWagerToken } from "@/lib/economy/wagers.server.ts";
import { getMyWallet, listMyMatchHistory } from "@/lib/rave/api.ts";
import type { MatchHistoryEntry, WalletView } from "@/lib/rave/types.ts";
import { useCallback, useEffect, useState } from "react";

export const Route = createFileRoute("/wallet")({ component: WalletPage });

function shortAddress(address: string): string {
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function WalletPage() {
  const { user, isPending } = useCurrentUserState();
  const userId = user?.id;
  const isDevFallback = Boolean(user?.isDevFallback);
  const [activeAccount, setActiveAccount] = useState<WalletAccountKind>("game");
  const ext = useExternalWallet({ enabled: activeAccount === "external" });
  const [wallet, setWallet] = useState<WalletView | null>(null);
  const [basket, setBasket] = useState<BasketAccountView | null>(null);
  const [basketMarks, setBasketMarks] = useState<Awaited<ReturnType<typeof getBasketMarketValues>>>([]);
  const [wlTokens, setWlTokens] = useState<ApprovedWagerToken[]>([]);
  const [matches, setMatches] = useState<MatchHistoryEntry[]>([]);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const param = new URLSearchParams(window.location.search).get("account");
    if (param === "external" || param === "game") {
      setActiveAccount(param);
    }
  }, []);

  const switchAccount = useCallback((next: WalletAccountKind) => {
    setActiveAccount(next);
    const url = new URL(window.location.href);
    if (next === "external") url.searchParams.set("account", "external");
    else url.searchParams.delete("account");
    window.history.replaceState(null, "", url.pathname + url.search);
  }, []);

  const loadGameBalanceData = useCallback(async () => {
    const [loadedWallet, history, economyRes, wagerCfgRes] = await Promise.all([
      getMyWallet(),
      listMyMatchHistory(),
      isDevFallback ? Promise.resolve(null) : getEconomyAccount().catch(() => null),
      isDevFallback ? Promise.resolve(null) : getWagerConfiguration().catch(() => null),
    ]);
    const nextBasket = economyRes?.basket ?? null;
    const nextTokens = wagerCfgRes?.tokens ?? [];
    return { loadedWallet, history, nextBasket, nextTokens };
  }, [isDevFallback]);

  const applyLoadedData = useCallback(
    (data: Awaited<ReturnType<typeof loadGameBalanceData>>) => {
      setWallet(data.loadedWallet);
      setBasket(data.nextBasket);
      setWlTokens(data.nextTokens);
      setMatches(data.history);
    },
    [],
  );

  useEffect(() => {
    if (!userId) return;
    let active = true;
    setWallet(null);
    setBasket(null);
    setBasketMarks([]);
    setWlTokens([]);
    setMatches([]);
    setErr(null);
    void loadGameBalanceData()
      .then((data) => {
        if (!active) return;
        applyLoadedData(data);
        if (isDevFallback) return;

        if (data.nextBasket && data.nextBasket.assets.length > 0) {
          void getBasketMarketValues()
            .then((marks) => {
              if (active && marks.length > 0) setBasketMarks(marks);
            })
            .catch(() => {});
        }

        void syncMainnetSettlements()
          .then(async (syncRes) => {
            if (!active || !syncRes?.synced || syncRes.confirmed <= 0) return;
            const [refreshedEco, refreshedMarks] = await Promise.all([
              getEconomyAccount().catch(() => null),
              getBasketMarketValues().catch(() => []),
            ]);
            if (!active) return;
            if (refreshedEco?.basket) setBasket(refreshedEco.basket);
            if (refreshedMarks.length > 0) setBasketMarks(refreshedMarks);
          })
          .catch(() => {});
      })
      .catch((e: unknown) => {
        if (active) setErr(e instanceof Error ? e.message : "Could not load your wallet. Please try again.");
      });
    return () => {
      active = false;
    };
  }, [userId, isDevFallback, loadGameBalanceData, applyLoadedData]);

  async function retryLoadWallet() {
    setErr(null);
    try {
      const data = await loadGameBalanceData();
      applyLoadedData(data);
    } catch (e: unknown) {
      setErr(e instanceof Error ? e.message : "Could not load your wallet. Please try again.");
    }
  }

  if (isPending) {
    return (
      <Shell>
        <main className="mx-auto max-w-3xl px-4 py-10" aria-busy="true">
          <div className="classic-panel wallet-stage p-5 sm:p-6">
            <div className="dash-skeleton h-8 w-52 rounded-lg" />
            <div className="dash-skeleton mt-4 h-12 w-40 rounded-lg" />
            <div className="wallet-action-row mt-5">
              <div className="dash-skeleton h-11 rounded-lg" />
              <div className="dash-skeleton h-11 rounded-lg" />
            </div>
          </div>
        </main>
      </Shell>
    );
  }

  if (!user) return <RedirectToSignIn />;

  if (!wallet) {
    return (
      <Shell>
        <main className="mx-auto max-w-3xl px-4 py-10">
          {err ? (
            <section className="classic-panel p-6 text-center" role="alert">
              <p className="text-sm text-[#ffb4a8]">{err}</p>
              <button
                type="button"
                className="classic-btn classic-btn--green mt-4"
                onClick={() => void retryLoadWallet()}
              >
                Retry
              </button>
            </section>
          ) : (
            <div className="classic-panel wallet-stage p-5 sm:p-6" role="status" aria-busy="true">
              <p className="text-sm text-[#d9f3ec]">Opening wallet…</p>
            </div>
          )}
        </main>
      </Shell>
    );
  }

  const networkLabel = ext.config?.network === "mainnet-beta" ? "Mainnet-Beta" : "Devnet";

  const selectorNode = (
    <WalletAccountSelector
      value={activeAccount}
      onChange={switchAccount}
      gameSubtitle={wallet.username ? `@${wallet.username}` : wallet.name}
      externalSubtitle={ext.address ? shortAddress(ext.address) : "Not connected"}
      externalNetwork={networkLabel}
    />
  );

  return (
    <Shell username={wallet.username} backdrop="felt">
      <main className="mx-auto max-w-3xl px-4 py-8 sm:py-10">
        {activeAccount === "game" ? (
          <div data-wallet-view="game">
            <GameBalanceStage
              accountSelector={selectorNode}
              wallet={wallet}
              basket={basket}
              basketMarks={basketMarks}
              wlTokens={wlTokens}
              matches={matches}
              isDevFallback={user.isDevFallback}
              error={err}
            />

            {!user.isDevFallback && <EmbeddedWallet />}

            <details className="classic-panel wallet-details mt-5 p-5 sm:px-7">
              <summary className="wallet-details-summary">
                <span>Account &amp; standing</span>
                <span className="font-mono text-xs text-[#a9e9df]/85">
                  {wallet.wins}W · {wallet.totalGames}G · Rep {wallet.reputation}
                </span>
              </summary>

              <div className="mt-5 space-y-6">
                <section aria-label="Player standing">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="account-label text-[11px]">Player standing</h2>
                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      <Link to="/profile" className="text-[#c3f6f0] underline underline-offset-4 hover:text-[#fbf9ee]">
                        Open Profile
                      </Link>
                      <Link to="/settings" className="text-[#c3f6f0] underline underline-offset-4 hover:text-[#fbf9ee]">
                        Settings
                      </Link>
                    </div>
                  </div>
                  <dl className="mt-3 grid grid-cols-3 gap-3 text-sm">
                    <div>
                      <dt className="text-xs text-muted">Games</dt>
                      <dd className="font-display text-gold tabular-nums">{wallet.totalGames}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted">Wins</dt>
                      <dd className="font-display text-gold tabular-nums">{wallet.wins}</dd>
                    </div>
                    <div>
                      <dt className="text-xs text-muted">Rep</dt>
                      <dd className="font-display text-gold tabular-nums">{wallet.reputation}</dd>
                    </div>
                  </dl>
                </section>

                {!user.isDevFallback ? (
                  <>
                    <PlayerIdentity
                      key={`profile-${user.id}`}
                      onUsernameChanged={(next) =>
                        setWallet((current) => (current ? { ...current, username: next } : current))
                      }
                    />
                    <SignInSettings key={`auth-${user.id}`} />
                  </>
                ) : null}
              </div>
            </details>
          </div>
        ) : (
          <ExternalWalletView
            ext={ext}
            accountSelector={selectorNode}
            onSwitchToGame={() => switchAccount("game")}
          />
        )}

        <footer className="classic-page-foot">
          <p className="mt-6 text-xs leading-relaxed text-muted">
            {activeAccount === "game"
              ? "Match-settled SPL holdings only · Demo play stays free and separate."
              : "Outside-the-game Solana RPC balances · Separate from your Game Balance Wallet."}{" "}
            <Link
              to="/help"
              search={{ category: "wallet" }}
              className="font-semibold text-[#0c3e3b] underline underline-offset-4 hover:text-[#171717]"
            >
              Wallet guide
            </Link>
          </p>
          <Link to="/" className="mt-4 inline-flex min-h-11 items-center text-xs tracking-[0.2em] text-muted uppercase">
            Back to the floor
          </Link>
        </footer>
      </main>
    </Shell>
  );
}
