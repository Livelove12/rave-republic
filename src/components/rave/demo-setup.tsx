import { TokenGlyph, TOKEN_LABEL } from "@/components/game/token-glyph.tsx";
import { TOKENS, type BotSkill, type TokenId } from "@/lib/game/types.ts";
import { useState } from "react";
import { DEMO_RULES, HouseRulesSlide, type HouseRuleSettings } from "./house-rules.tsx";

export interface DemoSeat {
  name: string;
  token: TokenId;
  human: boolean;
  skill: BotSkill;
}

export interface DemoConfig {
  seats: DemoSeat[];
  jackpot: boolean;
  doubleGo: boolean;
  rules: HouseRuleSettings;
}

const SKILLS: Array<{ id: BotSkill; label: string }> = [
  { id: "rookie", label: "First time buyer" },
  { id: "dealer", label: "Entrepreneur" },
  { id: "tycoon", label: "Tycoon" },
];

const NAMES = ["Guest", "Vega", "Orion", "Nyx"];

function freshSeat(index: number, taken: TokenId[]): DemoSeat {
  const token = TOKENS.find((t) => !taken.includes(t)) ?? TOKENS[index % TOKENS.length]!;
  return {
    name: NAMES[index] ?? `Player ${index + 1}`,
    token,
    human: index === 0,
    skill: index === 3 ? "rookie" : "dealer",
  };
}

export function DemoSetup({ onBack, onPlay }: { onBack: () => void; onPlay: (config: DemoConfig) => void }) {
  const [seats, setSeats] = useState<DemoSeat[]>(() => {
    const first = freshSeat(0, []);
    const second = freshSeat(1, [first.token]);
    const third = freshSeat(2, [first.token, second.token]);
    return [first, second, third];
  });
  const [selected, setSelected] = useState(0);
  const [rules, setRules] = useState<HouseRuleSettings>(DEMO_RULES);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const seat = seats[selected] ?? seats[0]!;
  const humans = seats.filter((s) => s.human).length;

  function patch(next: Partial<DemoSeat>) {
    if (typeof next.human === "boolean") setAgreed(false);
    setSeats((rows) => rows.map((row, i) => (i === selected ? { ...row, ...next } : row)));
  }

  function cycleToken(dir: -1 | 1) {
    const taken = new Set(seats.filter((_, i) => i !== selected).map((s) => s.token));
    const free = TOKENS.filter((t) => !taken.has(t));
    const list = free.length ? free : [...TOKENS];
    const at = Math.max(0, list.indexOf(seat.token));
    const token = list[(at + dir + list.length) % list.length]!;
    patch({ token });
  }

  function addSeat() {
    if (seats.length >= 4) return;
    setAgreed(false);
    setSeats((rows) => [...rows, freshSeat(rows.length, rows.map((r) => r.token))]);
    setSelected(seats.length);
  }

  function dropSeat() {
    if (selected === 0 || seats.length <= 2) return;
    setAgreed(false);
    setSeats((rows) => rows.filter((_, i) => i !== selected));
    setSelected(0);
  }

  return (
    <div className="demo-sky relative min-h-dvh text-slate-100">
      <div className="relative z-10 mx-auto flex min-h-dvh w-full max-w-md flex-col justify-between p-3 sm:p-5">
        <header className="pt-1 pb-3 text-center">
          <div className="inline-flex w-full items-center justify-between rounded-full border border-[#96afc7] bg-gradient-to-b from-[#7a95af] via-[#4d667e] to-[#344859] px-4 py-1.5 shadow-[inset_0_1px_1px_rgba(255,255,255,0.7),0_4px_10px_rgba(0,0,0,0.5)]">
            <span className="flex gap-1.5" aria-hidden="true">
              <span className="h-3 w-3 rounded-full bg-gradient-to-b from-[#ff7a75] to-[#cc2b24]" />
              <span className="h-3 w-3 rounded-full bg-gradient-to-b from-[#ffde6a] to-[#d69f16]" />
              <span className="h-3 w-3 rounded-full bg-gradient-to-b from-[#6ee560] to-[#2ca61c]" />
            </span>
            <span className="font-display text-xs tracking-[0.16em] text-white uppercase">Demo setup</span>
            <button type="button" className="flex h-11 w-11 items-center justify-center rounded-full text-sm text-sky-100" onClick={() => setRulesOpen(true)} aria-label="House rules">
              ?
            </button>
          </div>
        </header>

        <main className="my-2 flex flex-1 flex-col justify-center">
          <div className="flex flex-col items-center">
            <div className="pod-arch-header relative z-20 -mb-1 flex h-16 w-44 items-center justify-center rounded-t-3xl">
              <div className="token-pedestal -mt-5 flex h-14 w-14 items-center justify-center rounded-full">
                <TokenGlyph token={seat.token} className="h-10 w-10" />
              </div>
            </div>
            <div className="pod-panel relative z-10 flex w-full flex-col rounded-2xl p-4 sm:p-5">
              <div className="sunken-recess mb-4 flex items-center justify-between rounded-lg border border-[#48637e] px-3 py-2">
                <span className="text-xs font-black tracking-widest text-[#84a9c9] uppercase">Player {selected + 1}</span>
                <input
                  className="w-36 bg-transparent text-right text-base font-bold text-white outline-none"
                  value={seat.name}
                  maxLength={18}
                  aria-label="Player name"
                  onChange={(e) => patch({ name: e.target.value })}
                />
              </div>

              <div className="mb-4 space-y-3">
                <button type="button" className="flex min-h-11 items-center gap-3 text-left" onClick={() => patch({ human: true })}>
                  <span className="glossy-radio-outer flex h-7 w-7 items-center justify-center rounded-full border border-[#6b89a6] p-1">
                    {seat.human ? <span className="glossy-radio-inner h-4 w-4 rounded-full" /> : <span className="h-3 w-3 rounded-full bg-[#1b2836]" />}
                  </span>
                  <span>
                    <span className="block text-sm font-extrabold tracking-wider text-white uppercase">Human player</span>
                    <span className="text-[11px] font-semibold text-[#9bb7d0]">Local pass and play</span>
                  </span>
                </button>
                <button type="button" className="flex min-h-11 items-center gap-3 text-left" onClick={() => selected !== 0 && patch({ human: false })} disabled={selected === 0}>
                  <span className="glossy-radio-outer flex h-7 w-7 items-center justify-center rounded-full border border-[#50687e] p-1">
                    {!seat.human ? <span className="glossy-radio-inner h-4 w-4 rounded-full" /> : <span className="h-3 w-3 rounded-full bg-[#1b2836]" />}
                  </span>
                  <span>
                    <span className="block text-sm font-bold tracking-wider text-[#b7cde0] uppercase">Computer player</span>
                    <span className="text-[11px] text-[#718ca4]">Pick how sharp they play</span>
                  </span>
                </button>
                {!seat.human && (
                  <div className="ml-3.5 space-y-2 border-l-2 border-[#54708a] py-1 pl-6">
                    {SKILLS.map((skill) => (
                      <button key={skill.id} type="button" className="flex min-h-11 items-center gap-2 text-left" onClick={() => patch({ skill: skill.id })}>
                        <span className={`h-3.5 w-3.5 rounded-full border border-[#48637e] ${seat.skill === skill.id ? "bg-cyan-300" : "bg-[#1a2736]"}`} />
                        <span className="text-xs font-bold tracking-wide text-[#bad0e3] uppercase">{skill.label}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="sunken-recess flex items-center justify-between rounded-xl border border-[#4f6b86] p-3">
                <button type="button" className="slate-btn flex h-11 w-11 items-center justify-center rounded-lg text-cyan-100" aria-label="Previous token" onClick={() => cycleToken(-1)}>
                  ‹
                </button>
                <div className="flex flex-col items-center">
                  <div className="flex h-16 w-20 items-center justify-center rounded-xl border-2 border-white bg-gradient-to-b from-[#e3edf6] to-[#a8bccb]">
                    <TokenGlyph token={seat.token} className="h-12 w-12" />
                  </div>
                  <span className="mt-1.5 text-[11px] font-black tracking-wider text-cyan-200 uppercase">{TOKEN_LABEL[seat.token]}</span>
                </div>
                <button type="button" className="slate-btn flex h-11 w-11 items-center justify-center rounded-lg text-cyan-100" aria-label="Next token" onClick={() => cycleToken(1)}>
                  ›
                </button>
              </div>

              <div className="mt-4 grid grid-cols-4 gap-2 border-t border-[#4f677e] pt-3">
                {seats.map((row, i) => (
                  <button
                    key={`${row.token}-${i}`}
                    type="button"
                    onClick={() => setSelected(i)}
                    className={`flex min-h-11 flex-col items-center justify-center rounded-lg py-1.5 ${i === selected ? "border-2 border-cyan-400 bg-[#273a4d]" : "border border-[#58738e] bg-[#2f4255]/70"}`}
                  >
                    <span className="text-[10px] font-bold text-white uppercase">P{i + 1}</span>
                    <span className="max-w-full truncate px-1 text-[9px] text-cyan-200">{row.human ? row.name : `AI ${TOKEN_LABEL[row.token]}`}</span>
                  </button>
                ))}
                {seats.length < 4 && (
                  <button type="button" className="flex min-h-11 flex-col items-center justify-center rounded-lg border-2 border-dashed border-[#57728d]" onClick={addSeat}>
                    <span className="text-xs font-black text-cyan-300">+</span>
                    <span className="text-[9px] font-bold text-slate-300 uppercase">Add</span>
                  </button>
                )}
              </div>
              {selected > 0 && seats.length > 2 && (
                <button type="button" className="mt-2 text-[10px] font-bold tracking-wider text-sky-200 uppercase" onClick={dropSeat}>
                  Remove this seat
                </button>
              )}
            </div>
          </div>
        </main>

        <section className="sunken-recess mb-3 rounded-xl border border-[#4b6680] p-2.5">
          <button type="button" className="skeuo-rule-row flex min-h-11 w-full items-center justify-between rounded-lg px-3 text-left" onClick={() => setRulesOpen(true)}>
            <span className="text-[11px] font-black tracking-wider text-cyan-100 uppercase">House rules</span>
            <span className="text-[10px] font-bold tracking-wider text-sky-100 uppercase">
              {agreed ? "Both accepted" : "Needs every player"}
            </span>
          </button>
        </section>

        <footer className="flex items-center gap-2 pb-1">
          <button type="button" className="slate-btn max-w-[85px] flex-1 rounded-xl py-3 text-xs font-black tracking-wider uppercase" onClick={onBack}>
            Back
          </button>
          <button type="button" className="slate-btn flex-[1.4] rounded-xl py-3 text-xs font-black tracking-wider text-cyan-100 uppercase" onClick={() => setRulesOpen(true)}>
            Rules
          </button>
          <button
            type="button"
            id="play-demo"
            className="aqua-btn flex-[2] rounded-xl py-3 text-base font-black tracking-widest uppercase"
            disabled={humans < 1 || seats.length < 2}
            onClick={() => {
              if (!agreed) {
                setRulesOpen(true);
                return;
              }
              onPlay({ seats, jackpot: rules.freeParking === "tax", doubleGo: rules.doubleGo, rules });
            }}
          >
            {agreed ? "Play" : "Agree rules"}
          </button>
        </footer>
        {rulesOpen && (
          <HouseRulesSlide
            value={rules}
            players={seats.map((s) => ({ name: s.name || "Player", human: s.human }))}
            onCancel={() => setRulesOpen(false)}
            onAccept={(next) => {
              setRules(next);
              setAgreed(true);
              setRulesOpen(false);
            }}
          />
        )}
      </div>
    </div>
  );
}
