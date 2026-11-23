import { useGameWallet } from "./game-wallet-provider";

/** No receive address, export, external-wallet login or private credential UI. */
export function EmbeddedWallet() {
  const { state, failed, retry } = useGameWallet();
  const ready = state?.status === "ready";
  const unavailable = state && !state.providerConfigured && !ready;
  const revoked = state?.status === "revoked";
  const needsRetry = failed || state?.status === "retry";
  const message = ready ? "Ready · linked to your player account"
    : unavailable ? "Game wallet setup is not available yet. Your account and practice points are safe."
    : revoked ? "Wallet access is paused. Contact support before sending."
    : needsRetry ? "We couldn't finish wallet setup. Your account is unchanged; try again in a minute."
    : "Setting up your game wallet automatically…";
  return <section className="account-panel mt-6 p-5 sm:p-6" aria-labelledby="game-wallet-title">
    <header className="flex flex-wrap items-end justify-between gap-2 border-b border-[#d5ad45]/30 pb-3">
      <h2 id="game-wallet-title" className="account-title text-2xl">Game wallet</h2>
      <span className="account-label text-[10px]">Automatic with your account</span>
    </header>
    <p className="account-panel-inset mt-4 px-3 py-3 text-sm text-sage" role={needsRetry ? "alert" : "status"} aria-live="polite">{message}</p>
    {needsRetry && !unavailable && <button type="button" onClick={retry} className="btn-emerald mt-3 min-h-11 rounded-lg px-4 font-display text-sm tracking-wide uppercase">Retry setup</button>}
    <p className="mt-4 text-sm leading-relaxed text-sage">No extra account, seed phrase or external connection to manage. Recover your player account through a linked sign-in method to regain access to the same game wallet.</p>
    <p className="mt-3 text-sm leading-relaxed text-sage">There is no deposit or top-up flow. Sends will go to an external wallet or another player's current username—not a game wallet address.</p>
    <p className="mt-3 text-xs leading-relaxed text-muted">Sending is not live yet. Game points remain separate and cannot be withdrawn or converted.</p>
  </section>;
}
