import { createFileRoute, Link } from "@tanstack/react-router";
import { GROK_PROVIDERS, adoptPreviewSession, authClient, authEnabled, signIn, signInWithLinkedWallet } from "@/lib/auth/client";
import { ClassicSkyline } from "@/components/game/classic/classic-chrome.tsx";
import { useEffect, useState } from "react";

export const Route = createFileRoute("/login")({ component: Login });

const field = "account-field mt-1 min-h-11 w-full rounded-lg px-3";
const label = "account-label block text-[11px]";

function Login() {
  const [mode, setMode] = useState<"login" | "signup" | "recover">("login");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [activeProviderIds, setActiveProviderIds] = useState<string[] | null>(null);
  const [providersResolved, setProvidersResolved] = useState(!authEnabled);
  useEffect(() => {
    if (!authEnabled) return;
    let alive = true;
    void authClient.$fetch<{ providers: string[] }>("/providers-status")
      .then((res) => {
        if (alive && !res.error && Array.isArray(res.data?.providers)) {
          setActiveProviderIds(res.data.providers);
        }
      })
      .catch(() => { /* Keep default provider list on transient error */ })
      .finally(() => {
        if (alive) setProvidersResolved(true);
      });
    return () => { alive = false; };
  }, []);
  const visibleProviders = activeProviderIds
    ? GROK_PROVIDERS.filter((p) => activeProviderIds.includes(p.providerId))
    : GROK_PROVIDERS;
  async function run(work: () => Promise<void>) {
    setBusy(true); setError(""); setNotice("");
    try { await work(); } catch (err) { setError(err instanceof Error ? err.message : "Something went wrong. Please try again."); }
    finally { setBusy(false); }
  }
  async function submit() {
    await run(async () => {
      if (mode === "recover") {
        const result = await authClient.requestPasswordReset({ email: email.trim(), redirectTo: "/reset-password" });
        if (result.error) throw new Error("Recovery could not be requested. Try again in a moment, or contact support if it keeps failing.");
        setNotice("If this email can recover an account, a reset link is on its way. Check your inbox and spam folder.");
      } else if (mode === "signup") {
        const result = await authClient.signUp.email({ name: name.trim(), email: email.trim(), password, callbackURL: "/login" });
        if (result.error) {
          const duplicate = result.error.message?.toLowerCase().includes("exist");
          throw new Error(duplicate
            ? "That email already has a player account. Sign in instead, or recover it below."
            : "Could not create your account. Check your details and try again.");
        }
        setPassword("");
        setNotice("Check your email to verify your account. Then sign in and choose your username.");
      } else {
        const result = await authClient.signIn.email({ email: email.trim(), password, callbackURL: "/wallet" });
        if (result.error) throw new Error("Email or password is incorrect. Try again, or recover your account below.");
        adoptPreviewSession(result.data?.token);
        window.location.assign("/wallet");
      }
    });
  }
  const title = mode === "signup" ? "Create account" : mode === "recover" ? "Recover account" : "Sign in";
  return (
    <main className="classic-screen grid min-h-dvh place-items-center px-4 py-8 sm:py-10">
      <ClassicSkyline />
      <section className="account-panel login-card relative z-10 w-full max-w-lg p-5 sm:p-8" aria-labelledby="account-title" aria-busy={busy}>
        <header className="text-center">
          <p className="account-label text-[11px]">Rave Republic</p>
          <h1 id="account-title" className="classic-banner-title mt-3 text-3xl sm:text-4xl">{title}</h1>
          <div className="account-rule mt-3" />
        </header>
        <p className="mx-auto mt-4 max-w-sm text-center text-sm leading-relaxed text-sage">
          One player account for every table. Choose a username after signing in; no wallet address required.
        </p>
        <div className="mt-5 flex flex-col gap-2">
          {authEnabled ? (
            !providersResolved ? (
              <div className="dash-skeleton h-12 w-full rounded-lg" role="status" aria-label="Loading sign-in options" />
            ) : (
              visibleProviders.map((p) => (
                <button
                  key={p.providerId}
                  type="button"
                  disabled={busy}
                  onClick={() => void run(() => signIn(p.providerId, { callbackURL: "/wallet", errorCallbackURL: "/login" }))}
                  className="classic-btn min-h-12 w-full rounded-lg px-4 font-display text-sm tracking-[0.12em] uppercase"
                >
                  Continue with {p.label}
                </button>
              ))
            )
          ) : (
            <p className="text-sm text-muted">Sign-in is disabled.</p>
          )}
        </div>
        {authEnabled && <>
          <div className="my-5 flex items-center gap-3" aria-hidden="true">
            <span className="account-rule flex-1" />
            <span className="account-label text-[10px]">or use email</span>
            <span className="account-rule flex-1" />
          </div>
          <form className="space-y-4" onSubmit={event => { event.preventDefault(); void submit(); }}>
            {mode === "signup" && (
              <label className="block">
                <span className={label}>Display name</span>
                <input className={field} name="name" autoComplete="nickname" maxLength={18} required value={name} onChange={event => setName(event.target.value)} />
              </label>
            )}
            <label className="block">
              <span className={label}>Email</span>
              <input
                className={field}
                name="email"
                type="email"
                autoComplete="email"
                autoCapitalize="none"
                spellCheck={false}
                maxLength={254}
                required
                value={email}
                onChange={event => setEmail(event.target.value)}
              />
            </label>
            {mode !== "recover" && (
              <label className="block">
                <span className={label}>Password</span>
                <input
                  className={field}
                  name="password"
                  type="password"
                  autoComplete={mode === "signup" ? "new-password" : "current-password"}
                  minLength={mode === "signup" ? 12 : undefined}
                  maxLength={128}
                  required
                  value={password}
                  onChange={event => setPassword(event.target.value)}
                  aria-describedby={mode === "signup" ? "password-hint" : undefined}
                />
                {mode === "signup" && (
                  <span id="password-hint" className="mt-1 block text-xs leading-relaxed text-muted">
                    At least 12 characters. Use a password, never a wallet seed phrase.
                  </span>
                )}
              </label>
            )}
            <button className="classic-btn classic-btn--red min-h-11 w-full rounded-lg px-3 font-display text-sm tracking-[0.12em] uppercase" disabled={busy} type="submit">
              {busy ? "Please wait…" : mode === "signup" ? "Create email account" : mode === "recover" ? "Send recovery link" : "Sign in with email"}
            </button>
          </form>
          <div className="mt-3 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-sm">
            {(["login", "signup", "recover"] as const).filter(item => item !== mode).map(item => (
              <button
                key={item}
                type="button"
                className="min-h-11 text-gold"
                disabled={busy}
                onClick={() => { setMode(item); setError(""); setNotice(""); setPassword(""); }}
              >
                {item === "signup" ? "Create account" : item === "recover" ? "Forgot password?" : "Back to sign in"}
              </button>
            ))}
          </div>
          {mode === "login" && (
            <div className="mt-1 text-center">
              <button
                type="button"
                className="min-h-11 text-xs text-muted underline decoration-[#d5ad45]/50 underline-offset-4"
                disabled={busy || !email.trim()}
                onClick={() => void run(async () => {
                  const result = await authClient.sendVerificationEmail({ email: email.trim(), callbackURL: "/login" });
                  if (result.error) throw new Error("Verification email could not be requested. Check the address and try again.");
                  setNotice("If verification is needed, a message is on its way to your inbox.");
                })}
              >
                Resend verification email
              </button>
            </div>
          )}
          {mode === "login" && (
            <div className="account-panel-inset mt-5 p-3">
              <p className="account-label text-[10px]">Optional</p>
              <button
                type="button"
                className="classic-btn mt-2 min-h-11 w-full rounded-lg px-3 font-display text-xs tracking-[0.12em] uppercase"
                disabled={busy}
                onClick={() => void run(signInWithLinkedWallet)}
              >
                Sign in with a linked wallet
              </button>
              <p className="mt-2 text-[11px] leading-relaxed text-sage">
                Verify a wallet and turn on wallet sign-in from an existing account first. Connecting a wallet alone never signs you in or authorizes a transaction.
              </p>
            </div>
          )}
        </>}
        {error && <p className="account-panel-inset mt-4 px-3 py-2 text-sm text-[#ffb4a8]" role="alert">{error}</p>}
        {notice && <p className="account-panel-inset mt-4 px-3 py-2 text-sm text-sage" role="status">{notice}</p>}
        <div className="mt-5 text-center">
          <Link to="/" className="inline-flex min-h-11 items-center text-xs tracking-[0.2em] text-sage uppercase">Back to the floor</Link>
        </div>
        <div className="mt-2 flex items-center justify-center gap-3 text-xs text-muted">
          <Link to="/privacy" className="hover:text-gold">Privacy Policy</Link>
          <span aria-hidden="true">·</span>
          <Link to="/terms" className="hover:text-gold">Terms of Service</Link>
        </div>
      </section>
    </main>
  );
}
