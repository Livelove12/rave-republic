import { TOKENS, type TokenId } from "@/lib/game/types.ts";

export const PROFILE_KEY = "mono_profile_v3";

export interface Profile {
  version: 3;
  username: string;
  token: TokenId;
  wallet: string;
}

const DEFAULTS: Profile = {
  version: 3,
  username: "Player",
  token: "shoe",
  wallet: "",
};

export function loadProfile(): Profile {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw) as Partial<Profile>;
    const token = TOKENS.includes(parsed.token as TokenId) ? (parsed.token as TokenId) : "shoe";
    return {
      version: 3,
      username: (parsed.username ?? "Player").slice(0, 18),
      token,
      wallet: parsed.wallet ?? "",
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveProfile(p: Profile) {
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify({ ...p, version: 3 }));
  } catch {
    /* ignore */
  }
}

function toHex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function deriveWalletFromTelegram(tgId: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode("monopoly-tycoon-v1"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(String(tgId)));
  return toHex(sig).slice(0, 44);
}

export async function randomWallet(): Promise<string> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return toHex(digest).slice(0, 44);
}

export async function ensureWallet(profile: Profile, tgId?: string): Promise<Profile> {
  if (profile.wallet) return profile;
  const wallet = tgId ? await deriveWalletFromTelegram(tgId) : await randomWallet();
  const next = { ...profile, wallet };
  saveProfile(next);
  return next;
}
