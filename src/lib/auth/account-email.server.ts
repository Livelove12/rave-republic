import { resolveAppOrigin } from "./origin.server.ts";

type AccountEmail = { to: string; url: string; kind: "verify" | "reset" };
type EmailOptions = {
  apiKey?: string;
  brevoApiKey?: string;
  from?: string;
  origin?: string;
  fetcher?: typeof fetch;
};

export function isAccountEmailConfigured(env: Record<string, string | undefined> = process.env): boolean {
  const hasKey = Boolean(env.BREVO_API_KEY?.trim() || env.RESEND_API_KEY?.trim());
  const hasFrom = Boolean(env.AUTH_EMAIL_FROM?.trim());
  const hasOrigin = Boolean(resolveAppOrigin(env));
  return hasKey && hasFrom && hasOrigin;
}

/**
 * Server-only transactional account email delivery.
 *
 * Supports two free-tier HTTPS providers with zero extra dependencies:
 * - Brevo (`BREVO_API_KEY`): 300 free emails/day, works without a custom domain.
 * - Resend (`RESEND_API_KEY`): 3,000 free emails/month (100/day).
 *
 * Missing configuration fails closed rather than pretending delivery or printing
 * recovery tokens to logs or browser responses.
 */
export async function sendAccountEmail(message: AccountEmail, options: EmailOptions = {}): Promise<void> {
  const explicitResend = options.apiKey;
  const brevoKey = options.brevoApiKey ?? (explicitResend === undefined ? process.env.BREVO_API_KEY?.trim() : undefined);
  const resendKey = explicitResend ?? process.env.RESEND_API_KEY?.trim();
  const from = options.from ?? process.env.AUTH_EMAIL_FROM?.trim();
  const origin = options.origin ?? resolveAppOrigin();

  const useResend = Boolean(explicitResend) || (!brevoKey && Boolean(resendKey));
  const useBrevo = !useResend && Boolean(brevoKey);

  if ((!useBrevo && !useResend) || !from || !origin) {
    throw new Error("Account email delivery is not configured");
  }

  const url = new URL(message.url);
  if (url.origin !== new URL(origin).origin || !["http:", "https:"].includes(url.protocol)) {
    throw new Error("Invalid account email origin");
  }

  const subject = message.kind === "verify"
    ? "Verify your Rave Republic email"
    : "Reset your Rave Republic password";
  const text = `${subject}\n\n${url.href}\n\nIf you did not request this, ignore this email. Never share this link.`;
  const fetcher = options.fetcher ?? fetch;

  const response = useBrevo
    ? await fetcher("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "api-key": brevoKey!,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          sender: { name: "Rave Republic", email: from },
          to: [{ email: message.to }],
          subject,
          textContent: text,
        }),
      })
    : await fetcher("https://api.resend.com/emails", {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: {
          Authorization: `Bearer ${resendKey!}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from,
          to: [message.to],
          subject,
          text,
        }),
      });

  if (!response.ok) {
    throw new Error("Account email could not be delivered. Please try again later");
  }
}
