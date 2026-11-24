# Rave Republic project instructions

Read and follow `.cursor/rules/verify-each-task.mdc` for every task in this
repository. The user requires change inspection and relevant tests after each
prompt, before proceeding to the next task or reporting completion.

Also follow `.cursor/rules/skills-library-reference.mdc`: consult https://skills.sh/
and https://solana.ai/, plus https://github.com/solana-foundation/awesome-solana-ai,
for every task and action decision, selecting useful tools,
current guidance and lower-cost approaches while preserving project requirements.

## UI design

Every new or changed interface must match the approved Desktop tabletop design
references — the `Copilot_20260410_*` images and
`monopoly_game_dashboard_variant_1.png` on the user's Desktop. Use those images
as the only visual reference; do not copy older repository screenshots and do
not invent a separate signup/dashboard style.

- Deep green felt field with a soft sunburst; glossy dark-green glass panels
  edged in gold and silver double borders; recessed green input wells.
- Gold serif display titles with a subtle dark outline; cream/white body copy;
  gold uppercase labels; money in bright gold.
- Beveled, glossy controls: red for the main action, chrome/silver and emerald
  green for secondary actions, gold for money/optional accents.
- Reuse and extend the established classes in `src/styles.css`:
  `account-felt`, `account-panel`, `account-panel-inset`, `account-title`,
  `account-label`, `account-field`, `account-rule`, plus `btn-gold`,
  `btn-emerald`, `btn-bottom-bar`, `btn-red-pill`, `aqua-btn`, `slate-btn`,
  `sunken-recess`, `font-display`, `font-serif` and `text-gold`.
- Keep boards, tokens, deed bands, cash motion and the existing game surfaces
  unchanged unless the task explicitly asks to redesign them.
- Account and authentication screens belong to the same physical game world.
  They must not look like a separate SaaS product. Avoid exposed wallet
  addresses and blockchain jargon in ordinary player flows.

Do not commit screenshots or copied desktop design files. Record the design
rules here and in the component classes instead.

## UX quality floor

Follow `.cursor/rules/rave-ui-design.mdc` for the interaction checklist adapted
from the skills.sh `web-design-guidelines` and `frontend-design` skills: visible
labels and focus rings, meaningful `autocomplete`, inline errors with next steps,
confirmation before destructive account actions, explicit empty states,
`tabular-nums` for money, `prefers-reduced-motion`, and one clear primary action
per panel. Keep the tabletop look; do not adopt generic SaaS styling to satisfy
those checks.
