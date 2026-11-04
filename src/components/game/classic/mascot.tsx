/**
 * Rave Baron — the house mascot.
 *
 * Original vector character drawn for Rave Republic. He replaces the
 * top-hatted tycoon from the classic board-game setup screen: same
 * silhouette slot, different character. Everything is SVG so the art
 * stays crisp from a 40px chip to the full-height setup hero.
 */

export function RaveBaron({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 360 560" className={className} role="img" aria-label="Rave Baron, the house mascot">
      <defs>
        <linearGradient id="rbSuit" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#24406b" />
          <stop offset="0.55" stopColor="#142647" />
          <stop offset="1" stopColor="#0a1328" />
        </linearGradient>
        <linearGradient id="rbSuitLight" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#3c6198" />
          <stop offset="1" stopColor="#15294c" />
        </linearGradient>
        <linearGradient id="rbSkin" x1="0.2" y1="0" x2="0.8" y2="1">
          <stop offset="0" stopColor="#f2c39e" />
          <stop offset="1" stopColor="#cf9065" />
        </linearGradient>
        <linearGradient id="rbShade" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#b67a53" />
          <stop offset="1" stopColor="#8d5638" />
        </linearGradient>
        <linearGradient id="rbGlow" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#f2ff9b" />
          <stop offset="0.5" stopColor="#a6ff3d" />
          <stop offset="1" stopColor="#18d6a2" />
        </linearGradient>
        <linearGradient id="rbMagenta" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#ff7bd1" />
          <stop offset="1" stopColor="#c5168f" />
        </linearGradient>
        <linearGradient id="rbShoe" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffffff" />
          <stop offset="1" stopColor="#c9d3e3" />
        </linearGradient>
        <radialGradient id="rbHalo" cx="0.5" cy="0.5" r="0.5">
          <stop offset="0" stopColor="#b6ff3d" stopOpacity="0.5" />
          <stop offset="0.6" stopColor="#28e0c0" stopOpacity="0.12" />
          <stop offset="1" stopColor="#28e0c0" stopOpacity="0" />
        </radialGradient>
        <filter id="rbSoft" x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="7" />
        </filter>
      </defs>

      <ellipse cx="180" cy="505" rx="104" ry="18" fill="#0a2220" opacity="0.28" />
      <ellipse cx="180" cy="285" rx="150" ry="205" fill="url(#rbHalo)" />

      {/* cane glow */}
      <g opacity="0.9">
        <path d="M276 214 295 470" stroke="#b6ff3d" strokeWidth="14" strokeLinecap="round" opacity="0.22" filter="url(#rbSoft)" />
        <path d="M276 214 295 470" stroke="#c9ff6a" strokeWidth="5" strokeLinecap="round" />
        <circle cx="276" cy="214" r="17" fill="#c9ff6a" opacity="0.35" filter="url(#rbSoft)" />
        <circle cx="276" cy="214" r="10" fill="url(#rbGlow)" />
        <circle cx="273" cy="211" r="3" fill="#ffffff" opacity="0.85" />
      </g>

      {/* legs */}
      <path d="M150 350c-2 46-6 88-13 126-3 16 8 26 24 26 8 0 13-4 14-14l13-118Z" fill="#101a30" />
      <path d="M196 348c8 39 19 78 32 112 4 10 14 12 25 7 9-4 12-12 7-22-17-35-26-68-28-99Z" fill="#0b1427" />
      <path d="M137 476c-10 0-18 5-18 15 0 8 6 13 17 13h33c9 0 12-6 8-14-3-7-8-11-17-14Z" fill="url(#rbShoe)" />
      <path d="M136 494h35c3 0 4 3 1 4h-37c-3 0-3-4 1-4Z" fill="#ff2fb3" />
      <path d="M218 469c8 0 15 4 16 12 1 9-5 14-15 14h-29c-9 0-13-6-10-14 3-8 8-12 16-12Z" fill="url(#rbShoe)" />
      <path d="M192 489h45c3 0 3 4-1 4h-46c-3 0-2-4 2-4Z" fill="#ff2fb3" />

      {/* torso */}
      <path d="M142 212c-12 10-19 27-22 47-5 33-6 66-2 96 2 15 9 22 23 22h78c15 0 22-8 22-24 1-31-2-65-9-96-5-24-14-39-27-47Z" fill="url(#rbSuit)" />
      <path d="M180 210v165c-14 0-22-1-31-5-8-4-12-12-14-24-4-28-4-61 1-92 5-29 17-42 44-44Z" fill="url(#rbSuitLight)" opacity="0.55" />

      {/* shirt + lapels */}
      <path d="M158 216c8 26 15 47 22 75 7-28 14-49 22-75Z" fill="#070d1a" />
      <path d="M150 214c-4 34 0 64 8 91l14-7-10-42 10-37Z" fill="#0b1730" />
      <path d="M210 214c4 34 0 64-8 91l-14-7 10-42-10-37Z" fill="#0b1730" />
      <path d="M152 213c11 5 20 7 28 7s17-2 28-7l-6-8c-8 3-14 5-22 5s-14-2-22-5Z" fill="#6f0f55" opacity="0.55" />

      {/* bow tie */}
      <g>
        <path d="M180 248c-13-10-26-8-28 3-2 9 9 15 28 9Z" fill="url(#rbGlow)" />
        <path d="M180 248c13-10 26-8 28 3 2 9-9 15-28 9Z" fill="url(#rbGlow)" />
        <rect x="174" y="244" width="12" height="18" rx="4" fill="#d6ff8a" />
      </g>

      {/* chain */}
      <path d="M157 258c12 20 34 22 47 2" stroke="#f5cf5c" strokeWidth="3" fill="none" strokeLinecap="round" />
      <circle cx="181" cy="277" r="7" fill="#f5cf5c" />
      <circle cx="179" cy="275" r="2.5" fill="#fff3bd" />

      {/* left arm on hip */}
      <path d="M142 226c-20 7-33 22-38 42-4 15-2 27 5 35 5 6 13 7 18 2 5-5 4-12-1-19-6-8-2-17 7-27 8-10 15-19 20-29Z" fill="url(#rbSuitLight)" />
      <path d="M113 300c-7 0-12 5-11 11 1 5 7 8 14 5 7-3 10-8 8-12-2-3-5-4-11-4Z" fill="url(#rbSkin)" />
      <path d="M103 305c3 4 9 6 14 3" stroke="url(#rbShade)" strokeWidth="2" fill="none" strokeLinecap="round" />

      {/* right arm to cane */}
      <path d="M216 226c23 10 38 29 46 53 4 13 5 24 3 36-1 6-7 10-13 9-6-2-9-7-8-14 2-10 0-19-5-29-8-16-17-29-31-40Z" fill="url(#rbSuitLight)" />
      <path d="M253 316c7-5 15-3 18 3 3 7-1 14-9 16-8 2-14-1-16-7-1-5 2-9 7-12Z" fill="url(#rbSkin)" />
      <path d="M258 322c4-3 9-3 12 0" stroke="url(#rbShade)" strokeWidth="2" fill="none" strokeLinecap="round" />
      <path d="M262 326c-9 0-15 4-20 10" stroke="#0b1427" strokeWidth="8" fill="none" strokeLinecap="round" opacity="0.85" />
      <circle cx="276" cy="214" r="10" fill="#0b1427" opacity="0.55" />
      <path d="M246 218c-6-7-9-12-11-18" stroke="#0b1427" strokeWidth="4" fill="none" strokeLinecap="round" opacity="0.45" />

      {/* neck + head */}
      <path d="M165 186h30v30c0 10-8 16-15 16s-15-6-15-16Z" fill="url(#rbShade)" />
      <path d="M132 128c0-38 20-63 50-63 31 0 50 25 50 64v27c0 43-22 70-50 70s-50-27-50-70Z" fill="url(#rbSkin)" />
      <path d="M132 140c7 5 14 6 21 4-2-18-2-34 2-48-11 8-18 23-21 44Z" fill="#d09369" opacity="0.7" />
      <path d="M229 138c-7 6-15 7-22 5 3-18 3-34-1-47 12 8 20 22 23 42Z" fill="#d09369" opacity="0.55" />

      {/* hair */}
      <path d="M128 117c-4-33 18-58 51-58 35 0 56 25 52 62-6-12-13-20-23-24-18 10-43 13-66 9-4 1-8 5-14 11Z" fill="#111326" />
      <path d="M144 78c14-12 32-17 49-14-5 7-11 11-20 13Z" fill="#2a2c4a" opacity="0.7" />

      {/* shades */}
      <g>
        <path d="M141 130c10-7 24-7 34-1l-2 14c-7 8-22 9-30 1Z" fill="#0b0f18" />
        <path d="M190 129c10-6 23-5 31 2l-3 13c-8 8-22 7-29-1Z" fill="#0b0f18" />
        <path d="M175 133c4-2 8-2 12 0l-1 6c-3 3-7 3-10 0Z" fill="#0b0f18" />
        <path d="M147 132c8-4 18-4 24 0l-1 8c-6 4-16 4-21 0Z" fill="url(#rbGlow)" opacity="0.92" />
        <path d="M195 132c7-3 15-3 21 1l-2 7c-6 4-14 3-18 0Z" fill="url(#rbGlow)" opacity="0.92" />
        <path d="M150 133c4-2 9-2 13 0" stroke="#ffffff" strokeWidth="1.4" opacity="0.75" strokeLinecap="round" />
        <path d="M198 133c4-2 8-1 11 1" stroke="#ffffff" strokeWidth="1.4" opacity="0.75" strokeLinecap="round" />
      </g>

      {/* nose + smirk */}
      <path d="M180 141c-2 8-5 13-3 16 2 2 6 2 8 0" stroke="url(#rbShade)" strokeWidth="2.5" fill="none" strokeLinecap="round" />
      <path d="M164 170c10 7 24 7 33-1" stroke="#6f3a2a" strokeWidth="3" fill="none" strokeLinecap="round" />
      <path d="M167 171c8 4 17 4 24 0" stroke="#fff6ec" strokeWidth="1.2" fill="none" opacity="0.65" strokeLinecap="round" />
      <path d="M158 159c4 3 9 3 13 1M190 160c5 2 9 1 12-1" stroke="#b0754f" strokeWidth="2" fill="none" opacity="0.5" strokeLinecap="round" />

      {/* earring */}
      <circle cx="137" cy="159" r="3" fill="#f5cf5c" />
      <circle cx="137" cy="159" r="1" fill="#fff3bd" />

      {/* headphones around neck */}
      <path d="M145 199c9 16 21 24 35 24s26-8 35-24" stroke="#0a1220" strokeWidth="11" fill="none" strokeLinecap="round" />
      <path d="M145 199c9 16 21 24 35 24s26-8 35-24" stroke="#b6ff3d" strokeWidth="2.5" fill="none" strokeLinecap="round" opacity="0.8" />
      <rect x="126" y="188" width="21" height="30" rx="10" fill="#0a1220" transform="rotate(-14 136 203)" />
      <rect x="130" y="192" width="13" height="22" rx="6" fill="url(#rbMagenta)" transform="rotate(-14 136 203)" />
      <rect x="214" y="188" width="21" height="30" rx="10" fill="#0a1220" transform="rotate(14 224 203)" />
      <rect x="218" y="192" width="13" height="22" rx="6" fill="url(#rbMagenta)" transform="rotate(14 224 203)" />

      {/* pocket square + buttons */}
      <path d="M199 250l14-7 2 9Z" fill="#ff2fb3" />
      <circle cx="198" cy="294" r="3" fill="#f5cf5c" opacity="0.8" />
      <circle cx="198" cy="320" r="3" fill="#f5cf5c" opacity="0.8" />

      {/* staff hand grip */}
      <path d="M258 368c-11 2-18 9-17 19 1 9 8 15 17 14 10-1 16-8 15-18-1-9-6-16-15-15Z" fill="url(#rbSkin)" />
      <path d="M250 381c5-4 12-4 16-1" stroke="url(#rbShade)" strokeWidth="2" fill="none" strokeLinecap="round" />
      <path d="M244 376c-6 0-9 4-8 9 1 4 5 6 10 5" stroke="#0b1427" strokeWidth="7" fill="none" strokeLinecap="round" opacity="0.8" />
    </svg>
  );
}

export function RaveBaronBadge({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 120 120" className={className} role="img" aria-label="Rave Baron badge">
      <defs>
        <linearGradient id="rbbSkin" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#f2c39e" />
          <stop offset="1" stopColor="#cf9065" />
        </linearGradient>
        <linearGradient id="rbbGlow" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#f2ff9b" />
          <stop offset="1" stopColor="#18d6a2" />
        </linearGradient>
      </defs>
      <circle cx="60" cy="60" r="58" fill="#0c3b3a" stroke="#8fd3cf" strokeWidth="3" />
      <path d="M22 48c0-20 15-32 38-32s38 12 38 32v14c0 26-15 42-38 42S22 88 22 74Z" fill="url(#rbbSkin)" transform="translate(0 10)" />
      <path d="M20 48c-1-22 17-36 40-36s41 14 40 36c-7-7-16-11-26-12-14 7-30 8-44 5-4 1-7 3-10 7Z" fill="#111326" />
      <path d="M32 58c8-4 15-4 21 0l-1 8c-5 5-14 5-18 0Z" fill="#0b0f18" />
      <path d="M60 58c6-4 13-4 19 0l-1 8c-5 5-12 4-17 0Z" fill="#0b0f18" />
      <path d="M36 59c6-2 10-2 14 0l-1 5c-4 3-9 2-12 0Z" fill="url(#rbbGlow)" />
      <path d="M64 59c5-2 9-2 13 0l-1 5c-4 3-8 2-11 0Z" fill="url(#rbbGlow)" />
      <path d="M45 86c7 4 14 4 21 0" stroke="#6f3a2a" strokeWidth="3" fill="none" strokeLinecap="round" />
      <path d="M24 94c9 10 21 15 36 15s27-5 36-15" stroke="#0a1220" strokeWidth="9" fill="none" strokeLinecap="round" />
      <path d="M24 94c9 10 21 15 36 15s27-5 36-15" stroke="#b6ff3d" strokeWidth="2" fill="none" strokeLinecap="round" opacity="0.8" />
    </svg>
  );
}

export function RaveBaronJail({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 300 240" className={className} role="img" aria-label="Rave Baron behind bars">
      <defs>
        <linearGradient id="rbjBg" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#e7e7e7" />
          <stop offset="1" stopColor="#f9f9f9" />
        </linearGradient>
        <linearGradient id="rbjBar" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#4a4a4a" />
          <stop offset="0.45" stopColor="#b9b9b9" />
          <stop offset="0.6" stopColor="#8f8f8f" />
          <stop offset="1" stopColor="#3a3a3a" />
        </linearGradient>
      </defs>
      <rect width="300" height="240" fill="url(#rbjBg)" />
      <path d="M0 0h300v18H0zM0 74h300v8H0z" fill="#cfcfcf" opacity="0.8" />
      <g transform="translate(76 42) scale(1.05)">
        <RaveBaronBadge className="h-40 w-40" />
      </g>
      {[56, 106, 156, 206, 256].map((x) => (
        <rect key={x} x={x - 7} y="0" width="14" height="240" rx="3" fill="url(#rbjBar)" />
      ))}
      <rect x="0" y="0" width="300" height="12" fill="#5c5c5c" />
      <rect x="0" y="228" width="300" height="12" fill="#5c5c5c" />
    </svg>
  );
}
