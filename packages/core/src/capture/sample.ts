// SPDX-License-Identifier: GPL-3.0-or-later
// The DOM sampler (M2-1): reads what a page actually rendered, not what its
// CSS declared. SPEC.md §6.3, point 1: "Declared CSS lies — it lists a
// fallback stack; computed style plus `document.fonts.check()` tells you
// what actually rendered." This module owns the computed-style half of that
// sentence; `document.fonts.check()` corroboration is M2-4's job (see the
// bottom of this file).
//
// Core-boundary rule (design doc §3): this file never references `document`
// or `window` as globals, and never references `chrome.*`/`browser.*` — it
// takes `document` and a computed-style reader as arguments, so it runs
// under Vitest with no real browser (`pnpm guard:core` enforces the second
// half of that mechanically). The FIRST half — never reaching for the global
// `document`/`window` — used to be enforced for free: before this package
// had DOM lib types, a bare `Document`/`Element` reference was a compile
// error. Adding `"lib": ["DOM", ...]` to packages/core/tsconfig.json (needed
// for this very file) removed that accidental guard, and
// guard-core-no-extension-apis.mjs's plain-text scan structurally can't
// catch a bare `document.` the way it catches `chrome.`/`browser.` (this
// file's own legitimate parameter-named `document.` uses are textually
// identical to a global reference). The guarantee is restored via lint
// instead: the root `biome.json`'s `overrides` entry for
// `packages/core/src/**` bans the GLOBAL `document`/`window`/`globalThis`
// with `noRestrictedGlobals`, while still allowing a same-named function
// PARAMETER like the one below (the rule only flags unshadowed references).
//
// Cost strategy for the (M2-6-owned) 2-second capture budget: rather than
// walking every node in the document to find text, this sampler
//   1. uses `document.querySelectorAll` (native, fast) for the representative
//      tag set called out in the brief, but bounds BOTH how many candidates
//      it will even inspect (`MAX_REPRESENTATIVE_CANDIDATES`, bounding
//      `getComputedStyle` reads) and how many it will keep
//      (`MAX_REPRESENTATIVE_SAMPLES`, bounding the layout-forcing
//      `getBoundingClientRect` reads) — see "Fix round 1" / Important-2 in
//      the M2-1 report for why an earlier version of this pass was
//      completely uncapped, and `SIGNATURE_REPEAT_QUOTA` for how it keeps
//      the capped budget representative rather than "the first N in document
//      order" (a long article's first 300 `<p>` tags, all identical body
//      copy, would otherwise starve every heading/link/button of a sample);
//   2. walks the rest of the tree once with a `TreeWalker`, whose
//      `acceptNode` filter rejects entire subtrees that can never hold
//      author-visible flowed text (`<script>`, `<style>`, `<svg>`, ...) so
//      the walker never descends into them, and
//   3. caps the number of *extra* (non-representative-tag) samples it
//      collects, which bounds both this walk's own work and the amount of
//      raw material M2-2's clustering has to chew through.
// A pathological page (hundreds of thousands of empty wrapper `<div>`s, none
// of which ever qualify) can still force a full tree walk — this module does
// not attempt to enforce a wall-clock budget on its own; that is squarely
// M2-6 orchestration's job across the whole capture pipeline, not one step
// of it.
//
// Visibility itself costs something too: `isOpacityCollapsedAncestor` below
// walks each candidate's ancestor chain looking for an `opacity: 0` (opacity
// is not an inherited CSS property, so a child's own computed opacity can't
// see it — see that function's doc comment). A per-element cache means a
// long run of siblings under the same wrapper pays for that walk once, not
// once per sibling.

/**
 * The subset of a resolved computed style this module reads. Deliberately
 * narrower than the real `CSSStyleDeclaration` (which has on the order of
 * 300 properties) so that:
 *   - a real `getComputedStyle` result satisfies this type structurally,
 *     with no adapter needed at the call site, and
 *   - a test can supply a plain object literal instead of constructing (or
 *     faking) a real `CSSStyleDeclaration` instance.
 *
 * happy-dom (this package's test environment) does not run a real layout/
 * cascade engine, so its own `getComputedStyle` returns UA-default-ish
 * values that do not reflect authored CSS (e.g. `fontWeight: "normal"` as a
 * keyword rather than a resolved number, `letterSpacing: ""`,
 * `fontFamily: "Times New Roman"` regardless of what was declared). Tests
 * for this module's normalisation logic inject their own
 * {@link ComputedStyleReader} rather than relying on happy-dom's — see
 * sample.test.ts.
 */
export type ComputedTextStyle = {
  display: string;
  visibility: string;
  opacity: string;
  /**
   * Read only for the sr-only accessibility pattern check
   * ({@link isVisuallyHiddenClip}): `width:1px;height:1px;overflow:hidden`
   * (Bootstrap's `.sr-only`, WordPress's `.screen-reader-text`, Tailwind's
   * `.sr-only`) hides text from sighted users while keeping it available to
   * assistive tech. Not used for anything else.
   */
  overflow: string;
  fontFamily: string;
  fontWeight: string;
  fontSize: string;
  lineHeight: string;
  letterSpacing: string;
  fontStyle: string;
};

/** Injected in place of a bare `getComputedStyle(element)` global call. */
export type ComputedStyleReader = (element: Element) => ComputedTextStyle;

/**
 * The subset of a `DOMRect` this module reads, for the same reason
 * {@link ComputedTextStyle} narrows `CSSStyleDeclaration`: a real
 * `element.getBoundingClientRect()` result satisfies this structurally, and
 * a test can hand back a plain object.
 *
 * happy-dom does not run real layout, so `Element.getBoundingClientRect()`
 * unconditionally returns an all-zero rect for every element — indistinguishable,
 * from this module's point of view, from a real zero-size element. Rather than
 * monkey-patching individual fixture elements, this reader is injected the
 * same way {@link ComputedStyleReader} is, with a real-browser default; tests
 * supply their own to make an element "visible" or "off-screen" on purpose.
 */
export type ElementRect = {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
};

/** Injected in place of a bare `element.getBoundingClientRect()` call. */
export type BoundingRectReader = (element: Element) => ElementRect;

/**
 * One sampled element's resolved typographic properties, before M2-2 buckets
 * samples into {@link TypeToken} roles or M2-3 derives the scale. Shaped to
 * make both transforms natural:
 *   - `fontFamily`/`fontWeight`/`fontSize` are exactly the group-by keys
 *     M2-2's clustering needs ("cluster by family + weight + size rather
 *     than by tag, so a `<div>` styled as a heading gets caught" — SPEC
 *     §6.3.2).
 *   - `fontSize` alone is what M2-3 sorts and derives ratios from.
 *   - `selector` is carried through as `TypeToken.sampleSelector` so a
 *     later step (and eventually the UI) can explain where a token came
 *     from.
 *
 * Not a `TypeToken`: no `role` (that's what M2-2 assigns) and no `stack` in
 * the exact `TypeToken` shape (see `fontFamilyStack` below).
 */
export type TypeSample = {
  /** Lower-cased tag name, e.g. `'h1'`, `'div'`. */
  tagName: string;
  /** A human-legible hint at the element's identity — not guaranteed unique. */
  selector: string;
  /**
   * The full computed `font-family` list, split and unquoted (e.g.
   * `['Inter', 'sans-serif']`). This is the *declared* fallback stack as
   * computed style reports it — it does not tell you which entry actually
   * painted glyphs. That corroboration (`document.fonts.check()` per family)
   * is M2-4's job; see the design note at the bottom of this file.
   */
  fontFamilyStack: string[];
  /** `fontFamilyStack[0]` — the stack's first/preferred entry. See the caveat above. */
  fontFamily: string;
  /** Resolved numeric weight (e.g. `400`, `700`). Keywords `normal`/`bold`/`bolder`/`lighter` are normalised. */
  fontWeight: number;
  /** px. */
  fontSize: number;
  /** Unitless ratio (line-height ÷ font-size). `normal` is approximated as `1.2`. */
  lineHeight: number;
  /** em (letter-spacing ÷ font-size). `normal` (and happy-dom's `''`) is `0`. */
  letterSpacing: number;
  fontStyle: 'normal' | 'italic' | 'oblique';
  /**
   * How many real, cheap-visibility-passing elements this ONE kept sample
   * represents for volume-counting purposes (see "Fix round 2" below). For
   * the overwhelming majority of samples this is `1` — each kept sample
   * stands only for the element it came from.
   *
   * It is greater than `1` only for a representative-tag-pass sample that
   * survived `SIGNATURE_REPEAT_QUOTA`'s redundancy gate: once that quota is
   * hit for a given coarse style signature, further same-signature elements
   * are skipped WITHOUT being turned into samples (that's the whole point of
   * the quota — it bounds `getBoundingClientRect` cost). But roles.ts's
   * body-vs-everything-else clustering depends on relative VOLUME, not on
   * `TypeSample[].length` — a 950-`<p>` body-copy flood capped to 5 kept
   * samples must still outweigh an 8-element footer-link cluster that happens
   * to also be capped to 5 (see the M2-1 fix-round-2 report / SIGNATURE_REPEAT_QUOTA's
   * doc comment for the full "why").
   *
   * The fix: `sampleDocument` tallies the TRUE number of elements that passed
   * the cheap (non-layout) visibility checks for each style signature, even
   * the ones it declines to turn into a full sample once the quota is hit.
   * That true total is then folded entirely into ONE of the kept samples for
   * that signature (deterministically, the first one kept, in document
   * order) — its `occurrences` is set to `trueCount - (keptCount - 1)`, and
   * every other kept sample of that signature keeps the default `1`. Summing
   * `occurrences` across any group of samples (a whole cluster, say) then
   * always equals the true number of elements it represents, with no
   * external map or lookup needed: `roles.ts` (and any future consumer) just
   * needs to sum this field instead of counting `.length`.
   */
  occurrences: number;
};

// ---------------------------------------------------------------------------
// Element discovery
// ---------------------------------------------------------------------------

/** SPEC §6.3.1's representative element set, verbatim. */
const REPRESENTATIVE_TAGS = [
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'li',
  'button',
  'a',
  'code',
  'input',
] as const;

const REPRESENTATIVE_SELECTOR = REPRESENTATIVE_TAGS.join(',');
const REPRESENTATIVE_TAG_SET: ReadonlySet<string> = new Set(REPRESENTATIVE_TAGS);

/**
 * Tags whose entire subtree is rejected outright during the supplemental
 * walk (see the file header). None of these render ordinary flowed author
 * text through the elements this module samples: `<script>`/`<style>` hold
 * code, not typography; `<svg>` subtrees are a common source of large,
 * irrelevant element counts (icon sprites); `<template>` content isn't part
 * of the rendered tree at all; `<noscript>` only renders when scripting is
 * disabled; `<textarea>` renders its value as form-control content, not
 * flowed text (and is not in the representative set for the same reason).
 */
const SKIP_SUBTREE_TAGS: ReadonlySet<string> = new Set([
  'script',
  'style',
  'svg',
  'template',
  'noscript',
  'textarea',
]);

/**
 * Upper bound on how many *extra* (non-representative-tag) elements the
 * supplemental walk will collect. Bounds both the walk's own output size and
 * the volume of raw samples handed to M2-2's clustering — see the file
 * header for the full cost rationale.
 */
const MAX_EXTRA_SAMPLES = 300;

/**
 * Upper bound on how many representative-tag candidates the primary pass
 * will even inspect (i.e. call `getComputedStyle` on), regardless of how
 * many elements match `REPRESENTATIVE_SELECTOR`. An earlier version of this
 * module called `getComputedStyle` AND `getBoundingClientRect` — the
 * expensive, layout-forcing pair — on every single match, unbounded; a long
 * article's thousands of `<p>` tags, or a nav/index page's thousands of
 * `<a>`/`<li>` tags, could each force thousands of forced-layout reads. This
 * bounds the cheaper of the two calls (`getComputedStyle`, needed just to
 * decide whether an element is even worth sampling); `MAX_REPRESENTATIVE_SAMPLES`
 * below bounds the expensive one.
 */
const MAX_REPRESENTATIVE_CANDIDATES = 1500;

/**
 * Upper bound on how many samples the primary (representative-tag) pass will
 * actually KEEP — and therefore how many layout-forcing
 * `getBoundingClientRect` calls it can make. Mirrors `MAX_EXTRA_SAMPLES`'s
 * role for the supplemental walk, for the same reason: bounds both this
 * pass's own cost and the raw material handed to M2-2's clustering. Chosen
 * to match `MAX_EXTRA_SAMPLES` so the two passes contribute comparable
 * worst-case cost.
 */
const MAX_REPRESENTATIVE_SAMPLES = 300;

/**
 * How many samples of the SAME coarse style signature (see
 * `styleSignature`) the primary pass will keep before treating further
 * copies as redundant and skipping them (cheaply — before the
 * `getBoundingClientRect` call). Without this, a long article's 1,000
 * near-identical `<p>` tags would consume the entire
 * `MAX_REPRESENTATIVE_SAMPLES` budget on 300 copies of the same body-text
 * style, in document order, before a single `<h2>`, `<a>`, or `<button>`
 * ever got a chance — a capped-but-not-representative sample. 5 is enough
 * for M2-2's median-based aggregation (see roles.ts) to have more than one
 * data point per style without spending the budget on redundant copies.
 */
const SIGNATURE_REPEAT_QUOTA = 5;

// Node-type / NodeFilter constants, hardcoded rather than read off the
// ambient `Node`/`NodeFilter` globals: these are fixed values from the DOM
// spec (unlikely ever to change), and hardcoding them means this module's
// *runtime* behavior depends on nothing but the `document` it is handed —
// consistent with the core boundary rule of never reaching for globals.
const SHOW_ELEMENT = 1;
const FILTER_ACCEPT = 1;
const FILTER_REJECT = 2;
const FILTER_SKIP = 3;
const TEXT_NODE = 3;

/** True if `element` has a direct child text node with non-whitespace content. */
function hasDirectNonWhitespaceText(element: Element): boolean {
  for (const child of element.childNodes) {
    if (child.nodeType === TEXT_NODE && (child.textContent ?? '').trim().length > 0) {
      return true;
    }
  }
  return false;
}

/**
 * True if `element` renders visible glyphs an author would recognise as
 * "text". Ordinary elements are checked via `textContent` (which includes
 * descendant text, so a `<button>` wrapping an icon `<span>` plus a text
 * node still counts). `<input>` is special-cased: it has no `textContent`
 * in the usual sense, so its rendered text is its `value` (or, absent that,
 * its placeholder — both are glyphs a user actually sees), and a
 * `type="hidden"` input never renders anything at all.
 */
function hasRenderableText(element: Element): boolean {
  const tag = element.tagName.toLowerCase();
  if (tag === 'input') {
    const type = (element.getAttribute('type') ?? '').toLowerCase();
    if (type === 'hidden') return false;
    const value = (element as HTMLInputElement).value ?? '';
    const placeholder = element.getAttribute('placeholder') ?? '';
    return value.trim().length > 0 || placeholder.trim().length > 0;
  }
  return (element.textContent ?? '').trim().length > 0;
}

/**
 * True if computed style says this element never painted anything, by the
 * three classic CSS hiding mechanisms. `visibility: collapse` (table
 * rows/columns) is folded into `hidden` here — this module doesn't need to
 * distinguish them, both mean "nothing rendered."
 */
function isHiddenByStyle(style: ComputedTextStyle): boolean {
  if (style.display === 'none') return true;
  if (style.visibility === 'hidden' || style.visibility === 'collapse') return true;
  const opacity = Number.parseFloat(style.opacity);
  if (Number.isFinite(opacity) && opacity <= 0) return true;
  return false;
}

/**
 * True if `element` or any of its ancestors has a computed `opacity` that
 * resolves to (effectively) zero.
 *
 * `opacity` is deliberately excluded from `isHiddenByStyle` above because,
 * unlike `visibility`, it is NOT an inherited CSS property: a child of an
 * `opacity: 0` wrapper reports its OWN computed opacity as `1` (or whatever
 * it declares) — checking only the sampled element's own style misses this
 * entirely. This is a common, ordinary hiding technique (fade-in/reveal-on-
 * scroll libraries, collapsed accordion panels, hidden modals), not an edge
 * case.
 *
 * The rule implemented: walk from `element` up through `parentElement` to
 * the document root, and treat the element as hidden if ANY ancestor along
 * the way (including `element` itself, when this is called with the element
 * under test rather than its parent) has `opacity <= 0`. This is equivalent
 * to computing the true multiplicative cumulative opacity — each ancestor's
 * opacity multiplied together — and checking whether that product is zero: a
 * product of non-negative factors is zero if and only if at least one factor
 * is zero. So there is no need to actually multiply; an OR up the chain
 * gives the same yes/no answer for the one thing this module cares about
 * ("did this element ever really paint"), and lets the walk short-circuit
 * the instant it finds a zero.
 *
 * `cache` memoises the per-element answer: a hidden wrapper around hundreds
 * of sibling paragraphs would otherwise force a full ancestor walk once per
 * sibling. Each visited ancestor records its own "am I, or something above
 * me, hidden" answer, so a later sibling's walk stops the moment it reaches
 * an already-visited ancestor instead of re-walking the shared prefix.
 */
function isOpacityCollapsedAncestor(
  element: Element,
  getComputedStyle: ComputedStyleReader,
  cache: Map<Element, boolean>,
): boolean {
  const cached = cache.get(element);
  if (cached !== undefined) return cached;

  const opacity = Number.parseFloat(getComputedStyle(element).opacity);
  const ownHidden = Number.isFinite(opacity) && opacity <= 0;

  let result: boolean;
  if (ownHidden) {
    result = true;
  } else {
    const parent = element.parentElement;
    result = parent ? isOpacityCollapsedAncestor(parent, getComputedStyle, cache) : false;
  }

  cache.set(element, result);
  return result;
}

/**
 * True for the standard "visually hidden" accessibility pattern: shrink the
 * box to a single pixel and clip its overflow so nothing paints, while
 * keeping the element in flow (and in the accessibility tree) for assistive
 * tech. Covers Bootstrap's `.sr-only`, WordPress's `.screen-reader-text`, and
 * Tailwind's `.sr-only` — all three use exactly
 * `width:1px;height:1px;overflow:hidden` (typically alongside
 * `clip:rect(0,0,0,0)` or `position:absolute`, neither inspected here). None
 * of the other checks in this file catch it: it is not
 * `display:none`/`visibility:hidden`/`opacity:0`, and a 1x1 box is not
 * zero-size.
 *
 * Known, deliberate gap: a variant that relies solely on
 * `clip-path: inset(50%)` (or `clip`) WITHOUT also shrinking the box to 1x1
 * is not caught — that would require parsing `clip`/`clip-path` shape
 * syntax, which this module does not attempt. See the design note at the
 * bottom of this file.
 */
function isVisuallyHiddenClip(style: ComputedTextStyle, rect: ElementRect): boolean {
  return rect.width <= 1 && rect.height <= 1 && style.overflow === 'hidden';
}

/**
 * The off-screen judgement call the brief asks for a documented rule on:
 * an element merely scrolled out of the current viewport legitimately
 * rendered (a long page's footer is real content), but one parked at, say,
 * `left: -9999px` is a hiding technique, not layout.
 *
 * The rule chosen here: compare the element's rect against the *document's*
 * scrollable bounds (`scrollWidth`/`scrollHeight`), not the viewport
 * (`innerWidth`/`innerHeight`) — content below the fold is still within the
 * document's own scrollable extent and must not be excluded. A generous
 * margin beyond those bounds is still tolerated (users pad layouts, and a
 * transform can shift things by a few hundred px without it being a hiding
 * technique). Only once an element sits *further out than that margin* —
 * the classic `-9999px` / `-99999px` off-canvas trick — is it treated as
 * not really rendered.
 */
const OFFSCREEN_MARGIN_PX = 5000;

function isHiddenOffscreen(rect: ElementRect, document: Document): boolean {
  const root = document.documentElement;
  const maxX = (root?.scrollWidth ?? 0) + OFFSCREEN_MARGIN_PX;
  const maxY = (root?.scrollHeight ?? 0) + OFFSCREEN_MARGIN_PX;
  return (
    rect.right < -OFFSCREEN_MARGIN_PX ||
    rect.bottom < -OFFSCREEN_MARGIN_PX ||
    rect.left > maxX ||
    rect.top > maxY
  );
}

/** A human-legible (not guaranteed-unique) hint at where a sample came from. */
function describeElement(element: Element): string {
  const tag = element.tagName.toLowerCase();
  const id = element.id.trim();
  if (id.length > 0) return `${tag}#${id}`;
  const classAttr = element.getAttribute('class');
  if (classAttr) {
    const classes = classAttr.trim().split(/\s+/).filter(Boolean).slice(0, 2);
    if (classes.length > 0) return `${tag}.${classes.join('.')}`;
  }
  return tag;
}

// ---------------------------------------------------------------------------
// Value normalisation — computed style, not declared style
// ---------------------------------------------------------------------------

/**
 * Stand-in `TypeSample.fontFamily` for an element whose computed
 * `font-family` was blank or unparseable — vanishingly rare in a real browser
 * (computed style always resolves to something) but reachable through an
 * injected reader and through happy-dom.
 *
 * Exported because it is a SENTINEL, not a font: it reads like an ordinary
 * family name, and a consumer that cannot tell the difference will present it
 * to a user as one, or go looking for its `@font-face`. M2-6 checks against
 * this constant rather than the bare string so the two cannot drift, and
 * declines to build a `FontDescriptor` for it.
 */
export const UNKNOWN_FAMILY = 'unknown';

/** Split a computed `font-family` value into its stack entries, unquoted. */
function parseFontFamilyStack(raw: string): string[] {
  return raw
    .split(',')
    .map((entry) => entry.trim().replace(/^["']|["']$/g, ''))
    .filter((entry) => entry.length > 0);
}

/**
 * `font-weight` as computed style reports it is, per the CSSOM spec, always
 * a resolved number in a conformant browser — the keyword branches below are
 * defensive rather than expected to fire on real pages (happy-dom is the one
 * environment observed to actually return the `normal` keyword; see the
 * file-level `ComputedTextStyle` doc comment). `bolder`/`lighter` are
 * properly relative to the *inherited* weight, which would require walking
 * the parent chain; absent that context this approximates against the CSS
 * initial value (`normal`, 400): `bolder` → 700, `lighter` → 100.
 */
function normalizeFontWeight(raw: string): number {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '' || trimmed === 'normal') return 400;
  if (trimmed === 'bold' || trimmed === 'bolder') return 700;
  if (trimmed === 'lighter') return 100;
  const parsed = Number.parseFloat(trimmed);
  return Number.isFinite(parsed) ? parsed : 400;
}

/**
 * `line-height`, normalised to a unitless ratio of font-size. Computed style
 * reports this as one of three shapes: the `normal` keyword, a bare unitless
 * number (preserved as specified — CSS does not convert it to a length), or
 * a resolved length in px (a `<percentage>` or `<length>` specified value
 * converts to px at computed-value time). `normal` has no single defined
 * value — it's font/UA-dependent — so this uses `1.2`, a commonly-cited
 * approximation good enough for M2-2's proximity-based clustering.
 */
function normalizeLineHeight(raw: string, fontSizePx: number): number {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '' || trimmed === 'normal') return 1.2;
  if (trimmed.endsWith('px')) {
    const px = Number.parseFloat(trimmed);
    return fontSizePx > 0 && Number.isFinite(px) ? px / fontSizePx : 1.2;
  }
  const unitless = Number.parseFloat(trimmed);
  return Number.isFinite(unitless) ? unitless : 1.2;
}

/**
 * `letter-spacing`, normalised to em (÷ font-size). Computed style reports
 * either the `normal` keyword or a resolved px length. happy-dom's own
 * `getComputedStyle` returns `''` rather than `'normal'` for an unset
 * `letter-spacing` — treated identically here, since both mean "no spacing
 * was authored, use the font's own default" (i.e. `0`).
 */
function normalizeLetterSpacing(raw: string, fontSizePx: number): number {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '' || trimmed === 'normal') return 0;
  if (trimmed.endsWith('px')) {
    const px = Number.parseFloat(trimmed);
    return fontSizePx > 0 && Number.isFinite(px) ? px / fontSizePx : 0;
  }
  const unitless = Number.parseFloat(trimmed);
  return Number.isFinite(unitless) && fontSizePx > 0 ? unitless / fontSizePx : 0;
}

function normalizeFontStyle(raw: string): 'normal' | 'italic' | 'oblique' {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith('italic')) return 'italic';
  if (trimmed.startsWith('oblique')) return 'oblique';
  return 'normal';
}

/**
 * A coarse "does this look like the same style as that" key, used ONLY to
 * decide whether a representative-tag candidate is worth the layout-forcing
 * cost of `getBoundingClientRect` (`SIGNATURE_REPEAT_QUOTA` above) — this is
 * NOT the real clustering M2-2 (roles.ts) performs on the returned
 * `TypeSample[]`, and is deliberately cruder than it: font-size is rounded
 * to the nearest px rather than fuzzy-tolerance-matched. Over-counting two
 * near-identical sizes as "distinct" here just means a slightly larger, still
 * representative sample set reaches M2-2, which already knows how to merge
 * them (roles.ts's own tolerance grouping). The failure mode this function
 * actually needs to guard against is the opposite: treating two genuinely
 * different styles as "the same" and starving the diversity budget.
 */
function styleSignature(style: ComputedTextStyle): string {
  const size = Number.parseFloat(style.fontSize);
  const roundedSize = Number.isFinite(size)
    ? Math.round(size)
    : style.fontSize.trim().toLowerCase();
  const family = parseFontFamilyStack(style.fontFamily)[0] ?? style.fontFamily.trim().toLowerCase();
  return `${family.trim().toLowerCase()}|${style.fontWeight.trim().toLowerCase()}|${roundedSize}`;
}

// ---------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------

/**
 * The cheap half of visibility: style-only checks (own style plus ancestor
 * opacity) and a text-content check — none of which touch layout. Split out
 * from {@link finishSample} so the primary representative-tag pass can
 * reject a hidden/textless/redundant candidate BEFORE paying for the
 * layout-forcing `getBoundingClientRect` call (see `MAX_REPRESENTATIVE_CANDIDATES`
 * and `SIGNATURE_REPEAT_QUOTA`).
 */
function passesCheapVisibilityChecks(
  element: Element,
  style: ComputedTextStyle,
  getComputedStyle: ComputedStyleReader,
  opacityCache: Map<Element, boolean>,
): boolean {
  if (isHiddenByStyle(style)) return false;
  const parent = element.parentElement;
  if (parent && isOpacityCollapsedAncestor(parent, getComputedStyle, opacityCache)) return false;
  if (!hasRenderableText(element)) return false;
  return true;
}

/**
 * The remaining, layout-dependent half: fetch the bounding rect and, only
 * once that's unavoidable, finish building the `TypeSample`. Callers must
 * have already run {@link passesCheapVisibilityChecks} on `element`/`style`.
 */
function finishSample(
  element: Element,
  style: ComputedTextStyle,
  document: Document,
  getBoundingRect: BoundingRectReader,
): TypeSample | null {
  const rect = getBoundingRect(element);
  if (rect.width <= 0 || rect.height <= 0) return null;
  if (isVisuallyHiddenClip(style, rect)) return null;
  if (isHiddenOffscreen(rect, document)) return null;

  const parsedFontSize = Number.parseFloat(style.fontSize);
  // 16px is the CSS spec's initial `font-size` value — used only as a last
  // resort if computed style hands back something unparseable.
  const fontSize = Number.isFinite(parsedFontSize) ? parsedFontSize : 16;

  const fontFamilyStack = parseFontFamilyStack(style.fontFamily);
  const fontFamily = fontFamilyStack[0] ?? (style.fontFamily.trim() || UNKNOWN_FAMILY);

  return {
    tagName: element.tagName.toLowerCase(),
    selector: describeElement(element),
    fontFamilyStack: fontFamilyStack.length > 0 ? fontFamilyStack : [fontFamily],
    fontFamily,
    fontWeight: normalizeFontWeight(style.fontWeight),
    fontSize,
    lineHeight: normalizeLineHeight(style.lineHeight, fontSize),
    letterSpacing: normalizeLetterSpacing(style.letterSpacing, fontSize),
    fontStyle: normalizeFontStyle(style.fontStyle),
    // Default; the representative-tag pass in `sampleDocument` overwrites
    // this on exactly one kept sample per redundant style signature once the
    // pass's true per-signature totals are known (see `TypeSample.occurrences`).
    occurrences: 1,
  };
}

function sampleElement(
  element: Element,
  document: Document,
  getComputedStyle: ComputedStyleReader,
  getBoundingRect: BoundingRectReader,
  opacityCache: Map<Element, boolean>,
): TypeSample | null {
  const style = getComputedStyle(element);
  if (!passesCheapVisibilityChecks(element, style, getComputedStyle, opacityCache)) return null;
  return finishSample(element, style, document, getBoundingRect);
}

/**
 * Sample a document's rendered typography.
 *
 * `document` and `getComputedStyle` are injected rather than read off
 * globals — the core-boundary rule (design doc §3) that lets this run under
 * Vitest with no real browser. `getBoundingRect` defaults to the real
 * `Element.getBoundingClientRect()` (what a production caller — the
 * extension's content script — gets for free by not passing this argument
 * at all), and is overridable for the same testability reason: happy-dom's
 * own `getBoundingClientRect()` is unconditionally all-zero (no real layout
 * engine), which would make every element look zero-size.
 */
export function sampleDocument(
  document: Document,
  getComputedStyle: ComputedStyleReader,
  getBoundingRect: BoundingRectReader = (element) => element.getBoundingClientRect(),
): TypeSample[] {
  const samples: TypeSample[] = [];
  const seen = new Set<Element>();
  const opacityCache = new Map<Element, boolean>();

  // Primary pass: the representative tag set, bounded two ways — see
  // `MAX_REPRESENTATIVE_CANDIDATES`/`MAX_REPRESENTATIVE_SAMPLES`/
  // `SIGNATURE_REPEAT_QUOTA` above, and Important-2 in the M2-1 report for
  // why an earlier, uncapped version of this loop was a problem.
  //
  // Fix round 2: the quota bounds COST (how many samples we keep / how many
  // layout-forcing rect reads we pay for), but roles.ts's clustering needs
  // undistorted relative VOLUME (how many real elements actually share a
  // style) — those are not the same number once a style is repeated more
  // than `SIGNATURE_REPEAT_QUOTA` times. So this pass tracks two counts per
  // coarse style signature: `keptBySignature` (samples actually kept — what
  // gates the quota and the layout-forcing read, unchanged from before) and
  // `trueOccurrenceCounts` (every candidate that passed the cheap, non-layout
  // visibility checks, INCLUDING ones skipped once the quota was hit). After
  // the loop, the true total for each signature is folded into one kept
  // sample's `occurrences` field — see `TypeSample.occurrences`'s doc comment
  // for the exact accounting and why it sums correctly.
  let candidatesConsidered = 0;
  const keptBySignature = new Map<string, TypeSample[]>();
  const trueOccurrenceCounts = new Map<string, number>();

  for (const element of document.querySelectorAll(REPRESENTATIVE_SELECTOR)) {
    if (
      candidatesConsidered >= MAX_REPRESENTATIVE_CANDIDATES ||
      samples.length >= MAX_REPRESENTATIVE_SAMPLES
    ) {
      break;
    }
    candidatesConsidered++;
    if (seen.has(element)) continue;
    seen.add(element);

    const style = getComputedStyle(element);
    if (!passesCheapVisibilityChecks(element, style, getComputedStyle, opacityCache)) continue;

    // This candidate really is a rendered element of this style, whether or
    // not the quota below lets it become a full sample — count it.
    const signature = styleSignature(style);
    trueOccurrenceCounts.set(signature, (trueOccurrenceCounts.get(signature) ?? 0) + 1);

    // Redundancy gate: skip a style signature we've already KEPT enough
    // copies of, BEFORE paying for the layout-forcing getBoundingClientRect
    // call below — this is what keeps a flood of identical body-text
    // elements from starving every other style of a sample. Cost-wise this
    // is unchanged from round 1.
    const keptForSignature = keptBySignature.get(signature) ?? [];
    if (keptForSignature.length >= SIGNATURE_REPEAT_QUOTA) continue;

    const sample = finishSample(element, style, document, getBoundingRect);
    if (sample) {
      samples.push(sample);
      keptForSignature.push(sample);
      keptBySignature.set(signature, keptForSignature);
    }
  }

  // Fold each signature's true total into its first kept sample. See
  // `TypeSample.occurrences` for why this sums correctly no matter how many
  // (0 to `SIGNATURE_REPEAT_QUOTA`) samples of that signature were kept.
  for (const [signature, keptForSignature] of keptBySignature) {
    const carrier = keptForSignature[0];
    if (!carrier) continue; // unreachable: a Map entry here is only ever created non-empty
    const trueCount = trueOccurrenceCounts.get(signature) ?? keptForSignature.length;
    carrier.occurrences = trueCount - (keptForSignature.length - 1);
  }

  // Supplemental pass: everything else that renders flowed text (the
  // `<div>`/`<span>` styled as a heading case) — capped at MAX_EXTRA_SAMPLES,
  // unchanged from the original design (see the file header).
  const collectExtra = (element: Element): void => {
    if (seen.has(element)) return;
    seen.add(element);
    const sample = sampleElement(
      element,
      document,
      getComputedStyle,
      getBoundingRect,
      opacityCache,
    );
    if (sample) samples.push(sample);
  };

  const root = document.body ?? document.documentElement;
  if (root) {
    let extraCount = 0;
    const walker = document.createTreeWalker(root, SHOW_ELEMENT, {
      acceptNode(node: Node): number {
        const element = node as Element;
        const tag = element.tagName.toLowerCase();
        if (SKIP_SUBTREE_TAGS.has(tag)) return FILTER_REJECT;
        if (REPRESENTATIVE_TAG_SET.has(tag) || seen.has(element)) return FILTER_SKIP;
        if (!hasDirectNonWhitespaceText(element)) return FILTER_SKIP;
        return FILTER_ACCEPT;
      },
    });

    let node = walker.nextNode();
    while (node && extraCount < MAX_EXTRA_SAMPLES) {
      collectExtra(node as Element);
      extraCount++;
      node = walker.nextNode();
    }
  }

  return samples;
}

// ---------------------------------------------------------------------------
// Design note: what this module deliberately does not do
// ---------------------------------------------------------------------------
//
// - No role clustering (family + weight + size → display/heading/body/mono/
//   ui). That's M2-2, consuming `TypeSample[]` from `sampleDocument`.
// - No scale derivation (sorting distinct sizes, deriving a ratio). M2-3.
// - No `@font-face`/`document.styleSheets` walking, no origin classification.
//   M2-4. `fontFamilyStack`/`fontFamily` here are exactly what computed
//   style reports — which entry in the stack *actually* painted glyphs is
//   unknowable without `document.fonts.check()` per candidate family, which
//   is M2-4's corroboration step (SPEC §6.3.1's second sentence). This
//   module intentionally does not accept an injected `document.fonts` — no
//   caller here would do anything with it yet, and threading an unused
//   parameter through the public signature is worse than a note like this
//   one for M2-4 to build against.
// - No icon-font detection (PUA codepoints, denylisted family names). M2-5.
// - No orchestration/budget enforcement across the whole capture. M2-6 (see
//   the file header for what this module does to keep its own cost down).
// - No `clip`/`clip-path` shape parsing. `isVisuallyHiddenClip` catches the
//   common `width:1px;height:1px;overflow:hidden` sr-only pattern, but a
//   variant that hides text via `clip-path: inset(50%)` (or `clip:
//   rect(...)`) alone, without also shrinking the box to 1x1, is NOT
//   detected — that box can be any size, so "1x1 + overflow:hidden" doesn't
//   catch it, and this module doesn't parse clip-region syntax to check
//   whether the clipped-to region is actually empty. Known, deliberate
//   limitation (M2-1 review, Minor-5) rather than a silent gap: a page using
//   only that variant will have its sr-only text sampled as if rendered.
