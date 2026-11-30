/**
 * Server-side application origin & trusted-origin resolution.
 *
 * Prefers explicit `BETTER_AUTH_URL` / `APP_ORIGIN`, then falls back cleanly to
 * Vercel's automatic deployment hostnames (`VERCEL_PROJECT_PRODUCTION_URL`,
 * `VERCEL_URL`) so zero-cost Vercel deploys work without manual URL duplication.
 */
type EnvMap = Record<string, string | undefined>;

function readEnv(env: EnvMap, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

function normalizeOrigin(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    return parsed.origin;
  } catch {
    return undefined;
  }
}

export function resolveAppOrigin(env: EnvMap = process.env): string | undefined {
  return (
    normalizeOrigin(readEnv(env, "BETTER_AUTH_URL")) ??
    normalizeOrigin(readEnv(env, "APP_ORIGIN")) ??
    normalizeOrigin(readEnv(env, "VERCEL_PROJECT_PRODUCTION_URL")) ??
    normalizeOrigin(readEnv(env, "VERCEL_URL"))
  );
}

export function resolveTrustedOrigins(
  env: EnvMap,
  previewAllowedHosts: readonly string[],
  localDevOrigins: readonly string[],
): string[] {
  const explicit = [
    normalizeOrigin(readEnv(env, "BETTER_AUTH_URL")),
    normalizeOrigin(readEnv(env, "APP_ORIGIN")),
    normalizeOrigin(readEnv(env, "VERCEL_PROJECT_PRODUCTION_URL")),
    normalizeOrigin(readEnv(env, "VERCEL_URL")),
  ].filter((origin): origin is string => Boolean(origin));

  if (explicit.length > 0) {
    const isProd = readEnv(env, "VERCEL_ENV") === "production";
    return [...new Set(isProd ? explicit : [...explicit, ...localDevOrigins])];
  }

  return [
    ...new Set([
      ...previewAllowedHosts,
      ...previewAllowedHosts.flatMap((host) => [`https://${host}`, `http://${host}`]),
      ...localDevOrigins,
    ]),
  ];
}
