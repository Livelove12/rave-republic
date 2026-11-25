import { createFileRoute, Link } from "@tanstack/react-router";
import { advanceQuote, advanceUnlockAt, canDrawAdvance, formatGc, spendableGc } from "@/components/rave/advance.ts";
import { Shell } from "@/components/rave/shell.tsx";
import { RedirectToSignIn } from "@/lib/auth/gates";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { UNLOCKS, bankerTier, canHostCustom } from "@/lib/economy/unlocks.ts";
import { getMyWallet, listMyMatchHistory } from "@/lib/rave/api.ts";
import { getGamePointAccount, sendGamePoints } from "@/lib/economy/game-point-api.ts";
import type { GamePointClassification, GamePointEntry } from "@/lib/economy/game-point-ledger.server.ts";
import type { PointOrigin } from "@/lib/economy/game-point-provenance.server.ts";
import type { MatchHistoryEntry, WalletView } from "@/lib/rave/types.ts";
import { SolanaWallet } from "@/components/rave/solana-wallet.tsx";
import { EmbeddedWallet } from "@/components/rave/embedded-wallet";
import { PlayerIdentity } from "@/components/rave/player-identity";
import { SignInSettings } from "@/components/rave/sign-in-settings";
import { Lock } from "lucide-react";
import { useEffect, useState } from "react";

export const Route = createFileRoute("/wallet")({ component: WalletPage });

function WalletPage() {
  const { user, isPending } = useCurrentUserState();
  const userId = user?.id;
  const [wallet, setWallet] = useState<WalletView | null>(null);
  const [txs, setTxs] = useState<GamePointEntry[]>([]);
  const [matches, setMatches] = useState<MatchHistoryEntry[]>([]);
  const [origins, setOrigins] = useState<PointOrigin[]>([]);
  const [provenance, setProvenance] = useState<Record<string, ProvenanceRow>>({});
  const [playerUsernames, setPlayerUsernames] = useState<Record<string, string>>({});
  const [provenanceOk, setProvenanceOk] = useState<boolean | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [to, setTo] = useState("");
  const [amount, setAmount] = useState("50");
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);

  useEffect(() => {
    if (!userId) return;
    let active = true;
    setWallet(null);
    setTxs([]);
    setMatches([]);
    setOrigins([]);
    setProvenance({});
    setPlayerUsernames({});
    setProvenanceOk(null);
    setErr(null);
    setNotice(null);
    setSendError(null);
    void (async () => {
      // Ensure the wallet and opening ledger entry commit before opening
      // the repeatable-read snapshot in getGamePointAccount().
      const loadedWallet = await getMyWallet();
      const [points, history] = await Promise.all([
        getGamePointAccount(),
        listMyMatchHistory(),
      ]);
      if (!points.exists || !points.reconciled || !points.audit?.consistent) {
        throw new Error("Could not verify your game points. Please refresh to try again.");
      }
      if (active) {
        setWallet({ ...loadedWallet, gc: points.balance });
        setTxs(points.entries);
        setMatches(history);
        setOrigins(points.origins);
        setProvenance(Object.fromEntries(points.provenance.map((row) => [String(row.entry_id), row])));
        setPlayerUsernames(points.playerUsernames ?? {});
        setProvenanceOk(points.provenanceAudit?.consistent ?? null);
      }
    })().catch((e: unknown) => {
      if (active) setErr(e instanceof Error ? e.message : "Could not load game points. Please refresh to try again.");
    });
    return () => { active = false; };
  }, [userId]);

  async function submitTransfer(event: React.FormEvent) {
    event.preventDefault();
    setSendError(null);
    setNotice(null);
    const value = Number(amount);
    if (!Number.isSafeInteger(value) || value < 1) {
      setSendError("Enter a whole number of GC.");
      return;
    }
    setSending(true);
    try {
      const sent = await sendGamePoints({ data: { username: to.trim(), amount: value, requestId: crypto.randomUUID() } });
      const points = await getGamePointAccount();
      if (!points.exists || !points.reconciled || !points.audit?.consistent || !points.provenanceAudit?.consistent) {
        throw new Error("Points were sent, but the account could not be re-verified. Refresh before playing.");
      }
      setWallet((current) => (current ? { ...current, gc: points.balance } : current));
      setTxs(points.entries);
      setOrigins(points.origins);
      setProvenance(Object.fromEntries(points.provenance.map((row) => [String(row.entry_id), row])));
      setPlayerUsernames(points.playerUsernames ?? {});
      setProvenanceOk(points.provenanceAudit.consistent);
      setNotice(`Sent ${formatGc(sent.amount)} GC to @${sent.recipientUsername}.`);
      setTo("");
    } catch (error) {
      setSendError(error instanceof Error ? error.message : "Could not send points. Try again.");
    } finally {
      setSending(false);
    }
  }

  if (isPending)
    return (
      <Shell>
        <div className="p-8 text-sm text-muted">Loading…</div>
      </Shell>
    );
  if (!user) return <RedirectToSignIn />;
  if (!wallet)
    return (
      <Shell>
        <div className="p-8 text-sm text-muted" role={err ? "alert" : "status"}>{err || "Opening wallet…"}</div>
      </Shell>
    );

  const gc = wallet.gc;
  const unlockAt = advanceUnlockAt(wallet);
  const unlocked = canDrawAdvance(wallet);
  const quote = advanceQuote(wallet);
  const spendable = spendableGc(wallet);


  return (
    <Shell gc={wallet.gc} username={wallet.username} backdrop="felt">
      <main className="mx-auto max-w-3xl px-4 py-10">
        <header className="classic-page-head">
          <p className="account-label text-[11px]">Account{wallet.username ? ` · @${wallet.username}` : ""}</p>
          <h1 className="account-title mt-2 text-4xl">Game account</h1>
          <p className="mt-3 max-w-lg text-sm leading-relaxed text-sage">
            One player identity for your games, sign-in methods and automatic game wallet. GC is practice credit; MM is match cash. Neither can be sold, withdrawn or converted.
          </p>
        </header>

        {!user.isDevFallback && <EmbeddedWallet />}

        <section className="account-panel mt-8 rounded-2xl p-6">
          <h2 className="account-label text-[11px]">Game points · Practice Global Credit</h2>
          <p className="account-title mt-2 text-5xl tabular-nums">{formatGc(wallet.gc)} GC</p>
          <dl className="mt-6 grid grid-cols-3 gap-3 text-sm">
            <div>
              <dt className="text-xs text-muted">Spendable</dt>
              <dd className="font-display text-lg tracking-wide text-gold tabular-nums">{formatGc(spendable)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Locked</dt>
              <dd className="font-display text-lg tracking-wide text-gold tabular-nums">{formatGc(wallet.locked)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Borrowed</dt>
              <dd className="font-display text-lg tracking-wide text-gold tabular-nums">{formatGc(wallet.borrowed)}</dd>
            </div>
          </dl>
          <dl className="mt-6 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-xs text-muted">Lifetime</dt>
              <dd className="font-display text-gold tabular-nums">{formatGc(wallet.lifetimeGc)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Games</dt>
              <dd className="font-display text-gold tabular-nums">{wallet.totalGames}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Wins</dt>
              <dd className="font-display text-gold tabular-nums">{wallet.wins}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Rep</dt>
              <dd className="font-display text-gold tabular-nums">{wallet.reputation}</dd>
            </div>
          </dl>
          {err ? <p className="mt-2 text-sm text-[#ffb4a8]" role="alert">{err}</p> : null}
        </section>

        <section className="account-panel mt-6 rounded-2xl p-6">
          <h2 className="account-label text-[11px]">Send points to a player</h2>
          <p className="mt-2 text-sm leading-relaxed text-sage">
            Internal practice GC only, sent by username. The recipient keeps the original origin of these points; your remaining balance is never relabelled.
          </p>
          <form className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end" onSubmit={submitTransfer}>
            <label className="flex-1 text-xs text-muted">
              Username
              <input
                className="account-field mt-1 min-h-11 w-full rounded-lg px-3 text-sm"
                value={to}
                onChange={(event) => setTo(event.target.value)}
                placeholder="player_name"
                autoComplete="off"
                required
                minLength={3}
                maxLength={50}
              />
            </label>
            <label className="w-full text-xs text-muted sm:w-32">
              Amount (GC)
              <input
                className="account-field mt-1 min-h-11 w-full rounded-lg px-3 text-sm tabular-nums"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                inputMode="numeric"
                pattern="[0-9]*"
                required
              />
            </label>
            <button className="slate-btn min-h-11 rounded-lg px-5 text-xs tracking-[0.18em] uppercase disabled:opacity-50" type="submit" disabled={sending || !to.trim()}>
              {sending ? "Sending…" : "Send"}
            </button>
          </form>
          {sendError ? <p className="mt-3 text-sm text-[#ffb4a8]" role="alert">{sendError}</p> : null}
          {notice ? <p className="mt-3 text-sm text-gold" role="status">{notice}</p> : null}
        </section>

        <section className="account-panel mt-6 rounded-2xl p-6">
          <h2 className="account-label text-[11px]">Where your balance came from</h2>
          <p className="mt-2 text-xs text-muted">
            Each row is an original credit still inside your current balance. Transfers carry the sender&apos;s original source instead of attributing your whole balance to one origin.
          </p>
          <ul className="mt-4 space-y-3">
            {origins.length === 0 ? <li className="text-sm text-muted">No points to attribute yet.</li> : null}
            {origins.map((origin) => (
              <li key={origin.rootEntryId} className="border-b border-[#d5ad45]/15 pb-3 text-xs last:border-0">
                <p className="flex flex-wrap items-baseline justify-between gap-2 text-gold">
                  <span>{classificationLabel(origin.classification)}</span>
                  <span className="tabular-nums">{formatGc(origin.amount)} GC</span>
                </p>
                <p className="mt-1 break-words text-muted">
                  Reference {origin.originalReference}
                  {origin.gameId ? ` · Game ${origin.gameId}` : ""}
                  {origin.roomId ? ` · Room ${origin.roomId}` : ""}
                  {origin.matchId ? ` · Match ${origin.matchId}` : ""}
                  {origin.eventId ? ` · Event ${origin.eventId}` : ""}
                </p>
                {origin.originatingPlayerId ? (
                  <p className="mt-1 text-sage">
                    Originating player {formatActorLabel(origin.originatingPlayerId, "player", userId, playerUsernames)}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
          <p className={`mt-4 text-xs ${provenanceOk ? "text-sage" : "text-[#ffb4a8]"}`} role="status">
            {provenanceOk
              ? "Origins reconcile to your ledger balance and every transfer has both legs."
              : "Origin reconciliation needs attention. Point movements stay blocked until it is resolved."}
          </p>
        </section>

        {!user.isDevFallback && <>
          <PlayerIdentity
            key={`profile-${user.id}`}
            onUsernameChanged={(next) => setWallet((current) => (current ? { ...current, username: next } : current))}
          />
          <SignInSettings key={`auth-${user.id}`} />
        </>}
        <details className="account-panel mt-6 rounded-2xl p-5 sm:p-6"><summary className="min-h-11 cursor-pointer font-display text-xl tracking-[0.12em] text-gold uppercase">External wallet · optional, for wagers</summary><p className="mt-2 text-sm leading-relaxed text-sage">The external wallet you connect for wagers stays separate from your game wallet and player identity. Connecting does not move money or sign you in. No external wallet is needed for practice play. Real-token wagers remain gated until the payment launch checks pass.</p><div className="mt-4"><SolanaWallet /></div></details>

        <section className="account-panel mt-6 rounded-2xl p-6">
          <h2 className="account-label text-[11px]">Credit line</h2>
          {quote.open ? (
            <>
              <p className="font-display mt-3 text-2xl tracking-wide text-gold uppercase">Open draw {formatGc(quote.principal)} GC</p>
              <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
                <div>
                  <dt className="text-xs text-muted">Principal</dt>
                  <dd className="font-display text-gold tabular-nums">{formatGc(quote.principal)} GC</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted">Fee ({quote.feeBps / 100}%)</dt>
                  <dd className="font-display text-gold tabular-nums">{formatGc(quote.fee)} GC</dd>
                </div>
              </dl>
              <p className="mt-4 text-sm leading-relaxed text-sage">
                Settles after the night. {formatGc(quote.principal + quote.fee)} GC comes out of your account — principal plus fee. Your own money,
                pulled forward.
              </p>
            </>
          ) : unlocked ? (
            <>
              <p className="font-display mt-3 text-2xl tracking-wide text-gold uppercase">Max draw {formatGc(quote.principal)} GC</p>
              <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
                <div>
                  <dt className="text-xs text-muted">Principal</dt>
                  <dd className="font-display text-gold tabular-nums">{formatGc(quote.principal)} GC</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted">Fee ({quote.feeBps / 100}%)</dt>
                  <dd className="font-display text-gold tabular-nums">{formatGc(quote.fee)} GC</dd>
                </div>
              </dl>
              <p className="mt-4 text-sm leading-relaxed text-sage">
                Floor of {quote.maxBps / 100}% of spendable GC as extra match cash. {quote.feeBps / 100}% fee. Settles after the night — principal plus
                fee come out of your GC. Your own money, pulled forward.
              </p>
            </>
          ) : (
            <p className="mt-4 flex min-h-11 items-center gap-2 text-sm text-muted">
              <Lock className="h-4 w-4 shrink-0 text-gold" aria-hidden="true" />
              Advance unlocks at {formatGc(unlockAt)} GC
            </p>
          )}
        </section>

        <section className="account-panel mt-6 rounded-2xl p-6">
          <h2 className="account-label text-[11px]">Progression</h2>
          <ul className="mt-4 space-y-2 text-sm">
            <Gate label="Street" open={gc >= UNLOCKS.street} need={0} />
            <Gate label="Club" open={gc >= UNLOCKS.club} need={UNLOCKS.club} />
            <Gate label="Warehouse" open={gc >= UNLOCKS.warehouse} need={UNLOCKS.warehouse} />
            <Gate label="Mainstage" open={gc >= UNLOCKS.mainstage} need={UNLOCKS.mainstage} />
            <Gate label="Custom hosting" open={canHostCustom(gc)} need={UNLOCKS.customHost} />
            <Gate label="GC Advance" open={unlocked} need={unlockAt} />
            <Gate label={`Banker T${Math.max(1, bankerTier(gc) || 1)}`} open={bankerTier(gc) > 0} need={UNLOCKS.banker1} note="Not live in v1" />
          </ul>
        </section>

        <section className="account-panel mt-6 rounded-2xl p-6" aria-label="Match history">
          <h2 className="account-label text-[11px]">Match history</h2>
          <p className="mt-2 text-xs text-muted">Recent tables linked to your player account</p>
          <ul className="mt-4 space-y-3">
            {matches.length === 0 ? <li className="text-sm text-muted">No recorded matches yet. Join a room to build your history.</li> : null}
            {matches.map((m) => (
              <li key={m.matchId} className="border-b border-[#d5ad45]/15 pb-3 text-xs last:border-0">
                <p className="flex flex-wrap items-baseline justify-between gap-2 text-gold">
                  <span>
                    Room {m.roomId} · {m.stakeTier}
                    {m.status === "live" ? " · Live" : m.won ? " · Won" : m.forfeited ? " · Forfeited" : m.rank ? ` · #${m.rank}` : " · Settled"}
                  </span>
                  {m.status === "live" ? (
                    <Link to="/play/$code" params={{ code: m.roomId }} className="underline">
                      Rejoin
                    </Link>
                  ) : m.gcPayout > 0 ? (
                    <span className="tabular-nums">+{formatGc(m.gcPayout)} GC</span>
                  ) : null}
                </p>
                <p className="mt-1 break-words text-sage">
                  {m.players.map((p) => `${p.name}${p.username ? ` (@${p.username})` : ""}${p.isBot ? " [Bot]" : ""}`).join(", ")}
                </p>
                <p className="mt-1 text-muted">
                  <time dateTime={m.endedAt ?? m.startedAt}>{new Date(m.endedAt ?? m.startedAt).toLocaleString()}</time>
                  {m.winnerName ? ` · Winner ${m.winnerName}${m.winnerUsername ? ` (@${m.winnerUsername})` : ""}` : ""}
                </p>
              </li>
            ))}
          </ul>
        </section>

        <section className="account-panel mt-6 rounded-2xl p-6">
          <h2 className="account-label text-[11px]">Game point history</h2>
          <p className="mt-2 text-xs text-muted">Latest 50 balance changes · non-redeemable GC</p>
          <ul className="mt-4 space-y-3">
            {txs.length === 0 ? <li className="text-sm text-muted">No practice movements yet. Play a table to start the ledger.</li> : null}
            {txs.map((tx) => (
              <li key={tx.id} className="border-b border-[#d5ad45]/15 pb-3 text-xs last:border-0">
                <p className="text-gold">{tx.description}</p>
                <p className="mt-1 text-sage tabular-nums">{tx.delta > 0 ? "+" : ""}{formatGc(tx.delta)} GC · Balance {formatGc(tx.balanceAfter)} GC</p>
                <p className="mt-1 break-words text-muted">
                  <time dateTime={tx.createdAt}>{new Date(tx.createdAt).toLocaleString()}</time>
                  {tx.roomId ? ` · Room ${tx.roomId}` : ""}
                  {tx.matchId ? ` · Match ${tx.matchId}` : ""}
                </p>
                {provenance[String(tx.id)] ? (
                  <p className="mt-1 break-words text-sage">
                    {classificationLabel(provenance[String(tx.id)]!.classification)}
                    {provenance[String(tx.id)]!.source_id
                      ? ` · From ${formatActorLabel(provenance[String(tx.id)]!.source_id, provenance[String(tx.id)]!.source_type, userId, playerUsernames)}`
                      : ""}
                    {provenance[String(tx.id)]!.destination_id
                      ? ` · To ${formatActorLabel(provenance[String(tx.id)]!.destination_id, provenance[String(tx.id)]!.destination_type, userId, playerUsernames)}`
                      : ""}
                    {provenance[String(tx.id)]!.transfer_id ? ` · Transfer ${provenance[String(tx.id)]!.transfer_id}` : ""}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
        <footer className="classic-page-foot">
          <p className="mt-6 text-xs leading-relaxed text-muted">
            Every GC balance change is recorded in your game point history. GC cannot be sold, withdrawn or converted, and stays separate from external wallet assets.
          </p>
          <Link to="/" className="mt-4 inline-flex min-h-11 items-center text-xs tracking-[0.2em] text-muted uppercase">
            Back to the floor
          </Link>
        </footer>
      </main>
    </Shell>
  );
}

type ProvenanceRow = {
  entry_id: number | string;
  classification: GamePointClassification;
  source_type?: string;
  source_id: string;
  destination_type?: string;
  destination_id: string;
  transfer_id: string | null;
};

function formatActorLabel(
  id: string,
  type: string | undefined,
  selfId: string | undefined,
  usernames: Record<string, string>,
): string {
  if (id === selfId) return usernames[id] ? `You (@${usernames[id]})` : "You";
  if (id === "protocol") return "Rave Treasury";
  if (type === "player" || usernames[id]) {
    return usernames[id] ? `@${usernames[id]}` : "Player";
  }
  return id;
}

const CLASSIFICATION_LABELS: Record<GamePointClassification, string> = {
  promotional: "Promotional",
  game_earned: "Game-earned",
  match_settlement: "Match settlement",
  administrative_adjustment: "Administrative adjustment",
  internal_transfer: "Player transfer",
  game_spend: "Game spend",
  legacy_unknown: "Legacy (unclassified)",
};

function classificationLabel(classification: GamePointClassification): string {
  return CLASSIFICATION_LABELS[classification] ?? "Unclassified";
}

function Gate({ label, open, need, note }: { label: string; open: boolean; need: number; note?: string }) {
  return (
    <li className="flex items-center justify-between gap-3">
      <span>{label}</span>
      <span className={open ? "text-gold" : "text-muted"}>
        {open ? "Open" : `${formatGc(need)} GC`}
        {note ? ` · ${note}` : ""}
      </span>
    </li>
  );
}
