import { TokenGlyph, TOKEN_LABEL } from "@/components/game/token-glyph.tsx";
import { ContextualHelp } from "@/components/rave/contextual-help.tsx";
import {
  summarizeCreateRoomDraft,
  validateCreateRoomDraft,
  type CreateRoomDraft,
  type CreateRoomMode,
  type CreateRoomValidation,
} from "@/components/rave/create-room-validation.ts";
import { TOKENS } from "@/lib/game/types.ts";
import { RULESETS, TIER_ORDER, TIERS, type Ruleset } from "@/lib/rave/constants.ts";
import type { WalletView } from "@/lib/rave/types.ts";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, CheckCircle2, Info } from "lucide-react";
import { useState } from "react";

const RULESET_DESCRIPTIONS: Record<Ruleset, string> = {
  classic: "Official property deck, standard Chance & Chest cards, and Free Parking.",
  jackpot: "Taxes accumulate in the center pot and award to players landing on Free Parking.",
};

export function CreateRoomStudio({
  wallet,
  defaultName,
  defaultToken,
  wagerEnabled,
  friendClearingCap,
  submitting,
  submitError,
  submitSuccess,
  onSubmit,
}: {
  wallet: WalletView | null;
  defaultName: string;
  defaultToken: CreateRoomDraft["token"];
  wagerEnabled: boolean;
  friendClearingCap?: { used: number; remaining: number; cap: number } | null;
  submitting: boolean;
  submitError: string | null;
  submitSuccess: string | null;
  onSubmit: (draft: CreateRoomDraft, clean: CreateRoomValidation) => Promise<void> | void;
}) {
  const signedIn = Boolean(wallet);

  const [draft, setDraft] = useState<CreateRoomDraft>(() => ({
    mode: wallet ? "account" : "demo",
    hostName: wallet?.name || defaultName || "Player",
    token: wallet?.token || defaultToken || "hat",
    playerLimit: 4,
    ruleset: "classic",
    tier: "street",
    useUsdEntry: false,
    usdEntry: "",
    wagerEnabled,
    clearingMode: "public_clearing",
  }));
  const [touched, setTouched] = useState(false);

  const effectiveDraft: CreateRoomDraft = {
    ...draft,
    mode: signedIn ? draft.mode : "demo",
    wagerEnabled: signedIn && wagerEnabled,
    friendClearingRemaining: friendClearingCap?.remaining,
  };

  const friendCapTotal = friendClearingCap?.cap ?? 5;
  const remainingFriendSlots = friendClearingCap?.remaining ?? friendCapTotal;

  const validation = validateCreateRoomDraft(effectiveDraft);
  const summary = summarizeCreateRoomDraft(effectiveDraft);

  function setMode(next: CreateRoomMode) {
    setDraft((prev) => ({
      ...prev,
      mode: next,
      useUsdEntry: next === "demo" ? false : prev.useUsdEntry,
      tier: next === "demo" ? "street" : prev.tier,
    }));
  }

  async function handleConfirm(event: React.FormEvent) {
    event.preventDefault();
    setTouched(true);
    if (!validation.valid) return;
    await onSubmit(effectiveDraft, validation);
  }

  return (
    <main className="mx-auto max-w-5xl space-y-5 px-3 py-5 sm:py-7">
      {/* Header */}
      <section className="classic-panel p-5 sm:p-6" aria-label="Create room header">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="account-label text-[11px]">Table setup</p>
            <h1 className="account-title mt-0.5 text-3xl leading-none sm:text-4xl">Create room</h1>
            <p className="mt-2 text-xs text-[#a9e9df]/90">
              Configure your table in a few quick steps, then confirm to open the waiting room.
            </p>
          </div>
          <Link to="/lobby" className="classic-btn classic-btn--tiny min-h-10 gap-1.5 px-3">
            <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Back to lobby</span>
          </Link>
        </div>
      </section>

      <form
        className="grid items-start gap-5 lg:grid-cols-[minmax(0,1fr)_320px]"
        onSubmit={handleConfirm}
        noValidate
      >
        {/* Left column: Guided logical sections */}
        <div className="space-y-5">
          {/* 1. Room identity */}
          <section className="classic-panel p-5 sm:p-6" aria-labelledby="section-room-identity">
            <header className="border-b border-[#8ed8d1]/25 pb-3">
              <p className="create-step-kicker">Step 1</p>
              <h2 id="section-room-identity" className="account-title mt-0.5 text-xl">
                Room identity
              </h2>
            </header>

            <div className="mt-4 space-y-4">
              {signedIn ? (
                <div>
                  <p className="account-label text-[10px]">Room type</p>
                  <div className="mt-2 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => setMode("account")}
                      className={`min-h-12 rounded-lg px-3.5 py-2.5 text-left ${
                        effectiveDraft.mode === "account" ? "rule-pill-active" : "rule-pill-inactive"
                      }`}
                    >
                      <span className="block font-display text-sm tracking-wider uppercase">Account room</span>
                      <span className="mt-0.5 block text-[11px] opacity-85">
                        Private or lobby-listed with account seats &amp; stats.
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={submitting}
                      onClick={() => setMode("demo")}
                      className={`min-h-12 rounded-lg px-3.5 py-2.5 text-left ${
                        effectiveDraft.mode === "demo" ? "rule-pill-active" : "rule-pill-inactive"
                      }`}
                    >
                      <span className="block font-display text-sm tracking-wider uppercase">Public demo room</span>
                      <span className="mt-0.5 block text-[11px] opacity-85">
                        Free, unlimited practice for anyone in the lobby.
                      </span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="account-panel-inset flex flex-wrap items-center justify-between gap-2 rounded-lg px-3.5 py-2.5 text-xs">
                  <span className="text-[#d9f3ec]">
                    Hosting as a <strong className="text-[#fbf9ee]">Public demo room</strong> (free open table).
                  </span>
                  <Link to="/login" className="font-semibold text-[#ffe66a] underline underline-offset-4">
                    Sign in for account rooms
                  </Link>
                </div>
              )}

              <div>
                <label htmlFor="create-host-name" className="account-label block text-[10px]">
                  Host display name
                </label>
                <input
                  id="create-host-name"
                  type="text"
                  maxLength={18}
                  value={effectiveDraft.hostName}
                  disabled={submitting}
                  aria-invalid={Boolean(touched && validation.errors.hostName)}
                  aria-describedby={touched && validation.errors.hostName ? "create-host-name-err" : "create-host-name-help"}
                  onChange={(e) => setDraft((prev) => ({ ...prev, hostName: e.target.value }))}
                  className="sunken-recess mt-1.5 min-h-11 w-full rounded-lg px-3 text-sm text-white"
                  placeholder="Player"
                />
                {touched && validation.errors.hostName ? (
                  <p id="create-host-name-err" className="mt-1.5 text-xs text-[#ffb4a8]" role="alert">
                    {validation.errors.hostName}
                  </p>
                ) : (
                  <p id="create-host-name-help" className="mt-1.5 text-xs text-[#a9e9df]/80">
                    Shown in the lobby directory and on your seat at the board (1–18 characters).
                  </p>
                )}
              </div>
            </div>
          </section>

          {/* 2. Player configuration */}
          <section className="classic-panel p-5 sm:p-6" aria-labelledby="section-player-config">
            <header className="border-b border-[#8ed8d1]/25 pb-3">
              <p className="create-step-kicker">Step 2</p>
              <h2 id="section-player-config" className="account-title mt-0.5 text-xl">
                Player configuration
              </h2>
            </header>

            <div className="mt-4 space-y-4">
              <div>
                <p className="account-label text-[10px]">Player seats</p>
                <div className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4" role="group" aria-label="Seat count">
                  {[2, 3, 4, 5].map((count) => (
                    <button
                      key={count}
                      type="button"
                      disabled={submitting}
                      aria-pressed={effectiveDraft.playerLimit === count}
                      onClick={() => setDraft((prev) => ({ ...prev, playerLimit: count }))}
                      className={`min-h-11 rounded-lg px-3 font-display text-sm tracking-wider uppercase ${
                        effectiveDraft.playerLimit === count ? "rule-pill-active" : "rule-pill-inactive"
                      }`}
                    >
                      {count} players
                    </button>
                  ))}
                </div>
                {touched && validation.errors.playerLimit ? (
                  <p className="mt-1.5 text-xs text-[#ffb4a8]" role="alert">
                    {validation.errors.playerLimit}
                  </p>
                ) : (
                  <p className="mt-1.5 text-xs text-[#a9e9df]/80">
                    Open seats can be filled by friends with your code or public lobby players.
                  </p>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between gap-2">
                  <p className="account-label text-[10px]">Your game piece</p>
                  <span className="font-mono text-xs text-[#ffe66a]">{TOKEN_LABEL[effectiveDraft.token]}</span>
                </div>
                <div className="mt-2 flex flex-wrap gap-2.5" role="group" aria-label="Choose your game piece">
                  {TOKENS.map((t) => {
                    const selected = effectiveDraft.token === t;
                    return (
                      <button
                        key={t}
                        type="button"
                        disabled={submitting}
                        aria-label={TOKEN_LABEL[t]}
                        aria-pressed={selected}
                        onClick={() => setDraft((prev) => ({ ...prev, token: t }))}
                        className={`flex h-12 w-12 items-center justify-center rounded-full transition-transform ${
                          selected ? "gold-ring scale-105" : "gold-ring-wait opacity-85 hover:opacity-100"
                        }`}
                      >
                        <TokenGlyph token={t} className="h-6 w-6" />
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </section>

          {/* 3. Game configuration */}
          <section className="classic-panel p-5 sm:p-6" aria-labelledby="section-game-config">
            <header className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/25 pb-3">
              <div>
                <p className="create-step-kicker">Step 3</p>
                <h2 id="section-game-config" className="account-title mt-0.5 text-xl">
                  Game configuration
                </h2>
              </div>
              <ContextualHelp
                label="About rulesets and board rules"
                title="Rulesets & Pacing"
                summary="Classic floor uses standard $1,500 starting cash and Free Parking. Afters jackpot collects taxes into the Free Parking pot."
                category="gameplay"
                topic="game-rules"
              />
            </header>

            <div className="mt-4">
              {effectiveDraft.mode === "account" ? (
                <div>
                  <p className="account-label text-[10px]">Ruleset</p>
                  <div className="mt-2 grid gap-2.5 sm:grid-cols-2">
                    {(["classic", "jackpot"] as const).map((id) => (
                      <button
                        key={id}
                        type="button"
                        disabled={submitting}
                        aria-pressed={effectiveDraft.ruleset === id}
                        onClick={() => setDraft((prev) => ({ ...prev, ruleset: id }))}
                        className={`min-h-14 rounded-lg px-3.5 py-2.5 text-left ${
                          effectiveDraft.ruleset === id ? "rule-pill-active" : "rule-pill-inactive"
                        }`}
                      >
                        <span className="block font-display text-sm tracking-wider uppercase">
                          {RULESETS[id].label}
                        </span>
                        <span className="mt-0.5 block text-[11px] opacity-85">{RULESET_DESCRIPTIONS[id]}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="account-panel-inset rounded-lg px-3.5 py-3 text-xs text-[#d9f3ec]">
                  <p className="font-display text-sm tracking-wide text-[#fbf9ee] uppercase">Classic board</p>
                  <p className="mt-1 text-[#a9e9df]/85">
                    Public demo rooms open with standard board rules; the host can customize house rules in the waiting room before dealing.
                  </p>
                </div>
              )}

              {/* Progressive disclosure for less common rules details */}
              <details className="wallet-details account-panel-inset mt-4 rounded-lg px-3.5 py-3">
                <summary className="wallet-details-summary text-[12px]">
                  <span className="inline-flex items-center gap-1.5">
                    <Info className="h-3.5 w-3.5 shrink-0 text-[#a9e9df]" aria-hidden="true" />
                    <span>Match pacing &amp; table rules</span>
                  </span>
                </summary>
                <ul className="mt-3 space-y-1.5 text-xs leading-relaxed text-[#d9f3ec]">
                  <li>• Starting cash is $1,500 MM in table chips (resets when the match ends).</li>
                  <li>• Each active turn decision has a 90-second timer to keep tables moving.</li>
                  <li>• Skipped unowned properties enter an open auction across seated players.</li>
                  <li>• In the waiting room, all seated humans review and accept any fine-tuned house rules.</li>
                </ul>
              </details>
            </div>
          </section>

          {/* 4. Entry settings (only existing product capabilities) */}
          <section className="classic-panel p-5 sm:p-6" aria-labelledby="section-entry-settings">
            <header className="flex items-center justify-between gap-2 border-b border-[#8ed8d1]/25 pb-3">
              <div>
                <p className="create-step-kicker">Step 4</p>
                <h2 id="section-entry-settings" className="account-title mt-0.5 text-xl">
                  Entry settings
                </h2>
              </div>
              <ContextualHelp
                label="About room entry settings"
                title="Entry & Door Tiers"
                summary="Free open tables and Demo rooms require no entry deposit. Mainnet USD entries quote USDC, USDT, or WL tokens in the waiting room."
                category="getting-started"
                topic="creating-room"
              />
            </header>

            <div className="mt-4 space-y-4">
              {effectiveDraft.mode === "demo" ? (
                <div className="account-panel-inset rounded-lg px-3.5 py-3 text-xs text-[#d9f3ec]">
                  <p className="font-display text-sm tracking-wide text-[#8ef06a] uppercase">Free demo table</p>
                  <p className="mt-1 text-[#a9e9df]/85">
                    Demo games are always free to play and require no wallet connection or entry deposit.
                  </p>
                </div>
              ) : (
                <>
                  <div>
                    <p className="account-label text-[10px]">Room clearing mode</p>
                    <div className="lobby-chip-group mt-2" role="group" aria-label="Room clearing mode">
                      <button
                        type="button"
                        disabled={submitting}
                        aria-pressed={!effectiveDraft.useUsdEntry}
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            useUsdEntry: false,
                          }))
                        }
                        className={`lobby-chip ${!effectiveDraft.useUsdEntry ? "is-active" : ""}`}
                      >
                        Practice Mode (GC Only)
                      </button>
                      <button
                        type="button"
                        disabled={submitting || !effectiveDraft.wagerEnabled}
                        aria-pressed={
                          effectiveDraft.useUsdEntry &&
                          (effectiveDraft.clearingMode ?? "public_clearing") === "public_clearing"
                        }
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            useUsdEntry: true,
                            clearingMode: "public_clearing",
                            tier: "street",
                          }))
                        }
                        className={`lobby-chip ${
                          effectiveDraft.useUsdEntry &&
                          (effectiveDraft.clearingMode ?? "public_clearing") === "public_clearing"
                            ? "is-active"
                            : ""
                        }`}
                      >
                        Public Clearing (5% Fee)
                      </button>
                      <button
                        type="button"
                        disabled={submitting || !effectiveDraft.wagerEnabled}
                        aria-pressed={effectiveDraft.useUsdEntry && effectiveDraft.clearingMode === "friend_clearing"}
                        onClick={() =>
                          setDraft((prev) => ({
                            ...prev,
                            useUsdEntry: true,
                            clearingMode: "friend_clearing",
                            tier: "street",
                          }))
                        }
                        className={`lobby-chip ${
                          effectiveDraft.useUsdEntry && effectiveDraft.clearingMode === "friend_clearing"
                            ? "is-active"
                            : ""
                        }`}
                      >
                        Friend Clearing (9% Fee)
                      </button>
                    </div>
                  </div>

                  <div className="sunken-recess flex flex-wrap items-center justify-between gap-2 rounded-lg px-3.5 py-2.5">
                    <span className="font-display text-xs tracking-wider text-[#d9f3ec] uppercase">
                      Daily Friend-Clearing Slots
                    </span>
                    <span
                      className={`font-mono text-xs font-semibold tabular-nums ${
                        remainingFriendSlots > 0 ? "text-[#8ef06a]" : "text-[#ffb4a8]"
                      }`}
                    >
                      {`Friend Clearing: ${remainingFriendSlots}/${friendCapTotal} left today`}
                    </span>
                  </div>

                  {validation.errors.clearingMode ? (
                    <p className="account-panel-inset rounded-lg px-3 py-2 text-xs text-[#ffb4a8]" role="alert">
                      {validation.errors.clearingMode}
                    </p>
                  ) : null}

                  <div className="account-panel-inset flex flex-wrap items-center justify-between gap-3 rounded-lg px-3.5 py-3">
                    <div>
                      <p className="font-display text-sm tracking-wide text-[#fbf9ee] uppercase">
                        {effectiveDraft.useUsdEntry
                          ? effectiveDraft.clearingMode === "friend_clearing"
                            ? "Friend Clearing · 9% fee · Zero-sum SPL"
                            : "Public Clearing · 5% fee · Zero-sum SPL"
                          : `${TIERS[effectiveDraft.tier].label} open entry · Practice Mode`}
                      </p>
                      <p className="mt-0.5 text-xs text-[#a9e9df]/85">
                        {effectiveDraft.useUsdEntry
                          ? "Human-only zero-sum SPL escrow. Bots are strictly disabled."
                          : effectiveDraft.wagerEnabled
                            ? TIERS[effectiveDraft.tier].blurb
                            : "Practice Mode uses GC only. SPL clearing requires escrow configuration."}
                      </p>
                    </div>
                  </div>

                  {effectiveDraft.wagerEnabled && effectiveDraft.useUsdEntry ? (
                    <div>
                      <label htmlFor="create-usd-entry" className="account-label block text-[10px]">
                        Entry amount per player (USD)
                      </label>
                      <input
                        id="create-usd-entry"
                        type="text"
                        inputMode="decimal"
                        value={effectiveDraft.usdEntry}
                        disabled={submitting}
                        aria-invalid={Boolean(touched && validation.errors.usdEntry)}
                        aria-describedby={
                          touched && validation.errors.usdEntry ? "create-usd-entry-err" : "create-usd-entry-help"
                        }
                        onChange={(e) => setDraft((prev) => ({ ...prev, usdEntry: e.target.value }))}
                        placeholder="5.00"
                        className="sunken-recess mt-1.5 min-h-11 w-full rounded-lg px-3 font-mono text-sm text-white"
                      />
                      {touched && validation.errors.usdEntry ? (
                        <p id="create-usd-entry-err" className="mt-1.5 text-xs text-[#ffb4a8]" role="alert">
                          {validation.errors.usdEntry}
                        </p>
                      ) : (
                        <p id="create-usd-entry-help" className="mt-1.5 text-xs text-[#a9e9df]/80">
                          Quoted live against mainnet USDC, USDT, or approved WL tokens when each player seats.
                        </p>
                      )}
                    </div>
                  ) : (
                    /* Progressive disclosure for optional existing door tiers */
                    <details className="wallet-details account-panel-inset rounded-lg px-3.5 py-3">
                      <summary className="wallet-details-summary text-[12px]">
                        <span>Door tier options (default: Street · Free)</span>
                      </summary>
                      <div className="mt-3 grid grid-cols-2 gap-2">
                        {TIER_ORDER.map((id) => (
                          <button
                            key={id}
                            type="button"
                            disabled={submitting}
                            onClick={() => setDraft((prev) => ({ ...prev, tier: id }))}
                            className={`min-h-11 rounded-lg px-3 py-2 text-left text-xs ${
                              effectiveDraft.tier === id ? "rule-pill-active" : "rule-pill-inactive"
                            }`}
                          >
                            <span className="block font-display tracking-wider uppercase">{TIERS[id].label}</span>
                            <span className="mt-0.5 block text-[11px] opacity-85">
                              {TIERS[id].entryGc ? `${TIERS[id].entryGc} GC door` : "Free"}
                            </span>
                          </button>
                        ))}
                      </div>
                    </details>
                  )}
                </>
              )}
            </div>
          </section>
        </div>

        {/* Right column: 5. Final room review & confirmation */}
        <aside className="lg:sticky lg:top-6" aria-labelledby="section-final-review">
          <section className="classic-panel p-5 sm:p-6">
            <header className="border-b border-[#8ed8d1]/30 pb-3">
              <p className="create-step-kicker">Step 5</p>
              <h2 id="section-final-review" className="account-title mt-0.5 text-2xl">
                Final room review
              </h2>
            </header>

            <dl className="mt-4 space-y-3 text-sm">
              <div className="flex items-center justify-between gap-3 border-b border-[#8ed8d1]/15 pb-2.5">
                <dt className="text-xs text-[#a9e9df]/80">Mode</dt>
                <dd className="font-display tracking-wide text-[#fbf9ee] uppercase">{summary.modeLabel}</dd>
              </div>
              <div className="flex items-center justify-between gap-3 border-b border-[#8ed8d1]/15 pb-2.5">
                <dt className="text-xs text-[#a9e9df]/80">Clearing</dt>
                <dd className="font-mono text-xs font-semibold text-[#8ef06a]">{summary.clearingLabel}</dd>
              </div>
              <div className="flex items-center justify-between gap-3 border-b border-[#8ed8d1]/15 pb-2.5">
                <dt className="text-xs text-[#a9e9df]/80">Host &amp; piece</dt>
                <dd className="flex items-center gap-2 font-medium text-[#fbf9ee]">
                  <TokenGlyph token={effectiveDraft.token} className="h-4 w-4" />
                  <span>{summary.hostLabel}</span>
                </dd>
              </div>
              <div className="flex items-center justify-between gap-3 border-b border-[#8ed8d1]/15 pb-2.5">
                <dt className="text-xs text-[#a9e9df]/80">Seats</dt>
                <dd className="font-mono text-xs text-[#fbf9ee] tabular-nums">{summary.seatsLabel}</dd>
              </div>
              <div className="flex items-center justify-between gap-3 border-b border-[#8ed8d1]/15 pb-2.5">
                <dt className="text-xs text-[#a9e9df]/80">Ruleset</dt>
                <dd className="text-xs font-semibold text-[#fbf9ee]">{summary.rulesetLabel}</dd>
              </div>
              <div className="flex items-center justify-between gap-3 border-b border-[#8ed8d1]/15 pb-2.5">
                <dt className="text-xs text-[#a9e9df]/80">Entry</dt>
                <dd className="font-mono text-xs font-semibold text-[#8ef06a]">{summary.entryLabel}</dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-xs text-[#a9e9df]/80">Visibility</dt>
                <dd className="text-xs text-[#d9f3ec]">{summary.visibilityLabel}</dd>
              </div>
            </dl>

            {touched && !validation.valid ? (
              <p className="account-panel-inset mt-4 rounded-lg px-3 py-2 text-xs text-[#ffb4a8]" role="alert">
                Fix the highlighted fields before creating this room.
              </p>
            ) : null}

            {submitError ? (
              <p className="account-panel-inset mt-4 rounded-lg px-3 py-2.5 text-sm text-[#ffb4a8]" role="alert">
                {submitError}
              </p>
            ) : null}

            {submitSuccess ? (
              <div
                className="account-panel-inset mt-4 flex items-center gap-2 rounded-lg px-3 py-2.5 text-sm text-[#8ef06a]"
                role="status"
              >
                <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{submitSuccess}</span>
              </div>
            ) : null}

            <button
              type="submit"
              className="classic-btn classic-btn--green mt-5 min-h-12 w-full"
              disabled={submitting || Boolean(submitSuccess) || (touched && !validation.valid)}
            >
              {submitting ? "Creating room…" : submitSuccess ? "Opening room…" : "Confirm & create room"}
            </button>

            <p className="mt-3 text-center text-[11px] leading-relaxed text-[#a9e9df]/75">
              Room opens in a waiting room first so players can seat and confirm rules before dealing.
            </p>
          </section>
        </aside>
      </form>
    </main>
  );
}
