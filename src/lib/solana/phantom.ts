export interface PhantomProvider {
  isPhantom?: boolean;
  publicKey?: { toString: () => string };
  connect: () => Promise<{ publicKey: { toString: () => string } }>;
  disconnect?: () => Promise<void>;
  on?: (event: "accountChanged" | "disconnect", listener: (key?: { toString(): string } | null) => void) => void;
  removeListener?: (event: "accountChanged" | "disconnect", listener: (key?: { toString(): string } | null) => void) => void;
}

export function getPhantom(): PhantomProvider | null {
  if (typeof window === "undefined") return null;
  const host = window as unknown as { solana?: PhantomProvider; phantom?: { solana?: PhantomProvider } };
  const provider = host.phantom?.solana ?? host.solana;
  if (provider?.isPhantom) return provider;
  return null;
}
