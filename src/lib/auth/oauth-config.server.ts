import type { GenericOAuthConfig } from "better-auth/plugins";
import { GROK_PROVIDERS } from "./providers.ts";
import { GROK_ISSUER_DEFAULT, PREVIEW_CLIENT_ID, PREVIEW_CLIENT_SECRET } from "./preview.ts";

type EnvMap = Record<string, string | undefined>;

function readEnv(env: EnvMap, key: string): string | undefined {
  const value = env[key]?.trim();
  return value ? value : undefined;
}

export interface ResolvedOAuthSetup {
  authConfigured: boolean;
  providerIds: string[];
  configs: GenericOAuthConfig[];
}

/**
 * Build Better Auth `genericOAuth` provider configurations.
 *
 * Supports two zero-cost deployment paths without changing provider IDs or
 * breaking existing linked accounts:
 * 1. Direct free Google OAuth (`GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET`)
 *    bound to `providerId: "grok-google"` (callback: `/api/auth/callback/grok-google`).
 * 2. Grok broker federation (`GROK_AUTH_CLIENT_ID` + `GROK_AUTH_CLIENT_SECRET`,
 *    or the preview fallback when neither direct Google nor broker creds are set).
 */
export function buildOAuthSetup(env: EnvMap = process.env): ResolvedOAuthSetup {
  if (readEnv(env, "VITE_AUTH_ENABLED") === "false") {
    return { authConfigured: false, providerIds: [], configs: [] };
  }

  const googleClientId = readEnv(env, "GOOGLE_CLIENT_ID");
  const googleClientSecret = readEnv(env, "GOOGLE_CLIENT_SECRET");
  const hasDirectGoogle = Boolean(googleClientId && googleClientSecret);

  const explicitBrokerId = readEnv(env, "GROK_AUTH_CLIENT_ID");
  const explicitBrokerSecret = readEnv(env, "GROK_AUTH_CLIENT_SECRET");
  const hasExplicitBroker = Boolean(explicitBrokerId && explicitBrokerSecret);

  // Use preview broker fallback only when neither explicit broker nor standalone
  // direct Google OAuth is configured.
  const useBroker = hasExplicitBroker || !hasDirectGoogle;
  const brokerClientId = explicitBrokerId ?? PREVIEW_CLIENT_ID;
  const brokerClientSecret = explicitBrokerSecret ?? PREVIEW_CLIENT_SECRET;
  const issuerBase = (readEnv(env, "GROK_AUTH_ISSUER") ?? GROK_ISSUER_DEFAULT).replace(/\/+$/, "");

  const configs: GenericOAuthConfig[] = [];

  for (const { providerId, idp } of GROK_PROVIDERS) {
    if (providerId === "grok-google" && hasDirectGoogle) {
      configs.push({
        providerId: "grok-google",
        clientId: googleClientId!,
        clientSecret: googleClientSecret!,
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenUrl: "https://oauth2.googleapis.com/token",
        userInfoUrl: "https://openidconnect.googleapis.com/v1/userinfo",
        scopes: ["openid", "profile", "email"],
        pkce: true,
        prompt: "select_account",
      });
      continue;
    }

    if (useBroker && brokerClientId && brokerClientSecret) {
      configs.push({
        providerId,
        clientId: brokerClientId,
        clientSecret: brokerClientSecret,
        authorizationUrl: `${issuerBase}/api/auth/oauth2/authorize`,
        tokenUrl: `${issuerBase}/api/auth/oauth2/token`,
        userInfoUrl: `${issuerBase}/api/auth/oauth2/userinfo`,
        scopes: ["openid", "profile", "email"],
        authorizationUrlParams: { idp, prompt: "login" },
      });
    }
  }

  const authConfigured = configs.length > 0;
  return {
    authConfigured,
    providerIds: configs.map((c) => c.providerId),
    configs,
  };
}
