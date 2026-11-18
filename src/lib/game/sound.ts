/** Original synthesized game sounds — no audio assets, no autoplay before a gesture.
 * Every cue is a short WebAudio graph, so the table stays lightweight and offline. */

export type GameSound = "click" | "dice" | "cash" | "card" | "jail" | "build" | "alert" | "win";

const STORAGE_KEY = "rave.sound";
let context: AudioContext | null = null;
let master: GainNode | null = null;
let noise: AudioBuffer | null = null;

export function soundEnabled(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) !== "off";
  } catch {
    return true;
  }
}

export function setSoundEnabled(on: boolean): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, on ? "on" : "off");
  } catch {
    /* private mode — the cue still works for this session */
  }
}

function audio(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor = window.AudioContext ?? (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!context) {
    context = new Ctor();
    master = context.createGain();
    master.gain.value = 0.2;
    master.connect(context.destination);
  }
  if (context.state === "suspended") void context.resume();
  return context;
}

function envelope(at: AudioContext, peak: number, dur: number): GainNode {
  const gain = at.createGain();
  gain.gain.setValueAtTime(0.0001, at.currentTime);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), at.currentTime + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, at.currentTime + dur);
  gain.connect(master!);
  return gain;
}

function tone(at: AudioContext, type: OscillatorType, from: number, to: number, dur: number, peak: number, delay = 0): void {
  const start = at.currentTime + delay;
  const osc = at.createOscillator();
  osc.type = type;
  osc.frequency.setValueAtTime(from, start);
  if (to !== from) osc.frequency.exponentialRampToValueAtTime(Math.max(20, to), start + dur);
  const gain = at.createGain();
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), start + 0.01);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  gain.connect(master!);
  osc.connect(gain);
  osc.start(start);
  osc.stop(start + dur + 0.02);
}

function hiss(at: AudioContext, dur: number, peak: number, filter: number, delay = 0): void {
  if (!noise) {
    noise = at.createBuffer(1, Math.ceil(at.sampleRate * 0.5), at.sampleRate);
    const data = noise.getChannelData(0);
    for (let i = 0; i < data.length; i += 1) data[i] = Math.random() * 2 - 1;
  }
  const start = at.currentTime + delay;
  const source = at.createBufferSource();
  source.buffer = noise;
  const band = at.createBiquadFilter();
  band.type = "bandpass";
  band.frequency.value = filter;
  band.Q.value = 0.9;
  const gain = at.createGain();
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0002, peak), start + 0.008);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + dur);
  source.connect(band);
  band.connect(gain);
  gain.connect(master!);
  source.start(start);
  source.stop(start + dur + 0.02);
}

/** Fire one cue. Safe to call from event effects; silently no-ops without audio support. */
export function playSound(name: GameSound): void {
  if (!soundEnabled()) return;
  const at = audio();
  if (!at) return;
  switch (name) {
    case "click":
      tone(at, "square", 640, 520, 0.05, 0.1);
      break;
    case "dice":
      hiss(at, 0.08, 0.22, 2100);
      hiss(at, 0.05, 0.16, 1400, 0.07);
      hiss(at, 0.04, 0.12, 2600, 0.15);
      break;
    case "cash":
      tone(at, "triangle", 880, 880, 0.07, 0.14);
      tone(at, "triangle", 1320, 1320, 0.09, 0.12, 0.07);
      hiss(at, 0.06, 0.06, 5200, 0.03);
      break;
    case "card":
      hiss(at, 0.16, 0.14, 900);
      hiss(at, 0.1, 0.1, 3200, 0.06);
      break;
    case "jail":
      tone(at, "square", 240, 108, 0.34, 0.13);
      tone(at, "square", 180, 90, 0.3, 0.1, 0.12);
      hiss(at, 0.1, 0.08, 300, 0.02);
      break;
    case "build":
      tone(at, "sine", 190, 120, 0.14, 0.18);
      hiss(at, 0.07, 0.12, 900);
      tone(at, "triangle", 420, 420, 0.06, 0.08, 0.05);
      break;
    case "alert":
      tone(at, "sine", 660, 660, 0.1, 0.12);
      tone(at, "sine", 440, 440, 0.12, 0.1, 0.11);
      break;
    case "win":
      [523, 659, 784, 1046].forEach((freq, i) => tone(at, "triangle", freq, freq, 0.14, 0.14, i * 0.11));
      tone(at, "triangle", 1318, 1318, 0.3, 0.1, 0.46);
      break;
  }
}
