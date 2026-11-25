export function formatUsd(value: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

export function formatUsdDelta(delta: number): string {
  const abs = formatUsd(Math.abs(delta));
  return delta >= 0 ? `+${abs}` : `-${abs}`;
}

export function formatPct(pct: number): string {
  return `${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%`;
}

export function tokenDisplayName(symbol: string): string {
  const upper = symbol.toUpperCase();
  if (upper === "SOL" || upper === "WSOL") return "Solana";
  if (upper === "USDC") return "USD Coin";
  if (upper === "USDT") return "Tether USD";
  return symbol;
}

export function AssetIcon({ ticker }: { ticker: string }) {
  const symbol = ticker.toUpperCase();
  if (symbol === "SOL" || symbol === "WSOL") {
    return (
      <span className="ext-token-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" className="h-5 w-5">
          <defs>
            <linearGradient id="solMark" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#8ef06a" />
              <stop offset="1" stopColor="#8ed8d1" />
            </linearGradient>
          </defs>
          <path d="M5 7h12l2-2.5H7L5 7Zm2 6.2h12l-2-2.4H5l2 2.4Zm12 3.8H7l-2 2.5h12l2-2.5Z" fill="url(#solMark)" />
        </svg>
      </span>
    );
  }
  if (symbol === "USDC" || symbol === "USDT") {
    return (
      <span className="ext-token-icon ext-token-icon--usd" aria-hidden="true">
        <span className="font-mono text-xs font-bold text-[#fbf9ee]">$</span>
      </span>
    );
  }
  if (symbol === "GC") {
    return (
      <span className="ext-token-icon" aria-hidden="true">
        <span className="font-display text-xs font-bold tracking-wider text-[#ffe66a]">GC</span>
      </span>
    );
  }
  return (
    <span className="ext-token-icon" aria-hidden="true">
      <span className="font-mono text-xs font-bold text-[#c3f6f0]">{symbol.slice(0, 2)}</span>
    </span>
  );
}
