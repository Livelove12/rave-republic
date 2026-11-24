export const USERNAME_MIN = 3;
export const USERNAME_MAX = 24;
export const RESERVED_USERNAMES = new Set([
  "admin", "administrator", "root", "support", "help", "moderator", "system",
  "protocol", "bank", "treasury", "rave", "raverepublic", "official", "security",
  "null", "undefined", "deleted", "anonymous",
  "staff", "dev", "bot", "owner", "founder", "ceo",
  "helpdesk", "billing", "wallet", "escrow", "house", "dealer",
]);

/** ASCII handles intentionally avoid Unicode confusables and locale folding. */
export function normalizeUsername(value: unknown): string {
  if (typeof value !== "string") throw new Error("Enter a username");
  const username = value.trim().replace(/^@/, "").toLowerCase();
  if (!/^[a-z][a-z0-9_]{2,23}$/.test(username)) {
    throw new Error("Use 3–24 letters, numbers or underscores, starting with a letter");
  }
  return username;
}

export function usernameFormatAllowed(username: string): boolean {
  return !username.includes("__") && !username.endsWith("_");
}

export function usernameReserved(username: string): boolean {
  return (
    RESERVED_USERNAMES.has(username) ||
    /^(p_|admin_|support_|system_|rave_|raverepublic_|moderator_|official_|security_|treasury_|bank_|staff_|bot_|dev_)/.test(username) ||
    /_(admin|support|official|moderator|staff|security|system|treasury|bank|bot)$/.test(username)
  );
}

export function usernamePrefix(value: unknown): string {
  const prefix = normalizeUsername(value);
  if (usernameReserved(prefix)) throw new Error("That username is reserved");
  return prefix;
}
