import { UserButton } from "@/lib/auth/gates";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

function Skyline() {
  return (
    <div className="pointer-events-none fixed inset-0 z-0 overflow-hidden" aria-hidden="true">
      <div className="absolute inset-x-0 top-0 h-[65%] bg-gradient-to-b from-[#87b9e8] via-[#a8d3f8] to-[#bedef7]" />
      <div className="absolute top-6 left-1/4 h-24 w-64 rounded-full bg-white/70 blur-xl" />
      <div className="absolute top-10 -left-8 h-32 w-80 rounded-full bg-white/80 blur-2xl" />
      <div className="absolute top-8 right-4 h-28 w-72 rounded-full bg-white/70 blur-lg" />
      <svg className="absolute bottom-[18%] left-0 h-64 w-full text-[#5f7b8c] opacity-55" fill="currentColor" preserveAspectRatio="none" viewBox="0 0 1200 400">
        <polygon points="0,400 0,260 40,260 40,160 80,160 80,110 100,70 120,110 120,160 150,160 150,280 180,280 180,210 220,210 220,170 240,140 260,170 260,240 310,240 310,130 350,130 350,90 365,60 380,90 380,190 430,190 430,300 480,300 480,150 510,150 510,120 530,100 550,120 550,180 600,180 600,230 650,230 650,140 680,140 700,90 720,140 750,140 750,280 800,280 800,160 840,160 860,110 880,160 920,160 920,240 980,240 980,130 1010,130 1030,80 1050,130 1070,180 1120,180 1120,270 1160,270 1160,200 1200,200 1200,400" />
      </svg>
      <div className="absolute inset-x-0 bottom-0 h-[28%] border-t-4 border-[#334250] bg-gradient-to-t from-[#405364] via-[#546b7e] to-[#6e8498]" />
    </div>
  );
}

export function Shell({ children, gc, backdrop = "sky" }: { children: ReactNode; gc?: number; backdrop?: "sky" | "felt" }) {
  const { user, isPending } = useCurrentUserState();
  const felt = backdrop === "felt";
  return (
    <div className={felt ? "account-felt relative min-h-dvh overflow-x-hidden" : "demo-sky relative min-h-dvh overflow-x-hidden text-slate-100"}>
      {!felt && <Skyline />}
      <header className="relative z-10 px-3 pt-3">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-x-3 rounded-3xl border border-[#96afc7] bg-gradient-to-b from-[#7a95af] via-[#4d667e] to-[#344859] px-4 py-1.5 shadow-[inset_0_1px_1px_rgba(255,255,255,0.7),0_4px_10px_rgba(0,0,0,0.5)] sm:flex-nowrap sm:rounded-full">
          <Link to="/" className="mx-auto flex min-h-11 items-center gap-2 sm:mx-0">
            <span className="flex gap-1" aria-hidden="true">
              <span className="h-2.5 w-2.5 rounded-full bg-gradient-to-b from-[#ff7a75] to-[#cc2b24]" />
              <span className="h-2.5 w-2.5 rounded-full bg-gradient-to-b from-[#ffde6a] to-[#d69f16]" />
              <span className="h-2.5 w-2.5 rounded-full bg-gradient-to-b from-[#6ee560] to-[#2ca61c]" />
            </span>
            <span className="font-display text-sm tracking-[0.22em] text-white uppercase sm:text-base">Rave Republic</span>
          </Link>
          <nav className="flex w-full flex-wrap items-center justify-center gap-1 text-[11px] font-black tracking-[0.14em] uppercase sm:w-auto sm:justify-start">
            <Link to="/" className="inline-flex min-h-11 items-center px-2 text-sky-100">
              Floor
            </Link>
            <Link to="/economy" className="inline-flex min-h-11 items-center px-2 text-sky-100">
              Economy
            </Link>
            {user ? (
              <Link to="/wallet" className="inline-flex min-h-11 items-center px-2 text-sky-100">
                Account{typeof gc === "number" ? ` · ${gc}` : ""}
              </Link>
            ) : null}
            <div className="flex w-full min-w-0 justify-center sm:w-auto">
              {isPending ? <div className="h-8 w-24 animate-pulse rounded-full bg-white/20" /> : <UserButton />}
            </div>
          </nav>
        </div>
      </header>
      <div className="relative z-10">{children}</div>
    </div>
  );
}
