import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { z } from "zod";

// Client-safe RPC boundaries. TanStack forbids importing a .server.ts module
// directly from UI; handler-only imports are removed from the browser bundle.
// Implementation serverFns retain their own authentication for server callers.
export const requestWalletChallenge = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ pubkey: z.string().min(32).max(44) }).strict())
  .handler(async ({ data, context }) => {
    const proof = await import("./wallet-proof.server");
    return proof.requestWalletChallengeForSession(context, data);
  });

export const verifyWalletChallenge = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator(z.object({ challengeId: z.string().uuid(), signature: z.string().length(88) }).strict())
  .handler(async ({ data, context }) => {
    const proof = await import("./wallet-proof.server");
    return proof.verifyWalletChallengeForSession(context, data);
  });

export const getVerifiedWallet = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const proof = await import("./wallet-proof.server");
    return proof.getVerifiedWalletForSession(context);
  });

export interface PhantomProvider {
  isPhantom?: boolean;
  publicKey?: { toString: () => string };
  connect: () => Promise<{ publicKey: { toString: () => string } }>;
  disconnect?: () => Promise<void>;
  signMessage?: (message: Uint8Array, display?: "utf8" | "hex") => Promise<{ signature: Uint8Array; publicKey: { toString(): string } }>;
  signAndSendTransaction?: (transaction: unknown) => Promise<{ signature: string } | string>;
  on?: (event: "accountChanged" | "disconnect", listener: (key?: { toString(): string } | null) => void) => void;
  removeListener?: (event: "accountChanged" | "disconnect", listener: (key?: { toString(): string } | null) => void) => void;
}

export function getPhantom(): PhantomProvider | null {
  if (typeof window === "undefined") return null;
  const host = window as unknown as {
    solana?: PhantomProvider;
    solflare?: PhantomProvider;
    phantom?: { solana?: PhantomProvider };
  };
  const candidates = [host.phantom?.solana, host.solflare, host.solana];
  for (const provider of candidates) {
    if (provider && typeof provider.connect === "function") return provider;
  }
  return null;
}
