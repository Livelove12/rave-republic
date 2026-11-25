import { ClassicLogo, ClassicSkyline } from "@/components/game/classic/classic-chrome.tsx";
import { UserButton } from "@/lib/auth/gates";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";

export function Shell({ children, gc, username }: { children: ReactNode; gc?: number; username?: string; backdrop?: "sky" | "felt" }) {
  const { user, isPending } = useCurrentUserState();
  return (
    <div className="classic-screen relative min-h-dvh overflow-x-hidden">
      <ClassicSkyline />
      <header className="relative z-10 px-3 pt-3">
        <div className="classic-topbar mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-x-3 px-3 py-1.5 sm:flex-nowrap">
          <Link to="/" className="mx-auto flex min-h-11 items-center sm:mx-0" aria-label="Rave Republic floor">
            <ClassicLogo variant="banner" />
          </Link>
          <nav className="flex w-full flex-wrap items-center justify-center gap-1 text-[11px] font-black tracking-[0.14em] uppercase sm:w-auto sm:justify-start">
            <Link to="/" className="classic-topbar-link">
              Floor
            </Link>
            <Link to="/economy" className="classic-topbar-link">
              Economy
            </Link>
            {user ? (
              <Link to="/wallet" className="classic-topbar-link">
                {username ? `@${username}` : "Account"}{typeof gc === "number" ? ` · ${gc}` : ""}
              </Link>
            ) : null}
            <div className="flex w-full min-w-0 justify-center sm:w-auto">
              {isPending ? <div className="h-8 w-24 animate-pulse rounded-full bg-[#8ed8d1]/30" /> : <UserButton />}
            </div>
          </nav>
        </div>
      </header>
      <div className="relative z-10">{children}</div>
      <footer className="relative z-10 mx-auto max-w-5xl px-4 py-6 text-center text-xs text-muted">
        <Link to="/privacy" className="hover:text-gold">Privacy Policy</Link>
        <span className="mx-2" aria-hidden="true">·</span>
        <Link to="/terms" className="hover:text-gold">Terms of Service</Link>
      </footer>
    </div>
  );
}
