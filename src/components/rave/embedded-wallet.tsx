import { ContextualHelp } from "@/components/rave/contextual-help.tsx";
import { useGameWallet } from "./game-wallet-provider";

/** Concise embedded wallet status with contextual help link to Help Centre. */
export function EmbeddedWallet() {
  const { state, failed, retry } = useGameWallet();
  const ready = state?.status === "ready";
  const unavailable = state && !state.providerConfigured && !ready;
  const revoked = state?.status === "revoked";
  const needsRetry = failed || state?.status === "retry";
  const message = ready
    ? "Ready · linked to your player account"
    : unavailable
      ? "Game wallet setup is not available yet. Your player account is safe."
      : revoked
        ? "Wallet access is paused. Contact support before sending."
        : needsRetry
          ? "We couldn't finish wallet setup. Your account is unchanged; try again in a minute."
          : "Setting up your game wallet automatically…";

  return (
    <section className="account-panel mt-5 p-5 sm:p-6" aria-labelledby="game-wallet-title">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-[#8ed8d1]/25 pb-3">
        <div className="flex items-center gap-2">
          <h2 id="game-wallet-title" className="account-title text-xl">Game wallet custody</h2>
          <ContextualHelp
            label="How automatic game wallets work"
            title="Automatic Game Wallet"
            summary="Managed automatically alongside your sign-in method with no seed phrase required. Only match-settled SPL tokens enter this wallet."
            category="wallet"
            topic="game-balance-wallet"
          />
        </div>
        <span className="account-label text-[10px]">Automatic with your account</span>
      </header>
      <p
        className="account-panel-inset mt-3 px-3 py-2.5 text-sm text-sage"
        role={needsRetry ? "alert" : "status"}
        aria-live="polite"
      >
        {message}
      </p>
      {needsRetry && !unavailable ? (
        <button
          type="button"
          onClick={retry}
          className="btn-emerald mt-3 min-h-11 rounded-lg px-4 font-display text-sm tracking-wide uppercase"
        >
          Retry setup
        </button>
      ) : null}
    </section>
  );
}
