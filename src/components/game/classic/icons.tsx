import type { Space } from "@/lib/game/types.ts";

/**
 * Classic-edition board iconography, drawn as vectors so it stays sharp at
 * any tile size. The shapes follow the 2011 table: magenta Chance mark,
 * blue chest, black locomotive, brass water tap, yellow bulb, tax diamond,
 * luxury ring, and the red GO arrow.
 */

export function ChanceMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="chanceMark" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ff8ccb" />
          <stop offset="0.45" stopColor="#ec2f92" />
          <stop offset="1" stopColor="#b30763" />
        </linearGradient>
      </defs>
      <path
        d="M23 19c1-8 7-13 15-13 9 0 15 5 15 13 0 7-4 11-10 14-4 2-5 4-5 8v4H25v-5c0-7 3-11 10-15 4-2 6-4 6-7 0-3-2-5-5-5s-5 2-6 6Z"
        fill="url(#chanceMark)"
        stroke="#5c0433"
        strokeWidth="2.5"
      />
      <circle cx="33" cy="55" r="6.5" fill="url(#chanceMark)" stroke="#5c0433" strokeWidth="2.5" />
      <path d="M27 18c1-5 5-8 10-8" stroke="#ffd7ee" strokeWidth="2.5" fill="none" strokeLinecap="round" opacity="0.8" />
    </svg>
  );
}

export function ChestIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 72 64" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="chestLid" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#c9edff" />
          <stop offset="1" stopColor="#7cc5f2" />
        </linearGradient>
        <linearGradient id="chestBody" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#6bb8ec" />
          <stop offset="1" stopColor="#2a7bb5" />
        </linearGradient>
      </defs>
      <path d="M8 26c5-10 15-15 28-15s23 5 28 15l-4 6H12Z" fill="url(#chestLid)" stroke="#0b3550" strokeWidth="2.5" />
      <path d="M10 31h52v22c0 3-2 5-5 5H15c-3 0-5-2-5-5Z" fill="url(#chestBody)" stroke="#0b3550" strokeWidth="2.5" />
      <path d="M8 29h56" stroke="#f5fbff" strokeWidth="3" />
      <rect x="31" y="38" width="10" height="13" rx="2" fill="#ffd75e" stroke="#6b4800" strokeWidth="2" />
      <path d="M36 42v5" stroke="#6b4800" strokeWidth="2" strokeLinecap="round" />
      <path d="M16 37c-2 9-1 15 2 18M56 37c2 9 1 15-2 18" stroke="#e4f6ff" strokeWidth="2" fill="none" opacity="0.55" />
    </svg>
  );
}

export function RailroadIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 72 64" className={className} aria-hidden="true">
      <g fill="#101010">
        <path d="M13 12h15l4 6h9v6H25l-3-4H13Z" />
        <path d="M12 26h44c3 0 5 2 5 5v9H10v-9c0-3 1-5 2-5Z" />
        <path d="M46 10h11v8H46Z" />
        <path d="M50 4h5v8h-5Z" />
        <circle cx="22" cy="45" r="7" />
        <circle cx="53" cy="45" r="7" />
        <path d="M12 38h45v5H12Z" />
        <path d="M16 43 8 54h7l8-11Zm34 0 8 11h-7l-8-11Z" />
      </g>
      <circle cx="22" cy="45" r="2.6" fill="#e9e9e9" />
      <circle cx="53" cy="45" r="2.6" fill="#e9e9e9" />
      <path d="M18 30h28" stroke="#6b6b6b" strokeWidth="2" opacity="0.5" />
    </svg>
  );
}

export function WaterWorksIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 72 64" className={className} aria-hidden="true">
      <g fill="none" stroke="#111" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 18h23c8 0 12 4 12 11v15" />
        <path d="M47 44h14" />
        <path d="M54 38v12" />
        <path d="M10 14v8" />
        <path d="M23 40c0 7 5 12 12 12" />
      </g>
      <circle cx="12" cy="12" r="5" fill="#111" />
      <path d="M45 52c-4 4-9 6-13 6" stroke="#111" strokeWidth="3" fill="none" strokeLinecap="round" />
      <circle cx="55" cy="50" r="2.5" fill="#111" />
    </svg>
  );
}

export function ElectricIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 72 64" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="bulb" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#fff59a" />
          <stop offset="0.55" stopColor="#ffd83d" />
          <stop offset="1" stopColor="#e8a400" />
        </linearGradient>
      </defs>
      <g stroke="#111" strokeWidth="2.5" strokeLinecap="round">
        <path d="M27 8 18 22M38 7 40 20M49 12 46 21M18 42 8 46M55 42 65 46M24 50l-6 8M51 50l6 8" />
      </g>
      <path d="M36 12c9 0 16 7 16 16 0 6-3 10-7 14-2 2-3 4-3 6H30c0-2-1-4-3-6-4-4-7-8-7-14 0-9 7-16 16-16Z" fill="url(#bulb)" stroke="#111" strokeWidth="2.5" />
      <path d="M31 51h10v5c0 2-2 4-5 4s-5-2-5-4Z" fill="#b9b9b9" stroke="#111" strokeWidth="2" />
      <path d="M32 60h8" stroke="#111" strokeWidth="2.5" />
      <path d="M31 19c3-4 7-5 10-3" stroke="#fff9c9" strokeWidth="3" fill="none" opacity="0.9" />
    </svg>
  );
}

export function TaxDiamond({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
      <path d="M32 7 56 32 32 57 8 32Z" fill="#272727" />
      <path d="M32 12 51 32 32 52 13 32Z" fill="#5e5e5e" />
      <path d="M23 24h18M23 32h18M23 40h18M32 20v26" stroke="#d8d8d8" strokeWidth="2" />
    </svg>
  );
}

export function LuxuryRing({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
      <g stroke="#111" strokeWidth="2.5" strokeLinecap="round">
        <path d="M9 18l5 4M50 18l-5 4M9 46l5-4M50 46l-5-4" />
      </g>
      <ellipse cx="32" cy="38" rx="16" ry="12" fill="none" stroke="#e8b800" strokeWidth="7" />
      <ellipse cx="32" cy="38" rx="16" ry="12" fill="none" stroke="#fff08a" strokeWidth="2" />
      <path d="M32 10 39 22H25Z" fill="#e8f7ff" stroke="#111" strokeWidth="2.5" />
      <path d="M28 22h8l3 7-7 4-7-4Z" fill="#aee6ff" stroke="#111" strokeWidth="2" />
    </svg>
  );
}

export function CarIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 72 64" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="carBody" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ff8b7d" />
          <stop offset="1" stopColor="#c31d0e" />
        </linearGradient>
      </defs>
      <path d="M10 34c3-8 10-12 20-12 8 0 13 3 18 8l9 4c4 2 6 6 5 11H9c0-4 0-7 1-11Z" fill="url(#carBody)" stroke="#111" strokeWidth="2.5" />
      <path d="M25 25c4-6 13-7 19-2l4 7H22Z" fill="#bfe9ff" stroke="#111" strokeWidth="2.5" />
      <circle cx="21" cy="45" r="8" fill="#1b1b1b" />
      <circle cx="51" cy="45" r="8" fill="#1b1b1b" />
      <circle cx="21" cy="45" r="3" fill="#cfcfcf" />
      <circle cx="51" cy="45" r="3" fill="#cfcfcf" />
      <path d="M10 37h52" stroke="#ffd0c9" strokeWidth="2" opacity="0.7" />
    </svg>
  );
}

export function GoArrowIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 100 60" className={className} aria-hidden="true">
      <path d="M6 22h58V8l30 22-30 22V38H6Z" fill="#e2231a" stroke="#111" strokeWidth="3" />
      <path d="M12 26h52v-9l20 15-20 15v-9H12Z" fill="none" stroke="#ff8b84" strokeWidth="2" opacity="0.7" />
    </svg>
  );
}

export function JailBarsIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 72 64" className={className} aria-hidden="true">
      <defs>
        <linearGradient id="jailBar" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#3d3d3d" />
          <stop offset="0.4" stopColor="#c7c7c7" />
          <stop offset="0.6" stopColor="#8d8d8d" />
          <stop offset="1" stopColor="#333" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="68" height="60" fill="none" stroke="#111" strokeWidth="3" />
      {[12, 24, 36, 48, 60].map((x) => (
        <rect key={x} x={x - 3} y="2" width="6" height="60" fill="url(#jailBar)" />
      ))}
      <rect x="2" y="2" width="68" height="7" fill="#555" />
      <rect x="2" y="55" width="68" height="7" fill="#444" />
    </svg>
  );
}

/** Renders the right board icon for a space. */
export function SpaceIcon({ space, className }: { space: Space; className?: string }) {
  switch (space.kind) {
    case "chance":
      return <ChanceMark className={className} />;
    case "chest":
      return <ChestIcon className={className} />;
    case "railroad":
      return <RailroadIcon className={className} />;
    case "utility":
      return space.name.includes("Electric") ? <ElectricIcon className={className} /> : <WaterWorksIcon className={className} />;
    case "tax":
      return space.name.includes("Luxury") ? <LuxuryRing className={className} /> : <TaxDiamond className={className} />;
    case "free_parking":
      return <CarIcon className={className} />;
    case "jail":
      return <JailBarsIcon className={className} />;
    case "go_to_jail":
      return <GoArrowIcon className={className} />;
    default:
      return null;
  }
}
