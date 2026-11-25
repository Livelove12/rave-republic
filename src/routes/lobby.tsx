import { createFileRoute } from "@tanstack/react-router";
import { Table } from "@/components/game/table.tsx";
import { DedicatedLobby } from "@/components/rave/dedicated-lobby.tsx";
import { DemoSetup, type DemoConfig } from "@/components/rave/demo-setup.tsx";
import { toEngineRules } from "@/components/rave/house-rules.tsx";
import { Shell } from "@/components/rave/shell.tsx";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { localSelfId, useSession } from "@/lib/game/session.ts";
import { getMyWallet } from "@/lib/rave/api.ts";
import { DEMO_STAKE } from "@/lib/rave/constants.ts";
import type { WalletView } from "@/lib/rave/types.ts";
import { useEffect, useState } from "react";

export const Route = createFileRoute("/lobby")({ component: LobbyPage });

function LobbyPage() {
  const { user } = useCurrentUserState();
  const userId = user?.id;
  const [wallet, setWallet] = useState<WalletView | null>(null);
  const [demo, setDemo] = useState<DemoConfig | null>(null);
  const [setup, setSetup] = useState(false);

  const startSolo = useSession((s) => s.startSolo);
  const quit = useSession((s) => s.quit);

  useEffect(() => {
    setWallet(null);
    if (!userId) return;
    let active = true;
    void getMyWallet()
      .then((value) => {
        if (active) setWallet(value);
      })
      .catch(() => {
        if (active) setWallet(null);
      });
    return () => {
      active = false;
    };
  }, [userId]);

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
    return <DemoSetup onlineFirst onBack={() => setSetup(false)} onPlay={startDemo} />;
  }

  return (
    <Shell username={wallet?.username}>
      <DedicatedLobby
        wallet={wallet}
        onCreateDemo={() => setSetup(true)}
      />
    </Shell>
  );
}
