import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { syncMyGameWallet } from "@/lib/player/embedded-wallet-api";
import type { GameWalletState } from "@/lib/player/embedded-wallets.server";

type WalletContext = { state: GameWalletState | null; failed: boolean; retry: () => void };
const Context = createContext<WalletContext>({ state: null, failed: false, retry: () => {} });
export const useGameWallet = () => useContext(Context);

/** One bootstrap for the whole app, not a wallet-page-only creation flow. */
export function GameWalletProvider({ children }: { children: ReactNode }) {
  const { user, isPending } = useCurrentUserState();
  const playerId = !isPending && user && !user.isDevFallback ? user.playerId : null;
  const [result, setResult] = useState<{ playerId: string; state: GameWalletState | null; failed: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!playerId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function sync() {
      try {
        const state = await syncMyGameWallet();
        if (disposed) return;
        setResult({ playerId: playerId!, state, failed: false });
        if (state.providerConfigured && ["pending", "retry", "provisioning"].includes(state.status)) timer = setTimeout(sync, 65_000);
      } catch {
        if (!disposed) setResult({ playerId: playerId!, state: null, failed: true });
      }
    }
    void sync();
    return () => { disposed = true; if (timer) clearTimeout(timer); };
  }, [playerId, attempt]);
  // Never show a previous player's state during signout or an account switch.
  const current = result?.playerId === playerId ? result : null;
  return <Context.Provider value={{ state: current?.state ?? null, failed: current?.failed ?? false, retry: () => setAttempt(n => n + 1) }}>{children}</Context.Provider>;
}
