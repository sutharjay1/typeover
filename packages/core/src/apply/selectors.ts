// SPDX-License-Identifier: GPL-3.0-or-later
// Selector strategy (M4-2) — SPEC §6.5: "a low-specificity base rule plus
// role-scoped rules, all with `!important`. Ugly, necessary — you're fighting
// the page's own author styles." And: "Preserve everything that isn't type:
// no touching color, layout, spacing."
//
// M4-1 (stylesheet.ts) decides what a declaration may SAY. This file decides
// WHICH ELEMENTS hear it. Every string it emits goes through
// `buildStyleRule`/`buildStylesheet`, so nothing here re-implements
// serialisation or escaping; what is new here is the selectors, the choice of
// which properties each selector carries, and the cascade argument behind
// both.
//
// Pure. No DOM, no globals, no `chrome.*` — the same core boundary the rest of
// the package keeps. In particular this module never LOOKS at the target page:
// its whole input is `TypeToken[]`. That is a deliberate constraint and the
// next section is mostly about why.
//
// ===========================================================================
// THE CENTRAL DECISION: what is a "heading" on a page we have never seen?
// ===========================================================================
//
// A `TypeToken` carries a `role` (display/heading/body/mono/ui) and a
// `sampleSelector`. BOTH were derived from the SOURCE page. `sampleSelector`
// names one element in a document we are not applying to; on the target it is
// meaningless at best and a cross-origin injection vector at worst (see
// `isSafeSelector`'s doc comment, which names exactly this temptation). So the
// role→element mapping has to be re-derived for the target, from scratch.
//
// THIS FILE USES A TAG HEURISTIC: `h1` is display, `h2`-`h6` are headings,
// flow-text tags are body, `code`/`pre`/`kbd`/`samp`/`tt` are mono, and
// `button`/`input`/`select`/`textarea`/`label` are ui.
//
// That is precisely the approach capture/roles.ts REJECTS, in a header that
// says so in its first sentence: "Cluster by family + weight + size rather
// than by tag, so a `<div>` styled as a heading gets caught… any tag-based
// rule fails on most modern pages." Both decisions are right, because capture
// and apply are asking different questions with different evidence available.
//
// --- Why tag is the wrong signal at CAPTURE time -------------------------
//
// Capture asks: "what does this element LOOK like?" That is directly
// measurable — `getComputedStyle` returns the ground truth for every element
// on the page. Tag is only a proxy for appearance, and a bad one, because CSS
// exists precisely to break the tag↔appearance link. Using the proxy when the
// measured thing is in hand is a pure loss.
//
//     <div class="hero-title">  font-size: 64px  →  roles.ts: display ✓
//     <h1 class="sr-only">      font-size: 16px  →  roles.ts: not display ✓
//
// --- Why tag is the best signal available at APPLY time ------------------
//
// Apply asks a different question: "what ROLE does this element play?" That is
// not measurable, from appearance or anything else, because the appearance
// belongs to the target page and we are about to overwrite it. Clustering the
// target by appearance answers "what does the target already look like",
// which is not the question — and even if it were, it does not produce
// SELECTORS. A cluster is a set of elements; CSS has no way to name "the
// elements whose computed font-size was 32px". Closing that gap needs one of:
//
//   - per-element structural selectors (`body > div:nth-child(3) > h2`), which
//     go stale on any DOM mutation between the scan and the injection, blow
//     past `MAX_SELECTOR_LENGTH` on real markup, and turn one stylesheet into
//     thousands of rules — a string M4-5 must persist in `storage.session`
//     (quota-bounded; see M3-4's broker) and byte-compare to revert; or
//   - writing marker classes/attributes onto the target DOM, which breaks
//     M4-6's "post-revert computed styles match the pre-capture snapshot
//     exactly" and fires the target page's own MutationObservers.
//
// Neither is acceptable, so appearance-based targeting is not merely
// expensive here, it is unavailable. What remains is the one role declaration
// HTML itself carries: the tag a human author chose. `<h2>` is not evidence
// about size; it is an assertion of document structure. At apply time that is
// the strongest signal in the room, and at capture time it was the weakest.
//
// --- What this gets wrong, stated plainly --------------------------------
//
//   1. A target that heads its sections with `<div class="title">` gets no
//      heading rule. Its titles fall through to the base rule and receive the
//      captured BODY family at their own size and weight. Worked example:
//      capture Vogue (display 64px Didot, body 17px Times) → apply to a
//      Webflow marketing page whose section titles are
//      `<div class="h2">…</div>`: those titles render in Didot-or-Times at
//      their existing 36px rather than at the captured heading treatment.
//      Wrong, but quiet: the page still reads, the hierarchy still holds, and
//      the typeface still changed.
//   2. `<h1 class="sr-only">` (a visually hidden heading, extremely common)
//      receives the display treatment. It is not rendered, so this is
//      invisible — unless the page hides it by clipping rather than
//      `display: none`, in which case a 64px font-size inside a 1px clip
//      region is still not painted. Benign in every layout I can construct.
//   3. A page with several `<h1>`s (HTML5 sectioning permits it; WordPress
//      themes do it) gets several hero-sized headings. The page looks
//      shouty. No breakage.
//   4. `<li>` is in the body set, so a `<nav>`'s list items get body metrics
//      and may inflate a compact menu. roles.ts hit the mirror image of this
//      problem and documented the same conclusion: ancestry (`is this inside
//      a <nav>`) is the signal that would fix it, and neither module has it.
//
// The reason a tag heuristic is TOLERABLE here and was not tolerable at
// capture is the direction the errors run:
//
//   - A capture miss is permanent and silent. Miss `<div class="hero">` and
//     the capture never contains that site's display face at all; the user
//     captured Vogue and got Times twice, and no later stage can recover it.
//   - An apply miss DEGRADES TO THE BASE RULE, not to nothing. The element
//     still receives the captured typeface, at the target's own size. That is
//     a plausible-looking page, which is why the base rule below carries
//     `font-family` and deliberately carries nothing else.
//
// ===========================================================================
// THE BASE RULE: `*`, and `font-family` only
// ===========================================================================
//
// --- Why `*` and not `:root` / `html` / `body` ---------------------------
//
// This is not a stylistic choice; the three behave completely differently,
// because INHERITANCE IS NOT A CASCADE COMPETITION. `!important` orders
// declarations that apply to the SAME element. An inherited value loses to any
// declaration on the element itself, however weak — importance never enters
// into it. So a root-level override is defeated by the first descendant that
// styles its own text, which on a real page is everything.
//
// Measured in Chromium 151.0.7922.34 through a real `scripting.insertCSS`
// call (2026-09-05; probe page with `body{font-family:BodyAuthor}`,
// `#own-family{font-family:OwnFamily}`, and untouched form controls):
//
//   injected rule                              #own-family    <input>
//   ---------------------------------------------------------------------
//   :root { font-family: X !important }        OwnFamily      Arial
//   html  { font-family: X !important }        OwnFamily      Arial
//   body  { font-family: X !important }        OwnFamily      Arial
//   *     { font-family: X !important }        X              X
//
// `<input>`/`<button>`/`<select>`/`<textarea>` are the sharpest case: the UA
// stylesheet declares `font-family` ON the control (Chromium: `Arial`, and
// `monospace` for `<textarea>`), so no amount of importance at the root ever
// reaches them. Only a rule that MATCHES the control can. Half a transfer —
// prose restyled, every form control still in Arial — is worse than either
// extreme, so the base rule is `*`.
//
// `*` also has the lowest specificity expressible in CSS, (0,0,0), which is
// exactly what "low-specificity base rule" asks for and is what leaves M4-3
// room (see the specificity budget below).
//
// --- Why the base rule carries `font-family` and NOTHING else ------------
//
// `*` matches every element, so a declaration on it is applied with no
// evidence whatsoever about what the element is. Only one of the five
// properties in `declarationsForTypeToken` survives that test:
//
//   - `font-size`. Catastrophic. `* { font-size: 17px !important }` flattens
//     the target's entire type hierarchy to one size — every heading,
//     caption, badge and legal line identical — and any element sized in `em`
//     re-anchors. This is the single most destructive declaration this module
//     could emit and it is why size is role-scoped.
//   - `font-weight`. Destroys emphasis. `<strong>`/`<b>`/`<th>` carry a UA
//     `font-weight` declaration on the element; a `*` rule at `!important`
//     outranks it, so every bold word on the page goes light. Note the
//     converse, which is why weight IS safe on the role rules: `body, p, li {
//     font-weight: 400 !important }` leaves `<strong>` bold, because the UA
//     declaration is on the `<strong>` itself and beats an inherited value.
//   - `line-height`. Re-flows every box on the page, including fixed-height
//     UI chrome. It is type, not layout, so SPEC permits it — but applying it
//     without evidence is how a button's label ends up outside the button.
//   - `letter-spacing`. Harmless on its own and pointless without size.
//
// `font-family` is the exception on every count: it is the essence of "this
// page now wears that page's typeface", it is inherited rather than
// box-affecting, and its worst failure mode (an icon element loses its icon
// face) is the exact failure M4-3 exists to repair.
//
// --- Why the base rule does NOT name `::before` / `::after` --------------
//
// `*` does not match pseudo-elements. A pseudo-element INHERITS from its
// originating element, so ordinary generated content ("→", bullets, quote
// marks) still picks the captured family up for free. What `*` cannot touch
// is a pseudo-element with its own `font-family` declaration — and in
// practice, the overwhelming reason an author declares `font-family` on a
// `::before` is that it is an icon font:
//
//     .fa-home::before { font-family: "Font Awesome 6 Free"; content: "\f015" }
//
// Measured, same run:
//
//   injected rule                                     .fa::before renders as
//   ---------------------------------------------------------------------
//   * { font-family: X !important }                   Font Awesome ✓
//   *, *::before, *::after { font-family: X !important }   X  → tofu ✗
//
// Adding the pseudo-elements would convert that entire population into tofu
// and then hand the whole repair job to M4-3's detector — whose own header
// documents a known false-negative class (custom ligature-driven icon fonts
// the PUA heuristic cannot see). Leaving them out means those icons keep
// working with zero dependence on detection succeeding. SPEC §6.3 calls icon
// preservation "the single highest-leverage detail in the whole spec"; this is
// the cheapest possible way to be right about most of it.
//
// --- CORRECTION (M4-3): THIS COVERS LESS OF FONT AWESOME THAN IT LOOKS ----
//
// The exemplar above is the v4-era shape, where the PSEUDO-ELEMENT declares the
// family. Since v5, Font Awesome declares the family on the ELEMENT
// (`.fa-solid { font-family: "Font Awesome 6 Free"; font-weight: 900 }`) and
// puts only `content` on the pseudo. A pseudo-element with no family of its own
// INHERITS from its originating element — which `*` has just rewritten — so the
// modern shape IS clobbered. Measured in Chromium against this module's real
// output, advance width of U+F015 in em (tests/e2e/icon-preservation.spec.ts):
//
//   markup shape                                    untouched   M4-2 alone
//   ---------------------------------------------------------------------
//   .fa-legacy::before { font-family; content }        0.611       0.611  ✓
//   .fa-solid { font-family } + ::before { content }   0.611       0.500  ✗
//
// So what is structurally safe is "a pseudo-element that declares its own
// family", not "Font Awesome" and not "pseudo-element icons". The second row is
// M4-3's to repair, and Material Icons and Material Symbols land there too.
// See packages/core/src/apply/icon-preservation.ts.
//
// The cost is a visible inconsistency: a drop cap or a decorative
// `::before` that names its own display face keeps the target's font while
// the surrounding prose changes. That is cosmetic. Tofu is not.
//
// ===========================================================================
// CASCADE FACTS — measured, not assumed
// ===========================================================================
//
// All measured in Chromium 151.0.7922.34 on 2026-09-05, through a real
// `scripting.insertCSS` call from an MV3 service worker onto an
// http:// page (not a `<style>` tag — the delivery SPEC §6.5 specifies).
//
//   #  injected                        page declaration              winner
//   ----------------------------------------------------------------------
//   1  #a { ff: I }                    #a { ff: A }                  PAGE
//   2  p#a { ff: I }                   #a { ff: A }                  INJECTED
//   3  * { ff: I !important }          #a { ff: A }                  INJECTED
//   4  * { ff: I !important }          style="ff: A"                 INJECTED
//   5  * { ff: I !important }          style="ff: A !important"      PAGE
//   6  #b { ff: I }                    #b { ff: A !important }       PAGE
//   7  * { ff: I !important }          #b { ff: A !important }       PAGE
//   8  p { ff: I !important }          #b { ff: A !important }       PAGE
//   9  p#b { ff: I !important }        #b { ff: A !important }       INJECTED
//
// Read rows 1, 2 and 9 together, because they say something that is NOT in
// Chrome's documentation and that changes what this module may claim.
// `insertCSS` defaults to `origin: 'AUTHOR'`, and that much is confirmed by
// row 6 (an author-origin normal declaration loses to an author-origin
// important one) and by row 7 with `origin: 'USER'`, which flips (see below).
// But author origin alone would predict INJECTED for row 1, since a later
// sheet wins a specificity tie. It does not: THE INJECTED STYLESHEET SORTS
// BEFORE THE PAGE'S OWN AUTHOR STYLESHEETS, so every tie goes to the page.
// Two `insertCSS` calls in a row do not change this — both sheets sort ahead
// of the page's (measured).
//
// The honest statement of what this module's rules win, therefore:
//
//   WE BEAT every author declaration of NORMAL importance, at any
//   specificity, including a `style="font-family: …"` attribute (rows 3, 4).
//   That is the acceptance criterion "author styles are overridden on a page
//   using inline styles", and it holds.
//
//   WE LOSE to any author `!important` declaration whose specificity is >=
//   ours (rows 7, 8) — and ours is deliberately the minimum CSS can express,
//   so in practice we lose to EVERY page `!important` on a type property.
//   We also lose to `style="font-family: … !important"` (row 5), which no
//   author-origin rule can beat at any specificity.
//
// That is a real, unfixable-from-here limitation and it is stated rather than
// papered over. `!important` here is not a guarantee of winning; it is what
// converts "loses to almost everything" into "loses only to the page's own
// `!important`", which is a small population.
//
// There is a lever that would close it — `insertCSS` also accepts
// `origin: 'USER'`, and at USER origin the same `*` rule beat row 7, row 5
// and an element's own author family (measured) — but choosing an injection
// origin is M4-4's call, not this module's, and it is on M4-4's ticket.
// THIS MODULE'S OUTPUT IS IDENTICAL EITHER WAY; only the injection call
// changes. The one fact that matters here: USER-normal loses to author-normal
// (measured), so the `!important` on every rule below is load-bearing under
// either origin and must not be dropped if the origin changes.
//
// ===========================================================================
// SPECIFICITY BUDGET — what is reserved for M4-3
// ===========================================================================
//
// EVERY DECLARATION THIS MODULE EMITS IS `!important`. Inside the injected
// sheet the winner is therefore decided by specificity first and source order
// second (both measured: a `h1` rule beats a `*` rule whether it is written
// before or after it; two `*` rules resolve to the later one).
//
//   emitter        selectors                       specificity
//   ----------------------------------------------------------------------
//   M4-2 base      `*`                             (0,0,0)  — the CSS floor
//   M4-2 roles     bare tag names only             (0,0,1)
//   M4-3 restore   anything with one class,        (0,1,0) and above
//                  an id, an attribute selector, …
//
// The guarantee this module offers M4-3, and which selectors.test.ts asserts
// mechanically rather than by inspection: EVERY selector emitted here is
// either `*` or a comma-separated list of bare tag names. No class, no id, no
// attribute selector, no pseudo-class, no combinator. So any selector carrying
// a single class outranks everything here regardless of where M4-3 places it
// in the sheet.
//
// --- THE ONE INSTRUCTION M4-3 MUST NOT GET WRONG ------------------------
//
// A RESTORATION RULE MUST ALSO CARRY `!important`. `!important` and normal
// declarations are separate cascade bands, and specificity is compared only
// WITHIN a band — so a normal-importance rule at (0,1,0) loses to the base
// rule at (0,0,0)-`!important`. Specificity does not enter into it. An
// earlier version of this comment said the opposite ("a restoration rule does
// NOT need `!important` to beat these rules"), which would have shipped tofu;
// the correction is pinned by `an M4-3 restoration rule must be !important`
// in selectors.test.ts and was measured in Chromium against this module's
// actual output on a Material-Icons-shaped page:
//
//   M4-2 alone                                  "Body Face"      broken
//   + .material-icons { … }        (normal)     "Body Face"      STILL BROKEN
//   + .material-icons { … !important }          "Material Icons" repaired
//
// That page shape is not a hypothetical: Material Icons and Material Symbols
// declare their family on the ELEMENT, not on `::before`, so they land in the
// window `*` clobbers — the known weakness admitted above, and the one M4-3
// exists to close.
//
// Note also what a `:not()` CANNOT do for M4-3. `*:not(.icon) { … }` appended
// to this sheet excludes nothing, because the base `*` still matches the icon
// element and still wins on `!important` + source order (measured: the icon
// stays broken). Narrowing the base rule means REWRITING `BASE_SELECTOR`,
// which is a change to this module or to how M4-4 assembles the sheet — not a
// layer M4-3 can add on top.
//
// The other consequence worth writing down: ordering is fixed here (base
// first, then `ROLE_EMISSION_ORDER`) because M4-5 byte-compares the persisted
// CSS string. It is fixed for determinism, not for correctness — role
// selectors are strictly more specific than the base and mutually disjoint by
// tag, so no pair of rules in this module's output ever competes for an
// element. The test suite asserts the disjointness rather than trusting the
// reading.
//
// ===========================================================================
// WHAT IS NEVER EMITTED
// ===========================================================================
//
// Colour, layout and spacing are excluded structurally, not by convention.
// Every declaration this module produces is either (a) an entry of
// `declarationsForTypeToken` filtered through a `readonly WhitelistedProperty[]`
// allowlist — so a property outside M4-1's eight is a COMPILE error here, and
// would be dropped by `serializeDeclaration` at runtime even if it were not —
// or (b) the single hand-built `font-family` of the monospace preservation
// rule below. There is no code path that assembles a property name from data.

import type { TypeRole, TypeToken } from '../types/capture.js';
import {
  buildStylesheet,
  type DeclarationInput,
  declarationsForTypeToken,
  type StyleRuleInput,
  type WhitelistedProperty,
} from './stylesheet.js';

// ---------------------------------------------------------------------------
// Selectors
// ---------------------------------------------------------------------------

/**
 * The base rule's selector. See the header for why this is `*` and not
 * `:root`, `html` or `body`, and why it does not name `::before`/`::after`.
 */
export const BASE_SELECTOR = '*';

const BODY_TEXT_SELECTOR = 'p, li, dd, blockquote, figcaption';

/**
 * The target-side element set for each role.
 *
 * Every entry is a comma-separated list of bare tag names, which is what pins
 * the specificity budget at (0,0,1) — see the header. `isSafeSelector`
 * accepts all of them (asserted in the tests, not assumed).
 *
 * Per-role reasoning, beyond the header's general argument:
 *
 *   - `display` → `h1` alone. There is no HTML tag meaning "hero type", and
 *     `h1` is the closest thing: the one heading a document is supposed to
 *     have at most one of, at the top of its outline. This is the single
 *     most aggressive mapping in the table — a docs page with a deliberately
 *     modest 28px `h1` becomes whatever the source's hero size was — and it
 *     is accepted because a capture taken FOR a site's display face is
 *     otherwise unusable.
 *   - `heading` → `h2`-`h6` (or `h1`-`h6` when the capture has no display
 *     token; see {@link HEADING_SELECTOR_WITH_H1}). Note what this role does
 *     NOT emit: `font-size`. See {@link ROLE_PROPERTIES}.
 *   - `body` → `body` plus the flow-text tags. `body` itself is included so
 *     the captured reading size becomes the page's `em` basis and reaches any
 *     element that declares no size of its own; the explicit tags are there
 *     because most real pages DO declare sizes on their paragraphs, and an
 *     inherited value loses to a declaration. Note the knock-on, which is
 *     easy to miss: making `body` the `em` basis means every `em`-sized
 *     element on the target rescales, HEADINGS INCLUDED — see
 *     {@link ROLE_PROPERTIES} for the measurement and for why the heading
 *     rule's omission of `font-size` is therefore a narrower guarantee than
 *     it looks. `td`/`th` are deliberately
 *     absent: data tables are dense and size-sensitive, and getting them
 *     wrong looks like a bug rather than a restyle.
 *   - `mono` → the UA-monospace tags. `var` is excluded because it is NOT
 *     monospace in any UA stylesheet (Chromium renders it italic, in the
 *     inherited family), so including it would be a change dressed up as a
 *     preservation.
 *   - `ui` → the same set as capture/roles.ts's `UI_TAGS` today. That is a
 *     deliberate echo: roles.ts's header explains that `ui` is the one role
 *     where FUNCTION rather than appearance is the real signal, and the same
 *     argument makes the same tag set the right answer in the opposite
 *     direction. Nothing pins the two together and nothing should — they
 *     answer different questions ("is this cluster UI-tagged?" vs "which
 *     elements should wear the ui token?"), so DIVERGENCE IS EXPECTED, not a
 *     bug: `option` is a plausible addition here and a bad one there, and
 *     roles.ts's own header already contemplates widening its set for
 *     reasons that would not apply to this one. Contrast `TYPE_ROLES` in
 *     types/capture.ts, which IS exported for cross-module use — that one is
 *     the runtime shadow of a type, where a second copy is definitionally a
 *     bug. `UI_TAGS` is a private heuristic constant, and importing a capture
 *     module's tuning into an apply module would couple two decisions that
 *     are only coincidentally equal.
 *
 * `Object.create(null)` + `Object.freeze`, the pattern M4-1's `SERIALIZERS`
 * and encode.ts's `FONT_MIME_TYPES` established, and with the same honest
 * caveat: swapping `Object.create(null)` for `{}` here is a mutation the
 * suite does NOT catch, and is reported as a survivor rather than hidden.
 * Internally it is unreachable — every read of this table and of
 * {@link ROLE_PROPERTIES} is keyed by one of this file's own `TypeRole`
 * literals from {@link ROLE_EMISSION_ORDER} or {@link BASE_TOKEN_PREFERENCE},
 * never by a `role` field off an untrusted token. It is kept because BOTH
 * tables are public exports that M4-3 and M4-4 will index, quite possibly
 * with a role that arrived over a message boundary, and with a plain object
 * literal a `role` of `'toString'` resolves to a FUNCTION rather than
 * `undefined`. The lock costs nothing and stops being unreachable the moment
 * a consumer outside this file indexes them.
 */
export const ROLE_SELECTORS: Readonly<Record<TypeRole, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<TypeRole, string>, {
    display: 'h1',
    heading: 'h2, h3, h4, h5, h6',
    body: `body, ${BODY_TEXT_SELECTOR}`,
    mono: 'code, pre, kbd, samp, tt',
    ui: 'button, input, select, textarea, label',
  } satisfies Record<TypeRole, string>),
);

/**
 * The heading selector used when the capture has NO display token.
 *
 * With no hero tier to assign, `h1` would otherwise receive only the base
 * rule — the page's largest heading would be the one element the capture's
 * heading treatment skipped, which is exactly backwards.
 */
export const HEADING_SELECTOR_WITH_H1 = 'h1, h2, h3, h4, h5, h6';

// ---------------------------------------------------------------------------
// Property sets
// ---------------------------------------------------------------------------

/** See the header: `font-family` is the only declaration safe to apply to `*`. */
export const BASE_PROPERTIES: readonly WhitelistedProperty[] = Object.freeze([
  'font-family',
] as const);

/** The four metrics plus the family — what a role rule carries when it can. */
const FULL_TYPE_PROPERTIES: readonly WhitelistedProperty[] = Object.freeze([
  'font-family',
  'font-weight',
  'font-size',
  'line-height',
  'letter-spacing',
] as const);

/**
 * The same set minus `font-size` — for a role that maps to a target element
 * set spanning several intended sizes.
 *
 * What survives the omission is not a consolation prize, and this is the
 * technical heart of the heading decision: `line-height` is a UNITLESS RATIO
 * and `letter-spacing` is in `em`, so both are re-multiplied against each
 * element's OWN size. They transfer correctly to an `h4` and an `h2` alike.
 * `font-size` is the one property in the set that is absolute and therefore
 * the one that cannot be shared across levels.
 */
const METRIC_RELATIVE_PROPERTIES: readonly WhitelistedProperty[] = Object.freeze([
  'font-family',
  'font-weight',
  'line-height',
  'letter-spacing',
] as const);

/**
 * Which properties each role rule emits.
 *
 * The rule behind the one exception, stated so it is mechanical rather than
 * taste: A ROLE EMITS `font-size` ONLY IF ITS TARGET SELECTOR NAMES A SINGLE
 * SIZE CLASS IN ORDINARY HTML. `display` (`h1`), `body` (prose), `mono`
 * (code) and `ui` (controls) each do. `heading` does not — it names five
 * levels that the author sized differently on purpose, against one captured
 * size.
 *
 * Worked example, MDN-shaped target (body 16, h1 30, h2 24, h3 20, h4 18, all
 * absolutely sized) under a Vogue-shaped capture (display 64 Didot, heading
 * 28 Didot):
 *
 *   with font-size on heading:  h1 64, h2 28, h3 28, h4 28  — the outline is
 *                               destroyed; a reader can no longer tell an h4
 *                               from an h2, which is a documentation page's
 *                               entire navigational structure.
 *   as implemented:             h1 64, h2 24, h3 20, h4 18, all in Didot at
 *                               the captured heading weight, tracking and
 *                               leading ratio. Hierarchy intact, typeface
 *                               transferred, absolute heading scale lost.
 *
 * THE WORKED EXAMPLE ABOVE ASSUMES ABSOLUTELY SIZED HEADINGS, AND THAT
 * ASSUMPTION IS DOING WORK. The body rule ships `body { font-size: 17px
 * !important }`, so a target that sizes headings in `em` re-anchors off it
 * and the outline rescales after all — the very effect omitting `font-size`
 * was meant to avoid. Measured in Chromium 151.0.7922.34 against this
 * module's actual output:
 *
 *   page: body { font-size: 14px }  h2 { font-size: 2em }   28px → 34px
 *   page: body { font-size: 14px }  h3 { font-size: 28px }  28px → 28px
 *
 * So the guarantee is narrower than "the target's heading hierarchy is
 * preserved": it is that this module never DECLARES a heading size. The
 * RATIOS between heading levels survive in both cases, which is the property
 * that carries the outline; the absolute sizes survive only where the target
 * declared them absolutely. (This is not testable in the unit suite —
 * happy-dom's font-size cascade is not faithful here; see selectors.test.ts's
 * fidelity note.)
 *
 * ## Adding a property here has an obligation attached (M4-3)
 *
 * This table and {@link BASE_PROPERTIES} decide what M4-3's icon-restoration
 * rules must put BACK. Today the two face-selecting properties emitted here are
 * `font-family` and `font-weight`, and those are exactly what
 * `buildIconPreservation` restores. IF A PROPERTY IS ADDED TO THIS TABLE AND IT
 * CAN CHANGE WHICH GLYPH IS PAINTED — `font-style` selects a different face of
 * the same family; `font-feature-settings` can switch off the `liga` a ligature
 * icon font renders its icons through — IT MUST BE ADDED TO M4-3'S RESTORATION
 * DECLARATIONS IN THE SAME CHANGE. Nothing enforces this: the two lists are in
 * different modules, neither imports the other, and no test can cover a
 * property this module does not yet emit. See the "THE COUPLING" section of
 * packages/core/src/apply/icon-preservation.ts.
 *
 * The lost thing is real either way: a capture whose headings are
 * dramatically larger than the target's produces a milder page than the
 * source. `Capture.scale` already carries the source's own rungs, so the
 * per-level ladder (`h2`→step 1, `h3`→step 2, …) is cheap to add and fits
 * the specificity budget above unchanged — a `h3` rule is still (0,0,1).
 *
 * M4-4 UPDATE, and a correction to what this paragraph used to say. It ended
 * "emitted after this module's rules, wins the tie on source order", which
 * overstated a true analysis: there is no tie to win, because THIS table gives
 * `heading` no `font-size` at all. `compose.ts` emits the ladder after these
 * rules regardless, and its header explains why that is a forward-looking
 * constraint rather than a present-tense requirement — IF `font-size` is ever
 * added to `heading` below, the tie becomes real and the ladder's position
 * starts carrying it. Whoever makes that change owns checking it.
 */
export const ROLE_PROPERTIES: Readonly<Record<TypeRole, readonly WhitelistedProperty[]>> =
  Object.freeze(
    Object.assign(Object.create(null) as Record<TypeRole, readonly WhitelistedProperty[]>, {
      display: FULL_TYPE_PROPERTIES,
      heading: METRIC_RELATIVE_PROPERTIES,
      body: FULL_TYPE_PROPERTIES,
      mono: FULL_TYPE_PROPERTIES,
      ui: FULL_TYPE_PROPERTIES,
    } satisfies Record<TypeRole, readonly WhitelistedProperty[]>),
  );

// ---------------------------------------------------------------------------
// Ordering
// ---------------------------------------------------------------------------

/**
 * The order role rules are emitted in, after the base rule.
 *
 * Fixed for byte-determinism (M4-5 persists and compares the exact injected
 * string), not for cascade correctness: the role selectors are mutually
 * disjoint, so no element ever matches two of them. The test suite asserts
 * that disjointness so this comment cannot quietly stop being true.
 */
export const ROLE_EMISSION_ORDER: readonly TypeRole[] = Object.freeze([
  'display',
  'heading',
  'body',
  'mono',
  'ui',
] as const);

/**
 * Which role's family the base rule borrows, in order of preference.
 *
 * `body` first because it is the page's dominant reading face and the token
 * roles.ts is most likely to have produced (it emits `body` whenever any
 * non-mono, non-ui cluster exists at all). `mono` is last on purpose: making
 * an entire target page monospace because the source was a terminal-themed
 * site is the worst available outcome, so it is the family of last resort
 * rather than a coin-flip against `ui`.
 */
export const BASE_TOKEN_PREFERENCE: readonly TypeRole[] = Object.freeze([
  'body',
  'heading',
  'display',
  'ui',
  'mono',
] as const);

/**
 * The family the monospace preservation rule falls back to when a capture
 * carries no `mono` token.
 *
 * THIS IS THE ONE DECLARATION IN THIS MODULE NOT DERIVED FROM THE CAPTURE.
 * It is a DAMAGE-CONTROL DECLARATION, and the bar it had to clear — the bar
 * any future request of this shape must also clear — is narrow and specific:
 *
 *     IT IS PROVABLY NEVER WORSE THAN THE BASE RULE ALONE.
 *
 * It only ever fires on elements the base rule has just clobbered, and every
 * value it can produce is closer to what the target had than the value it
 * replaces. There is no input on which emitting it is worse than omitting it.
 * That is what makes it legitimate; it is NOT a precedent for inventing
 * values in the capture's domain, where the same reasoning does not hold.
 *
 * Be exact about what it does and does not preserve, because "preservation"
 * overstates it. It restores MONOSPACED-NESS, not the target's own code face,
 * which a pure function cannot know. Measured in Chromium against this
 * module's actual output:
 *
 *   page: pre { font-family: "Page Code Face", monospace }
 *     M4-2 without this rule  →  "Body Face", sans-serif   (alignment gone)
 *     M4-2 with this rule     →  monospace                 (face replaced)
 *
 * So the second row is still a change the page did not ask for. It is just a
 * strictly smaller one than the first, which is the whole claim.
 *
 * Why it is worth having at all: `* { font-family: Inter !important }` reaches
 * `<pre>` and `<code>` like everything else, and a proportional face in a code
 * block destroys the one thing code blocks are for — column alignment. ASCII
 * tables, diffs and diagrams stop being readable; that is a layout break
 * dressed up as a restyle, and SPEC §6.5's "preserve everything that isn't
 * type" is squarely against it. And a capture with no mono token is the COMMON
 * case, not an edge one: roles.ts emits `mono` only if the source page
 * contained monospace samples, and most marketing and editorial sites contain
 * none. Without this rule, the default behaviour of applying a typical capture
 * to a documentation site is broken code blocks.
 *
 * `monospace` is emitted through M4-1's generic keyword table, which writes it
 * as a bare identifier; quoting it would name a font family literally called
 * "monospace" and silently resolve to nothing.
 */
export const MONO_PRESERVATION_FAMILY = 'monospace';

// ---------------------------------------------------------------------------
// Rule construction
// ---------------------------------------------------------------------------

/**
 * First token per role. Later duplicates are ignored rather than merged:
 * `deriveTypeRoles` emits at most one token per role, but `buildApplyRules`
 * takes a `TypeToken[]` that may have crossed a message boundary, and
 * "first wins" is deterministic where "last wins" and "merge" both invite a
 * hostile capture to decide which of two tokens applies.
 *
 * A token whose `role` is not a real {@link TypeRole} simply never matches a
 * lookup, because every read below is keyed by one of this file's own
 * literals via {@link ROLE_EMISSION_ORDER} / {@link BASE_TOKEN_PREFERENCE}.
 */
function tokensByRole(tokens: readonly TypeToken[]): Map<TypeRole, TypeToken> {
  const byRole = new Map<TypeRole, TypeToken>();
  for (const token of tokens) {
    if (!byRole.has(token.role)) byRole.set(token.role, token);
  }
  return byRole;
}

/**
 * `declarationsForTypeToken` narrowed to an allowlist.
 *
 * The allowlist is `readonly WhitelistedProperty[]`, so a property outside
 * M4-1's eight cannot be named here without a compile error — that is the
 * structural half of "colour, layout and spacing are never emitted". The
 * runtime half is `serializeDeclaration`, which would drop it anyway.
 */
function declarationsFor(
  token: TypeToken,
  properties: readonly WhitelistedProperty[],
): DeclarationInput[] {
  const allowed = new Set<string>(properties);
  return declarationsForTypeToken(token).filter((input) => allowed.has(input.property));
}

/**
 * The base rule plus one rule per role present in `tokens`, in a fixed order.
 *
 * Returns `StyleRuleInput[]` rather than a string so M4-4 can concatenate
 * these with M4-3's restoration rules and call `buildStylesheet` ONCE — the
 * injected sheet has to be a single string for M4-5's `removeCSS` to match it,
 * and rule order across the two emitters is a decision M4-4 should make
 * explicitly rather than inherit from string concatenation.
 *
 * Every rule defaults to `important: true` (M4-1's default), per SPEC §6.5.
 * Nothing here opts out.
 *
 * An empty `tokens` array produces NO rules at all — not even the monospace
 * preservation rule, which exists only to repair damage the base rule does
 * and would be gratuitous CSS on a target nothing else touched.
 */
export function buildApplyRules(
  tokens: readonly TypeToken[],
  preserveFamilies: readonly TypeRole[] = [],
): StyleRuleInput[] {
  const byRole = tokensByRole(tokens);

  let baseToken: TypeToken | undefined;
  for (const role of BASE_TOKEN_PREFERENCE) {
    const candidate = byRole.get(role);
    if (candidate !== undefined) {
      baseToken = candidate;
      break;
    }
  }
  if (baseToken === undefined) return [];

  // A universal family rule would also override roles whose destination
  // family must survive. In this mode only roles with a usable family get
  // an explicit family declaration.
  const hasBase = preserveFamilies.length === 0;
  const rules: StyleRuleInput[] = hasBase
    ? [{ selector: BASE_SELECTOR, declarations: declarationsFor(baseToken, BASE_PROPERTIES) }]
    : [];

  const hasDisplay = byRole.has('display');
  for (const role of ROLE_EMISSION_ORDER) {
    const token = byRole.get(role);
    if (token === undefined) {
      // The one absent role that still gets a rule. See MONO_PRESERVATION_FAMILY.
      if (hasBase && role === 'mono') {
        rules.push({
          selector: ROLE_SELECTORS.mono,
          declarations: [{ property: 'font-family', value: [MONO_PRESERVATION_FAMILY] }],
        });
      }
      continue;
    }
    const selector =
      role === 'heading' && !hasDisplay ? HEADING_SELECTOR_WITH_H1 : ROLE_SELECTORS[role];
    const properties = ROLE_PROPERTIES[role];
    const preserveRole = preserveFamilies.includes(role);
    if (!hasBase && role === 'body' && !preserveRole) {
      // A new family on body would otherwise flow into headings and other
      // elements whose own page family was meant to survive.
      rules.push(
        {
          selector,
          declarations: declarationsFor(
            token,
            properties.filter((property) => property !== 'font-family'),
          ),
        },
        { selector: BODY_TEXT_SELECTOR, declarations: declarationsFor(token, BASE_PROPERTIES) },
      );
      continue;
    }
    const allowed = preserveRole
      ? properties.filter((property) => property !== 'font-family')
      : properties;
    rules.push({ selector, declarations: declarationsFor(token, allowed) });
  }

  return rules;
}

/**
 * {@link buildApplyRules} rendered to CSS text by M4-1.
 *
 * A convenience for tests and for a caller with no M4-3 rules to merge; the
 * real apply path should prefer `buildApplyRules` so that the whole sheet —
 * `@font-face` block included — is assembled in one place.
 */
export function buildApplyStylesheet(tokens: readonly TypeToken[]): string {
  return buildStylesheet(buildApplyRules(tokens));
}
