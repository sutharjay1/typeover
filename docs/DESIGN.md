# Design

How Typeover's own UI looks and why, written down so a change can be checked
against something rather than argued about.

Tokens are declared as plain CSS custom properties — no Tailwind, no CSS-in-JS,
no shared UI package. The product rules this document elaborates come from
[`SPEC.md`](../SPEC.md) §6.1 and the boundary decisions in
[`docs/superpowers/specs/2026-09-03-typeover-design.md`](./superpowers/specs/2026-09-03-typeover-design.md);
where the two disagree, the spec wins and this file is wrong.

This document describes two surfaces, both still unbuilt beyond scaffolding as
of M0: the popup (`apps/extension/entrypoints/popup/`) and the injected revert
pill that will live inside a closed Shadow DOM in the content script. The
popup's current `style.css` is a placeholder — a bare `system-ui` stack with no
tokens — pending the popup UI work in M5. What follows is the design those
surfaces are built against, not a description of code that exists today.

---

## The one-line version

Near-monochrome neutral. **Orange is the single accent**, and it is spent only
on the primary action — the Copy/Apply button — and on the result: the value
the tool just produced (a font family name, a captured size). Content sits
directly on the background. The lightest separation that works, never a card
by default.

---

## Colour

Every colour is a token — a CSS custom property, declared once per surface
(the popup's stylesheet; the shadow root's own block, see Constraints below).
No hex in a component.

| Token | Light | Dark | Used for |
| --- | --- | --- | --- |
| `--background` / `--foreground` | near-white / near-black | near-black / near-white | the popup body, the revert pill |
| `--primary` | orange | orange (slightly lighter, for dark-surface contrast) | the one filled button, the result value |
| `--primary-foreground` | near-white | near-white | text on `--primary` |
| `--muted` | very light neutral | very dark neutral | recessed surfaces — the captured-font row, the fallback-chain note |
| `--muted-foreground` | mid neutral | mid neutral (lighter) | secondary text — hostnames, weight/size labels, fallback captions |
| `--border` / `--input` / `--ring` | neutral, low opacity | neutral, low opacity | dividers, the input-like capture-status row, the focus ring |

Two things worth knowing before reaching for a colour:

**Contrast on `--primary` is measured, not assumed.** If either
`--primary` or `--primary-foreground` changes, check the pair against WCAG AA
before shipping it — an accent tuned for the light theme can quietly fail
against itself in the dark one, and a filled button that fails contrast is the
one surface in this UI where that is most visible.

**There is no "landing page" exception.** exact-kb (the sibling project this
document's shape is borrowed from) carries one hex exception for a literal OS
artifact. Typeover has no marketing surface with that kind of constraint —
`apps/web` is a static informational site, not part of this design system —
so there is no equivalent carve-out here. If one is ever needed, record it in
this section the way exact-kb records its own.

### Dark mode

Light is the default. Dark comes only from a stored preference
(`chrome.storage.local`), never from `prefers-color-scheme` — the popup has no
OS-level "system" to defer to that would be meaningful across the sites the
revert pill gets injected into (see Open Questions).

Dark is not an inversion. Where the popup has a recessed `--muted` well (the
captured-font list), it stays visually behind the page in both themes; there
is no card in this UI to invert the depth ordering of.

---

## Typography

Inter for interface text, a mono face (system mono, e.g. the `ui-monospace`
stack, or a self-hosted mono if a bundled one is added later) for values,
hostnames and code — captured font names, `letter-spacing` figures, origin
hostnames in the fallback-chain note. Both self-hosted if bundled at all:
**there is never a font-CDN request.** This is not a style preference, it is
P0-8 (SPEC §7) — a full session must show zero requests to any
developer-controlled or third-party domain, and a `@font-face` pointed at
`fonts.googleapis.com` from our own UI would be exactly that kind of request,
made by the extension itself rather than by a page the user is inspecting.

One scale, and deviating from it needs a reason:

- **14px** — the default for interface text. Labels, metadata, buttons, the
  captured-font list rows.
- **16px** — prose meant to be read: the popup's explanatory copy, the P0-7
  restricted-page message.
- **18px** — subheads: section labels inside the popup (e.g. "Captured",
  "Apply to").
- **30px** — result values. The only place a second size earns its keep — a
  captured size or the applied family name, when the popup wants to make the
  result unmistakable.

`tabular-nums` on every number that changes — captured sizes, weights, line
heights, the fallback-chain step count. Without it, the layout twitches as
digits swap in and out.

---

## Layout

Surfaces, in order of preference: nothing, then a hairline divider, then a
recessed `--muted` well, then a card. A card is the last resort, not the
first instinct — the popup is a single 320px-wide panel, and a card inside it
just wastes the width on a border it doesn't need.

**One filled button per surface.** The popup has exactly one — Copy or Apply,
depending on state. Everything else (Revert, Export, a fallback-chain "why?"
link) is the outline style. The revert pill, since it is its own surface
inside its own shadow root, gets its own single filled affordance if it needs
one at all — it should not compete with the popup's.

---

## Motion

- **Animate `transform`, `translate` and `opacity` only.** Never `width`,
  `height`, or other layout properties — the revert pill sits on top of an
  arbitrary, unknown page layout, and animating a layout property on it risks
  visibly shifting page content around it.
- **One duration and one curve per group.** The pill's enter/exit and the
  popup's state transitions (captured → applying → applied) each pick one
  duration and one easing curve, defined once, so they don't drift apart
  independently.
- **Reduced motion bails out entirely.** No parking on a start value, no
  instant jump substituting for the tween — the pill simply appears/disappears
  and the popup's state simply changes, with the underlying state change
  (which is always represented in markup/text, never only in the animation)
  intact either way.

---

## Constraints that shape the design

These are not preferences. A design that violates one of them either fails a
build check or breaks the product's own security posture.

**The revert pill lives in a closed Shadow DOM, and carries its own token
block.** Per SPEC §6.1, injected UI is vanilla TS inside a **closed** shadow
root — non-negotiable, because it is what stops the captured font's
`@font-face`/`font-family` overrides (applied to the page) from also
restyling our own UI, and what stops the host page's own CSS from leaking in
and repainting the pill to match a phishing page's chrome. A closed root
cannot inherit CSS custom properties from `:root` the way an open one could,
so the pill's stylesheet declares `--background`, `--foreground`, `--primary`
etc. itself, scoped to the shadow root, rather than relying on the page's
tokens or even the popup's.

**Vanilla popup, target under 15KB.** No React (45KB for a 320px popup is not
proportionate to what it renders), no Preact-by-default, no shared UI
package — SPEC §6.1 starts vanilla TS and adds a library only when a real
list of components justifies the weight. This document's scale and token set
are deliberately small enough to hand-write in plain CSS without a framework.

**No Tailwind, anywhere in the extension.** Utility classes compiled into a
content script would leak page-visible class names onto the injected pill and
add build weight vanilla CSS doesn't need; the popup is small enough that a
utility framework buys nothing plain CSS custom properties don't already
give it. Plain CSS custom properties, declared per surface, are the whole
system.

**Zero runtime dependencies.** Both surfaces ship as the extension's own code
plus nothing — no icon package, no CSS framework runtime, no font-loading
library. An icon, if the popup ever needs one, is inline SVG.

---

## Open questions

Recorded rather than answered, because each is a real unresolved design
question, not a placeholder for something already decided elsewhere.

- **The pill's token block has no page to inherit from.** It sits in a closed
  shadow root on top of an arbitrary, unknown target page. What decides its
  own light/dark and colour values — a fixed light-only design regardless of
  the page underneath, a preference read at inject time, or something that
  samples the page's own background to avoid a pale pill on a pale page — is
  unresolved. Whatever the answer, the pill still declares its own token
  block per the constraint above; the open part is which values it puts in
  it.
- **"Dark from stored preference" doesn't obviously apply to the pill.** The
  popup's stored preference makes sense — it's our own surface, viewed by the
  same user who set the preference. The pill is injected onto someone else's
  page, possibly one that is itself dark. Whether the pill should follow the
  same stored preference regardless of the host page, or do something else
  entirely on a page whose background it cannot safely assume, is open — see
  also the "revert pill collides with the page's own floating UI" open
  question already recorded in the Technical Design §13.

---

## Known inconsistencies

None yet — this document describes intended UI ahead of most of it being
built (the popup is a placeholder heading, `apps/extension/entrypoints/popup/style.css`
declares no tokens). Record any drift here once the popup and revert pill
land in M5, the way exact-kb records its own rather than quietly fixing it.
