# Rave Republic — brand & key-art system

The visual identity is the classic Monopoly-style tabletop: a sage ray field, a
nightlife skyline, deep-teal enamel panels and a red enamel nameplate. Marketing
art must reuse these exact tokens — no second palette, no photographic renders,
no generic dashboard styling.

Source of truth: `src/styles.css` (`.classic-screen`, `.classic-btn`,
`.account-panel`) and the approved Desktop reference
`Copilot_20260410_134656.png`.

## Palette

| Token | Hex | Use |
| --- | --- | --- |
| Sage light | `#e9f4e2` | Ray-field top |
| Sage | `#d5e8cb` | Ray-field middle |
| Sage deep | `#c1dab5` | Ray-field bottom |
| Mint | `#8fbf88` / `#7cb476` | Skyline layers (30–50% opacity) |
| Teal light | `#2f7a72` | Panel top |
| Teal | `#104b47` | Panel body |
| Teal deep | `#0a3633` | Panel base |
| Cyan bevel | `#8ed8d1` | Outer rim, dividers, small caps |
| Red enamel | `#e03a2c → #b42318 → #8d150e` | Nameplate, primary CTA |
| Cream | `#f5f5e8` / `#fbf9ee` | Type on teal, board tiles |
| Gold | `#c8a400` | Rules, hat band, tie, accents |
| Ink | `#0b0f0e` / `#0c1e18` | Silhouette, keylines |
| Cash green | `#1f7a3a` | Money values, positive states |
| Danger | `#b42318` | Negative states, forfeits |

## Type

- Display: **Oswald 700**, uppercase, tight leading, 2–4% tracking. Used for the
  nameplate, headlines and panel titles.
- Body/UI: **Roboto Condensed 700**, uppercase for labels, 8–10% tracking for
  small caps.
- Never introduce a third family. No script fonts, no gradients on type.

## Nameplate

- Red enamel bar, 6px ink keyline, 9px radius, inner 2px cream keyline at 50%.
- Top 35% carries a white gloss at 17% opacity.
- Type is white with a 3px dark-red stroke and a 3px offset shadow.
- A 300px gold rule sits 14px below the bar, with a 1px white highlight.

## Panels

```
fill:    linear-gradient(#2f7a72 0%, #104b47 56%, #0a3633 100%)
border:  2–3px #082e2c
outer:   3px #8ed8d1 rim, offset 6px, radius +4px
inner:   1px rgba(255,255,255,.16) inset line
shadow:  0 10px 24px rgba(0,0,0,.28)
```

## Buttons

- Primary: red enamel gradient, ink 2px border, cream type.
- Secondary: chrome gradient (`#f7fbff → #8fa4c5 → #eef5ff`), ink type,
  white inset rim.
- Radius 9–10px, min height 40px, uppercase, 0.05em tracking.

## Art direction

- **Ray field:** radial white glow plus a repeating conic ray at ~9° pitch,
  rotating from the upper third. Rays are light, never saturated.
- **Skyline:** two flat mint layers behind the subject; simple rectangles,
  occasional marquee bars and speaker stacks. No detail lines, no photos.
- **Mascot:** flat black tycoon silhouette — top hat with gold band, bow tie,
  tailcoat, cane, one hand on hip. Gold tie and cream shirt V are the only
  interior shapes.
- **Pieces:** polished chrome tokens (hat, car, boot, dog) with a 1.5px ink
  outline and a white specular streak.
- **Board edge:** cream deed tiles with 3px ink borders, 20px colour bands and
  cash prices. This is the anchor that says "property game".

## Composition (1080 × 1350)

1. 0–215: nameplate + gold rule.
2. 215–945: rays, skyline, mascot standing on a soft ground shadow.
3. 950–1150: teal panel — one-line promise, gold rule, small-caps descriptor.
4. 1218–1350: board edge with deed tiles and three chrome pieces.

Keep 60px safe margins. Never place body copy over the rays.

## Do / don't

- Do reuse the exact hex values and bevel recipe above.
- Do keep one focal silhouette and one headline.
- Don't add photorealism, 3D bevel plugins, lens flares or neon glows.
- Don't use emoji, icon fonts or extra logos.
- Don't set long paragraphs in the poster; captions belong in the post copy.

## Assets

- `artifacts/brand/key-art-01.html` — vector source (editable, exact tokens).
- `artifacts/brand/rave-republic-key-art-01.png` — 2160 × 2700 render.
- `artifacts/brand/fonts/` — Oswald 700, Roboto Condensed 700 (latin subsets).
