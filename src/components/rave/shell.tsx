import { ClassicLogo, ClassicSkyline } from "@/components/game/classic/classic-chrome.tsx";
import { HelpDialog } from "@/components/rave/help-dialog.tsx";
import { authEnabled, signOut } from "@/lib/auth/client";
import { hasGateSessionMarker } from "@/lib/auth/gate-session-marker";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Link } from "@tanstack/react-router";
import { ChevronDown, HelpCircle, LogOut, Settings, User, Wallet } from "lucide-react";
import { useState, useSyncExternalStore, type ReactNode } from "react";

const subscribeToNothing = () => () => {};
const noGateSessionOnServer = () => false;

export function Shell({
  children,
  username,
}: {
  children: ReactNode;
  gc?: number;
  username?: string;
  backdrop?: "sky" | "felt";
}) {
  const { user, isPending } = useCurrentUserState();
  const [signingOut, setSigningOut] = useState(false);
  const gateSession = useSyncExternalStore(
    subscribeToNothing,
    hasGateSessionMarker,
    noGateSessionOnServer,
  );

  const accountLabel = username
    ? `@${username}`
    : (user?.displayName ?? user?.primaryEmail ?? "Account");

  return (
    <div className="classic-screen relative min-h-dvh overflow-x-hidden">
      <ClassicSkyline />
      <header className="relative z-10 px-3 pt-3">
        <div className="classic-topbar mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-x-3 px-3 py-1.5 sm:flex-nowrap">
          <Link to="/" className="mx-auto flex min-h-11 items-center sm:mx-0" aria-label="Rave Republic floor">
            <ClassicLogo variant="banner" />
          </Link>
          <nav className="flex w-full flex-wrap items-center justify-center gap-1 text-[11px] font-black tracking-[0.14em] uppercase sm:w-auto sm:justify-end">
            <Link to="/" className="classic-topbar-link">
              Floor
            </Link>
            <Link to="/lobby" className="classic-topbar-link">
              Lobby
            </Link>
            <Link to="/rankings" className="classic-topbar-link">
              Rankings
            </Link>
            <Link to="/economy" className="classic-topbar-link">
              Economy
            </Link>
            <Link to="/exchange" className="classic-topbar-link">
              Exchange
            </Link>
            {user ? (
              <Link to="/wallet" className="classic-topbar-link">
                Wallet
              </Link>
            ) : null}
            <HelpDialog triggerClassName="classic-topbar-link" label="Help" />
            {user ? (
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    className="classic-account-trigger"
                    aria-label={`Account menu for ${accountLabel}`}
                  >
                    {user.profileImageUrl ? (
                      <img
                        src={user.profileImageUrl}
                        alt=""
                        className="h-6 w-6 shrink-0 rounded-full object-cover"
                      />
                    ) : (
                      <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-[#195e58] text-[11px] font-bold text-[#fbf9ee]">
                        {accountLabel.replace(/^@/, "").charAt(0).toUpperCase()}
                      </span>
                    )}
                    <span className="max-w-28 truncate">{accountLabel}</span>
                    <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#a9e9df]" aria-hidden="true" />
                  </button>
                </DropdownMenu.Trigger>

                <DropdownMenu.Portal>
                  <DropdownMenu.Content className="wallet-account-menu classic-panel" align="end" sideOffset={8}>
                    <DropdownMenu.Label className="px-2.5 pb-1.5 pt-1 text-[10px] font-bold tracking-[0.16em] text-[#a9e9df] uppercase">
                      Player account
                    </DropdownMenu.Label>
                    <DropdownMenu.Item asChild className="wallet-account-item">
                      <Link to="/profile" className="flex w-full items-center gap-2.5 text-sm text-[#fbf9ee]">
                        <User className="h-4 w-4 shrink-0 text-[#a9e9df]" aria-hidden="true" />
                        <span>Profile</span>
                      </Link>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item asChild className="wallet-account-item">
                      <Link to="/wallet" className="flex w-full items-center gap-2.5 text-sm text-[#fbf9ee]">
                        <Wallet className="h-4 w-4 shrink-0 text-[#8ef06a]" aria-hidden="true" />
                        <span>Wallet</span>
                      </Link>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item asChild className="wallet-account-item">
                      <Link to="/settings" className="flex w-full items-center gap-2.5 text-sm text-[#fbf9ee]">
                        <Settings className="h-4 w-4 shrink-0 text-[#a9e9df]" aria-hidden="true" />
                        <span>Settings</span>
                      </Link>
                    </DropdownMenu.Item>
                    <DropdownMenu.Item asChild className="wallet-account-item">
                      <Link to="/help" className="flex w-full items-center gap-2.5 text-sm text-[#fbf9ee]">
                        <HelpCircle className="h-4 w-4 shrink-0 text-[#a9e9df]" aria-hidden="true" />
                        <span>Help Centre</span>
                      </Link>
                    </DropdownMenu.Item>
                    {authEnabled && !gateSession ? (
                      <>
                        <DropdownMenu.Separator className="my-1 h-px bg-[#8ed8d1]/20" />
                        <DropdownMenu.Item
                          disabled={signingOut}
                          onSelect={() => {
                            setSigningOut(true);
                            void signOut().catch(() => setSigningOut(false));
                          }}
                          className="wallet-account-item w-full text-sm text-[#ffb4a8]"
                        >
                          <span className="flex items-center gap-2.5">
                            <LogOut className="h-4 w-4 shrink-0" aria-hidden="true" />
                            <span>{signingOut ? "Signing out…" : "Sign out"}</span>
                          </span>
                        </DropdownMenu.Item>
                      </>
                    ) : null}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            ) : !isPending ? (
              <Link to="/login" className="classic-topbar-link">
                Sign in
              </Link>
            ) : (
              <div className="h-8 w-20 animate-pulse rounded-full bg-[#8ed8d1]/30" />
            )}
          </nav>
        </div>
      </header>
      <div className="relative z-10">{children}</div>
      <footer className="relative z-10 mx-auto max-w-5xl px-4 py-6 text-center text-xs text-muted">
        <Link to="/rankings" className="hover:text-gold">Rankings</Link>
        <span className="mx-2" aria-hidden="true">·</span>
        <Link to="/help" className="hover:text-gold">Help Centre</Link>
        <span className="mx-2" aria-hidden="true">·</span>
        <Link to="/privacy" className="hover:text-gold">Privacy Policy</Link>
        <span className="mx-2" aria-hidden="true">·</span>
        <Link to="/terms" className="hover:text-gold">Terms of Service</Link>
      </footer>
    </div>
  );
}
