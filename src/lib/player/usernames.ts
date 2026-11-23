export const USERNAME_MIN = 3;
export const USERNAME_MAX = 24;
export const RESERVED_USERNAMES = new Set([
  "admin", "administrator", "root", "support", "help", "moderator", "system",
  "protocol", "bank", "treasury", "rave", "raverepublic", "official", "security",
  "null", "undefined", "deleted", "anonymous",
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

export function usernameReserved(username: string): boolean {
  return RESERVED_USERNAMES.has(username) || /^(p_|admin_|support_|system_|rave_)/.test(username);
}

export function usernamePrefix(value: unknown): string {
  const prefix = normalizeUsername(value);
  if (usernameReserved(prefix)) throw new Error("That username is reserved");
  return prefix;
}
