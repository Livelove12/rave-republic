import { useId } from "react";

function Pip({ x, y }: { x: number; y: number }) {
  return <circle cx={x} cy={y} r="6.5" fill="#1a1a2e" />;
}

const PIPS: Record<number, [number, number][]> = {
  1: [[32, 32]],
  2: [
    [16, 16],
    [48, 48],
  ],
  3: [
    [16, 16],
    [32, 32],
    [48, 48],
  ],
  4: [
    [16, 16],
    [48, 16],
    [16, 48],
    [48, 48],
  ],
  5: [
    [16, 16],
    [48, 16],
    [32, 32],
    [16, 48],
    [48, 48],
  ],
  6: [
    [16, 16],
    [48, 16],
    [16, 32],
    [48, 32],
    [16, 48],
    [48, 48],
  ],
};

export function Die({ value, shaking, compact }: { value: number; shaking?: boolean; compact?: boolean }) {
  const faceId = useId();
  const pips = PIPS[Math.min(6, Math.max(1, value))] ?? PIPS[1]!;
  return (
    <svg
      viewBox="0 0 64 64"
      className={`${compact ? "h-7 w-7" : "h-10 w-10 sm:h-12 sm:w-12"} drop-shadow-md ${shaking ? "dice-shake" : ""}`}
    >
      <defs>
        <linearGradient id={faceId} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#ffffff" />
          <stop offset="100%" stopColor="#d8d8e0" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="10" fill={`url(#${faceId})`} stroke="#c8c8d0" strokeWidth="2" />
      {pips.map(([x, y], i) => (
        <Pip key={i} x={x} y={y} />
      ))}
    </svg>
  );
}

export function DicePair({
  values,
  total,
  shaking,
  compact,
}: {
  values: [number, number] | null;
  total: number;
  shaking?: boolean;
  compact?: boolean;
}) {
  const [a, b] = values ?? [1, 1];
  if (compact) {
    return (
      <div className="flex items-center gap-0.5">
        <Die value={a} shaking={shaking} compact />
        <Die value={b} shaking={shaking} compact />
      </div>
    );
  }
  return (
    <div className="flex flex-col items-center gap-2">
      <div className="flex items-end gap-3">
        <Die value={a} shaking={shaking} />
        <Die value={b} shaking={shaking} />
      </div>
      {values && (
        <p className="font-display text-sm tracking-[0.2em] text-gold uppercase">
          Total {total}
        </p>
      )}
    </div>
  );
}
