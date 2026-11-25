import * as Dialog from "@radix-ui/react-dialog";
import { advanceUnlockAt, canDrawAdvance, formatGc } from "@/components/rave/advance.ts";
import { TIER_ORDER, TIERS, type Ruleset, type StakeTier } from "@/lib/rave/constants.ts";
import type { WalletView } from "@/lib/rave/types.ts";
import { Lock } from "lucide-react";
import { useState } from "react";

export type HostRoomInput = {
  tier: StakeTier;
  limit: number;
  ruleset: Ruleset;
  advance: boolean;
  usdEntry: string;
};

export function HostRoomDialog({
  open,
  onOpenChange,
  wallet,
  busy,
  wagerEnabled,
  error,
  onHost,
  onCreatePractice,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  wallet: WalletView;
  busy: boolean;
  wagerEnabled: boolean;
  error: string | null;
  onHost: (input: HostRoomInput) => Promise<void> | void;
  onCreatePractice: () => void;
}) {
  const [tier, setTier] = useState<StakeTier>("street");
  const [limit, setLimit] = useState(4);
  const [ruleset, setRuleset] = useState<Ruleset>("classic");
  const [advance, setAdvance] = useState(false);
  const [usdEntry, setUsdEntry] = useState("");

  const unlockAt = advanceUnlockAt(wallet);
  const advanceOpen = canDrawAdvance(wallet);
  const advanceOn = advanceOpen && advance;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="classic-dialog-overlay" />
        <Dialog.Content className="classic-dialog-content classic-panel max-w-md p-5 sm:p-6">
          <div className="flex items-center justify-between gap-3 border-b border-[#8ed8d1]/30 pb-3">
            <div>
              <p className="account-label text-[10px]">Account lobby</p>
              <Dialog.Title className="account-title mt-0.5 text-2xl">Host a room</Dialog.Title>
            </div>
            <Dialog.Close asChild>
              <button type="button" className="classic-btn classic-btn--tiny" disabled={busy}>
                Close
              </button>
            </Dialog.Close>
          </div>

          <form
            className="mt-4 space-y-4"
            onSubmit={(event) => {
              event.preventDefault();
              void onHost({
                tier,
                limit,
                ruleset,
                advance: advanceOn,
                usdEntry: usdEntry.trim(),
              });
            }}
          >
            <div>
              <p className="account-label text-[11px]">Door tier</p>
              <div className="mt-2 grid grid-cols-2 gap-2">
                {TIER_ORDER.map((id) => (
                  <button
                    key={id}
                    type="button"
                    disabled={busy}
                    onClick={() => setTier(id)}
                    className={`min-h-11 rounded-lg px-3 py-2 text-left text-xs ${tier === id ? "rule-pill-active" : "rule-pill-inactive"}`}
                  >
                    <span className="font-display tracking-widest uppercase">{TIERS[id].label}</span>
                    <span className="mt-0.5 block opacity-85">{TIERS[id].entryGc ? `${TIERS[id].entryGc} GC` : "Free"}</span>
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="block text-xs text-[#d9f3ec]">
                <span className="account-label block text-[11px]">Seats</span>
                <select
                  className="sunken-recess mt-1 min-h-11 w-full rounded-lg px-3 py-2 text-white"
                  value={limit}
                  disabled={busy}
                  onChange={(e) => setLimit(Number(e.target.value))}
                >
                  <option value={2}>2 players</option>
                  <option value={3}>3 players</option>
                  <option value={4}>4 players</option>
                  <option value={5}>5 players</option>
                </select>
              </label>

              <label className="block text-xs text-[#d9f3ec]">
                <span className="account-label block text-[11px]">Ruleset</span>
                <select
                  className="sunken-recess mt-1 min-h-11 w-full rounded-lg px-3 py-2 text-white"
                  value={ruleset}
                  disabled={busy}
                  onChange={(e) => setRuleset(e.target.value as Ruleset)}
                >
                  <option value="classic">Classic floor</option>
                  <option value="jackpot">Afters jackpot</option>
                </select>
              </label>
            </div>

            {wagerEnabled ? (
              <label className="block text-xs text-[#d9f3ec]">
                <span className="account-label block text-[11px]">USD entry per player (optional)</span>
                <input
                  aria-label="USD entry per player"
                  className="sunken-recess mt-1 min-h-11 w-full rounded-lg px-3 text-white"
                  inputMode="decimal"
                  placeholder="Leave empty for GC practice"
                  value={usdEntry}
                  disabled={busy}
                  onChange={(e) => setUsdEntry(e.target.value)}
                />
              </label>
            ) : null}

            {advanceOpen ? (
              <button
                type="button"
                role="switch"
                aria-checked={advanceOn}
                disabled={busy}
                onClick={() => setAdvance((v) => !v)}
                className="account-panel-inset flex min-h-11 w-full items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-left"
              >
                <span className="min-w-0">
                  <span className="block font-display text-sm tracking-[0.12em] uppercase text-[#fbf9ee]">GC Advance</span>
                  <span className="block text-[11px] text-[#a9e9df]/90">Draw up to 20% of spendable GC (+2% fee) as extra match cash.</span>
                </span>
                <span className={`relative h-6 w-11 shrink-0 rounded-full ${advanceOn ? "bg-[#7ee95b]" : "bg-[#082e2c]"}`}>
                  <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-[#fbf9ee] transition-transform ${advanceOn ? "translate-x-5" : "translate-x-0.5"}`} />
                </span>
              </button>
            ) : (
              <p className="account-panel-inset flex min-h-11 items-center gap-2 rounded-lg px-3 py-2 text-xs text-[#a9e9df]/90">
                <Lock className="h-4 w-4 shrink-0 text-[#ffe66a]" aria-hidden="true" />
                GC Advance unlocks at {formatGc(unlockAt)} GC
              </p>
            )}

            {error ? (
              <p className="account-panel-inset rounded-lg px-3 py-2 text-sm text-[#ffb4a8]" role="alert">
                {error}
              </p>
            ) : null}

            <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-center sm:justify-between">
              <button
                type="button"
                className="text-left text-xs text-[#a9e9df] underline underline-offset-4 hover:text-[#fbf9ee]"
                disabled={busy}
                onClick={() => {
                  onOpenChange(false);
                  onCreatePractice();
                }}
              >
                Open free public practice table instead
              </button>
              <button type="submit" className="classic-btn classic-btn--green min-h-11" disabled={busy}>
                {busy ? "Creating…" : "Open table"}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
