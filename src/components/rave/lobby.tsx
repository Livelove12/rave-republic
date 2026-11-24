import { TokenGlyph, TOKEN_LABEL } from "@/components/game/token-glyph.tsx";
import { canDrawAdvance, formatGc, advanceUnlockAt, withAdvance } from "@/components/rave/advance.ts";
import { TOKENS, type TokenId } from "@/lib/game/types.ts";
import { createRoom, dropInStreet, joinRoom, listRooms, updateMyProfile } from "@/lib/rave/api.ts";
import { getWagerConfiguration } from "@/lib/economy/wager-api.ts";
import { TIER_ORDER, TIERS, type Ruleset, type StakeTier } from "@/lib/rave/constants.ts";
import type { RoomView, WalletView } from "@/lib/rave/types.ts";
import { Link, useNavigate } from "@tanstack/react-router";
import { Lock } from "lucide-react";
import { useEffect, useState } from "react";

export function Lobby({ wallet, onWallet }: { wallet: WalletView; onWallet: (w: WalletView) => void }) {
  const nav = useNavigate();
  const [rooms, setRooms] = useState<RoomView[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tier, setTier] = useState<StakeTier>("street");
  const [limit, setLimit] = useState(4);
  const [ruleset, setRuleset] = useState<Ruleset>("classic");
  const [joinCode, setJoinCode] = useState("");
  const [name, setName] = useState(wallet.name);
  const [token, setToken] = useState<TokenId>(wallet.token);
  const [advance, setAdvance] = useState(false);
  const [wagerEnabled, setWagerEnabled] = useState(false);
  const [usdEntry, setUsdEntry] = useState("");

  useEffect(() => {
    let live = true;
    void getWagerConfiguration().then(result => { if (live) setWagerEnabled(result.payments.enabled); }).catch(() => {});
    return () => { live = false; };
  }, []);

  const unlockAt = advanceUnlockAt(wallet);
  const advanceOpen = canDrawAdvance(wallet);
  const advanceOn = advanceOpen && advance;

  useEffect(() => {
    let live = true;
    const pull = () => {
      void listRooms().then((rows) => {
        if (live) setRooms(rows);
      });
    };
    pull();
    const t = window.setInterval(pull, 2500);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, []);

  async function persistIdentity() {
    if (name === wallet.name && token === wallet.token) return;
    const next = await updateMyProfile({ data: { name, token } });
    onWallet(next);
  }

  async function playNow() {
    setBusy(true);
    setError(null);
    try {
      await persistIdentity();
      const res = await dropInStreet({ data: withAdvance({ name, token }, advanceOn) });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      await nav({ to: "/play/$code", params: { code: res.roomId } });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start");
    } finally {
      setBusy(false);
    }
  }

  async function host() {
    setBusy(true);
    setError(null);
    try {
      await persistIdentity();
      const res = await createRoom({ data: withAdvance({ tier: usdEntry ? "street" as const : tier, playerLimit: limit, ruleset, name, token, ...(usdEntry ? { wagerEntryUsd: usdEntry } : {}) }, usdEntry ? false : advanceOn) });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      await nav({ to: "/room/$code", params: { code: res.room.id } });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not host");
    } finally {
      setBusy(false);
    }
  }

  async function join(id: string) {
    setBusy(true);
    setError(null);
    try {
      await persistIdentity();
      const res = await joinRoom({ data: withAdvance({ id, name, token }, advanceOn) });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      if (res.room.status === "live") await nav({ to: "/play/$code", params: { code: res.room.id } });
      else await nav({ to: "/room/$code", params: { code: res.room.id } });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not join");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto grid max-w-5xl gap-6 px-3 py-6 lg:grid-cols-[minmax(0,1fr)_320px]">
      <section>
        <p className="text-[11px] font-black tracking-[0.35em] text-[#1e3a4c] uppercase">The floor</p>
        <h1 className="font-display mt-1 text-4xl tracking-[0.14em] text-[#163042] uppercase">Open rooms</h1>
        <div className="mt-5 grid gap-3">
          {rooms.length === 0 ? (
            <p className="sunken-recess rounded-2xl px-4 py-8 text-sm text-slate-200">No live doors. Host one, or drop into Street against the house bots.</p>
          ) : (
            rooms.map((r) => (
              <article key={r.id} className="player-pod flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3">
                <div>
                  <p className="font-display tracking-[0.18em] uppercase">
                    {r.wager ? `USD entry ${r.wager.entryUsd}` : TIERS[r.stakeTier].label} · {r.id}
                  </p>
                  <p className="mt-1 text-xs text-slate-200">
                    {r.seats.length}/{r.playerLimit} seated{r.creatorUsername ? ` · @${r.creatorUsername}` : ""} · {r.wager ? `${r.wager.entryUsd} each · equal $1,500 starting balance` : `${r.entryGc ? `${r.entryGc} GC door` : "free"} · vault ${r.vaultGc} GC`} · {r.status}
                  </p>
                </div>
                {r.status === "open" && !r.youSeated ? (
                  <button type="button" className="aqua-btn min-h-11 rounded-md px-4 py-2 text-sm font-black uppercase" disabled={busy} onClick={() => void join(r.id)}>
                    Join
                  </button>
                ) : (
                  <Link
                    to={r.status === "live" ? "/play/$code" : "/room/$code"}
                    params={{ code: r.id }}
                    className="slate-btn inline-flex min-h-11 items-center rounded-md px-4 py-2 text-sm font-black uppercase"
                  >
                    {r.youSeated ? "Rejoin" : "Watch"}
                  </Link>
                )}
              </article>
            ))
          )}
        </div>
      </section>

      <aside className="flex flex-col gap-4">
        <section className="pod-panel rounded-3xl p-5" aria-label="Multi-token USD entry">
          <h2 className="text-sm font-bold">Multi-token USD entry</h2>
          <p className="mt-2 text-xs">Approved SPL tokens can fund the same fixed USD entry. Each player still starts with $1,500 in virtual Monopoly money.</p>
          <label className="mt-3 block text-xs">USD entry per player (leave empty for practice)
            <input aria-label="USD entry per player" className="sunken-recess mt-1 min-h-11 w-full rounded-md px-2" inputMode="decimal" value={usdEntry} disabled={!wagerEnabled} onChange={event => setUsdEntry(event.target.value)} />
          </label>
          {!wagerEnabled ? <p className="mt-2 text-xs">Real wagering is not live. Approved mints, pricing credentials and reviewed escrow integration are required.</p> : null}
        </section>
        <section className="pod-panel rounded-3xl p-5">
          <p className="text-[11px] font-black tracking-[0.28em] text-cyan-100 uppercase">Identity</p>
          <label className="mt-3 block text-xs text-slate-200">
            Name
            <input
              className="sunken-recess mt-1 min-h-11 w-full rounded-lg px-3 py-2.5 text-white"
              value={name}
              maxLength={18}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => void persistIdentity()}
              suppressHydrationWarning
            />
          </label>
          <p className="mt-3 text-xs text-slate-200">Token</p>
          <div className="mt-2 flex flex-wrap gap-2">
            {TOKENS.map((t) => (
              <button
                key={t}
                type="button"
                aria-label={TOKEN_LABEL[t]}
                onClick={() => {
                  setToken(t);
                  void updateMyProfile({ data: { name, token: t } }).then(onWallet);
                }}
                className={`flex h-12 w-12 items-center justify-center rounded-full ${token === t ? "gold-ring" : "gold-ring-wait"}`}
              >
                <TokenGlyph token={t} className="h-7 w-7" />
              </button>
            ))}
          </div>
          <p className="cash-read mt-4 font-mono text-[11px]">
            {formatGc(wallet.gc)} GC · {wallet.username ? `@${wallet.username}` : "Game account"}
          </p>
        </section>

        <button type="button" id="start-game" className="aqua-btn min-h-12 rounded-2xl py-4 text-sm font-black tracking-widest uppercase" disabled={busy} onClick={() => void playNow()}>
          Sit down vs bots
        </button>
        <p className="text-xs leading-relaxed text-[#1e3a4c]">Zero entry. Protocol drip. Three house bots. GC settles when the last player stands.</p>

        {advanceOpen ? (
          <button
            type="button"
            role="switch"
            aria-checked={advance}
            onClick={() => setAdvance((v) => !v)}
            className="sunken-recess flex min-h-11 items-center justify-between gap-3 rounded-2xl px-4 py-3 text-left text-slate-100"
          >
            <span className="min-w-0">
              <span className="block font-display text-sm tracking-[0.18em] uppercase">GC Advance</span>
              <span className="mt-1 block text-xs leading-relaxed text-slate-300">
                Practice advance: up to 20% of spendable GC as match cash, with 2% interest. Principal and interest stay reserved until settlement. Practice GC cannot back a real-token overdraft.
              </span>
            </span>
            <span className={`relative h-7 w-12 shrink-0 rounded-full ${advance ? "bg-gold" : "bg-felt-3"}`}>
              <span
                className={`absolute top-0.5 h-6 w-6 rounded-full bg-ink transition-transform ${advance ? "translate-x-5" : "translate-x-0.5"}`}
              />
            </span>
          </button>
        ) : (
          <p className="sunken-recess flex min-h-11 items-center gap-2 rounded-2xl px-4 py-3 text-xs tracking-[0.14em] text-slate-200 uppercase">
            <Lock className="h-4 w-4 shrink-0 text-gold" aria-hidden="true" />
            Advance unlocks at {formatGc(unlockAt)} GC
          </p>
        )}

        <section className="pod-panel rounded-3xl p-5">
          <p className="text-[11px] font-black tracking-[0.28em] text-cyan-100 uppercase">Host a room</p>
          <div className="mt-3 grid grid-cols-2 gap-2">
            {TIER_ORDER.map((id) => (
              <button
                key={id}
                type="button"
                onClick={() => setTier(id)}
                className={`min-h-11 rounded-xl px-3 py-2 text-left text-xs ${tier === id ? "rule-pill-active" : "rule-pill-inactive"}`}
              >
                <span className="font-display tracking-widest uppercase">{TIERS[id].label}</span>
                <span className="mt-1 block opacity-80">{TIERS[id].entryGc ? `${TIERS[id].entryGc} GC` : "Free"}</span>
              </button>
            ))}
          </div>
          <label className="mt-3 block text-xs text-slate-200">
            Seats
            <select className="sunken-recess mt-1 min-h-11 w-full rounded-lg px-3 py-2 text-white" value={limit} onChange={(e) => setLimit(Number(e.target.value))}>
              <option value={2}>2</option>
              <option value={3}>3</option>
              <option value={4}>4</option>
              <option value={5}>5</option>
            </select>
          </label>
          <label className="mt-3 block text-xs text-slate-200">
            Ruleset
            <select className="sunken-recess mt-1 min-h-11 w-full rounded-lg px-3 py-2 text-white" value={ruleset} onChange={(e) => setRuleset(e.target.value as Ruleset)}>
              <option value="classic">Classic floor</option>
              <option value="jackpot">Afters jackpot</option>
            </select>
          </label>
          <button type="button" className="slate-btn mt-4 min-h-11 w-full rounded-lg py-3 text-sm font-black uppercase" disabled={busy} onClick={() => void host()}>
            Open the door
          </button>
        </section>

        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (joinCode.trim()) void join(joinCode.trim());
          }}
        >
          <input
            className="sunken-recess min-h-11 min-w-0 flex-1 rounded-lg px-3 py-3 font-mono text-white uppercase"
            placeholder="Room code"
            value={joinCode}
            onChange={(e) => setJoinCode(e.target.value.toUpperCase())}
            maxLength={8}
            suppressHydrationWarning
          />
          <button type="submit" className="slate-btn min-h-11 rounded-lg px-4 font-black uppercase" disabled={busy}>
            Join
          </button>
        </form>
        {error ? <p className="text-sm text-danger">{error}</p> : null}
      </aside>
    </main>
  );
}
