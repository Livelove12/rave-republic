import { useState } from "react";
import { playSound, setSoundEnabled, soundEnabled } from "@/lib/game/sound.ts";

export function SoundToggle({ compact = false }: { compact?: boolean }) {
  const [on, setOn] = useState(() => (typeof window === "undefined" ? true : soundEnabled()));

  function toggle() {
    const next = !on;
    setOn(next);
    setSoundEnabled(next);
    if (next) playSound("click");
  }

  return (
    <button
      type="button"
      className={`classic-sound-btn ${compact ? "is-compact" : ""}`}
      aria-pressed={on}
      aria-label={on ? "Mute game sounds" : "Unmute game sounds"}
      title={on ? "Sound on" : "Sound off"}
      onClick={toggle}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M4 9v6h4l5 4V5L8 9H4Z" fill="currentColor" opacity="0.22" />
        <path d="M4 9v6h4l5 4V5L8 9H4Z" />
        {on ? (
          <>
            <path d="M17 8.5c1.4 1 2.2 2.4 2.2 3.5S18.4 14.5 17 15.5" />
            <path d="M19.5 6c2.2 1.7 3.4 3.8 3.4 6s-1.2 4.3-3.4 6" />
          </>
        ) : (
          <path d="m17 9 5 6m0-6-5 6" />
        )}
      </svg>
    </button>
  );
}
