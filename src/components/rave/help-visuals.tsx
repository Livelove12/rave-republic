import { Coins, Dice5, DoorOpen, Gamepad2, Landmark, ShieldCheck, Trophy, Wallet } from "lucide-react";
import { useState } from "react";

const PLATFORM_STEPS = [
  {
    id: "room",
    label: "1. Pick or host",
    title: "Join Lobby or Create a Room",
    body: "Play unlimited free Demo games anytime, or enter a funded room to put skill on the line.",
    Icon: DoorOpen,
  },
  {
    id: "play",
    label: "2. Play Monopoly",
    title: "Out-trade the table",
    body: "Every player starts equal ($1,500 MM). Auctions, deals, and even builds decide who holds the board.",
    Icon: Gamepad2,
  },
  {
    id: "win",
    label: "3. Settle SPL",
    title: "Earn into Game Balance Wallet",
    body: "Finished match results settle USDC, USDT, and WL tokens directly into your in-game wallet.",
    Icon: Trophy,
  },
  {
    id: "econ",
    label: "4. Economy & Payout",
    title: "Access rewards or withdraw",
    body: "Only match-earned balances unlock Economy rewards or verified withdrawals to your external wallet.",
    Icon: Landmark,
  },
] as const;

export function PlatformFlowWalkthrough() {
  const [stepIndex, setStepIndex] = useState(0);
  const current = PLATFORM_STEPS[stepIndex]!;
  const ActiveIcon = current.Icon;

  return (
    <div className="help-walkthrough account-panel-inset rounded-xl p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="account-label text-[10px]">Interactive walkthrough · Platform loop</p>
        <span className="font-mono text-[11px] text-[#a9e9df]/80 tabular-nums">
          Step {stepIndex + 1} of {PLATFORM_STEPS.length}
        </span>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {PLATFORM_STEPS.map((step, i) => (
          <button
            key={step.id}
            type="button"
            onClick={() => setStepIndex(i)}
            className={`min-h-10 rounded-lg px-2.5 py-2 text-left text-xs ${
              i === stepIndex ? "rule-pill-active" : "rule-pill-inactive"
            }`}
          >
            <span className="block font-display tracking-wider uppercase">{step.label}</span>
          </button>
        ))}
      </div>

      <div className="mt-4 flex flex-col items-start justify-between gap-4 rounded-lg border border-[#8ed8d1]/25 bg-[#082c29]/80 p-4 sm:flex-row sm:items-center">
        <div className="flex items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-[#8ef06a]/50 bg-[#124a38] text-[#8ef06a]">
            <ActiveIcon className="h-5 w-5" aria-hidden="true" />
          </span>
          <div>
            <p className="font-display text-lg tracking-wide text-[#fbf9ee] uppercase">{current.title}</p>
            <p className="mt-0.5 text-xs leading-relaxed text-[#d9f3ec]">{current.body}</p>
          </div>
        </div>

        <button
          type="button"
          className="classic-btn classic-btn--tiny shrink-0"
          onClick={() => setStepIndex((i) => (i + 1) % PLATFORM_STEPS.length)}
        >
          Next step
        </button>
      </div>
    </div>
  );
}

export function WalletCompareVisual() {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="account-panel-inset rounded-xl p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-display text-base tracking-wide text-[#fbf9ee] uppercase">
            <Coins className="h-4 w-4 text-[#8ef06a]" aria-hidden="true" />
            <span>Game Balance Wallet</span>
          </span>
          <span className="wallet-pill wallet-pill--ok">In-game Solana</span>
        </div>
        <ul className="mt-3 space-y-1.5 text-xs text-[#d9f3ec]">
          <li>• Funded only by finished Monopoly matches (no direct deposit).</li>
          <li>• Tracks USDC, USDT &amp; WL tokens plus live vs match-entry delta.</li>
          <li>• Powers Economy rewards and verified withdrawals.</li>
        </ul>
      </div>

      <div className="account-panel-inset rounded-xl p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 font-display text-base tracking-wide text-[#fbf9ee] uppercase">
            <Wallet className="h-4 w-4 text-[#c3f6f0]" aria-hidden="true" />
            <span>External Wallet</span>
          </span>
          <span className="wallet-pill">Outside game</span>
        </div>
        <ul className="mt-3 space-y-1.5 text-xs text-[#d9f3ec]">
          <li>• Connects Phantom / Solflare read-only for your personal assets.</li>
          <li>• Shows outside SOL, USDC, USDT &amp; SPL balances + tx history.</li>
          <li>• Never combines outside balances into in-game portfolio stats.</li>
        </ul>
      </div>
    </div>
  );
}

const TURN_PHASES = [
  { id: "roll", label: "1. Roll dice", detail: "Move clockwise. Doubles give another roll (3 doubles = Jail)." },
  { id: "resolve", label: "2. Buy or auction", detail: "Purchase unowned deeds at face value, or pass to open a $5 auction." },
  { id: "manage", label: "3. Build & trade", detail: "Add houses evenly across completed color sets or propose player trades." },
  { id: "end", label: "4. End turn", detail: "Each decision uses a 90s clock. Click End Turn to pass the dice." },
] as const;

export function TurnLoopWalkthrough() {
  const [phase, setPhase] = useState(0);
  const active = TURN_PHASES[phase]!;

  return (
    <div className="help-walkthrough account-panel-inset rounded-xl p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="account-label text-[10px]">Interactive walkthrough · Anatomy of a turn</p>
        <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[#ffe66a]">
          <Dice5 className="h-3.5 w-3.5" aria-hidden="true" />
          <span>90s clock per decision</span>
        </span>
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {TURN_PHASES.map((item, idx) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setPhase(idx)}
            className={`min-h-10 rounded-lg px-2.5 py-2 text-left text-xs ${
              idx === phase ? "rule-pill-active" : "rule-pill-inactive"
            }`}
          >
            <span className="block font-display tracking-wider uppercase">{item.label}</span>
          </button>
        ))}
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#8ed8d1]/25 bg-[#082c29]/80 px-4 py-3">
        <p className="text-xs leading-relaxed text-[#d9f3ec]">{active.detail}</p>
        <button
          type="button"
          className="classic-btn classic-btn--tiny"
          onClick={() => setPhase((p) => (p + 1) % TURN_PHASES.length)}
        >
          Next phase
        </button>
      </div>
    </div>
  );
}

export function AccountTrustVisual() {
  return (
    <div className="account-panel-inset flex flex-wrap items-center justify-between gap-3 rounded-xl p-4">
      <div className="flex items-start gap-3">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[#8ef06a]/50 bg-[#124a38] text-[#8ef06a]">
          <ShieldCheck className="h-4 w-4" aria-hidden="true" />
        </span>
        <div>
          <p className="font-display text-base tracking-wide text-[#fbf9ee] uppercase">
            Permanent Account ID + Optional Linked Payout Wallet
          </p>
          <p className="mt-0.5 text-xs text-[#d9f3ec]">
            Changing your display name or @username never resets match standings or automatic wallet recovery.
          </p>
        </div>
      </div>
    </div>
  );
}
