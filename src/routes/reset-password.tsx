import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { authClient } from "@/lib/auth/client";

export const Route = createFileRoute("/reset-password")({ component: ResetPassword });

const field = "account-field mt-1 min-h-11 w-full rounded-lg px-3";
const label = "account-label block text-[11px]";

function ResetPassword() {
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  async function reset() {
    setError("");
    const token = new URL(window.location.href).searchParams.get("token");
    if (!token) { setError("This recovery link is missing or expired. Request a new link from the sign-in page."); return; }
    if (password !== confirmation) { setError("Passwords must match. Check both fields and try again."); return; }
    setBusy(true);
    try {
      const result = await authClient.resetPassword({ token, newPassword: password });
      if (result.error) throw new Error("This recovery link is invalid or expired. Request a new link from the sign-in page.");
      setDone(true); setPassword(""); setConfirmation("");
      window.history.replaceState(null, "", "/reset-password");
    } catch (err) { setError(err instanceof Error ? err.message : "Could not update your password. Please try again."); }
    finally { setBusy(false); }
  }
  return <main className="account-felt grid min-h-dvh place-items-center px-4 py-8 sm:py-10">
    <section className="account-panel w-full max-w-sm p-6" aria-busy={busy}>
      <header className="text-center">
        <p className="account-label text-[11px]">Rave Republic</p>
        <h1 className="account-title mt-1 text-3xl">Reset password</h1>
        <div className="account-rule mt-3" />
      </header>
      {done ? <>
        <p className="account-panel-inset mt-5 px-3 py-2 text-sm leading-relaxed text-sage" role="status">
          Password updated. Previous sessions have been revoked. Sign in again with your new password.
        </p>
        <Link to="/login" className="btn-emerald mt-4 inline-flex min-h-11 w-full items-center justify-center rounded-lg px-3 font-display text-sm tracking-[0.12em] uppercase">
          Go to sign in
        </Link>
      </> : <form className="mt-5 space-y-4" onSubmit={event => { event.preventDefault(); void reset(); }}>
        <label className="block">
          <span className={label}>New password</span>
          <input type="password" name="new-password" autoComplete="new-password" minLength={12} maxLength={128} required className={field} value={password} onChange={event => setPassword(event.target.value)} aria-describedby="reset-password-hint" />
          <span id="reset-password-hint" className="mt-1 block text-xs leading-relaxed text-muted">At least 12 characters. Use a password, never a wallet seed phrase.</span>
        </label>
        <label className="block">
          <span className={label}>Confirm password</span>
          <input type="password" name="confirm-password" autoComplete="new-password" minLength={12} maxLength={128} required className={field} value={confirmation} onChange={event => setConfirmation(event.target.value)} />
        </label>
        <button type="submit" className="btn-red-pill min-h-11 w-full rounded-lg font-display text-sm tracking-[0.12em] uppercase" disabled={busy}>{busy ? "Updating…" : "Update password"}</button>
      </form>}
      {error && <p role="alert" className="account-panel-inset mt-4 px-3 py-2 text-sm text-[#ffb4a8]">{error}</p>}
      <div className="mt-4 text-center"><Link to="/login" className="inline-flex min-h-11 items-center text-sm text-gold">Back to sign in</Link></div>
    </section>
  </main>;
}
