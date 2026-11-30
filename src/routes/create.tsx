import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { withAdvance } from "@/components/rave/advance.ts";
import { CreateRoomStudio } from "@/components/rave/create-room-studio.tsx";
import type { CreateRoomDraft, CreateRoomValidation } from "@/components/rave/create-room-validation.ts";
import { Shell } from "@/components/rave/shell.tsx";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { getWagerConfiguration } from "@/lib/economy/wager-api.ts";
import { createPracticeRoom } from "@/lib/multiplayer/practice-rooms.ts";
import { loadProfile, saveProfile } from "@/lib/profile.ts";
import { createRoom, getMyWallet, updateMyProfile } from "@/lib/rave/api.ts";
import type { WalletView } from "@/lib/rave/types.ts";
import { useEffect, useState } from "react";

export const Route = createFileRoute("/create")({ component: CreateRoomPage });

function CreateRoomPage() {
  const nav = useNavigate();
  const { user, isPending } = useCurrentUserState();
  const userId = user?.id;

  const [wallet, setWallet] = useState<WalletView | null>(null);
  const [wagerEnabled, setWagerEnabled] = useState(false);
  const [friendClearingCap, setFriendClearingCap] = useState<{ used: number; remaining: number; cap: number } | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitSuccess, setSubmitSuccess] = useState<string | null>(null);

  const profile = typeof window !== "undefined" ? loadProfile() : { username: "Player", token: "hat" as const };

  useEffect(() => {
    if (isPending) return;
    if (!userId) {
      setWallet(null);
      setWagerEnabled(false);
      setFriendClearingCap(null);
      setLoading(false);
      return;
    }

    let active = true;
    setLoading(true);
    void Promise.all([
      getMyWallet(),
      user?.isDevFallback ? Promise.resolve(null) : getWagerConfiguration().catch(() => null),
    ])
      .then(([loadedWallet, wagerCfg]) => {
        if (!active) return;
        setWallet(loadedWallet);
        setWagerEnabled(Boolean(wagerCfg?.payments.enabled));
        setFriendClearingCap(
          wagerCfg?.friendClearingCap
            ? {
                used: wagerCfg.friendClearingCap.used,
                remaining: wagerCfg.friendClearingCap.remaining,
                cap: wagerCfg.friendClearingCap.cap,
              }
            : null,
        );
      })
      .catch(() => {
        if (!active) return;
        setWallet(null);
        setWagerEnabled(false);
        setFriendClearingCap(null);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [userId, isPending, user?.isDevFallback]);

  async function handleCreate(draft: CreateRoomDraft, clean: CreateRoomValidation) {
    setSubmitting(true);
    setSubmitError(null);
    setSubmitSuccess(null);

    try {
      if (draft.mode === "demo" || !wallet) {
        saveProfile({
          version: 3,
          username: clean.cleanHostName,
          token: draft.token,
          wallet: loadProfile().wallet,
        });
        const code = await createPracticeRoom(clean.cleanHostName, draft.playerLimit);
        setSubmitSuccess(`Room ${code} created! Opening waiting room…`);
        await nav({
          to: "/demo/$code",
          params: { code },
          search: { host: true, limit: draft.playerLimit },
        });
        return;
      }

      if (clean.cleanHostName !== wallet.name || draft.token !== wallet.token) {
        const updated = await updateMyProfile({
          data: { name: clean.cleanHostName, token: draft.token },
        });
        setWallet(updated);
      }

      const res = await createRoom({
        data: withAdvance(
          {
            tier: clean.cleanUsdEntry ? ("street" as const) : draft.tier,
            playerLimit: draft.playerLimit,
            ruleset: draft.ruleset,
            name: clean.cleanHostName,
            token: draft.token,
            ...(clean.cleanUsdEntry
              ? {
                  wagerEntryUsd: clean.cleanUsdEntry,
                  clearingMode: draft.clearingMode ?? "public_clearing",
                }
              : {}),
          },
          false,
        ),
      });

      if (!res.ok) {
        setSubmitError(res.error);
        return;
      }

      setSubmitSuccess(`Room ${res.room.id} created! Opening waiting room…`);
      await nav({ to: "/room/$code", params: { code: res.room.id } });
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : "Could not create room. Try again.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Shell username={wallet?.username}>
      {isPending || loading ? (
        <main className="mx-auto max-w-5xl space-y-5 px-3 py-6" aria-busy="true" aria-label="Loading room setup">
          <div className="classic-panel p-6">
            <div className="dash-skeleton h-8 w-48 rounded" />
            <div className="dash-skeleton mt-3 h-4 w-72 rounded" />
          </div>
          <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_320px]">
            <div className="classic-panel p-6 space-y-3">
              <div className="dash-skeleton h-12 rounded-lg" />
              <div className="dash-skeleton h-12 rounded-lg" />
            </div>
            <div className="classic-panel p-6">
              <div className="dash-skeleton h-40 rounded-lg" />
            </div>
          </div>
        </main>
      ) : (
        <CreateRoomStudio
          key={wallet?.userId ?? "guest"}
          wallet={wallet}
          defaultName={profile.username}
          defaultToken={profile.token}
          wagerEnabled={wagerEnabled}
          friendClearingCap={friendClearingCap}
          submitting={submitting}
          submitError={submitError}
          submitSuccess={submitSuccess}
          onSubmit={handleCreate}
        />
      )}
    </Shell>
  );
}
