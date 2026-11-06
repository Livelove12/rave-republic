import { createHash, timingSafeEqual } from "node:crypto";

/** No default or development bypass: unattended financial jobs require a secret. */
export function verifyJobAuthorization(header: string | null, secret: string | undefined): boolean {
  if (!secret || secret.length < 32 || !header || header.length > 1024) return false;
  const expected = createHash("sha256").update(`Bearer ${secret}`).digest();
  const supplied = createHash("sha256").update(header).digest();
  return timingSafeEqual(expected, supplied);
}
