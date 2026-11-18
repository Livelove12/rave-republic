import { useId } from "react";
import type { TokenId } from "@/lib/game/types.ts";

export const TOKEN_COLOR: Record<TokenId, string> = {
  shoe: "#cfd7e2",
  hat: "#e6c35c",
  car: "#d4543a",
  dog: "#c4a574",
  cat: "#e0a15a",
  rocket: "#9aa7b5",
  diamond: "#7ad0e6",
  skull: "#e8e4d8",
};

const FILL = TOKEN_COLOR;

/** Mix a hex colour toward white or black for a cast-metal ramp. */
function shade(hex: string, amount: number, toward: "white" | "black"): string {
  const value = parseInt(hex.slice(1), 16);
  const mix = toward === "white" ? 255 : 0;
  const channel = (shift: number) => {
    const base = (value >> shift) & 255;
    return Math.round(base + (mix - base) * amount)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${channel(16)}${channel(8)}${channel(0)}`;
}

export function TokenGlyph({ token, className }: { token: TokenId; className?: string }) {
  const fill = FILL[token];
  const raw = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const metal = `metal-${raw}`;
  const rim = shade(fill, 0.42, "white");
  const deep = shade(fill, 0.58, "black");

  return (
    <svg viewBox="0 0 64 64" className={className} aria-hidden="true">
      <defs>
        <linearGradient id={metal} x1="0.1" y1="0" x2="0.9" y2="1">
          <stop offset="0" stopColor={rim} />
          <stop offset="0.35" stopColor={fill} />
          <stop offset="0.68" stopColor={fill} />
          <stop offset="1" stopColor={deep} />
        </linearGradient>
      </defs>
      {token === "shoe" && (
        <>
          <ellipse cx="33" cy="50" rx="23" ry="5" fill="#0b1a1c" opacity="0.25" />
          <path
            d="M13 46c0-5 3-8 7-11 3-2 5-5 6-9 1-4 3-7 6-7 3 0 4 3 4 7 0 5 1 8 5 11 6 4 12 6 14 11 1 4-2 7-7 7H19c-4 0-6-3-6-9Z"
            fill={`url(#${metal})`}
          />
          <path d="M14 42c6 3 28 4 39 1 1 4-1 7-6 8H20c-4 0-6-3-6-9Z" fill="#8f9bab" />
          <path d="M26 20c1-3 3-5 5-4" stroke="#f7fbff" strokeWidth="2.5" strokeLinecap="round" opacity="0.8" />
          <path d="M18 48h32" stroke="#f1f5fb" strokeWidth="2" opacity="0.65" />
        </>
      )}
      {token === "hat" && (
        <>
          <ellipse cx="32" cy="48" rx="22" ry="6" fill="#1a1408" opacity="0.35" />
          <path d="M10 42c6-4 38-4 44 0 1 6-6 8-22 8S9 48 10 42Z" fill={`url(#${metal})`} />
          <rect x="20" y="18" width="24" height="22" rx="4" fill={`url(#${metal})`} />
          <rect x="18" y="34" width="28" height="6" rx="2" fill="#6b1c1c" />
          <path d="M22 18c2-10 18-10 20 0" fill={`url(#${metal})`} />
          <ellipse cx="24" cy="22" rx="5" ry="2" fill="#fff" opacity="0.35" />
        </>
      )}
      {token === "car" && (
        <>
          <path d="M12 40c2-10 8-16 20-16 8 0 14 4 18 10 6 2 8 8 6 12H10c-2-4 0-6 2-6Z" fill={`url(#${metal})`} />
          <path d="M24 26c4-6 14-6 18 0l-2 8H26Z" fill="#9ad7ea" />
          <circle cx="20" cy="48" r="6" fill="#1a1a1a" />
          <circle cx="44" cy="48" r="6" fill="#1a1a1a" />
          <circle cx="20" cy="48" r="2.4" fill="#d9d9d9" />
          <circle cx="44" cy="48" r="2.4" fill="#d9d9d9" />
        </>
      )}
      {token === "dog" && (
        <>
          <ellipse cx="34" cy="42" rx="16" ry="12" fill={`url(#${metal})`} />
          <circle cx="22" cy="28" r="10" fill={`url(#${metal})`} />
          <path d="M14 18 10 8c6 2 10 8 12 14Z" fill={`url(#${metal})`} />
          <path d="M30 18 36 8c-2 8-4 12-8 16Z" fill={`url(#${metal})`} />
          <circle cx="19" cy="26" r="1.6" fill="#1a1a1a" />
          <ellipse cx="16" cy="31" rx="3" ry="2" fill="#6b3a22" />
          <path d="M46 40c8 2 12 10 8 16" stroke={`url(#${metal})`} strokeWidth="5" fill="none" />
        </>
      )}
      {token === "cat" && (
        <>
          <ellipse cx="32" cy="42" rx="14" ry="12" fill={`url(#${metal})`} />
          <circle cx="32" cy="26" r="11" fill={`url(#${metal})`} />
          <path d="M22 18 18 6l10 10M42 18 46 6 36 16" fill={`url(#${metal})`} />
          <path d="M32 28v4M26 34h12" stroke="#1a1a1a" strokeWidth="1.4" />
          <path d="M22 30h-8M42 30h8" stroke="#1a1a1a" strokeWidth="1.2" />
          <ellipse cx="28" cy="24" rx="1.2" ry="2.2" fill="#1a1a1a" />
          <ellipse cx="36" cy="24" rx="1.2" ry="2.2" fill="#1a1a1a" />
          <path d="M44 42c8 8 6 16 0 16" stroke={`url(#${metal})`} strokeWidth="4" fill="none" />
        </>
      )}
      {token === "rocket" && (
        <>
          <path d="M32 6c10 10 12 28 8 40H24C20 34 22 16 32 6Z" fill={`url(#${metal})`} />
          <circle cx="32" cy="24" r="5" fill="#7ec8e3" />
          <path d="M24 36 14 50 24 46M40 36 50 50 40 46" fill="#d4543a" />
          <path d="M28 48c2 8 6 8 8 0" fill="#e8891a" />
        </>
      )}
      {token === "diamond" && (
        <>
          <path d="M32 8 52 24 32 56 12 24Z" fill={`url(#${metal})`} />
          <path d="M32 8 40 24 32 56 24 24Z" fill="#c6f3ff" />
          <path d="M12 24h40L32 8Z" fill="#e9fbff" />
        </>
      )}
      {token === "skull" && (
        <>
          <circle cx="32" cy="28" r="16" fill={`url(#${metal})`} />
          <rect x="22" y="38" width="20" height="12" rx="3" fill={`url(#${metal})`} />
          <circle cx="26" cy="28" r="4" fill="#1a1a1a" />
          <circle cx="38" cy="28" r="4" fill="#1a1a1a" />
          <path d="M32 32 29 38h6Z" fill="#1a1a1a" />
          <path d="M24 46h16" stroke="#1a1a1a" strokeWidth="2" />
        </>
      )}
    </svg>
  );
}

export const TOKEN_LABEL: Record<TokenId, string> = {
  shoe: "Shoe",
  hat: "Top Hat",
  car: "Race Car",
  dog: "Dog",
  cat: "Cat",
  rocket: "Rocket",
  diamond: "Diamond",
  skull: "Skull",
};
