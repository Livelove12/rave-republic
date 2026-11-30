import { DEMO_RULES, OFFICIAL_RULES, rulesStamp, type HouseRuleSettings } from "@/lib/game/house-rules.ts";
import { useEffect, useState } from "react";

export { DEMO_RULES, OFFICIAL_RULES, toEngineRules } from "@/lib/game/house-rules.ts";
export type { HouseRuleSettings } from "@/lib/game/house-rules.ts";

type Row = {
  key: keyof HouseRuleSettings;
  label: string;
  options: Array<{ value: string | number; label: string }>;
};

const ROWS: Row[] = [
  { key: "housesPerHotel", label: "Houses per hotel", options: [4, 5].map((n) => ({ value: n, label: String(n) })) },
  { key: "totalHouses", label: "Total houses", options: [12, 32, 60, 88].map((n) => ({ value: n, label: String(n) })) },
  { key: "totalHotels", label: "Total hotels", options: [4, 12, 16, 22].map((n) => ({ value: n, label: String(n) })) },
  {
    key: "freeParking",
    label: "Free parking",
    options: [
      { value: 0, label: "0" },
      { value: 250, label: "250" },
      { value: 500, label: "500" },
      { value: "tax", label: "Tax" },
    ],
  },
  {
    key: "initialCash",
    label: "Initial cash",
    options: [
      { value: 500, label: "500" },
      { value: 1000, label: "1K" },
      { value: 1500, label: "1.5K" },
      { value: 2000, label: "2K" },
    ],
  },
  { key: "salary", label: "Salary", options: [0, 100, 200, 400].map((n) => ({ value: n, label: String(n) })) },
  { key: "incomeTaxRate", label: "Income tax rate", options: [0, 5, 10, 15].map((n) => ({ value: n, label: `${n}%` })) },
  { key: "incomeTaxAmount", label: "Income tax amount", options: [0, 100, 200, 400].map((n) => ({ value: n, label: String(n) })) },
  { key: "luxuryTax", label: "Luxury tax", options: [0, 75, 200, 300].map((n) => ({ value: n, label: String(n) })) },
  { key: "maxJailTurns", label: "Max turns in jail", options: [1, 2, 3, 4].map((n) => ({ value: n, label: String(n) })) },
  { key: "bail", label: "Bail", options: [0, 50, 100, 200].map((n) => ({ value: n, label: String(n) })) },
  { key: "mortgageRate", label: "Mortgage rate", options: [0, 5, 10, 20].map((n) => ({ value: n, label: `${n}%` })) },
  {
    key: "dealtAtStart",
    label: "Dealt at start",
    options: [
      { value: 0, label: "0" },
      { value: 2, label: "2" },
      { value: 4, label: "4" },
      { value: "all", label: "All" },
    ],
  },
];

const CHECKS: Array<{ key: keyof HouseRuleSettings; label: string }> = [
  { key: "bidToStart", label: "Bid to start" },
  { key: "evenBuild", label: "Even build rule" },
  { key: "doubleGo", label: "Collect 2× for landing on GO" },
  { key: "auctionBankrupt", label: "Auction bankrupt estates" },
  { key: "forcedAuctions", label: "Forced auctions" },
];

function Mark() {
  return (
    <svg className="h-5 w-5 text-white drop-shadow" fill="none" stroke="currentColor" strokeWidth="3" viewBox="0 0 24 24">
      <path d="M6 18 18 6M6 6l12 12" strokeLinecap="round" />
    </svg>
  );
}

export function HouseRulesSlide({
  value,
  players,
  online,
  canEdit,
  playerLimit,
  onCancel,
  onAccept,
}: {
  value: HouseRuleSettings;
  players: Array<{ name: string; human: boolean; accepted?: boolean }>;
  online?: {
    youAccepted: boolean;
    onPropose: (rules: HouseRuleSettings) => void;
    onAccept: () => void;
  };
  canEdit?: boolean;
  playerLimit?: number;
  onCancel: () => void;
  onAccept: (next: HouseRuleSettings) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [marks, setMarks] = useState<string[]>([]);
  const editable = canEdit ?? !online;
  const maxBankruptcies = Math.max(1, Math.min(4, (playerLimit ?? players.length) - 1));
  const serverStamp = rulesStamp(value);
  useEffect(() => {
    setDraft(value);
    // Only reset the editor when the server sheet actually changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverStamp]);
  useEffect(() => {
    if (editable) setDraft(current => ({ ...current, bankruptcyLimit: Math.min(current.bankruptcyLimit ?? 0, maxBankruptcies) }));
  }, [editable, maxBankruptcies, serverStamp]);
  const signers = players.filter((p) => p.human);
  const stamp = JSON.stringify(draft);
  const dirty = rulesStamp(draft) !== serverStamp;
  const agreed = !online && signers.length > 0 && signers.every((_, i) => marks[i] === stamp);
  const nextIndex = signers.findIndex((_, i) => marks[i] !== stamp);
  const nextName = nextIndex >= 0 ? signers[nextIndex]!.name : signers[0]?.name;

  function set<K extends keyof HouseRuleSettings>(key: K, next: HouseRuleSettings[K]) {
    if (!editable) return;
    setDraft((d) => ({ ...d, [key]: next }));
  }

  function acceptMine() {
    if (nextIndex < 0) {
      onAccept(draft);
      return;
    }
    const copy = signers.map((_, i) => (marks[i] === stamp ? stamp : ""));
    copy[nextIndex] = stamp;
    setMarks(copy);
    if (signers.every((_, i) => copy[i] === stamp)) onAccept(draft);
  }

  return (
    <div className="city-backdrop fixed inset-0 z-50 flex flex-col overflow-hidden text-slate-100">
      <header className="z-30 flex items-center justify-between border-b border-[#707070] bg-gradient-to-b from-[#e3e3e3] via-[#cacaca] to-[#a3a3a3] px-3 py-1.5 shadow-md">
        <span className="flex gap-1.5" aria-hidden="true">
          <span className="h-3 w-3 rounded-full border border-[#e0443e] bg-[#ff5f57]" />
          <span className="h-3 w-3 rounded-full border border-[#dea123] bg-[#ffbd2e]" />
          <span className="h-3 w-3 rounded-full border border-[#1aac2f] bg-[#28ca42]" />
        </span>
        <span className="text-[12px] font-bold tracking-wide text-neutral-700">House rules</span>
        <span className="w-10" />
      </header>

      <main className="relative z-10 mx-auto w-full max-w-xl flex-1 overflow-y-auto px-2.5 py-3 pb-28">
        <div className="mb-3 flex justify-center">
          <div className="skeuo-title-plate rounded-lg border-t border-cyan-200/40 px-7 py-1.5">
            <h1 className="font-display text-xl font-black tracking-widest text-[#f0f8ff] uppercase sm:text-2xl">House rules</h1>
          </div>
        </div>
        <p className="mb-3 text-center text-[11px] leading-snug font-bold text-[#dbeaf2]">
          {online
            ? editable
              ? "You set the table rules. Propose a change and every signature clears; the match starts after every human accepts."
              : "Only the host can set or edit the rules. Review this sheet and accept when you are ready."
            : !editable
              ? "Only the host can set or edit the rules. Review this sheet while waiting."
              : signers.length < 2
                ? "Only human seats sign. Mark a second seat Human if someone else is at the table."
                : "Both of you have to accept this exact sheet. Change a rule and every signature clears."}
        </p>
        <ul className="mb-3 grid grid-cols-2 gap-1.5">
          {players.map((p, i) => {
            const signed = online ? Boolean(p.human && p.accepted && !dirty) : p.human && marks[signers.findIndex((s) => s === p)] === stamp;
            return (
              <li key={`${p.name}-${i}`} className="skeuo-rule-row flex min-h-11 items-center justify-between rounded-lg px-2">
                <span className="truncate text-[11px] font-black tracking-wide uppercase">{p.name}</span>
                <span className={`text-[10px] font-black uppercase ${signed ? "text-lime-300" : "text-slate-300"}`}>
                  {p.human ? (signed ? "Accepted" : "Waiting") : "Computer"}
                </span>
              </li>
            );
          })}
        </ul>

        <section className="skeuo-rule-row mb-4 rounded-lg p-3" aria-labelledby="ending-title">
          <label className="mb-3 flex min-h-11 items-center gap-3">
            <input type="checkbox" checked={Boolean(draft.speedBlitz)} disabled={!editable} onChange={e => {
              if (!editable) return;
              setDraft(d => ({ ...d, speedBlitz: e.target.checked, ...(e.target.checked ? { dealtAtStart: 2, forcedAuctions: true } : {}) }));
            }} />
            <span>Speed-Blitz · 15 minutes, 2 deeds each, forced auctions</span>
          </label>
          <label id="ending-title" htmlFor="ending-rule" className="block font-display text-sm uppercase">Winning / end-game criteria</label>
          <select id="ending-rule" className="account-field mt-2 min-h-11 w-full rounded px-3" disabled={!editable}
            value={draft.bankruptcyLimit ?? 0} onChange={event => set("bankruptcyLimit", Number(event.target.value))}>
            <option value={0}>Last man standing</option>
            {Array.from({ length: maxBankruptcies }, (_, index) => index + 1).map(count => (
              <option key={count} value={count}>After {count} bankrupt {count === 1 ? "player" : "players"}</option>
            ))}
          </select>
          <p className="mt-2 text-xs leading-relaxed">At the bankruptcy limit, the remaining player with the highest net worth wins; seat order breaks ties. Forfeits count as eliminations. The limit is capped at one fewer than the starting players. Timed and turn limits still apply.</p>
          <p className="mt-2 text-xs leading-relaxed">Forfeit: cash + unmortgaged deeds at mortgage value + buildings at half cost are split equally among the remaining players (including bots) and the bank. Mortgaged deeds pay nothing again; cards return to their decks. Whole-MM change stays with the bank.</p>
          <p className="mt-2 text-xs leading-relaxed">When every human is out, the remaining bot with the highest net worth wins; seat order breaks ties.</p>
        </section>

        <section className="mb-4 space-y-2">
          {ROWS.map((row) => (
            <article key={row.key} className="skeuo-rule-row flex items-center justify-between gap-2 rounded-lg p-1.5">
              <div className={`grid shrink-0 gap-1 ${row.options.length === 2 ? "w-28 grid-cols-2" : "w-52 grid-cols-4 sm:w-56"}`}>
                {row.options.map((opt) => {
                  const on = draft[row.key] === opt.value;
                  return (
                    <button
                      key={String(opt.value)}
                      type="button"
                      disabled={!editable || (Boolean(draft.speedBlitz) && row.key === "dealtAtStart")}
                      className={`min-h-11 rounded py-1.5 text-xs tracking-wide disabled:cursor-not-allowed disabled:opacity-40 ${on ? "skeuo-btn-selected font-black" : "skeuo-btn-unselected font-bold"}`}
                      onClick={() => set(row.key, opt.value as never)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              <span className="pr-1 text-right text-[11px] leading-tight font-extrabold tracking-tight text-slate-100 uppercase sm:text-xs">
                {row.label}
              </span>
            </article>
          ))}
        </section>

        <div className="mb-4 grid gap-3 md:grid-cols-2">
          <section className="space-y-2">
            {CHECKS.map((row) => {
              const on = Boolean(draft[row.key]);
              return (
                <button
                  key={row.key}
                  type="button"
                  disabled={!editable || (Boolean(draft.speedBlitz) && row.key === "forcedAuctions")}
                  className="skeuo-rule-row flex min-h-11 w-full items-center gap-2.5 rounded-lg p-1.5 text-left disabled:cursor-not-allowed disabled:opacity-40"
                  onClick={() => set(row.key, !on as never)}
                >
                  <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded ${on ? "skeuo-checkbox-active" : "skeuo-checkbox-inactive"}`}>
                    {on ? <Mark /> : null}
                  </span>
                  <span className="text-xs font-bold tracking-wide text-slate-100 uppercase">{row.label}</span>
                </button>
              );
            })}
          </section>

          <section className="skeuo-rule-row flex flex-col justify-between rounded-xl p-3">
            <div className="flex items-center gap-3">
              <div className="flex flex-col items-center gap-1">
                <button type="button" disabled={!editable} className="skeuo-btn-unselected min-h-8 rounded px-2 py-1 text-[11px] font-black disabled:cursor-not-allowed disabled:opacity-40" onClick={() => set("turnLimit", draft.turnLimit + 10)}>
                  +10
                </button>
                <span className="text-cyan-300">▲</span>
                <span className="skeuo-btn-selected flex h-8 w-8 items-center justify-center rounded text-sm font-black">{draft.turnLimit}</span>
                <span className="text-cyan-300">▼</span>
                <button
                  type="button"
                  disabled={!editable}
                  className="skeuo-btn-unselected min-h-8 rounded px-2 py-1 text-[11px] font-black disabled:cursor-not-allowed disabled:opacity-40"
                  onClick={() => set("turnLimit", Math.max(0, draft.turnLimit - 10))}
                >
                  -10
                </button>
              </div>
              <div>
                <p className="text-sm font-extrabold tracking-wider text-slate-100 uppercase">Turn limit</p>
                <p className="text-[10px] leading-tight text-slate-300">0 means play until one player is left.</p>
              </div>
            </div>
            <button type="button" disabled={!editable} className="skeuo-btn-unselected mt-3 min-h-11 w-full rounded-lg py-2 text-xs font-extrabold tracking-wider uppercase disabled:cursor-not-allowed disabled:opacity-40" onClick={() => setDraft(OFFICIAL_RULES)}>
              Reset to official rules
            </button>
          </section>
        </div>
      </main>

      <footer className="fixed inset-x-0 bottom-0 z-40 border-t-2 border-[#54738f] bg-gradient-to-t from-[#202e3b] via-[#2d3f50] to-[#3a5166] p-2.5 pb-4 shadow-[0_-5px_15px_rgba(0,0,0,0.5)]">
        {!online && !editable ? (
          <div className="mx-auto w-full max-w-xl">
            <button type="button" className="skeuo-btn-secondary min-h-11 w-full rounded-lg py-2.5 text-xs font-bold tracking-wider text-slate-900 uppercase" onClick={onCancel}>
              Close
            </button>
          </div>
        ) : (
          <>
            <div className="mx-auto grid w-full max-w-xl grid-cols-3 gap-2.5">
              <button type="button" className="skeuo-btn-secondary min-h-11 rounded-lg py-2.5 text-xs font-bold tracking-wider text-slate-900 uppercase" onClick={onCancel}>
                Cancel
              </button>
              <button
                type="button"
                className="skeuo-btn-cyan col-span-2 min-h-11 rounded-lg py-2.5 text-sm font-black tracking-wider text-slate-950 uppercase disabled:opacity-50"
                disabled={Boolean(online && !dirty && online.youAccepted)}
                onClick={() => {
                  if (!online) {
                    if (agreed) onAccept(draft);
                    else acceptMine();
                    return;
                  }
                  if (dirty) online.onPropose(draft);
                  else online.onAccept();
                }}
              >
                {online ? (dirty ? "Propose rules" : online.youAccepted ? "Waiting on the table" : "I accept") : agreed ? "Lock rules" : `${nextName ?? "Player"}, accept`}
              </button>
            </div>
            <p className="mt-1 text-center text-[9px] font-semibold tracking-widest text-slate-300 uppercase">
              {online ? "The match starts only after every human accepts." : agreed ? "Both signatures match. Lock them in." : "The table uses only the rules everyone accepted."}
            </p>
          </>
        )}
      </footer>
    </div>
  );
}
