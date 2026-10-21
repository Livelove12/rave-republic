import { createFileRoute } from "@tanstack/react-router";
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

function Home() {
  const { user, isPending } = useCurrentUserState();
  const [wallet, setWallet] = useState<WalletView | null>(null);
  const [demo, setDemo] = useState<DemoConfig | null>(null);
  const [setup, setSetup] = useState(false);
  const startSolo = useSession((s) => s.startSolo);
  const quit = useSession((s) => s.quit);

  useEffect(() => {
    if (!user) {
      setWallet(null);
      return;
    }
    void getMyWallet()
      .then(setWallet)
      .catch(() => setWallet(null));
  }, [user]);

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
    return <DemoSetup onBack={() => setSetup(false)} onPlay={startDemo} />;
  }

  if (isPending) {
    return (
      <Shell>
        <div className="mx-auto max-w-6xl px-4 py-16">
          <div className="h-10 w-64 animate-pulse rounded bg-ink/10" />
          <div className="mt-6 h-40 animate-pulse rounded-2xl bg-ink/10" />
        </div>
      </Shell>
    );
  }

  if (!user) {
    return (
      <Shell>
        <Landing onDemo={() => setSetup(true)} />
      </Shell>
    );
  }

  if (!wallet) {
    return (
      <Shell>
        <div className="mx-auto max-w-6xl px-4 py-16">
          <p className="text-sm text-muted">Opening your account…</p>
        </div>
      </Shell>
    );
  }

  return (
    <Shell gc={wallet.gc}>
      <Lobby wallet={wallet} onWallet={setWallet} />
    </Shell>
  );
}
