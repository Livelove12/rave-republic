import { createFileRoute, Link } from "@tanstack/react-router";
import { Shell } from "@/components/rave/shell.tsx";

export const Route = createFileRoute("/privacy")({ component: PrivacyPolicy });

function PrivacyPolicy() {
  return (
    <Shell backdrop="felt">
      <main className="mx-auto max-w-3xl px-4 py-10">
        <header className="classic-page-head">
          <p className="account-label text-[11px]">Rave Republic</p>
          <h1 className="account-title mt-2 text-4xl">Privacy Policy</h1>
          <p className="mt-2 text-xs text-muted">Last updated: November 25, 2026</p>
        </header>

        <article className="account-panel mt-6 space-y-5 rounded-2xl p-6 text-sm leading-relaxed text-sage">
          <section>
            <h2 className="account-label text-[11px] text-gold">1. Information we collect</h2>
            <p className="mt-2">
              When you create or use a Rave Republic player account, we collect the information needed to operate your account and game sessions:
            </p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>Email address, display name, and your chosen public <code>@username</code>.</li>
              <li>Google account subject identifier if you sign in with Google, or a salted password hash if you register with email and password.</li>
              <li>Session cookies (<code>__Host-grok-auth.*</code>) strictly required for signed-in sessions and CSRF protection.</li>
              <li>Gameplay and account records, including your Practice Global Credit (<code>GC</code>) ledger, match history, optional verified Solana wallet address, and automatic embedded game wallet mapping.</li>
            </ul>
          </section>

          <section>
            <h2 className="account-label text-[11px] text-gold">2. How we use information</h2>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>Authenticate your player account, maintain sessions, and link authorized sign-in methods.</li>
              <li>Send transactional account emails (email verification and password recovery links) through Brevo.</li>
              <li>Track practice point balances, lobby seats, and match outcomes accurately and prevent abuse or duplicate accounts.</li>
              <li>Provision your account&apos;s automatic embedded game wallet mapping when enabled.</li>
            </ul>
          </section>

          <section>
            <h2 className="account-label text-[11px] text-gold">3. Infrastructure & third-party processors</h2>
            <p className="mt-2">
              Rave Republic relies on trusted infrastructure providers to run the application: Vercel (hosting and serverless functions), Neon (PostgreSQL database storage), Google OAuth (optional sign-in), Brevo (transactional account email delivery), and Privy (server-side embedded game wallet infrastructure). We do not sell your personal information to third parties or use advertising trackers.
            </p>
          </section>

          <section>
            <h2 className="account-label text-[11px] text-gold">4. Data retention & deletion requests</h2>
            <p className="mt-2">
              We retain account and ledger records for as long as your account remains active or as needed for integrity and security auditing. You may request account information, correction, or deletion by emailing{" "}
              <a className="text-gold underline" href="mailto:hyperlinkthebabestation@gmail.com">
                hyperlinkthebabestation@gmail.com
              </a>
              .
            </p>
          </section>

          <div className="account-panel-inset flex flex-wrap items-center justify-between gap-3 p-4 text-xs">
            <Link to="/terms" className="text-gold underline">Read Terms of Service</Link>
            <Link to="/" className="text-sage underline">Back to Rave Republic</Link>
          </div>
        </article>
      </main>
    </Shell>
  );
}
