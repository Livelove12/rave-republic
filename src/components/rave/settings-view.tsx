import { TokenGlyph, TOKEN_LABEL } from "@/components/game/token-glyph.tsx";
import { EmbeddedWallet } from "@/components/rave/embedded-wallet";
import { PlayerIdentity } from "@/components/rave/player-identity";
import { SignInSettings } from "@/components/rave/sign-in-settings";
import type { ExternalWalletState } from "@/components/rave/use-external-wallet.ts";
import { playSound, setSoundEnabled, soundEnabled } from "@/lib/game/sound.ts";
import { TOKENS, type TokenId } from "@/lib/game/types.ts";
import type { AccountAuditEvent } from "@/lib/player/accounts.server.ts";
import { getMySecurityEvents } from "@/lib/player/api";
import type { WalletView } from "@/lib/rave/types.ts";
import { explorerAddress } from "@/lib/solana/network.ts";
import { Link } from "@tanstack/react-router";
import { Bell, Check, ExternalLink, Shield, ShieldCheck, Unplug, UserCog, Volume2, VolumeX, Wallet } from "lucide-react";
import { useEffect, useState } from "react";

export type SettingsTab = "account" | "notifications" | "security" | "connected";

const TABS: Array<{ id: SettingsTab; label: string; Icon: typeof UserCog }> = [
  { id: "account", label: "Account", Icon: UserCog },
  { id: "notifications", label: "Audio & Notifications", Icon: Bell },
  { id: "security", label: "Security", Icon: Shield },
  { id: "connected", label: "Connected accounts", Icon: Wallet },
];

function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function formatAuditKind(kind: string): string {
  return kind.replace(/[-_]/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}

export function SettingsView({
  userId,
  wallet,
  isDevFallback,
  ext,
  onSaveProfile,
  onUsernameChanged,
}: {
  userId: string;
  wallet: WalletView;
  isDevFallback: boolean;
  ext: ExternalWalletState;
  onSaveProfile: (name: string, token: TokenId) => Promise<void>;
  onUsernameChanged: (username: string) => void;
}) {
  const [tab, setTab] = useState<SettingsTab>("account");
  const [name, setName] = useState(wallet.name);
  const [token, setToken] = useState<TokenId>(wallet.token);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  const [soundOn, setSoundOn] = useState<boolean>(() =>
    typeof window !== "undefined" ? soundEnabled() : true,
  );
  const [auditEvents, setAuditEvents] = useState<AccountAuditEvent[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);

  useEffect(() => {
    setName(wallet.name);
    setToken(wallet.token);
  }, [wallet.name, wallet.token]);

  useEffect(() => {
    if (isDevFallback || tab !== "security") return;
    let active = true;
    setAuditLoading(true);
    void getMySecurityEvents()
      .then((rows) => {
        if (active) setAuditEvents(rows);
      })
      .catch(() => {
        if (active) setAuditEvents([]);
      })
      .finally(() => {
        if (active) setAuditLoading(false);
      });
    return () => {
      active = false;
    };
  }, [isDevFallback, tab]);

  async function saveSeatProfile(event: React.FormEvent) {
    event.preventDefault();
    const clean = name.trim();
    if (!clean) {
      setSaveError("Enter a display name.");
      return;
    }
    setSaving(true);
    setSaveError(null);
    setSaveNotice(null);
    try {
      await onSaveProfile(clean, token);
      setSaveNotice("Display name and board piece saved.");
      window.setTimeout(() => setSaveNotice(null), 2200);
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Could not save profile.");
    } finally {
      setSaving(false);
    }
  }

  function toggleSound(next: boolean) {
    setSoundEnabled(next);
    setSoundOn(next);
    if (next) playSound("click");
  }

  const networkLabel = ext.config?.network === "mainnet-beta" ? "Mainnet-Beta" : "Devnet";
  const isVerified = Boolean(ext.address && ext.verifiedWallet && ext.verifiedWallet === ext.address);

  return (
    <main className="mx-auto max-w-5xl space-y-5 px-3 py-5 sm:py-7">
      {/* Header */}
      <section className="classic-panel p-5 sm:p-6" aria-label="Settings header">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="account-label text-[11px]">Preferences &amp; security</p>
            <h1 className="account-title mt-0.5 text-3xl leading-none sm:text-4xl">Settings</h1>
            <p className="mt-2 text-xs text-[#a9e9df]/90">
              Manage your player profile, audio cues, security methods, and connected wallets.
            </p>
          </div>
          <Link to="/profile" className="classic-btn classic-btn--tiny min-h-10 px-3">
            View Profile
          </Link>
        </div>
      </section>

      <div className="grid items-start gap-5 lg:grid-cols-[230px_minmax(0,1fr)]">
        {/* Category Navigation */}
        <nav className="classic-panel p-3 sm:p-4" aria-label="Settings categories">
          <div className="flex flex-wrap gap-2 lg:flex-col">
            {TABS.map(({ id, label, Icon }) => {
              const active = tab === id;
              return (
                <button
                  key={id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setTab(id)}
                  className={`settings-nav-btn ${active ? "is-active" : ""}`}
                >
                  <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{label}</span>
                </button>
              );
            })}
          </div>
        </nav>

        {/* Active Category Content */}
        <div className="min-w-0 space-y-5">
          {tab === "account" ? (
            <>
              <section className="classic-panel p-5 sm:p-6" aria-label="Display profile settings">
                <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#8ed8d1]/25 pb-3">
                  <h2 className="account-title text-2xl">Table profile</h2>
                  <span className="account-label text-[10px]">Identity &amp; piece</span>
                </header>

                <form className="mt-4 space-y-4" onSubmit={saveSeatProfile}>
                  <label className="block text-xs text-[#d9f3ec]">
                    <span className="account-label block text-[10px]">Display name</span>
                    <input
                      type="text"
                      maxLength={18}
                      value={name}
                      disabled={saving}
                      onChange={(e) => setName(e.target.value)}
                      className="sunken-recess mt-1.5 min-h-11 w-full rounded-lg px-3 text-sm text-white"
                      placeholder="Player"
                    />
                  </label>

                  <div>
                    <div className="flex items-center justify-between gap-2">
                      <p className="account-label text-[10px]">Board piece</p>
                      <span className="font-mono text-xs text-[#ffe66a]">{TOKEN_LABEL[token]}</span>
                    </div>
                    <div className="mt-2 flex flex-wrap gap-2.5">
                      {TOKENS.map((t) => (
                        <button
                          key={t}
                          type="button"
                          disabled={saving}
                          aria-label={TOKEN_LABEL[t]}
                          aria-pressed={token === t}
                          onClick={() => setToken(t)}
                          className={`flex h-11 w-11 items-center justify-center rounded-full ${
                            token === t ? "gold-ring" : "gold-ring-wait opacity-80 hover:opacity-100"
                          }`}
                        >
                          <TokenGlyph token={t} className="h-6 w-6" />
                        </button>
                      ))}
                    </div>
                  </div>

                  {saveError ? (
                    <p className="text-xs text-[#ffb4a8]" role="alert">
                      {saveError}
                    </p>
                  ) : null}
                  {saveNotice ? (
                    <p className="inline-flex items-center gap-1.5 text-xs text-[#8ef06a]" role="status">
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                      <span>{saveNotice}</span>
                    </p>
                  ) : null}

                  <div className="flex justify-end">
                    <button type="submit" className="classic-btn classic-btn--green" disabled={saving}>
                      {saving ? "Saving…" : "Save profile"}
                    </button>
                  </div>
                </form>
              </section>

              {!isDevFallback ? (
                <PlayerIdentity key={`identity-${userId}`} onUsernameChanged={onUsernameChanged} />
              ) : (
                <section className="classic-panel p-5 sm:p-6">
                  <h2 className="account-title text-xl">Handle &amp; player search</h2>
                  <p className="mt-2 text-xs text-[#a9e9df]/85">
                    Unique @username claiming and account recovery are active when signed in with a real account.
                  </p>
                </section>
              )}
            </>
          ) : null}

          {tab === "notifications" ? (
            <section className="classic-panel p-5 sm:p-6" aria-label="Audio, appearance, and notifications">
              <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#8ed8d1]/25 pb-3">
                <h2 className="account-title text-2xl">Audio &amp; Notifications</h2>
                <span className="account-label text-[10px]">Tabletop cues</span>
              </header>

              <div className="mt-4 space-y-4">
                <div className="account-panel-inset flex flex-wrap items-center justify-between gap-3 rounded-xl p-4">
                  <div className="flex items-start gap-3">
                    {soundOn ? (
                      <Volume2 className="mt-0.5 h-5 w-5 shrink-0 text-[#8ef06a]" aria-hidden="true" />
                    ) : (
                      <VolumeX className="mt-0.5 h-5 w-5 shrink-0 text-[#a9e9df]/70" aria-hidden="true" />
                    )}
                    <div>
                      <p className="font-display text-base tracking-wide text-[#fbf9ee] uppercase">
                        Board sound effects
                      </p>
                      <p className="mt-0.5 text-xs text-[#a9e9df]/85">
                        Synthesized WebAudio dice rolls, cash alerts, card draws, and win cues (no external audio files).
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      className="classic-btn classic-btn--tiny"
                      disabled={!soundOn}
                      onClick={() => playSound("dice")}
                    >
                      Test sound
                    </button>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={soundOn}
                      aria-label="Board sound effects"
                      onClick={() => toggleSound(!soundOn)}
                      className={`classic-btn classic-btn--tiny ${soundOn ? "classic-btn--green" : ""}`}
                    >
                      {soundOn ? "On" : "Off"}
                    </button>
                  </div>
                </div>

                <div className="account-panel-inset rounded-xl p-4">
                  <p className="font-display text-base tracking-wide text-[#fbf9ee] uppercase">
                    Table alerts
                  </p>
                  <ul className="mt-2.5 space-y-1.5 text-xs leading-relaxed text-[#d9f3ec]">
                    <li>• Floor dashboard notices surface active seats, open waiting rooms, and wallet setup status.</li>
                    <li>• Waiting rooms show live house-rule acceptance status and the 5-minute unfilled-room timer.</li>
                  </ul>
                </div>
              </div>
            </section>
          ) : null}

          {tab === "security" ? (
            <>
              {!isDevFallback ? (
                <>
                  <SignInSettings key={`security-${userId}`} />

                  <section className="classic-panel p-5 sm:p-6" aria-label="Security activity">
                    <header className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/25 pb-3">
                      <h2 className="account-title text-xl">Recent account security events</h2>
                      <span className="account-label text-[10px]">Audit log</span>
                    </header>

                    {auditLoading ? (
                      <div className="mt-3 space-y-2" role="status" aria-label="Loading security events">
                        <div className="dash-skeleton h-10 rounded-lg" />
                        <div className="dash-skeleton h-10 rounded-lg" />
                      </div>
                    ) : auditEvents.length === 0 ? (
                      <p className="mt-3 text-xs text-[#a9e9df]/85">No security events recorded yet.</p>
                    ) : (
                      <ul className="ext-list mt-2">
                        {auditEvents.slice(0, 10).map((ev) => (
                          <li key={ev.id} className="ext-row">
                            <span className="font-display text-sm tracking-wide text-[#fbf9ee] uppercase">
                              {formatAuditKind(ev.kind)}
                            </span>
                            <time className="font-mono text-xs text-[#a9e9df]/85" dateTime={ev.createdAt}>
                              {new Date(ev.createdAt).toLocaleString()}
                            </time>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                </>
              ) : (
                <section className="classic-panel p-5 sm:p-6">
                  <h2 className="account-title text-2xl">Account security</h2>
                  <p className="mt-2 text-xs leading-relaxed text-[#d9f3ec]">
                    Sign in methods, session revocation, password reset, and audit events are enabled when signing in with Google OAuth, Email, or verified wallet login.
                  </p>
                </section>
              )}
            </>
          ) : null}

          {tab === "connected" ? (
            <>
              <section className="classic-panel p-5 sm:p-6" aria-label="External Solana wallet connection">
                <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#8ed8d1]/25 pb-3">
                  <div>
                    <h2 className="account-title text-2xl">External Solana wallet</h2>
                    <p className="mt-0.5 text-xs text-[#a9e9df]/85">
                      Connect and optionally verify ownership for mainnet entries and payouts ({networkLabel}).
                    </p>
                  </div>
                  <Link to="/wallet" search={{ account: "external" } as Record<string, string>} className="classic-btn classic-btn--tiny">
                    Open External Wallet
                  </Link>
                </header>

                <div className="account-panel-inset mt-4 space-y-3 rounded-xl p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <p className="account-label text-[10px]">Browser wallet session</p>
                      <p className="mt-0.5 font-mono text-sm text-[#fbf9ee]">
                        {ext.address ? shortAddress(ext.address) : "Not connected"}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {ext.address ? (
                        <>
                          <button
                            type="button"
                            className="classic-btn classic-btn--tiny classic-btn--green gap-1.5"
                            disabled={!ext.signedIn || ext.authPending || ext.proofPending || !!ext.configError}
                            onClick={() => void ext.verifyOwnership()}
                          >
                            <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>
                              {ext.proofPending ? "Verifying…" : isVerified ? "Ownership verified" : "Verify ownership"}
                            </span>
                          </button>
                          <button
                            type="button"
                            className="classic-btn classic-btn--tiny gap-1.5"
                            onClick={() => void ext.disconnect()}
                          >
                            <Unplug className="h-3.5 w-3.5" aria-hidden="true" />
                            <span>Disconnect</span>
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="classic-btn classic-btn--green classic-btn--tiny"
                          disabled={ext.busy || !!ext.configError}
                          onClick={() => void ext.connect()}
                        >
                          {ext.busy ? "Connecting…" : "Connect wallet"}
                        </button>
                      )}
                    </div>
                  </div>

                  {ext.verifiedWallet && ext.config ? (
                    <p className="flex flex-wrap items-center gap-2 text-xs text-[#8ef06a]">
                      <span>Linked payout address: {shortAddress(ext.verifiedWallet)}</span>
                      <a
                        href={explorerAddress(ext.verifiedWallet, ext.config.network)}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 underline"
                      >
                        <span>Explorer</span>
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </a>
                    </p>
                  ) : null}

                  {ext.error || ext.configError ? (
                    <p className="text-xs text-[#ffb4a8]" role="alert">
                      {ext.configError || ext.error}
                    </p>
                  ) : null}
                  {ext.proofStatus ? (
                    <p className="text-xs text-[#c3f6f0]" role="status">
                      {ext.proofStatus}
                    </p>
                  ) : null}
                </div>
              </section>

              {!isDevFallback ? <EmbeddedWallet /> : null}
            </>
          ) : null}
        </div>
      </div>
    </main>
  );
}
