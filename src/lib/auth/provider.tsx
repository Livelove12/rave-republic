import type { ReactNode } from "react";
import { GameWalletProvider } from "@/components/rave/game-wallet-provider";

/**
 * App-wide client provider mounted once near the root (in `src/routes/__root.tsx`):
 *
 *   <AuthProvider><Outlet /></AuthProvider>
 *
 * Better Auth's React client (`@/lib/auth/client`) needs NO context provider —
 * its `useSession()` works standalone. GameWalletProvider automatically syncs
 * the provider-held game wallet after sign-in, independently of the current route.
 */
export function AuthProvider({ children }: { children: ReactNode }) {
  return <GameWalletProvider>{children}</GameWalletProvider>;
}
