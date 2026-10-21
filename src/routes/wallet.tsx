import { createFileRoute, Link } from "@tanstack/react-router";
import { advanceQuote, advanceUnlockAt, canDrawAdvance, formatGc, spendableGc } from "@/components/rave/advance.ts";
import { Shell } from "@/components/rave/shell.tsx";
import { RedirectToSignIn } from "@/lib/auth/gates";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { UNLOCKS, bankerTier, canHostCustom } from "@/lib/economy/unlocks.ts";
import { getMyWallet, linkSolanaWallet, listChainTx } from "@/lib/rave/api.ts";
import type { ChainTxView, WalletView } from "@/lib/rave/types.ts";
import { getPhantom } from "@/lib/solana/phantom.ts";
import { shortKey } from "@/lib/solana/encoding.ts";
import { Lock } from "lucide-react";
import { useEffect, useState } from "react";

export const Route = createFileRoute("/wallet")({ component: WalletPage });

function WalletPage() {
  const { user, isPending } = useCurrentUserState();
  const [wallet, setWallet] = useState<WalletView | null>(null);
  const [txs, setTxs] = useState<ChainTxView[]>([]);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!user) return;
    void getMyWallet().then(setWallet);
    void listChainTx().then(setTxs);
  }, [user]);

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
        <div className="p-8 text-sm text-muted">Opening wallet…</div>
      </Shell>
    );

  const phantom = typeof window !== "undefined" ? getPhantom() : null;
  const gc = wallet.gc;
  const unlockAt = advanceUnlockAt(wallet);
  const unlocked = canDrawAdvance(wallet);
  const quote = advanceQuote(wallet);
  const spendable = spendableGc(wallet);

  async function linkPhantom() {
    setErr(null);
    const p = getPhantom();
    if (!p) {
      setErr("Phantom is not installed in this browser.");
      return;
    }
    const conn = await p.connect();
    const next = await linkSolanaWallet({ data: { pubkey: conn.publicKey.toString() } });
    setWallet(next);
  }

  return (
    <Shell gc={wallet.gc}>
      <main className="mx-auto max-w-3xl px-4 py-10">
        <p className="text-xs tracking-[0.35em] text-gold uppercase">Account</p>
        <h1 className="font-display mt-2 text-4xl tracking-[0.16em] uppercase">Wallet</h1>
        <p className="mt-3 max-w-lg text-sm leading-relaxed text-muted">
          MM is table cash and dies with the night. GC is Global Credit — it stays on this account.
        </p>

        <section className="mt-8 rounded-3xl bg-felt-2 p-6">
          <p className="text-xs tracking-widest text-muted uppercase">Global Credit</p>
          <p className="font-display mt-1 text-5xl tracking-wider tabular-nums">{formatGc(wallet.gc)} GC</p>
          <dl className="mt-6 grid grid-cols-3 gap-3 text-sm">
            <div>
              <dt className="text-xs text-muted">Spendable</dt>
              <dd className="font-mono text-lg tabular-nums">{formatGc(spendable)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Locked</dt>
              <dd className="font-mono text-lg tabular-nums">{formatGc(wallet.locked)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Borrowed</dt>
              <dd className="font-mono text-lg tabular-nums">{formatGc(wallet.borrowed)}</dd>
            </div>
          </dl>
          <dl className="mt-6 grid grid-cols-2 gap-3 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-xs text-muted">Lifetime</dt>
              <dd className="font-mono">{formatGc(wallet.lifetimeGc)}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Games</dt>
              <dd className="font-mono">{wallet.totalGames}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Wins</dt>
              <dd className="font-mono">{wallet.wins}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted">Rep</dt>
              <dd className="font-mono">{wallet.reputation}</dd>
            </div>
          </dl>
          <p className="mt-5 font-mono text-[11px] leading-relaxed text-muted">
            PDA {shortKey(wallet.pubkey)}
            <br />
            {wallet.linkedWallet ? `Linked ${shortKey(wallet.linkedWallet)}` : "No Phantom linked"}
            <br />
            Cluster {wallet.cluster} · Program {shortKey(wallet.programId)}
            <br />
            Mint {shortKey(wallet.mint)}
          </p>
          <button type="button" className="slate-btn mt-4 min-h-11 rounded-lg px-4 py-2 text-sm" onClick={() => void linkPhantom()}>
            {phantom ? "Link Phantom" : "Phantom not found"}
          </button>
          {err ? <p className="mt-2 text-sm text-danger">{err}</p> : null}
        </section>

        <section className="mt-6 rounded-3xl bg-felt-2 p-6">
          <p className="text-xs tracking-[0.28em] text-gold uppercase">Credit line</p>
          {quote.open ? (
            <>
              <p className="font-display mt-3 text-2xl tracking-wide uppercase">Open draw {formatGc(quote.principal)} GC</p>
              <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
                <div>
                  <dt className="text-xs text-muted">Principal</dt>
                  <dd className="font-mono tabular-nums">{formatGc(quote.principal)} GC</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted">Fee ({quote.feeBps / 100}%)</dt>
                  <dd className="font-mono tabular-nums">{formatGc(quote.fee)} GC</dd>
                </div>
              </dl>
              <p className="mt-4 text-sm leading-relaxed text-muted">
                Settles after the night. {formatGc(quote.principal + quote.fee)} GC comes out of your account — principal plus fee. Your own money,
                pulled forward.
              </p>
            </>
          ) : unlocked ? (
            <>
              <p className="font-display mt-3 text-2xl tracking-wide uppercase">Max draw {formatGc(quote.principal)} GC</p>
              <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
                <div>
                  <dt className="text-xs text-muted">Principal</dt>
                  <dd className="font-mono tabular-nums">{formatGc(quote.principal)} GC</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted">Fee ({quote.feeBps / 100}%)</dt>
                  <dd className="font-mono tabular-nums">{formatGc(quote.fee)} GC</dd>
                </div>
              </dl>
              <p className="mt-4 text-sm leading-relaxed text-muted">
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

        <section className="mt-6 rounded-3xl bg-felt-2 p-6">
          <p className="text-xs tracking-[0.28em] text-gold uppercase">Progression</p>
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

        <section className="mt-6 rounded-3xl bg-felt-2 p-6">
          <p className="text-xs tracking-[0.28em] text-gold uppercase">Program log</p>
          <ul className="mt-4 space-y-3">
            {txs.length === 0 ? <li className="text-sm text-muted">No instructions yet.</li> : null}
            {txs.map((tx) => (
              <li key={tx.signature} className="border-b border-ink/10 pb-3 font-mono text-[11px] last:border-0">
                <p className="text-gold">{tx.ix}</p>
                <p className="mt-1 text-muted">{tx.memo}</p>
                <p className="mt-1 text-muted/80">
                  {shortKey(tx.signature)} · slot {tx.slot}
                  {tx.gcDelta ? ` · ${tx.gcDelta > 0 ? "+" : ""}${tx.gcDelta} GC` : ""}
                </p>
              </li>
            ))}
          </ul>
        </section>
        <p className="mt-6 text-xs leading-relaxed text-muted">
          Match play is off-chain and server-authoritative. GC movement is an instruction on the Rave cluster — Solana-shaped accounts, PDAs, and
          signatures. Mainnet program deploy is the next protocol step.
        </p>
        <Link to="/" className="mt-4 inline-flex min-h-11 items-center text-xs tracking-[0.2em] text-muted uppercase">
          Back to the floor
        </Link>
      </main>
    </Shell>
  );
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
