// SPDX-License-Identifier: GPL-3.0-or-later
// Target-side icon-font preservation (M4-3) — design doc §7.3.
//
// SPEC §6.3 covers not STEALING the source page's icon font. It does not cover
// not CLOBBERING the target page's, and that second case is the one that
// produces the wall of tofu P0-4 describes: M4-2's base rule is
// `* { font-family: … !important }`, which hits the target's own
// `<i class="fa">` regardless of what the source page used.
//
// This module scans the TARGET page for icon families and emits
// higher-specificity restoration rules that put each icon element's own
// `font-family` (and `font-weight` — see below) back.
//
// Pure with respect to the target: it READS the DOM and writes nothing to it.
// No marker classes, no data attributes, no style mutation. That is not
// fastidiousness — M4-6 asserts that computed styles after revert equal the
// pre-capture snapshot exactly, and any attribute this module added would have
// to be removed just as exactly, on every failure path included. Reading only
// makes that obligation vacuous. It also means the target page's own
// MutationObservers never fire because of us.
//
// Core-boundary rule (design doc §3): no `chrome.*`/`browser.*`, no reaching
// for the global `document`/`window`/`getComputedStyle`. Both are injected, the
// same idiom `scanIconFonts` and `sampleDocument` already use.
//
// ===========================================================================
// WHAT IS ALREADY SAFE, AND WHAT THIS MODULE IS ACTUALLY REPAIRING
// ===========================================================================
//
// The boundary was re-measured for this task rather than taken on trust from
// M4-2's header, in real Chromium against M4-2's actual emitted stylesheet, and
// it is NOT quite where that header leaves a reader. Both halves matter.
//
// SAFE, with no dependence on this module's detector: a pseudo-element that
// declares its OWN family.
//
//     .fa-legacy::before { font-family: "Icon Face"; content: "\f015" }
//
// M4-2's base rule is `*`, which does not match `::before`, so this survives.
// Measured (tests/e2e/icon-preservation.spec.ts asserts it): unchanged advance
// width under the full M4-2 sheet.
//
// NOT SAFE, and the reason that "pseudo-elements are fine" is a half-truth: a
// pseudo-element with no family of its own INHERITS from its originating
// element, and `*` DID clobber the originating element. That is precisely
// modern Font Awesome's markup —
//
//     .fa-solid    { font-family: "Font Awesome 6 Free"; font-weight: 900 }
//     .fa-house::before { content: "\f015" }
//
// — where the family is on the ELEMENT and only `content` is on the pseudo. So
// the FA population that M4-2's header implies is structurally safe is only
// safe for the legacy shape; the shape Font Awesome has actually shipped since
// v5 is clobbered and is this module's to repair. Material Icons and Material
// Symbols declare the family on the element too. All three are measured on both
// sides in the e2e suite.
//
// ---------------------------------------------------------------------------
// Why `font-weight` is restored as well as `font-family`
// ---------------------------------------------------------------------------
//
// Font Awesome Free ships Solid and Regular as ONE family at two weights
// (`@font-face { font-family: "Font Awesome 6 Free"; font-weight: 900 }` and
// `… 400`), and the solid icons exist only in the 900 face. M4-2's role rules
// carry `font-weight` — `button, input, select, textarea, label` among them —
// so `<button class="fa-solid">` has its weight rewritten to the capture's UI
// weight, the engine selects the 400 face, and the glyph is a notdef. Restoring
// the family alone leaves that page in tofu. The e2e fixture reproduces it
// exactly (the fixture's 400 face has no private-use coverage at all, as Font
// Awesome Free's does not), and removing `font-weight` from the emitted
// declarations fails that test.
//
// Nothing else is restored. `font-size`, `line-height` and `letter-spacing` can
// move an icon or resize it, which is a cosmetic loss; they cannot tofu it, and
// each one restored is one more property of the target this transfer does not
// change. Repairing tofu is the mandate.
//
// ---------------------------------------------------------------------------
// THE COUPLING: this set is correct only for the properties M4-2 EMITS TODAY
// ---------------------------------------------------------------------------
//
// `{ font-family, font-weight }` is not a standalone judgement. It is exactly
// "the properties M4-2 writes that can change WHICH FACE of a family the engine
// selects". M4-2's `BASE_PROPERTIES` and `ROLE_PROPERTIES` currently span
// `font-family`, `font-weight`, `font-size`, `line-height` and `letter-spacing`,
// of which only the first two are face-selecting, so the sets line up.
//
// THAT STOPS BEING TRUE THE MOMENT M4-2 GAINS A THIRD FACE-SELECTING PROPERTY,
// and M4-1's whitelist already names two candidates:
//
//   - `font-style`. Face-selecting in exactly the way `font-weight` is. An icon
//     family with a single `font-style: normal` `@font-face` clobbered to
//     `italic` gets a synthesised oblique at best and, where the family has a
//     real italic face with different coverage, a notdef. Font Awesome's own
//     `@font-face` blocks declare `font-style: normal`.
//   - `font-feature-settings` / `font-variation-settings`. Not face-selecting,
//     but a LIGATURE icon font renders its icons through `liga`, so a capture
//     that emitted `font-feature-settings: "liga" 0` would turn every Material
//     Symbols icon into its literal ligature name.
//
// So the rule for whoever extends M4-2: IF A PROPERTY IS ADDED TO
// `BASE_PROPERTIES` OR `ROLE_PROPERTIES` AND IT CAN CHANGE WHICH GLYPH IS
// PAINTED, IT MUST BE ADDED TO THE RESTORATION DECLARATIONS BELOW TOO.
// Nothing enforces this mechanically — the two lists live in different modules
// and neither imports the other — which is why it is written here and
// cross-referenced from selectors.ts's `ROLE_PROPERTIES`. A test cannot catch it
// either: a fixture for a property M4-2 does not yet emit would assert nothing.
//
// ===========================================================================
// THE HARD PART: TURNING DETECTED ELEMENTS INTO SELECTORS
// ===========================================================================
//
// `scanIconFonts` answers "which families are icon families". CSS rules need
// SELECTORS, and the same three constraints M4-2's header sets out apply here:
//
//   - the emitted string is persisted in quota-bounded session storage and
//     byte-compared by M4-5 to revert, so thousands of per-element selectors
//     are a real cost;
//   - M4-6 asserts exact computed-style equality across capture/revert, so
//     nothing may be written to the target DOM to create a hook;
//   - a selector has to survive the page mutating between the scan and the
//     injection.
//
// M4-2 could not close that gap at all and fell back to a tag heuristic. This
// module can, because it has the concrete elements in front of it — but only
// through the hooks the page already provides.
//
// --- What can actually be keyed on -----------------------------------------
//
//   CLASS TOKENS — used. `.fa-solid`, `.material-symbols-outlined`,
//     `.acme-icon`. One rule covers every element carrying the token, the
//     selector is short, and it survives DOM mutation as long as the page keeps
//     using its own class names. Specificity (0,1,0), which is above everything
//     M4-2 emits (`*` at (0,0,0) and bare tag lists at (0,0,1)) and therefore
//     wins regardless of source order. Only as MANY tokens as it takes to reach
//     every icon element are emitted, never every pure token — see the greedy
//     cover in `buildIconPreservation`, and the byte cost it exists to avoid.
//
//   ATTRIBUTE SELECTORS — UNAVAILABLE, not rejected. `isSafeSelector`'s
//     alphabet excludes `[`, so `[data-icon]` cannot be emitted at all. Worth
//     stating as a fact about the system rather than a design choice: no future
//     edit here can reach for one without changing M4-1.
//
//   ID SELECTORS — available (`#` is in the alphabet) and deliberately not
//     used. An id is unique, so an id-keyed rule is a PER-ELEMENT rule, which
//     is exactly the cost M4-2's header rules out; a page with 300 id-bearing
//     icon elements would add 300 rules to a string M4-5 must persist under
//     quota and byte-compare. The population it would rescue — an icon element
//     with an id and no class — is small, and the id would need its own escape
//     handling to be emittable. Named here so the omission is a decision.
//
//   TAG NAMES — deliberately not used, and this is the subtle one. `i` at
//     (0,0,1) does beat the base rule, so it would work today. It TIES with
//     M4-2's role selectors, which are also (0,0,1): a page whose icon element
//     is `<button class="…">` (real markup) would have this module's rule and
//     M4-2's `ui` rule at equal specificity, resolved by source order — i.e. by
//     how M4-4 happens to concatenate two arrays. The whole point of the
//     specificity budget is that this module does not depend on that. Class
//     tokens are strictly above the budget; tag names sit exactly on its edge.
//
// --- The over-application hazard, and the purity check ---------------------
//
// A class token is a hook for every element that carries it, not just the icon
// ones. `<span class="badge acme-home">New</span>` sharing `acme-home` with the
// icon elements would receive `font-family: "Acme Glyphs" !important` — the
// captured typeface silently not applied to that element, and its text set in
// an icon font, which is WORSE than the tofu this module exists to prevent.
//
// So a token is emitted only if it is PURE: every element in the document
// carrying that token is an icon element of this group.
// `document.getElementsByClassName(token).length` is the whole-document count
// and is compared against the count this module saw. The check fails closed in
// every direction that matters — a token used outside the scanned region, or on
// an element the bounds cut off, has a document count larger than the observed
// count and is rejected — which costs a missed hook, never a mis-applied one.
//
// Purity is per GROUP (see below), so a generic `.icon` shared between a Font
// Awesome element and a Material Symbols element is pure for neither and is
// dropped. Each family's own specific tokens still carry the repair, which is
// how real icon-set markup is shaped (`fa-solid fa-house`,
// `material-symbols-outlined`).
//
// Note what purity costs when it bites on the ONLY token an element has: that
// element is unpreservable and lands in `unpreservedElements`. Dropping the
// token is still right — over-applying an icon font to prose is worse than one
// tofu icon — but it is a real loss, and the e2e fixture contains an element in
// exactly that position and asserts both halves.
//
// --- Grouping, and why it is by the exact computed pair --------------------
//
// Elements are grouped by their exact computed (`font-family`, `font-weight`)
// pair rather than by family. Two elements of the same family at different
// weights need different declarations (that is the FA Solid/Regular case
// above), and one rule cannot carry both. Grouping by the exact pair keeps the
// emitted value EXACTLY what the element computed, so a restoration rule can
// never invent a value the page did not have. The rule count stays small — a
// page has a handful of distinct icon font-family declarations, not a
// distribution of them.
//
// --- What this costs, stated plainly ---------------------------------------
//
// AN ICON ELEMENT WITH NO STABLE HOOK IS NOT REPAIRED AND WILL RENDER TOFU.
// Concretely: `<i style="font-family: FontAwesome">&#xf015;</i>` with no class,
// or an icon element whose only class token is shared with a non-icon element.
// There is nothing to key on — an inline `style` attribute is not addressable
// by any selector M4-1 permits, and inventing a hook means writing to the DOM,
// which M4-6 forbids. {@link IconPreservation.unpreservedElements} counts
// exactly this population so a caller can surface it rather than assume
// coverage. The e2e fixture contains such an element and ASSERTS that it
// tofus, so the gap is a measured number rather than a caveat in a comment.
//
// ===========================================================================
// !important IS LOAD-BEARING
// ===========================================================================
//
// Every rule this module emits carries `!important`, by leaving M4-1's default
// alone. `!important` and normal declarations are separate cascade bands and
// specificity is compared only WITHIN a band, so a normal-importance rule at
// (0,1,0) LOSES to M4-2's base `*` at (0,0,0)-`!important`. Measured against
// M4-2's real output on a Material-Icons-shaped page:
//
//   M4-2 alone                                    "Body Face"      broken
//   + .material-icons { … }           (normal)    "Body Face"      STILL BROKEN
//   + .material-icons { … !important }            "Material Icons" repaired
//   + *:not(.material-icons) { … !important }     "Body Face"      STILL BROKEN
//
// The last row is the other trap: an APPENDED `:not()` repairs nothing, because
// it does not match the icon element — the base `*` still does, and still wins
// its band on source order. Narrowing the base rule means rewriting
// `BASE_SELECTOR`, which is M4-4's operation, not a layer this module can add.
// tests/e2e/icon-preservation.spec.ts reproduces all four rows.
//
// ===========================================================================
// BEST-EFFORT UNDER TRUNCATION
// ===========================================================================
//
// `scanIconFonts` reports `truncated` when its own bounds bite, and this
// module's candidate walk has bounds of its own. Either one means the emitted
// rules cover only the part of the page that was looked at, so
// {@link IconPreservation.truncated} is the OR of both plus the two ways this
// module can truncate on its own (a selector too long for
// `MAX_SELECTOR_LENGTH`, more groups than `MAX_ICON_RESTORATION_RULES`).
// Preservation is best-effort and that has to be visible, not silently assumed
// complete.

import {
  type IconFontScan,
  type IconFontStyleReader,
  isIconFamilyInScan,
  type PseudoElementSelector,
  scanIconFonts,
} from '../capture/icon-fonts.js';
import {
  type DeclarationInput,
  isSafeSelector,
  MAX_SELECTOR_LENGTH,
  type StyleRuleInput,
} from './stylesheet.js';

// ---------------------------------------------------------------------------
// Injected DOM access
// ---------------------------------------------------------------------------

/**
 * The computed style this module reads. A superset of `IconComputedStyle`, so
 * the SAME injected reader satisfies both this and {@link scanIconFonts}'s
 * parameter structurally — a production caller passes one
 * `(element, pseudo) => window.getComputedStyle(element, pseudo)` and a test
 * passes one object-literal factory.
 *
 * `content` is here only because `scanIconFonts` needs it; nothing in this
 * module reads it.
 */
export type IconPreservationStyle = {
  fontFamily: string;
  content: string;
  /** The computed weight — `'900'`, or a keyword in a non-browser DOM. */
  fontWeight: string;
};

export type IconPreservationStyleReader = (
  element: Element,
  pseudoElement: PseudoElementSelector | null,
) => IconPreservationStyle;

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

/**
 * Upper bound on elements the hook pass looks at. Deliberately the same number
 * as `MAX_ELEMENTS_VISITED` in icon-fonts.ts — see
 * {@link MAX_HOOK_STYLE_READS} for why the two passes are given the same reach.
 *
 * DOWNSTREAM EFFECT — and it is bigger than "the icons past the cut are
 * missed", so it is stated in full. The purity check compares an observed count
 * against a WHOLE-DOCUMENT `getElementsByClassName` count. An icon element this
 * pass never reached is therefore invisible to the numerator and present in the
 * denominator, so the token reads as impure and its rule is dropped ENTIRELY:
 * every icon in that group tofus, including the ones above the cut. Measured on
 * the `icon-preserve-large` fixture at 7,025 elements under the previous
 * 6,000-read bound: twelve icons above the cut, one below it, and the emitted
 * stylesheet was EMPTY.
 *
 * Failing closed is still the right direction — it can never mis-apply an icon
 * font to prose — but the cost is a whole page, not a tail.
 */
export const MAX_HOOK_CANDIDATES = 20000;

/**
 * Upper bound on style reads in the hook pass.
 *
 * ## Why this is not `MAX_STYLE_READS`'s 6,000
 *
 * It was, on the reasoning that two passes over the same document should be
 * bounded alike. That was symmetry, not a measurement, and review priced it:
 *
 *   MEASURED, Chromium, 8,026 elements — scan alone 24.8 ms; scan PLUS this
 *   hook pass 15.1 ms, i.e. about 2.5 µs per `getComputedStyle`. This module's
 *   whole `buildIconPreservation` on the 7,025-element fixture: 26 ms.
 *
 * At 2.5 µs a read, 20,000 reads is ~50 ms against P0-2's one-second apply
 * budget. The second style pass was never the expense; the bound guarding it
 * was an order of magnitude tighter than the budget justified, and the price of
 * that tightness was the whole-page tofu {@link MAX_HOOK_CANDIDATES} describes,
 * on a page — a long feed, a large diff — that is ordinary rather than
 * pathological.
 *
 * ## Why 20,000 specifically
 *
 * It matches `MAX_ELEMENTS_VISITED` in icon-fonts.ts, so THIS MODULE'S REACH
 * EQUALS THE REACH OF THE DETECTION IT DEPENDS ON. Past ~20,000 elements the
 * scan is truncating too, so there is no page size at which preservation is
 * limited by this module alone while detection is still complete. That is worth
 * more than a rounder number: it means one page-size limit to reason about
 * instead of two, and `tests/e2e/icon-preservation.spec.ts` pins both the
 * repaired case (7,025 elements) and the residual gap (25,025) as measured
 * numbers.
 *
 * ## The cost that IS real
 *
 * This is a second full style pass, on top of the scan's. Narrowing it to
 * `[class]` elements would nearly halve it and was rejected: an icon element
 * with no class is precisely the population that CANNOT be repaired, and a
 * diagnostic that cannot see the elements it is failing on is not a diagnostic.
 * {@link IconPreservation.unpreservedElements} is a real count because of this
 * choice. Merging the two passes would need `scanIconFonts` to report elements
 * rather than families, which is a change to a shipped M2-5 contract.
 */
export const MAX_HOOK_STYLE_READS = 20000;

/**
 * Upper bound on emitted restoration rules.
 *
 * One rule per distinct computed (family, weight) pair among icon elements. A
 * real page has one to four: Font Awesome solid/regular/brands is three,
 * Material Symbols is one. Sixteen is several times the worst realistic case
 * and exists so that a pathological page cannot turn this into an unbounded
 * contribution to the CSS string M4-5 persists under quota.
 */
export const MAX_ICON_RESTORATION_RULES = 16;

// ---------------------------------------------------------------------------
// Class tokens
// ---------------------------------------------------------------------------

/**
 * A class token this module is willing to write as `.token`.
 *
 * Deliberately narrower than what CSS permits. A real class attribute can hold
 * `2col`, `a.b`, `has(x` or a non-ASCII name, none of which can be written as a
 * bare `.name` — they need CSS ident escaping, and an escape needs a `\`, which
 * `isSafeSelector`'s alphabet forbids outright. Rather than emit an escape this
 * module cannot express (or, far worse, emit the raw text and change what the
 * selector MEANS — `.has(x` is the unbalanced paren that takes the whole
 * stylesheet to zero rules, which is the defect M4-1's review found), a token
 * outside this pattern is simply not a usable hook.
 *
 * A leading `-` is allowed because `-fa-icon` is a legal ident and appears in
 * real utility-class systems; `--x` is not, because a two-hyphen ident is a
 * custom-property spelling and there is no reason to court it.
 */
const USABLE_CLASS_TOKEN = /^-?[A-Za-z_][A-Za-z0-9_-]*$/;

/** Whether `token` can be emitted as a bare `.token` hook. See {@link USABLE_CLASS_TOKEN}. */
export function isUsableClassToken(token: string): boolean {
  return USABLE_CLASS_TOKEN.test(token);
}

/**
 * Only HTML elements are considered for a hook.
 *
 * SVG is the reason. `document.querySelectorAll('[class]')` matches inside
 * `<svg>` subtrees, where `className` is an `SVGAnimatedString` rather than a
 * string and where an icon SPRITE — which is not an icon FONT and is unaffected
 * by a `font-family` override — is the overwhelmingly common content.
 * `scanIconFonts` rejects `<svg>` subtrees outright for the same reason; this
 * is the same exclusion expressed the way a flat `querySelectorAll` can.
 */
const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

/**
 * Tags the hook pass skips entirely — the same set `scanIconFonts` refuses to
 * walk into, minus `svg` (handled by the namespace check above, which also
 * catches its descendants). None of these render author-visible flowed text, so
 * none of them can be an icon element, and skipping them keeps their computed
 * styles off the read budget.
 */
const SKIP_HOOK_TAGS: ReadonlySet<string> = new Set([
  'head',
  'link',
  'meta',
  'noscript',
  'script',
  'style',
  'template',
  'textarea',
  'title',
]);

// ---------------------------------------------------------------------------
// Value parsing
// ---------------------------------------------------------------------------

/**
 * Split a computed `font-family` value into its entries.
 *
 * Quote-aware, because a naive `split(',')` cuts a quoted name containing a
 * comma in half and produces two names that match no font — one icon element
 * silently left as tofu, on a target page that can choose to have such a name.
 * The scan of `stackEntries` in icon-fonts.ts splits naively and says a comma
 * "cannot appear inside a family name"; that is true of the family names a font
 * VENDOR ships and not of what a hostile page can put in a `font-family`
 * declaration, and this module is reading a page's declarations.
 *
 * What is NOT handled: CSS escapes inside the quoted name (`"A\\2c B"`). The
 * name would keep its backslash, `quoteCssString` would hex-escape it, and the
 * emitted rule would name a font that does not resolve — that one element tofus.
 * Not an injection (M4-1's alphabet guarantees that whatever the input), and not
 * worth a CSS string tokenizer here; recorded rather than papered over.
 */
export function parseFontFamilyStack(value: string): string[] {
  const entries: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (const character of value) {
    if (quote !== null) {
      if (character === quote) quote = null;
      else current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === ',') {
      entries.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  entries.push(current);

  const out: string[] = [];
  for (const entry of entries) {
    const trimmed = entry.trim();
    if (trimmed.length > 0) out.push(trimmed);
  }
  return out;
}

/**
 * A computed `font-weight` as the number `serializeFontWeight` needs, or `null`.
 *
 * A real browser always reports a number here. The two keywords are accepted
 * anyway because a non-browser DOM (happy-dom, which this package's unit suite
 * runs on) reports `'normal'`, and a unit test that silently produced no
 * `font-weight` declaration would be testing a different function from the one
 * that ships.
 */
export function parseComputedWeight(value: string): number | null {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === 'normal') return 400;
  if (trimmed === 'bold') return 700;
  const parsed = Number.parseFloat(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

// ---------------------------------------------------------------------------
// Result shape
// ---------------------------------------------------------------------------

/** One emitted restoration rule and the evidence behind it. */
export type IconPreservationGroup = {
  /** The exact computed `font-family` value shared by this group's elements. */
  fontFamily: string;
  /** The exact computed `font-weight` value shared by this group's elements. */
  fontWeight: string;
  /** {@link fontFamily} parsed into the stack `font-family` will be emitted from. */
  stack: string[];
  /** {@link fontWeight} parsed, or `null` if it was not a number. */
  weight: number | null;
  /** The pure class tokens that made it into the selector, in emission order. */
  classTokens: string[];
  /**
   * Tokens that would have ADDED coverage but did not fit under
   * {@link MAX_SELECTOR_LENGTH}. Non-empty here means some of this group's
   * elements are unhooked, and it sets {@link IconPreservation.truncated}.
   *
   * A token omitted merely because an already-kept token covers the same
   * elements is NOT here: omitting it costs nothing, so reporting it would make
   * `truncated` fire on every ordinary icon page.
   */
  droppedTokens: string[];
  /** Icon elements observed in this group. */
  elements: number;
  /** Of those, how many carry at least one emitted token. */
  hookedElements: number;
};

export type IconPreservation = {
  /** The underlying M2-5 detection this was derived from. */
  scan: IconFontScan;
  /** One entry per emitted rule, in document order of first sighting. */
  groups: IconPreservationGroup[];
  /**
   * The rules, ready to concatenate with {@link buildApplyRules}'s output and
   * hand to `buildStylesheet` in ONE call — see M4-2's note on why the sheet is
   * assembled once.
   *
   * Every rule leaves `important` at M4-1's default of `true`. That is not
   * incidental; see the header.
   */
  rules: StyleRuleInput[];
  /**
   * Icon elements the hook pass saw. `preservedElements + unpreservedElements`
   * equals this exactly — an invariant the unit suite asserts, so a counting
   * change cannot quietly make the diagnostic wrong.
   */
  iconElements: number;
  /** Of those, how many are covered by an emitted rule. */
  preservedElements: number;
  /**
   * Icon elements that are NOT covered by any emitted rule — no usable class
   * token, no pure one, or one dropped by a bound. These render tofu. See the
   * header's "What this costs".
   */
  unpreservedElements: number;
  elementsVisited: number;
  stylesRead: number;
  /**
   * True if ANY bound bit, in the scan or here. Preservation is best-effort
   * under truncation and a caller must be able to say so.
   */
  truncated: boolean;
};

// ---------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------

type GroupAccumulator = {
  fontFamily: string;
  fontWeight: string;
  /** How many icon elements in this group carry each candidate token. */
  tokenCounts: Map<string, number>;
  /** Per token, the indices into {@link elementTokens} that carry it. */
  tokenElements: Map<string, number[]>;
  /** Per element, its usable tokens — needed to count hooked elements exactly. */
  elementTokens: string[][];
};

/**
 * The group key. A raw newline cannot appear in a computed CSS value — it is a
 * parse error inside a string and cannot occur outside one — so no two distinct
 * (family, weight) pairs collide on one key. Joining with a space would not have
 * that property: a family name may contain spaces.
 */
function groupKey(fontFamily: string, fontWeight: string): string {
  return `${fontFamily}\n${fontWeight}`;
}

/**
 * Scan `document` for icon families and build the restoration rules that stop
 * M4-2's base rule from turning the target page's own icons into tofu.
 *
 * `document` and `readStyle` are injected — the core-boundary rule. `readStyle`
 * is passed straight through to {@link scanIconFonts}, so exactly one style
 * reader exists on the apply path.
 *
 * Reads only. Nothing is written to the target DOM; see the header.
 */
export function buildIconPreservation(
  document: Document,
  readStyle: IconPreservationStyleReader,
): IconPreservation {
  // No cast: `IconPreservationStyle` is a superset of `IconComputedStyle`, so
  // this reader satisfies `IconFontStyleReader` structurally. One reader, one
  // style pass contract, two consumers.
  const scanReader: IconFontStyleReader = readStyle;
  const scan = scanIconFonts(document, scanReader);

  const empty = (truncated: boolean): IconPreservation => ({
    scan,
    groups: [],
    rules: [],
    iconElements: 0,
    preservedElements: 0,
    unpreservedElements: 0,
    elementsVisited: 0,
    stylesRead: 0,
    truncated,
  });

  // No icon families means nothing to restore. `isIconFamilyInScan` would still
  // answer `true` for a denylisted name, but a family that is on the page AND
  // denylisted is always in `scan.families` (a sighting alone is enough for a
  // denylist detection — see `IconFontEvidence.textElements`), so an empty scan
  // really does mean an empty candidate set.
  if (scan.families.length === 0) return empty(scan.truncated);

  const groups = new Map<string, GroupAccumulator>();
  let elementsVisited = 0;
  let stylesRead = 0;
  let truncated = scan.truncated;
  let iconElements = 0;
  let unhookableElements = 0;

  for (const element of document.querySelectorAll('*')) {
    if (elementsVisited >= MAX_HOOK_CANDIDATES || stylesRead >= MAX_HOOK_STYLE_READS) {
      truncated = true;
      break;
    }
    elementsVisited++;
    if (element.namespaceURI !== HTML_NAMESPACE) continue;
    if (SKIP_HOOK_TAGS.has(element.tagName.toLowerCase())) continue;

    stylesRead++;
    const style = readStyle(element, null);
    // The whole computed value, not just its first entry — `isIconFamilyInScan`
    // flags a stack that names an icon face ANYWHERE, which is the module's
    // documented "err toward detecting" posture. The cost is over-preservation:
    // an element whose stack merely lists an icon face as a late fallback keeps
    // its own typeface instead of the captured one. That is a fidelity loss on
    // a small population, and it is the direction icon-fonts.ts's "Which way to
    // err" section says to fail in.
    //
    // BE PRECISE ABOUT WHAT DOES AND DOES NOT CONTAIN IT. The purity check below
    // is NOT a backstop here, and an earlier version of this comment claimed it
    // was. Purity only refuses a token shared with an element this pass did not
    // classify as an icon element. An element that IS so classified — a `<p
    // class="prose" style="font-family: Inter, 'Acme Glyphs'">` — is inside the
    // group, so its token is perfectly pure and the rule is emitted for it. The
    // unit test `treats a stack that only names an icon face as a fallback as an
    // icon element` shows exactly that, `.prose` and all. The containment is the
    // rarity of the shape, not a mechanism.
    if (!isIconFamilyInScan(scan, style.fontFamily)) continue;

    iconElements++;

    const tokens: string[] = [];
    for (const token of element.classList) {
      if (isUsableClassToken(token)) tokens.push(token);
    }
    // No usable class token means no hook exists for this element at all — see
    // the header's "What this costs". It is counted, not silently dropped.
    if (tokens.length === 0) {
      unhookableElements++;
      continue;
    }

    const key = groupKey(style.fontFamily, style.fontWeight);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        fontFamily: style.fontFamily,
        fontWeight: style.fontWeight,
        tokenCounts: new Map(),
        tokenElements: new Map(),
        elementTokens: [],
      };
      groups.set(key, group);
    }
    const elementIndex = group.elementTokens.length;
    group.elementTokens.push(tokens);
    for (const token of tokens) {
      group.tokenCounts.set(token, (group.tokenCounts.get(token) ?? 0) + 1);
      const carriers = group.tokenElements.get(token);
      if (carriers === undefined) group.tokenElements.set(token, [elementIndex]);
      else carriers.push(elementIndex);
    }
  }

  const emitted: IconPreservationGroup[] = [];
  const rules: StyleRuleInput[] = [];
  let preservedElements = 0;

  for (const group of groups.values()) {
    if (emitted.length >= MAX_ICON_RESTORATION_RULES) {
      truncated = true;
      unhookableElements += group.elementTokens.length;
      continue;
    }

    // Purity, per group. A token is a usable hook only if every element in the
    // WHOLE document carrying it is one of this group's icon elements.
    const pure: Array<{ token: string; count: number }> = [];
    for (const [token, count] of group.tokenCounts) {
      if (document.getElementsByClassName(token).length === count) pure.push({ token, count });
    }
    // Most-covering token first so that a length cap drops the least; token
    // order is otherwise lexicographic, which makes the emitted string a pure
    // function of the DOM — required, because M4-5 byte-compares it.
    pure.sort((a, b) => b.count - a.count || (a.token < b.token ? -1 : 1));

    // A COUNT-ORDERED GREEDY COVER, not every pure token.
    //
    // Real icon markup is deeply redundant: twelve `<i class="acme-icon
    // acme-i7">` elements offer thirteen pure tokens where `.acme-icon` alone
    // reaches all twelve. Emitting all thirteen is a per-ELEMENT contribution to
    // a string M4-5 persists under a session-storage quota and byte-compares to
    // revert — the exact cost M4-2's header rules out — for no additional
    // coverage. So a token is kept only if it hooks an element no already-kept
    // token reaches.
    //
    // THE TRADE, stated: a redundant token is a hedge against the page mutating
    // between this scan and the injection. If a component re-renders an icon
    // keeping `acme-i7` but dropping `acme-icon`, the wider selector would still
    // have matched it. Dropping the hedge is deliberate — the most-covering
    // token is the one an icon SET defines (`fa-solid`, `material-icons`,
    // `acme-icon`) and the redundant ones are per-icon modifiers, so the token
    // being bet on is the stable half of the pair.
    //
    // THE SHARPER FRAGILITY IS NOT MUTATION, IT IS PURITY. The cover's whole
    // saving rests on one broad token surviving the purity check, and a SINGLE
    // unrelated element anywhere in the document carrying `acme-icon` — a
    // wrapper, a utility class, one non-icon `<span>` — makes it impure. The
    // cover then falls through to eleven per-icon tokens and the byte cost this
    // exists to avoid comes back by the side door, still bounded by
    // `MAX_SELECTOR_LENGTH` but no longer small. Nothing detects that case; it
    // simply produces a longer selector.
    //
    // Greedy in COUNT ORDER rather than re-picking the best remaining set each
    // round: not a minimum cover, but deterministic and one pass, and the
    // emitted string has to be a pure function of the DOM for M4-5's byte
    // comparison.
    const covered = new Array<boolean>(group.elementTokens.length).fill(false);
    const chosen: string[] = [];
    const dropped: string[] = [];
    let length = 0;
    for (const { token } of pure) {
      const carriers = group.tokenElements.get(token) ?? [];
      if (!carriers.some((index) => !covered[index])) continue;
      // `.token` plus the `, ` that will join it to the previous one.
      const cost = token.length + 1 + (chosen.length > 0 ? 2 : 0);
      if (length + cost > MAX_SELECTOR_LENGTH) {
        // Only a token that WOULD have added coverage is reported as dropped —
        // a redundant one costs nothing to omit and must not raise `truncated`.
        dropped.push(token);
        continue;
      }
      chosen.push(token);
      length += cost;
      for (const index of carriers) covered[index] = true;
    }
    if (dropped.length > 0) truncated = true;

    const selector = chosen.map((token) => `.${token}`).join(', ');
    // Unreachable while `USABLE_CLASS_TOKEN` and the length cap above hold, and
    // checked anyway: this is the boundary M4-1's review found a stylesheet-
    // destroying defect at, and a rule that fails here must be DROPPED (with
    // its elements counted unpreserved) rather than emitted.
    if (chosen.length === 0 || !isSafeSelector(selector)) {
      unhookableElements += group.elementTokens.length;
      continue;
    }

    let hooked = 0;
    for (const isCovered of covered) {
      if (isCovered) hooked++;
    }

    const stack = parseFontFamilyStack(group.fontFamily);
    const weight = parseComputedWeight(group.fontWeight);
    const declarations: DeclarationInput[] = [{ property: 'font-family', value: stack }];
    if (weight !== null) declarations.push({ property: 'font-weight', value: weight });

    emitted.push({
      fontFamily: group.fontFamily,
      fontWeight: group.fontWeight,
      stack,
      weight,
      classTokens: chosen,
      droppedTokens: dropped,
      elements: group.elementTokens.length,
      hookedElements: hooked,
    });
    // `important` is left at M4-1's default of `true`. See the header — a
    // normal-importance restoration rule loses to M4-2's base `*` no matter how
    // specific it is.
    rules.push({ selector, declarations });
    preservedElements += hooked;
    unhookableElements += group.elementTokens.length - hooked;
  }

  return {
    scan,
    groups: emitted,
    rules,
    iconElements,
    preservedElements,
    unpreservedElements: unhookableElements,
    elementsVisited,
    stylesRead,
    truncated,
  };
}
