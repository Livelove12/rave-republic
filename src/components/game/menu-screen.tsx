import { TOKENS, type GameMode, type HouseRules, type TokenId } from "@/lib/game/types.ts";
import { localSelfId, roomCode, tryResume, useSession } from "@/lib/game/session.ts";
import { ensureWallet, loadProfile, saveProfile, type Profile } from "@/lib/profile.ts";
import { bootTelegram } from "@/lib/telegram.ts";
import { shortWallet } from "@/lib/utils.ts";
import { useEffect, useState } from "react";
import { TokenGlyph, TOKEN_LABEL } from "./token-glyph.tsx";

export function MenuScreen({
  onPlay,
  onJoin,
}: {
  onPlay: (opts: {
    name: string;
    token: TokenId;
    wallet: string;
    bots: number;
    mode: GameMode;
    houseRules: HouseRules;
    room: string;
    selfId: string;
  }) => void;
  onJoin: (code: string, profile: Profile, selfId: string) => void;
}) {
  const [profile, setProfile] = useState<Profile>({ version: 3, username: "Player", token: "hat", wallet: "" });
  const [viaTg, setViaTg] = useState(false);
  const [bots, setBots] = useState(3);
  const [mode, setMode] = useState<GameMode>("normal");
  const [jackpot, setJackpot] = useState(true);
  const [auctions, setAuctions] = useState(true);
  const [joinCode, setJoinCode] = useState("");
  const [resume, setResume] = useState(false);
  const hydrate = useSession((s) => s.hydrate);

  useEffect(() => {
    const tg = bootTelegram();
    setViaTg(tg.viaTelegram);
    const loaded = loadProfile();
    const name = tg.user?.first_name || loaded.username;
    void ensureWallet({ ...loaded, username: name }, tg.user ? String(tg.user.id) : undefined).then(setProfile);
    setResume(Boolean(tryResume()));
  }, []);

  function persist(next: Profile) {
    setProfile(next);
    saveProfile(next);
  }

  return (
    <div className="relative min-h-dvh overflow-hidden bg-felt text-ink">
      <div className="pointer-events-none absolute inset-0 opacity-40" style={{ background: "radial-gradient(ellipse at top, #1a3a2c, transparent 55%)" }} />
      <main className="relative mx-auto flex min-h-dvh max-w-3xl flex-col justify-center gap-8 px-5 py-10">
        <header>
          <p className="text-xs tracking-[0.4em] text-gold uppercase">Property circuit</p>
          <h1 className="font-display mt-2 text-5xl tracking-[0.2em] uppercase sm:text-7xl">Tycoon</h1>
          <p className="mt-3 max-w-md text-sm leading-relaxed text-muted">
            Buy the block. Collect the rent. Bankrupt the rest. A degen table for 2–4 players, with bots if your friends are still in Discord.
          </p>
          {viaTg && (
            <p className="mt-3 inline-block rounded-full border border-gold/40 px-3 py-1 text-xs tracking-wide text-gold uppercase">
              Playing via Telegram
            </p>
          )}
        </header>

        <section className="rounded-2xl bg-felt-2 p-5">
          <h2 className="font-display text-sm tracking-[0.2em] uppercase">Identity</h2>
          <label className="mt-3 block text-xs text-muted">
            Name
            <input
              className="mt-1 w-full rounded-md bg-felt-3 px-3 py-2.5 text-ink"
              value={profile.username}
              maxLength={18}
              onChange={(e) => persist({ ...profile, username: e.target.value })}
              suppressHydrationWarning
            />
          </label>
          <p className="mt-3 text-xs text-muted">Token</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {TOKENS.map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => persist({ ...profile, token: t })}
                className={`flex h-14 w-14 items-center justify-center rounded-full ${profile.token === t ? "gold-ring" : "gold-ring-wait"}`}
                aria-label={TOKEN_LABEL[t]}
              >
                <TokenGlyph token={t} className="h-8 w-8" />
              </button>
            ))}
          </div>
          <p className="mt-3 font-mono text-xs text-muted">
            Wallet {profile.wallet ? shortWallet(profile.wallet) : "deriving…"}
          </p>
        </section>

        <section className="grid gap-3 sm:grid-cols-2">
          <label className="rounded-2xl bg-felt-2 p-4 text-sm">
            Bots
            <select className="mt-2 w-full rounded-md bg-felt-3 px-3 py-2" value={bots} onChange={(e) => setBots(Number(e.target.value))}>
              <option value={1}>1 rival</option>
              <option value={2}>2 rivals</option>
              <option value={3}>3 rivals</option>
            </select>
          </label>
          <label className="rounded-2xl bg-felt-2 p-4 text-sm">
            Mode
            <select className="mt-2 w-full rounded-md bg-felt-3 px-3 py-2" value={mode} onChange={(e) => setMode(e.target.value as GameMode)}>
              <option value="normal">Normal — last standing</option>
              <option value="timed">Timed — 20 min richest</option>
            </select>
          </label>
          <label className="flex items-center gap-2 rounded-2xl bg-felt-2 p-4 text-sm">
            <input type="checkbox" checked={jackpot} onChange={(e) => setJackpot(e.target.checked)} suppressHydrationWarning />
            Free Parking jackpot
          </label>
          <label className="flex items-center gap-2 rounded-2xl bg-felt-2 p-4 text-sm">
            <input type="checkbox" checked={auctions} onChange={(e) => setAuctions(e.target.checked)} suppressHydrationWarning />
            Auctions on decline
          </label>
        </section>

        <div className="flex flex-col gap-3">
          <button
            type="button"
            className="buy-btn min-h-12 rounded-xl text-lg"
            id="start-game"
            onClick={() =>
              onPlay({
                name: profile.username || "Player",
                token: profile.token,
                wallet: profile.wallet,
                bots,
                mode,
                houseRules: { freeParkingJackpot: jackpot, auctions },
                room: roomCode(),
                selfId: localSelfId(),
              })
            }
          >
            Sit down vs bots
          </button>
          {resume && (
            <button
              type="button"
              className="bar-btn min-h-12 rounded-xl"
              onClick={() => {
                const r = tryResume();
                if (r) hydrate(r.state, r.selfId);
              }}
            >
              Resume last table
            </button>
          )}
          <div className="flex gap-2">
            <input
              className="min-h-12 flex-1 rounded-xl bg-felt-2 px-3 font-mono tracking-[0.3em] uppercase"
              placeholder="ROOM"
              maxLength={6}
              value={joinCode}
              onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
              suppressHydrationWarning
            />
            <button
              type="button"
              className="bar-btn min-h-12 rounded-xl px-5"
              disabled={joinCode.length < 4}
              onClick={() => onJoin(joinCode, profile, localSelfId())}
            >
              Join
            </button>
          </div>
          <p className="text-center text-xs text-muted">
            Host a private table after you sit down — share the 6-letter room code. P2P, no house takes a cut.
          </p>
        </div>
      </main>
    </div>
  );
}
