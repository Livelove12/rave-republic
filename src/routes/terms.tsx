import { createFileRoute, Link } from "@tanstack/react-router";
import { Shell } from "@/components/rave/shell.tsx";

export const Route = createFileRoute("/terms")({ component: TermsOfService });

function TermsOfService() {
  return (
    <Shell backdrop="felt">
      <main className="mx-auto max-w-3xl px-4 py-10">
        <header className="classic-page-head">
          <p className="account-label text-[11px]">Rave Republic</p>
          <h1 className="account-title mt-2 text-4xl">Terms of Service</h1>
          <p className="mt-2 text-xs text-muted">Last updated: November 25, 2026</p>
        </header>

        <article className="account-panel mt-6 space-y-5 rounded-2xl p-6 text-sm leading-relaxed text-sage">
          <section>
            <h2 className="account-label text-[11px] text-gold">1. Player accounts & security</h2>
            <p className="mt-2">
              You are responsible for safeguarding access to your Rave Republic sign-in methods, including your Google account and email password. Never enter or share an external wallet seed phrase or private key in passwords, usernames, or chats.
            </p>
          </section>

          <section>
            <h2 className="account-label text-[11px] text-gold">2. Practice credits & match cash</h2>
            <p className="mt-2">
              Practice Global Credit (<code>GC</code>) and in-match Monopoly money (<code>MM</code>) are virtual game units used solely for gameplay and ranking inside Rave Republic. They have no monetary value and cannot be sold, redeemed, withdrawn, or converted into cash or cryptocurrency tokens.
            </p>
          </section>

          <section>
            <h2 className="account-label text-[11px] text-gold">3. Embedded & external wallets</h2>
            <p className="mt-2">
              When embedded wallet provisioning is enabled, Rave Republic associates an automatic provider-managed game wallet identity with your player account under server-enforced safety policies. Optional external Solana wallet connections are used solely for signature-verified linking and stay separate from automatic game wallet records.
            </p>
          </section>

          <section>
            <h2 className="account-label text-[11px] text-gold">4. Fair play & acceptable use</h2>
            <p className="mt-2">
              Do not exploit bugs, automate spam registrations, spoof player identities, interfere with other players&apos; sessions, or attempt unauthorized access to accounts, game state, or infrastructure. Accounts engaging in abuse may be suspended or restricted.
            </p>
          </section>

          <section>
            <h2 className="account-label text-[11px] text-gold">5. Service availability & contact</h2>
            <p className="mt-2">
              Rave Republic is provided &ldquo;as is&rdquo; without warranties of uninterrupted availability, and features or rules may evolve over time. Questions or support requests may be sent to{" "}
              <a className="text-gold underline" href="mailto:hyperlinkthebabestation@gmail.com">
                hyperlinkthebabestation@gmail.com
              </a>
              .
            </p>
          </section>

          <div className="account-panel-inset flex flex-wrap items-center justify-between gap-3 p-4 text-xs">
            <Link to="/privacy" className="text-gold underline">Read Privacy Policy</Link>
            <Link to="/" className="text-sage underline">Back to Rave Republic</Link>
          </div>
        </article>
      </main>
    </Shell>
  );
}
