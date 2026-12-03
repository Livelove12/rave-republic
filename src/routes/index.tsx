import { createFileRoute } from "@tanstack/react-router";
import { ClassicSkyline } from "@/components/game/classic/classic-chrome.tsx";
import { Table } from "@/components/game/table.tsx";
import { Landing } from "@/components/rave/landing.tsx";
import { Lobby } from "@/components/rave/lobby.tsx";
import { DemoSetup, type DemoConfig } from "@/components/rave/demo-setup.tsx";
import { Shell } from "@/components/rave/shell.tsx";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { localSelfId, useSession } from "@/lib/game/session.ts";
import { toEngineRules } from "@/components/rave/house-rules.tsx";
import { DEMO_STAKE } from "@/lib/rave/constants.ts";
import { getMyWallet } from "@/lib/rave/api.ts";
import type { WalletView } from "@/lib/rave/types.ts";
import { useEffect, useState } from "react";

export const Route = createFileRoute("/")({ component: Home });

function DashboardSkeleton() {
  return (
    <main className="mx-auto max-w-5xl space-y-5 px-3 py-5 sm:py-7" aria-busy="true" aria-label="Loading dashboard">
      <div className="classic-panel p-5 sm:p-7">
        <div className="dash-skeleton h-4 w-32 rounded" />
        <div className="dash-skeleton mt-3 h-10 w-64 rounded" />
        <div className="mt-5 flex flex-wrap gap-2.5">
          <div className="dash-skeleton h-12 w-36 rounded-lg" />
          <div className="dash-skeleton h-12 w-32 rounded-lg" />
        </div>
      </div>
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_280px]">
        <div className="classic-panel p-5">
          <div className="dash-skeleton h-8 w-48 rounded" />
          <div className="dash-skeleton mt-4 h-16 rounded-lg" />
          <div className="dash-skeleton mt-3 h-16 rounded-lg" />
        </div>
        <div className="classic-panel p-5">
          <div className="dash-skeleton h-6 w-28 rounded" />
          <div className="dash-skeleton mt-3 h-11 rounded-lg" />
        </div>
      </div>
    </main>
  );
}

function Home() {
  const { user, isPending } = useCurrentUserState();
  const userId = user?.id;
  const [wallet, setWallet] = useState<WalletView | null>(null);
  const [walletError, setWalletError] = useState<string | null>(null);
  const [walletAttempt, setWalletAttempt] = useState(0);
  const [demo, setDemo] = useState<DemoConfig | null>(null);
  const [setup, setSetup] = useState(false);
  const [onlineSetup, setOnlineSetup] = useState(false);
  const startSolo = useSession((s) => s.startSolo);
  const quit = useSession((s) => s.quit);

  useEffect(() => {
    setWallet(null);
    setWalletError(null);
    if (!userId) return;
    let active = true;
    void getMyWallet()
      .then((value) => {
        if (active) {
          setWallet(value);
          setWalletError(null);
        }
      })
      .catch((err) => {
        if (active) {
          setWallet(null);
          setWalletError(err instanceof Error ? err.message : "Could not load your account.");
        }
      });
    return () => {
      active = false;
    };
  }, [userId, walletAttempt]);

  function startDemo(config: DemoConfig) {
    const you = config.seats.find((s) => s.human) ?? config.seats[0]!;
    startSolo({
      selfId: localSelfId(),
      name: you.name || "Guest",
      token: you.token,
      wallet: "demo",
      bots: config.seats.filter((s) => !s.human).length,
      mode: "normal",
      houseRules: toEngineRules(config.rules),
      room: "DEMO",
      seats: config.seats,
    });
    setSetup(false);
    setDemo(config);
  }

  if (demo) {
    return (
      <Table
        demoStake={DEMO_STAKE}
        hotseat={demo.seats.filter((s) => s.human).length > 1}
        onQuit={() => {
          quit();
          setDemo(null);
        }}
      />
    );
  }

  if (setup) {
    return <DemoSetup onlineFirst={onlineSetup} onBack={() => setSetup(false)} onPlay={startDemo} />;
  }

  if (isPending) {
    return (
      <Shell>
        <DashboardSkeleton />
      </Shell>
    );
  }

  if (!user) {
    return (
      <div className="classic-screen relative min-h-dvh overflow-x-hidden">
        <ClassicSkyline />
        <div className="relative z-10">
          <Landing
            onDemo={() => {
              setOnlineSetup(false);
              setSetup(true);
            }}
            onCreate={() => {
              setOnlineSetup(true);
              setSetup(true);
            }}
          />
        </div>
      </div>
    );
  }

  if (walletError) {
    return (
      <Shell>
        <main className="mx-auto max-w-lg px-4 py-12">
          <section className="classic-panel p-6 text-center" role="alert">
            <p className="account-label text-[11px]">Account unavailable</p>
            <h1 className="account-title mt-1 text-2xl">Could not open dashboard</h1>
            <p className="mt-2 text-sm text-[#ffb4a8]">{walletError}</p>
            <button
              type="button"
              className="classic-btn classic-btn--green mt-4"
              onClick={() => setWalletAttempt((n) => n + 1)}
            >
              Retry
            </button>
          </section>
        </main>
      </Shell>
    );
  }

  if (!wallet) {
    return (
      <Shell>
        <DashboardSkeleton />
      </Shell>
    );
  }

  return (
    <Shell username={wallet.username}>
      <Lobby
        wallet={wallet}
        onWallet={setWallet}
        onCreatePractice={() => {
          setOnlineSetup(true);
          setSetup(true);
        }}
      />
    </Shell>
  );
}
