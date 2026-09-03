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
// half of that mechanically).
//
// Cost strategy for the (M2-6-owned) 2-second capture budget: rather than
// walking every node in the document to find text, this sampler
//   1. uses `document.querySelectorAll` (native, fast) for the representative
//      tag set called out in the brief, then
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

// ---------------------------------------------------------------------------
// Sampling
// ---------------------------------------------------------------------------

function sampleElement(
  element: Element,
  document: Document,
  getComputedStyle: ComputedStyleReader,
  getBoundingRect: BoundingRectReader,
): TypeSample | null {
  const style = getComputedStyle(element);
  if (isHiddenByStyle(style)) return null;
  if (!hasRenderableText(element)) return null;

  const rect = getBoundingRect(element);
  if (rect.width <= 0 || rect.height <= 0) return null;
  if (isHiddenOffscreen(rect, document)) return null;

  const parsedFontSize = Number.parseFloat(style.fontSize);
  // 16px is the CSS spec's initial `font-size` value — used only as a last
  // resort if computed style hands back something unparseable.
  const fontSize = Number.isFinite(parsedFontSize) ? parsedFontSize : 16;

  const fontFamilyStack = parseFontFamilyStack(style.fontFamily);
  const fontFamily = fontFamilyStack[0] ?? (style.fontFamily.trim() || 'unknown');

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
  };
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

  const collect = (element: Element): void => {
    if (seen.has(element)) return;
    seen.add(element);
    const sample = sampleElement(element, document, getComputedStyle, getBoundingRect);
    if (sample) samples.push(sample);
  };

  for (const element of document.querySelectorAll(REPRESENTATIVE_SELECTOR)) {
    collect(element);
  }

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
      collect(node as Element);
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
