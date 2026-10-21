import { createFileRoute, Link } from "@tanstack/react-router";
import { GROK_PROVIDERS, authEnabled, signIn } from "@/lib/auth/client";

export const Route = createFileRoute("/login")({ component: Login });

function Login() {
  return (
    <main className="grid min-h-dvh place-items-center bg-felt px-6 text-ink">
      <div className="w-full max-w-sm rounded-3xl bg-felt-2 p-6">
        <p className="text-xs tracking-[0.35em] text-gold uppercase">Rave Republic</p>
        <h1 className="font-display mt-2 text-3xl tracking-[0.16em] uppercase">Sign in</h1>
        <p className="mt-2 text-sm text-muted">Your account holds GC. The table uses match money only.</p>
        <div className="mt-6 flex flex-col gap-2">
          {authEnabled ? (
            GROK_PROVIDERS.map((p) => (
              <button
                key={p.providerId}
                type="button"
                onClick={() => signIn(p.providerId, { callbackURL: "/" })}
                className="buy-btn rounded-lg py-3"
              >
                Continue with {p.label}
              </button>
            ))
          ) : (
            <p className="text-sm text-muted">Sign-in is disabled.</p>
          )}
        </div>
        <Link to="/" className="mt-6 inline-block text-xs tracking-[0.2em] text-muted uppercase">
          Back to the floor
        </Link>
      </div>
    </main>
  );
}
