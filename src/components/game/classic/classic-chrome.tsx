import type { ReactNode } from "react";

/** Red enamel plate used for the game wordmark, top and bottom. */
export function ClassicLogo({
  variant = "bar",
  className = "",
}: {
  variant?: "bar" | "banner" | "hero";
  className?: string;
}) {
  return (
    <span className={`classic-logo classic-logo--${variant} ${className}`} role="img" aria-label="Rave Republic">
      <span className="classic-logo-face">
        <span className="classic-logo-word">Rave</span>
        <span className="classic-logo-word classic-logo-word--second">Republic</span>
      </span>
    </span>
  );
}

export function ClassicButton({
  children,
  onClick,
  disabled,
  variant = "chrome",
  className = "",
  type = "button",
  ariaLabel,
  id,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  variant?: "chrome" | "green" | "red" | "small";
  className?: string;
  type?: "button" | "submit";
  ariaLabel?: string;
  id?: string;
}) {
  return (
    <button
      type={type}
      id={id}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={onClick}
      className={`classic-btn classic-btn--${variant === "small" ? "tiny" : variant} ${className}`}
    >
      <span>{children}</span>
    </button>
  );
}

export function ClassicPanel({ children, className = "" }: { children: ReactNode; className?: string }) {
  return <section className={`classic-panel ${className}`}>{children}</section>;
}

/** Small teal stage that sits in the middle of the board. */
export function ClassicStage({ children, className = "" }: { children: ReactNode; className?: string }) {
  return (
    <div className={`classic-stage ${className}`}>
      <div className="classic-stage-inner">{children}</div>
    </div>
  );
}

/**
 * Faint art-deco skyline used behind the setup table and title screen.
 * Drawn from simple rectangles so it scales to any viewport with no asset.
 */
export function ClassicSkyline({ className = "" }: { className?: string }) {
  const towers: Array<[number, number, number, number]> = [
    [20, 420, 100, 300],
    [128, 330, 78, 390],
    [216, 470, 120, 250],
    [346, 260, 86, 460],
    [442, 380, 120, 340],
    [572, 300, 74, 420],
    [656, 190, 96, 530],
    [762, 350, 84, 370],
    [856, 275, 116, 445],
    [982, 400, 78, 320],
    [1070, 250, 108, 470],
    [1188, 360, 90, 360],
    [1288, 300, 120, 420],
    [1418, 430, 84, 290],
    [1512, 340, 68, 380],
  ];
  return (
    <svg
      viewBox="0 0 1600 720"
      preserveAspectRatio="xMidYMax slice"
      className={`classic-setup-skyline ${className}`}
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="skyTower" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#b9d8ae" stopOpacity="0.25" />
          <stop offset="1" stopColor="#a4c999" stopOpacity="0.78" />
        </linearGradient>
        <linearGradient id="skyFace" x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#f3fbec" stopOpacity="0.6" />
          <stop offset="1" stopColor="#d5ecc9" stopOpacity="0.08" />
        </linearGradient>
      </defs>
      {towers.map(([x, y, w, h], i) => (
        <g key={i}>
          <rect x={x} y={y} width={w} height={h} fill="url(#skyTower)" stroke="#edf8e6" strokeWidth="3" opacity="0.72" />
          <rect x={x + w * 0.15} y={y - h * 0.08} width={w * 0.22} height={h * 0.12} fill="url(#skyFace)" opacity="0.6" />
          {Array.from({ length: Math.max(2, Math.floor(w / 22)) }).map((_, j) => (
            <rect
              key={j}
              x={x + 5 + j * (w / Math.max(2, Math.floor(w / 22)))}
              y={y + 12}
              width={Math.max(2, w / Math.max(2, Math.floor(w / 22)) - 5)}
              height={Math.max(4, h - 24)}
              fill="#eef9e8"
              opacity={j % 2 ? 0.12 : 0.22}
            />
          ))}
          <path d={`M${x} ${y + 8}H${x + w}`} stroke="#f7fff2" strokeWidth="2" opacity="0.5" />
        </g>
      ))}
    </svg>
  );
}
