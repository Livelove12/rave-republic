import { GROK_PROVIDERS, signIn } from "@/lib/auth/client";
import { SignInGate } from "@/lib/auth/gates";
import { DEMO_STAKE } from "@/lib/rave/constants.ts";
import { CLUSTER, GC_MINT, PROGRAM_ID, shortKey } from "@/lib/solana/encoding.ts";

const LAYERS = [
  { k: "Match", v: "MM", d: "Table cash. Dies at the door." },
  { k: "Account", v: "GC", d: "Global Credit. Stays." },
  { k: "Stake", v: "SOL", d: "Chain rail. Phantom." },
];

export function Landing({ onDemo }: { onDemo: () => void }) {
  return (
    <main className="mx-auto flex min-h-[calc(100dvh-72px)] max-w-5xl flex-col justify-center gap-8 px-3 py-8">
      <div className="grid items-end gap-6 lg:grid-cols-[1.15fr_0.85fr]">
        <div>
          <p className="text-[11px] font-black tracking-[0.35em] text-[#1e3a4c] uppercase">Property circuit</p>
          <h1 className="font-display mt-2 text-5xl leading-[0.92] tracking-[0.12em] text-[#163042] uppercase sm:text-7xl">
            Rave
            <br />
            Republic
          </h1>
          <p className="mt-4 max-w-md text-sm leading-relaxed text-[#243e4e]">
            Match cash dies with the night. GC stays. Sit the table, settle on the program, unlock higher rooms with what you earned.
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
            Play demo
          </button>
          <p className="mt-2 text-xs leading-relaxed text-slate-200">
            No account. Fixed stake of {DEMO_STAKE} play chips. Not GC, not SOL. The chips die when you leave the table.
          </p>
          <SignInGate
            fallback={
              <div className="mt-5 flex flex-col gap-2">
                <p className="text-[11px] font-black tracking-[0.2em] text-cyan-100 uppercase">Or sign in for real GC</p>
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
                  Cluster {CLUSTER}
                  <br />
                  Program {shortKey(PROGRAM_ID)}
                  <br />
                  GC mint {shortKey(GC_MINT)}
                </p>
              </div>
            }
          >
            <p className="mt-4 text-sm text-slate-100">You are in. The floor is open.</p>
          </SignInGate>
        </section>
      </div>
    </main>
  );
}
