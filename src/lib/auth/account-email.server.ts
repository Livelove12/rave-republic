type AccountEmail = { to: string; url: string; kind: "verify" | "reset" };
type EmailOptions = { apiKey?: string; from?: string; origin?: string; fetcher?: typeof fetch };

/** Server-only delivery. Missing configuration is an explicit failure, not a
 * pretend email or a recovery token printed to a log/browser response. */
export async function sendAccountEmail(message: AccountEmail, options: EmailOptions = {}): Promise<void> {
  const apiKey = options.apiKey ?? process.env.RESEND_API_KEY;
  const from = options.from ?? process.env.AUTH_EMAIL_FROM;
  const origin = options.origin ?? process.env.BETTER_AUTH_URL ?? process.env.APP_ORIGIN;
  if (!apiKey || !from || !origin) throw new Error("Account email delivery is not configured");
  const url = new URL(message.url);
  if (url.origin !== new URL(origin).origin || !["http:", "https:"].includes(url.protocol)) throw new Error("Invalid account email origin");
  const subject = message.kind === "verify" ? "Verify your Rave Republic email" : "Reset your Rave Republic password";
  const response = await (options.fetcher ?? fetch)("https://api.resend.com/emails", {
    method: "POST", signal: AbortSignal.timeout(10_000), headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from, to: [message.to], subject, text: `${subject}\n\n${url.href}\n\nIf you did not request this, ignore this email. Never share this link.` }),
  });
  if (!response.ok) throw new Error("Account email could not be delivered. Please try again later");
}
