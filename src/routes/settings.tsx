import { createFileRoute } from "@tanstack/react-router";
import { SettingsView } from "@/components/rave/settings-view.tsx";
import { Shell } from "@/components/rave/shell.tsx";
import { useExternalWallet } from "@/components/rave/use-external-wallet.ts";
import { RedirectToSignIn } from "@/lib/auth/gates";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import type { TokenId } from "@/lib/game/types.ts";
import { loadProfile, saveProfile } from "@/lib/profile.ts";
import { getMyWallet, updateMyProfile } from "@/lib/rave/api.ts";
import type { WalletView } from "@/lib/rave/types.ts";
import { useEffect, useState } from "react";

export const Route = createFileRoute("/settings")({ component: SettingsPage });

function SettingsPage() {
  const { user, isPending } = useCurrentUserState();
  const userId = user?.id;
  const isDevFallback = Boolean(user?.isDevFallback);
  const ext = useExternalWallet();

  const [wallet, setWallet] = useState<WalletView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (!userId) return;
    let active = true;
    setErr(null);
    void getMyWallet()
      .then((w) => {
        if (active) setWallet(w);
      })
      .catch((error: unknown) => {
        if (active) setErr(error instanceof Error ? error.message : "Could not load settings.");
      });
    return () => {
      active = false;
    };
  }, [userId, reloadTick]);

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
            <div className="dash-skeleton h-9 w-44 rounded" />
            <div className="dash-skeleton mt-3 h-4 w-72 rounded" />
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
              <p className="text-sm text-[#d9f3ec]">Loading settings…</p>
            </div>
          )}
        </main>
      </Shell>
    );
  }

  return (
    <Shell username={wallet.username}>
      <SettingsView
        userId={user.id}
        wallet={wallet}
        isDevFallback={isDevFallback}
        ext={ext}
        onSaveProfile={handleSaveProfile}
        onUsernameChanged={(next) =>
          setWallet((current) => (current ? { ...current, username: next } : current))
        }
      />
    </Shell>
  );
}
