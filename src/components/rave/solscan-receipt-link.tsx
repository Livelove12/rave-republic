import { Info } from "lucide-react";
import { useId } from "react";
import { formatUnits } from "@/lib/solana/network.ts";

export const CLEARED_ALLOWANCE_TOOLTIP =
  "100% self-custody. Sending tokens out to an external wallet removes their Cleared Allowance.";

export function solscanTxUrl(txSignature: string): string {
  return `https://solscan.io/tx/${encodeURIComponent(txSignature.trim())}`;
}

export function solscanAccountUrl(address: string): string {
  return `https://solscan.io/account/${encodeURIComponent(address.trim())}`;
}

export function SolscanReceiptLink({
  txSignature,
  className = "",
}: {
  txSignature: string;
  className?: string;
}) {
  return (
    <a
      href={solscanTxUrl(txSignature)}
      target="_blank"
      rel="noopener noreferrer"
      title={`Inspect ${txSignature} on Solscan`}
      className={`inline-flex items-center gap-1 font-[family-name:var(--font-mono)] text-[11px] font-semibold text-[#c3f6f0] underline decoration-[#8ed8d1]/60 underline-offset-2 transition hover:text-[#fbf9ee] ${className}`}
    >
      Verify on Solscan ↗
    </a>
  );
}

function parseSafeAtoms(raw: string): bigint {
  try {
    const val = BigInt(raw);
    return val > 0n ? val : 0n;
  } catch {
    return 0n;
  }
}

export function ClearedAllowanceMeter({
  onChainAtoms,
  clearedAllowanceAtoms,
  symbol = "USDC",
  decimals = 6,
  liveRpcStatus = "ok",
  compact = false,
}: {
  onChainAtoms: string;
  clearedAllowanceAtoms: string;
  symbol?: string;
  decimals?: number;
  liveRpcStatus?: "ok" | "unavailable" | "unprovisioned";
  compact?: boolean;
}) {
  const tooltipId = useId();
  const onChain = parseSafeAtoms(onChainAtoms);
  const cleared = parseSafeAtoms(clearedAllowanceAtoms);
  const effectiveCleared =
    liveRpcStatus === "ok" ? (cleared < onChain ? cleared : onChain) : cleared;
  const pct =
    onChain > 0n
      ? Math.max(0, Math.min(100, Number((effectiveCleared * 100n) / onChain)))
      : effectiveCleared > 0n
        ? 100
        : 0;

  return (
    <div
      className={`sunken-recess rounded-lg border border-[#8ed8d1]/20 ${compact ? "p-3" : "p-3.5 sm:p-4"}`}
      data-testid="cleared-allowance-meter"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <span className="font-[family-name:var(--font-mono)] text-[10px] font-bold tracking-[0.14em] text-[#a9e9df] uppercase">
            Cleared Economy Allowance
          </span>
          <span className="group relative inline-flex items-center">
            <button
              type="button"
              aria-describedby={tooltipId}
              title={CLEARED_ALLOWANCE_TOOLTIP}
              className="inline-flex h-4 w-4 items-center justify-center rounded-full border border-[#8ed8d1]/40 text-[#a9e9df] hover:text-[#fbf9ee] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#ffe66a]"
            >
              <Info className="h-2.5 w-2.5" aria-hidden="true" />
              <span className="sr-only">About Cleared Economy Allowance</span>
            </button>
            <span id={tooltipId} role="tooltip" className="pointer-events-none invisible opacity-0 group-hover:visible group-hover:opacity-100 group-focus-within:visible group-focus-within:opacity-100 transition-opacity absolute right-0 sm:left-1/2 sm:right-auto sm:-translate-x-1/2 bottom-full mb-2 z-30 w-60 max-w-[calc(100vw-2.5rem)] rounded-lg border border-[#8ed8d1] bg-[#082e2c] px-2.5 py-2 text-left text-[11px] font-normal normal-case tracking-normal leading-snug text-[#d9f3ec] shadow-lg">
              {CLEARED_ALLOWANCE_TOOLTIP}
            </span>
          </span>
        </div>
        <span className="wallet-pill font-[family-name:var(--font-mono)] text-[10px]">
          {pct}% Cleared
        </span>
      </div>

      <div className="mt-2 grid grid-cols-2 gap-3 font-[family-name:var(--font-mono)] text-xs tabular-nums">
        <div>
          <span className="block text-[10px] text-[#a9e9df]/80 uppercase">On-Chain Balance</span>
          <strong className="mt-0.5 block text-sm font-bold text-[#fbf9ee]">
            {liveRpcStatus === "ok"
              ? `${formatUnits(onChain, decimals)} ${symbol}`
              : liveRpcStatus === "unprovisioned"
                ? "Provisioning"
                : `${formatUnits(onChain, decimals)} ${symbol}*`}
          </strong>
        </div>
        <div className="text-right">
          <span className="block text-[10px] text-[#a9e9df]/80 uppercase">
            Cleared Economy Allowance
          </span>
          <strong className="mt-0.5 block text-sm font-bold text-[#7ee95b]">
            {formatUnits(effectiveCleared, decimals)} {symbol}
          </strong>
        </div>
      </div>

      <div
        className="mt-2.5 h-2 w-full overflow-hidden rounded-full border border-[#8ed8d1]/25 bg-[#061f1d]"
        role="progressbar"
        aria-label="Cleared Economy Allowance ratio"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          className="h-full rounded-full bg-gradient-to-r from-[#2ea043] to-[#7ee95b] transition-[width] duration-300"
          style={{ width: `${pct > 0 ? Math.max(4, pct) : 0}%` }}
        />
      </div>

      <p className="mt-2 text-[11px] leading-snug text-[#d9f3ec]/90" title={CLEARED_ALLOWANCE_TOOLTIP}>
        {CLEARED_ALLOWANCE_TOOLTIP}
      </p>
    </div>
  );
}
