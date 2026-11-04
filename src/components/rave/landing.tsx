import { GROK_PROVIDERS, signIn } from "@/lib/auth/client";
import { SignInGate } from "@/lib/auth/gates";

import { SolanaWallet } from "./solana-wallet.tsx";
import { PublicLobby } from "./public-lobby.tsx";

const LAYERS = [
  { k: "Match", v: "MM", d: "Table cash. Dies at the door." },
  { k: "Practice", v: "GC", d: "Account credits. Not a crypto token." },
  { k: "Network", v: "SOL", d: "Solana network fees. Not table cash." },
];

export function Landing({ onDemo, onCreate }: { onDemo: () => void; onCreate: () => void }) {
  return (
    <main className="rave-landing mx-auto flex min-h-[calc(100dvh-72px)] max-w-5xl flex-col justify-center gap-8 px-3 py-8">
      <PublicLobby onCreate={onCreate} />
      <div className="grid items-end gap-6 lg:grid-cols-[1.15fr_0.85fr]">
        <div>
          <p className="text-[11px] font-black tracking-[0.35em] text-[#1e3a4c] uppercase">Property circuit</p>
          <h1 className="font-display mt-2 text-5xl leading-[0.92] tracking-[0.12em] text-[#163042] uppercase sm:text-7xl">
            Rave
            <br />
            Republic
          </h1>
          <p className="mt-4 max-w-md text-sm leading-relaxed text-[#243e4e]">
            Familiar Monopoly-style property trading: roll, buy, collect rent, trade, and build. Bankrupt your opponents to win. Play practice matches now; Solana token buy-in matches are planned, not live.
          </p>
          <dl className="mt-6 grid max-w-lg grid-cols-3 gap-2 text-xs">
            {LAYERS.map((row) => (
              <div key={row.k} className="sunken-recess rounded-xl p-3 text-slate-100">
                <dt className="text-[10px] font-black tracking-wider text-cyan-200 uppercase">{row.k}</dt>
                <dd className="cash-read mt-1 font-display text-lg tracking-widest">{row.v}</dd>
                <p className="mt-1 text-[11px] leading-snug text-slate-300">{row.d}</p>
              </div>
            ))}
          </dl>
        </div>

        <section className="pod-panel rounded-2xl p-5">
          <p className="text-[11px] font-black tracking-[0.28em] text-cyan-100 uppercase">Door</p>
          <button type="button" id="play-demo" className="aqua-btn mt-4 min-h-12 w-full rounded-xl py-3 text-base font-black tracking-widest uppercase" onClick={onDemo}>
            Practice with bots
          </button>
          <p className="mt-2 text-xs leading-relaxed text-slate-200">
            No account. Pick players and a character, get a link, send it anywhere — friends join the same table. Not GC,
            not SOL; the chips die when you leave.
          </p>
          <SignInGate
            fallback={
              <div className="mt-5 flex flex-col gap-2">
                <p className="text-[11px] font-black tracking-[0.2em] text-cyan-100 uppercase">Or sign in for practice GC</p>
                {GROK_PROVIDERS.map((p) => (
                  <button
                    key={p.providerId}
                    type="button"
                    onClick={() => signIn(p.providerId, { callbackURL: "/" })}
                    className="slate-btn min-h-11 rounded-xl py-3 text-sm font-black tracking-wider uppercase"
                  >
                    Continue with {p.label}
                  </button>
                ))}
                <p className="sunken-recess mt-2 rounded-lg px-3 py-2 font-mono text-[11px] leading-relaxed text-cyan-100">
                  Practice ledger only. No Solana escrow deposits or on-chain payouts.
                </p>
              </div>
            }
          >
            <p className="mt-4 text-sm text-slate-100">You are in. The floor is open.</p>
          </SignInGate>
        </section>
      </div>
      <section className="sunken-recess rounded-xl p-5 text-slate-100" aria-label="How to play">
        <h2 className="text-xl font-bold">What you do. How you win.</h2>
        <ol className="mt-3 list-decimal space-y-2 pl-5 text-sm leading-relaxed">
          <li>Create a practice game, pick the player count and your character, then send the invite link to friends.</li>
          <li>Start with $1,500 in match cash. Roll two dice and collect $200 when you pass GO. Buy unowned properties or send them to auction.</li>
          <li>Collect rent when opponents land on your properties. Trade for complete color sets, then build evenly to increase rent. Mortgage or sell buildings when you need cash.</li>
          <li>Doubles earn another roll; three doubles send you to jail. Leave jail with doubles, a card, or $50. Each decision has a 90-second clock.</li>
          <li>The last player standing wins. Timed games use net worth. Practice cash and credits cannot be withdrawn or exchanged for SOL.</li>
        </ol>
        <details className="mt-5 text-sm leading-relaxed">
          <summary className="cursor-pointer font-bold">How future token buy-in matches differ</summary>
          <p className="mt-2">The planned flow is: acquire the configured SPL token, review the buy-in, fees, payout split and refund rules, then approve an escrow deposit in your wallet. Play the match; verified results determine rewards from the prize pool. Your buy-in can be lost and profits are not guaranteed.</p>
          <p className="mt-2">This is not enabled yet. No token sale, escrow address, or payout claim is available. Never send funds to practice-ledger addresses.</p>
        </details>
      </section>
      <SolanaWallet />
    </main>
  );
}
