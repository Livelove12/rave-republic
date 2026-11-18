import { TokenGlyph, TOKEN_LABEL } from "@/components/game/token-glyph.tsx";
import { ClassicButton, ClassicLogo, ClassicSkyline } from "@/components/game/classic/classic-chrome.tsx";
import { TOKENS, type BotSkill, type TokenId } from "@/lib/game/types.ts";
import { loadProfile, saveProfile } from "@/lib/profile.ts";
import { createPracticeRoom } from "@/lib/multiplayer/practice-rooms.ts";
import { useNavigate } from "@tanstack/react-router";
import { useState, type CSSProperties } from "react";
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

const NAMES = ["Player", "Race Car", "Dog", "Top Hat", "Cat"];

function freshSeat(index: number, taken: TokenId[]): DemoSeat {
  const token = TOKENS.find((t) => !taken.includes(t)) ?? TOKENS[index % TOKENS.length]!;
  return {
    name: NAMES[index] ?? `Player ${index + 1}`,
    token,
    human: index === 0,
    skill: index === 3 ? "rookie" : "dealer",
  };
}

function Radio({ on }: { on: boolean }) {
  return <span className={`classic-radio ${on ? "is-on" : ""}`} aria-hidden="true" />;
}

export function DemoSetup({ onBack, onPlay, onlineFirst = false }: { onBack: () => void; onPlay: (config: DemoConfig) => void; onlineFirst?: boolean }) {
  const nav = useNavigate();
  const [seats, setSeats] = useState<DemoSeat[]>(() => {
    const first = freshSeat(0, []);
    const second = freshSeat(1, [first.token]);
    const third = freshSeat(2, [first.token, second.token]);
    return [first, second, third];
  });
  const [selected, setSelected] = useState(0);
  const [rules, setRules] = useState<HouseRuleSettings>(DEMO_RULES);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(onlineFirst);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [limit, setLimit] = useState(4);
  const [inviteToken, setInviteToken] = useState<TokenId>(seats[0]!.token);
  const seat = seats[selected] ?? seats[0]!;

  function patch(next: Partial<DemoSeat>) {
    if (next.human === false && selected === 0) return;
    setSeats((rows) => rows.map((row, i) => (i === selected ? { ...row, ...next } : row)));
  }

  function addSeat() {
    if (seats.length >= 5) return;
    setSeats((rows) => [...rows, freshSeat(rows.length, rows.map((r) => r.token))]);
    setSelected(seats.length);
  }

  function dropSeat() {
    if (selected === 0 || seats.length <= 2) return;
    setSeats((rows) => rows.filter((_, i) => i !== selected));
    setSelected(0);
  }

  function play() {
    onPlay({ seats, jackpot: rules.freeParking === "tax", doubleGo: rules.doubleGo, rules });
  }

  return (
    <div className="classic-setup">
      <ClassicSkyline />
      <div className="classic-setup-inner">
        <header className="classic-setup-head">
          <ClassicLogo variant="hero" />
          <p className="classic-setup-kicker">The Late-Night Property Trading Game</p>
        </header>

        <main className="classic-setup-main">
          <div className="classic-setup-grid" data-seats={seats.length} style={{ "--seat-count": seats.length } as CSSProperties}>
            {seats.map((row, i) => {
              const active = selected === i;
              return (
                <div
                  key={`${row.token}-${i}`}
                  className={`classic-seat ${active ? "is-selected" : ""}`}
                  onClick={() => setSelected(i)}
                  role="group"
                  aria-label={`Seat ${i + 1}`}
                >
                  <div className="classic-seat-arch" aria-hidden="true">
                    <TokenGlyph token={row.token} className="classic-seat-arch-glyph" />
                  </div>

                  <article className="classic-seat-card">
                    <div className="classic-seat-name">
                      <input
                        value={row.name}
                        maxLength={18}
                        aria-label={`Player ${i + 1} name`}
                        onChange={(e) => {
                          setSelected(i);
                          setSeats((rows) => rows.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)));
                        }}
                        onClick={(e) => e.stopPropagation()}
                        onFocus={() => setSelected(i)}
                      />
                    </div>

                    <div className="classic-seat-body">
                      {row.human ? (
                        <>
                          <div className="classic-mode-row">
                            <Radio on />
                            <span className="classic-mode-label">
                              Human
                              <br />
                              Player
                            </span>
                          </div>
                          <p className="classic-setup-copy">
                            Click on the game piece icon to choose your own game piece.
                          </p>
                          {i > 0 ? (
                            <button
                              type="button"
                              className="classic-mode-switch"
                              onClick={(e) => {
                                e.stopPropagation();
                                patch({ human: false });
                              }}
                            >
                              Switch to computer
                            </button>
                          ) : null}
                        </>
                      ) : (
                        <>
                          <p className="classic-mode-title">
                            Computer
                            <br />
                            Player
                          </p>
                          <p className="classic-mode-sub">Choose Difficulty</p>
                          <div className="classic-difficulty">
                            {SKILLS.map((skill) => (
                              <button
                                key={skill.id}
                                type="button"
                                className="classic-difficulty-row"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  patch({ skill: skill.id });
                                }}
                              >
                                <Radio on={row.skill === skill.id} />
                                <span>{skill.label}</span>
                              </button>
                            ))}
                          </div>
                          <button
                            type="button"
                            className="classic-mode-switch"
                            onClick={(e) => {
                              e.stopPropagation();
                              patch({ human: true });
                            }}
                          >
                            Switch to human
                          </button>
                        </>
                      )}

                      <button
                        type="button"
                        className="classic-token-choice"
                        aria-label={`Change game piece. Current ${TOKEN_LABEL[row.token]}`}
                        title="Click to change game piece"
                        onClick={(e) => {
                          e.stopPropagation();
                          setSelected(i);
                          const taken = new Set(seats.filter((_, j) => j !== i).map((s) => s.token));
                          const free = TOKENS.filter((t) => !taken.has(t));
                          const list = free.length ? free : [...TOKENS];
                          const at = Math.max(0, list.indexOf(row.token));
                          const token = list[(at + 1) % list.length]!;
                          setSeats((rows) => rows.map((x, j) => (j === i ? { ...x, token } : x)));
                        }}
                      >
                        <TokenGlyph token={row.token} className="classic-token-choice-glyph" />
                        <span className="classic-token-choice-label">{TOKEN_LABEL[row.token]}</span>
                      </button>
                    </div>
                  </article>

                  {active && i > 0 && seats.length > 2 ? (
                    <button
                      type="button"
                      className="classic-btn classic-seat-remove"
                      onClick={(e) => {
                        e.stopPropagation();
                        dropSeat();
                      }}
                    >
                      Remove
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        </main>

        <footer className="classic-setup-footer">
          <ClassicButton onClick={onBack}>Back</ClassicButton>
          <ClassicButton onClick={() => setRulesOpen(true)}>Rules</ClassicButton>
          <span className="classic-setup-footspace" />
          <ClassicButton onClick={() => setInviteOpen(true)}>Friends</ClassicButton>
          <ClassicButton onClick={addSeat} disabled={seats.length >= 5}>
            Add Player
          </ClassicButton>
          <ClassicButton variant="green" onClick={play}>
            Play
          </ClassicButton>
        </footer>
      </div>

      {inviteOpen && (
        <div className="classic-invite-overlay" role="dialog" aria-modal="true" aria-label="Create game">
          <div className="classic-invite-panel">
            <h2 className="classic-invite-title">Create Game</h2>
            <p className="classic-invite-copy">
              Choose the player count and your character. Your room appears in the public lobby, so anyone can join. You also get an invite link to share with friends.
            </p>
            <div className="classic-invite-pick">
              <span className="classic-invite-pick-label">How many players</span>
              <div className="classic-invite-count" role="group" aria-label="How many players">
                {[2, 3, 4, 5].map((n) => (
                  <button
                    key={n}
                    type="button"
                    className={`classic-invite-count-btn ${limit === n ? "is-on" : ""}`}
                    aria-pressed={limit === n}
                    onClick={() => setLimit(n)}
                  >
                    {n}
                  </button>
                ))}
              </div>
            </div>
            <div className="classic-invite-pick">
              <span className="classic-invite-pick-label">Your character</span>
              <div className="classic-invite-chars" role="group" aria-label="Your character">
                {TOKENS.map((t) => (
                  <button
                    key={t}
                    type="button"
                    className={`classic-invite-char ${inviteToken === t ? "is-on" : ""}`}
                    aria-pressed={inviteToken === t}
                    aria-label={TOKEN_LABEL[t]}
                    onClick={() => {
                      setInviteToken(t);
                      setSeats((rows) => {
                        const free = TOKENS.find((w) => w !== t && !rows.some((r) => r.token === w)) ?? t;
                        return rows.map((x, i) => (i === 0 ? { ...x, token: t } : x.token === t ? { ...x, token: free } : x));
                      });
                    }}
                  >
                    <TokenGlyph token={t} className="classic-invite-char-glyph" />
                    <span>{TOKEN_LABEL[t]}</span>
                  </button>
                ))}
              </div>
            </div>
            <div className="classic-invite-actions">
              <ClassicButton onClick={() => { if (!creating) { setInviteOpen(false); if (onlineFirst) onBack(); } }}>Cancel</ClassicButton>
              <ClassicButton
                variant="green"
                disabled={creating}
                onClick={async () => {
                  if (creating) return;
                  setCreating(true);
                  setCreateError(null);
                  const host = seats.find((s) => s.human) ?? seats[0]!;
                  saveProfile({ version: 3, username: host.name || "Guest", token: inviteToken, wallet: loadProfile().wallet });
                  try {
                    const code = await createPracticeRoom(host.name || "Guest", limit);
                    await nav({ to: `/demo/${code}`, search: { host: true, limit } });
                    setInviteOpen(false);
                  } catch (err) { setCreateError(err instanceof Error ? err.message : "Could not create room"); }
                  finally { setCreating(false); }
                }}
              >
                {creating ? "Creating…" : "Create public room"}
              </ClassicButton>
            </div>
            {createError ? <p className="classic-waits-note" role="alert">{createError}</p> : null}
          </div>
        </div>
      )}

      {rulesOpen && (
        <HouseRulesSlide
          value={rules}
          players={seats.map((s) => ({ name: s.name || "Player", human: s.human }))}
          onCancel={() => setRulesOpen(false)}
          onAccept={(next) => {
            setRules(next);
            setRulesOpen(false);
          }}
        />
      )}
    </div>
  );
}
