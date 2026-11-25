import { createFileRoute } from "@tanstack/react-router";
import { ProfileView } from "@/components/rave/profile-view.tsx";
import { Shell } from "@/components/rave/shell.tsx";
import { RedirectToSignIn } from "@/lib/auth/gates";
import { authClient, authEnabled } from "@/lib/auth/client";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import type { TokenId } from "@/lib/game/types.ts";
import type { LeaderboardEntry } from "@/lib/player/rankings.server.ts";
import { getLeaderboard } from "@/lib/player/rankings-api.ts";
import { saveProfile, loadProfile } from "@/lib/profile.ts";
import { getMyWallet, listMyMatchHistory, updateMyProfile } from "@/lib/rave/api.ts";
import type { MatchHistoryEntry, WalletView } from "@/lib/rave/types.ts";
import { getVerifiedWallet } from "@/lib/solana/phantom.ts";
import { useEffect, useState } from "react";

export const Route = createFileRoute("/profile")({ component: ProfilePage });

function ProfilePage() {
  const { user, isPending } = useCurrentUserState();
  const session = authEnabled ? authClient.useSession().data : null;
  const userId = user?.id;
  const isDevFallback = Boolean(user?.isDevFallback);

  const [wallet, setWallet] = useState<WalletView | null>(null);
  const [matches, setMatches] = useState<MatchHistoryEntry[]>([]);
  const [verifiedWallet, setVerifiedWallet] = useState<string | null>(null);
  const [ranking, setRanking] = useState<LeaderboardEntry | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (!userId) return;
    let active = true;
    setErr(null);

    void Promise.all([
      getMyWallet(),
      listMyMatchHistory(),
      isDevFallback ? Promise.resolve(null) : getVerifiedWallet().catch(() => null),
      getLeaderboard({ data: { category: "reputation" } }).catch(() => null),
    ])
      .then(([w, history, verified, board]) => {
        if (!active) return;
        setWallet(w);
        setMatches(history);
        setVerifiedWallet(verified?.pubkey ?? null);
        setRanking(board?.currentPlayer ?? null);
      })
      .catch((error: unknown) => {
        if (active) {
          setErr(error instanceof Error ? error.message : "Could not load your profile.");
        }
      });

    return () => {
      active = false;
    };
  }, [userId, isDevFallback, reloadTick]);

  async function handleSaveProfile(name: string, token: TokenId) {
    const updated = await updateMyProfile({ data: { name, token } });
    setWallet(updated);
    const local = loadProfile();
    saveProfile({ ...local, username: updated.name, token: updated.token });
  }

  if (isPending) {
    return (
      <Shell>
        <main className="mx-auto max-w-5xl space-y-5 px-3 py-6" aria-busy="true">
          <div className="classic-panel p-6">
            <div className="dash-skeleton h-14 w-64 rounded-lg" />
            <div className="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="dash-skeleton h-16 rounded-xl" />
              <div className="dash-skeleton h-16 rounded-xl" />
              <div className="dash-skeleton h-16 rounded-xl" />
              <div className="dash-skeleton h-16 rounded-xl" />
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
        <main className="mx-auto max-w-5xl px-3 py-8">
          {err ? (
            <section className="classic-panel p-6 text-center" role="alert">
              <p className="text-sm text-[#ffb4a8]">{err}</p>
              <button
                type="button"
                className="classic-btn classic-btn--green mt-4"
                onClick={() => setReloadTick((n) => n + 1)}
              >
                Retry
              </button>
            </section>
          ) : (
            <div className="classic-panel p-6" role="status" aria-busy="true">
              <p className="text-sm text-[#d9f3ec]">Loading profile…</p>
            </div>
          )}
        </main>
      </Shell>
    );
  }

  return (
    <Shell username={wallet.username}>
      <ProfileView
        wallet={wallet}
        avatarUrl={user.profileImageUrl}
        email={user.primaryEmail}
        emailVerified={Boolean(session?.user?.emailVerified)}
        isDevFallback={isDevFallback}
        verifiedWallet={verifiedWallet}
        matches={matches}
        ranking={ranking}
        onSaveProfile={handleSaveProfile}
      />
    </Shell>
  );
}
