import { useEffect, useState } from "react";
import { authClient, GROK_PROVIDERS, linkSignInProvider, signOut } from "@/lib/auth/client";

type Method = { id: string; providerId: string };
type Session = { id: string; token: string; createdAt: Date | string; expiresAt: Date | string };

function methodLabel(providerId: string) {
  if (providerId === "credential") return "Email & password";
  return GROK_PROVIDERS.find(provider => provider.providerId === providerId)?.label ?? "Verified platform sign-in";
}

export function SignInSettings() {
  const { data: current } = authClient.useSession();
  const [methods, setMethods] = useState<Method[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [sessionsStale, setSessionsStale] = useState(false);
  const [activeProviderIds, setActiveProviderIds] = useState<string[] | null>(null);
  const [walletEnabled, setWalletEnabled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  async function refresh() {
    const [accounts, active, providersRes] = await Promise.all([
      authClient.listAccounts(),
      authClient.listSessions(),
      authClient.$fetch<{ providers: string[] }>("/providers-status"),
    ]);
    if (accounts.error) throw new Error("Could not load sign-in methods. Refresh and try again.");
    setMethods(accounts.data ?? []);
    if (active.error) { setSessions([]); setSessionsStale(true); }
    else { setSessions(active.data ?? []); setSessionsStale(false); }
    if (!providersRes.error && Array.isArray(providersRes.data?.providers)) {
      setActiveProviderIds(providersRes.data.providers);
    }
    const wallet = await authClient.$fetch<{ enabled: boolean }>("/wallet-login/status");
    if (!wallet.error) setWalletEnabled(Boolean(wallet.data?.enabled));
  }
  useEffect(() => {
    if (new URL(window.location.href).searchParams.has("error")) setError("Provider linking did not finish. Sign in again and retry from this account's settings.");
    void refresh().catch(err => setError(err instanceof Error ? err.message : "Could not load account settings. Refresh and try again."));
  }, []);
  async function run(work: () => Promise<void>) {
    setBusy(true); setError(""); setNotice("");
    try { await work(); } catch (err) { setError(err instanceof Error ? err.message : "Something went wrong. Please try again."); }
    finally { setBusy(false); }
  }
  return <section className="account-panel mt-6 p-5 sm:p-6" aria-label="Sign-in methods and sessions" aria-busy={busy}>
    <header className="flex flex-wrap items-end justify-between gap-2 border-b border-[#8ed8d1]/25 pb-3">
      <h2 className="account-title text-2xl">Sign-in & recovery</h2>
      <span className="account-label text-[10px]">Account security</span>
    </header>
    <p className="mt-3 text-sm leading-relaxed text-sage">Link methods here while signed in; do not create a second account. Sensitive changes require a sign-in within the last five minutes.</p>
    <h3 className="account-label mt-5 text-[11px]">Connected methods</h3>
    <ul className="mt-2 space-y-2">{methods.map(method => {
      const name = methodLabel(method.providerId);
      return <li key={method.id} className="account-panel-inset flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
        <span>{name}</span>
        <button
          type="button"
          className="min-h-11 text-gold"
          aria-label={`Remove ${name}`}
          disabled={busy || methods.length < 2}
          onClick={() => void run(async () => {
            if (!window.confirm(`Remove ${name} from this account? Make sure another sign-in method still works.`)) return;
            const result = await authClient.unlinkAccount({ accountId: method.id });
            if (result.error) throw new Error(result.error.message ?? "Could not remove this sign-in method. Keep at least one method and try again.");
            await refresh(); setNotice(`${name} removed. Your player ID and game history are unchanged.`);
          })}
        >Remove</button>
      </li>;
    })}</ul>
    {methods.length < 2 && <p className="mt-2 text-xs leading-relaxed text-muted">Keep at least one sign-in method. Add another before removing this one.</p>}
    <div className="mt-4 flex flex-wrap gap-3">{GROK_PROVIDERS.filter(provider => (!activeProviderIds || activeProviderIds.includes(provider.providerId)) && !methods.some(method => method.providerId === provider.providerId)).map(provider => <button key={provider.providerId} type="button" className="btn-emerald min-h-11 rounded-lg px-3 font-display text-sm tracking-[0.12em] uppercase" disabled={busy} onClick={() => void run(() => linkSignInProvider(provider.providerId))}>Link {provider.label}</button>)}</div>
    <button type="button" className="btn-gold mt-4 min-h-11 rounded-lg px-3 font-display text-sm tracking-[0.12em] uppercase" disabled={busy || !current?.user.emailVerified} onClick={() => void run(async () => {
      if (!current?.user.email) throw new Error("A verified recovery email is required before you can set a password.");
      const result = await authClient.requestPasswordReset({ email: current.user.email, redirectTo: "/reset-password" });
      if (result.error) throw new Error("Could not send a password setup or recovery link. Try again in a moment.");
      setNotice("Check your verified email to set or reset your password. Your player account stays the same.");
    })}>Set or recover email password</button>
    {!current?.user.emailVerified && <p className="mt-2 text-xs text-muted">Verify your account email before using email recovery or adding a password.</p>}
    <label className="account-panel-inset mt-4 flex min-h-11 items-center gap-3 px-3 text-sm">
      <input
        type="checkbox"
        name="wallet-login-enabled"
        className="h-5 w-5 accent-[#e8bd4a]"
        checked={walletEnabled}
        disabled={busy}
        onChange={event => {
          const enabled = event.target.checked;
          void run(async () => {
            const result = await authClient.$fetch<{ enabled: boolean }>("/wallet-login/permission", { method: "POST", body: { enabled } });
            if (result.error) throw new Error(result.error.message ?? "Could not change wallet sign-in. Try again.");
            setWalletEnabled(Boolean(result.data?.enabled));
            setNotice(enabled ? "Wallet sign-in enabled. No transaction was authorized." : "Wallet sign-in disabled. Your player account is unchanged.");
          });
        }}
      />
      Allow my ownership-verified external wallet to sign in
    </label>
    <p className="mt-2 text-xs leading-relaxed text-muted">Optional. Verify ownership in External Wallet first. This sign-in option never replaces your game wallet or moves funds.</p>
    <h3 className="account-label mt-6 text-[11px]">Active sessions</h3>
    <ul className="mt-2 space-y-2">{sessions.length === 0 ? <li className="account-panel-inset px-3 py-2 text-sm text-muted">{sessionsStale ? "Sign in again within 5 minutes to inspect or manage active sessions." : "No active sessions found."}</li> : sessions.map(session => <li key={session.id} className="account-panel-inset flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
      <span>
        {session.id === current?.session.id ? "This session" : "Other session"} · <time dateTime={new Date(session.createdAt).toISOString()}>{new Date(session.createdAt).toLocaleDateString()}</time>
      </span>
      {session.id !== current?.session.id && <button type="button" className="min-h-11 text-gold" aria-label="Revoke this session" disabled={busy} onClick={() => void run(async () => {
        if (!window.confirm("Revoke this session? That device will be signed out.")) return;
        const result = await authClient.revokeSession({ token: session.token });
        if (result.error) throw new Error(result.error.message ?? "Could not revoke this session. Try again.");
        await refresh(); setNotice("Session revoked.");
      })}>Revoke</button>}
    </li>)}</ul>
    <div className="mt-3 flex flex-wrap gap-3">
      <button type="button" className="btn-bottom-bar min-h-11 rounded-lg px-3 font-display text-sm tracking-[0.12em] uppercase" disabled={busy} onClick={() => void run(async () => {
        if (!window.confirm("Sign out every other session? Only this device will stay signed in.")) return;
        const result = await authClient.revokeOtherSessions();
        if (result.error) throw new Error(result.error.message ?? "Could not sign out other sessions. Try again.");
        await refresh(); setNotice("Other sessions signed out.");
      })}>Sign out other sessions</button>
      <button type="button" className="btn-red-pill min-h-11 rounded-lg px-3 font-display text-sm tracking-[0.12em] uppercase" disabled={busy} onClick={() => void run(async () => {
        if (!window.confirm("Sign out of this account on this device?")) return;
        await signOut();
      })}>Sign out</button>
    </div>
    {error && <p role="alert" className="account-panel-inset mt-3 px-3 py-2 text-sm text-[#ffb4a8]">{error}</p>}
    {notice && <p role="status" className="account-panel-inset mt-3 px-3 py-2 text-sm text-sage">{notice}</p>}
  </section>;
}
