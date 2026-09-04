// SPDX-License-Identifier: GPL-3.0-or-later
// `@font-face` resolution (M2-4): walks `document.styleSheets` to find where
// each font on a page actually comes from. SPEC.md §6.3, point 1: "Declared
// CSS lies — it lists a fallback stack; computed style plus
// `document.fonts.check()` tells you what actually rendered." sample.ts owns
// the computed-style half; this file owns the other two halves — the CSSOM
// walk that finds the `@font-face` rules behind those families, and the
// `document.fonts.check()` corroboration sample.ts explicitly deferred here
// (see the design note at the bottom of sample.ts).
//
// Core-boundary rule (design doc §3), same as sample.ts: nothing here reads a
// global. `document` is a parameter; the document's base URL defaults to the
// injected document's own `baseURI` rather than `location`; the availability
// checker is injected rather than reaching for `document.fonts`. The one
// builtin used unqualified is `URL`, which is a language-level constructor
// (present in Node and in every browser, no DOM required) and not an ambient
// page global in the sense the boundary rule is about.
//
// ---------------------------------------------------------------------------
// Cross-origin stylesheets: reported, never silently swallowed
// ---------------------------------------------------------------------------
//
// Reading `sheet.cssRules` on a stylesheet served from another origin throws a
// `SecurityError` `DOMException` — this is the single most common thing that
// goes wrong in a CSSOM walk, because the fonts worth capturing are precisely
// the ones a page loads from Google Fonts / Typekit / a CDN, i.e. exactly the
// sheets most likely to be cross-origin. Two failure modes are both wrong:
//
//   - letting the throw escape aborts the whole walk on the first foreign
//     sheet, so a page with one Typekit `<link>` yields nothing at all; and
//   - catching it and moving on silently produces a capture that claims the
//     page has NO webfonts, which is materially different from — and much
//     worse than — a capture that says "there are fonts here I could not see".
//
// So every inaccessible sheet is caught per-sheet, the walk continues, and the
// sheet is reported as DATA on the result (`inaccessibleSheets`, with its href
// and the exception name). `FontFaceCollection.complete` collapses that plus
// the bounds below into one boolean a caller can branch on. M2-6 is expected
// to surface incompleteness to the user rather than present a partial capture
// as a whole one (P0-6, honest labelling).
//
// ---------------------------------------------------------------------------
// Bounds, and what they do and do not affect downstream
// ---------------------------------------------------------------------------
//
// M2-1 shipped a per-signature sampling quota that bounded cost correctly but
// also, as a side effect, capped a COUNT that roles.ts read to tell body copy
// from a footer nav — the cap changed a statistic, not just a budget. So each
// bound here states its downstream consequence explicitly:
//
//   - `MAX_STYLESHEETS` / `MAX_RULES_VISITED` / `MAX_NESTING_DEPTH` can each
//     cause a `@font-face` rule to go unseen. They CANNOT distort any
//     statistic, because this module publishes no counts that another module
//     reasons over: `faces` is a set of distinct declarations, not a tally,
//     and nothing downstream divides, ranks, or thresholds on
//     `faces.length`. The only thing a bound changes is coverage, and
//     coverage is reported (`limits`, `complete`) rather than implied.
//   - Nothing here is deduplicated or collapsed, so two `@font-face` rules
//     for the same family+weight (a common woff2/woff pair split across two
//     rules) both appear. A consumer that wants one `FontDescriptor` per
//     family+weight must merge them itself and can see every source while
//     doing so; merging here would destroy information the caller might need.
//
// ---------------------------------------------------------------------------
// Parsing `src`: a scanner, not a regex
// ---------------------------------------------------------------------------
//
// The `src` descriptor is a comma-separated list of `url(...) format(...)` and
// `local(...)` entries, and the wild is messier than the grammar: quoting is
// inconsistent (`url("x")`, `url('x')`, `url(x)`), a quoted URL can contain
// both commas and parentheses (signed CDN URLs routinely do), and `format()`
// is often missing entirely. A single regex over that either mis-splits on a
// comma inside a quoted URL or grows into something nobody can review, so the
// parser below is an explicit scanner: split on top-level commas only (paren
// depth 0, outside quotes, honouring backslash escapes), then read functional
// tokens `name(...)` left to right within each entry.
//
// What it deliberately does NOT handle, so a reader is not misled:
//   - CSS hex escapes (`\26 ` for `&`). Backslash escapes are unescaped only
//     in their `\<char>` form; a hex escape survives as literal text. Font
//     URLs with hex escapes are vanishingly rare and a wrong unescape would
//     be worse than a passthrough.
//   - CSS-wide keywords and `var()` in `src`. A `var()` is left as an opaque
//     URL-less entry; computed style generally resolves these before the rule
//     reaches us anyway.
//   - `tech(...)` (COLRv1, variations…) is parsed as a token and ignored: it
//     narrows which sources a browser will use, but nothing in `Capture`
//     records it, and pretending to model it would be fiction.
//   - `unicode-range`, `font-display`, `font-stretch`, `ascent-override` and
//     friends are not read. `FontDescriptor` has nowhere to put them; M2-5
//     (icon fonts) may need `unicode-range` and can read it from the same
//     rules.

import type { FontFormat, FontStyle } from '../types/capture.js';

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * One entry from a `@font-face` rule's `src` list, in declared order.
 *
 * A `local(...)` entry has `localFamily` set and `url`/`resolvedUrl` null; a
 * `url(...)` entry is the mirror image. Both are kept — a face that is ONLY
 * `local()` names a font already installed on the machine, which is a system
 * font rather than a downloadable one, and that distinction is exactly what
 * `classifyFontFace` (fonts/classify.ts) needs to see.
 */
export type FontFaceSrcEntry = {
  /** The `url(...)` target exactly as authored — possibly relative. Null for `local(...)`. */
  url: string | null;
  /**
   * `url` resolved against the OWNING STYLESHEET's href, falling back to the
   * document base. Resolving against the sheet rather than the document is
   * the whole ballgame for classification: `src: url(inter.woff2)` inside a
   * stylesheet served from a CDN is a CDN font, and resolving it against the
   * document base instead would label it self-hosted — the single most likely
   * real-world misclassification this module can make.
   *
   * Null for a `local(...)` entry, and (rarely) for a `url(...)` entry that
   * could not be resolved at all — see `resolveAgainst`.
   */
  resolvedUrl: string | null;
  /** The family named by a `local(...)` entry, unquoted. Null for `url(...)`. */
  localFamily: string | null;
  /**
   * Normalised to the four formats `FontDescriptor.format` can carry, from
   * the entry's `format()` token when present and from the URL's file
   * extension (or `data:` MIME type) when not. Null when unknown OR when the
   * declared format is real but unrepresentable — `embedded-opentype` (EOT),
   * `svg` and `collection` have no `FontFormat` member, and null is an honest
   * "not one of ours" rather than a guess.
   */
  format: FontFormat | null;
  /** The `format()` token verbatim, lower-cased; null when the entry omitted it. */
  declaredFormat: string | null;
};

/**
 * A `font-weight` range as variable fonts declare it (`font-weight: 100 900`).
 * Non-null on {@link ResolvedFontFace} only when a range was actually
 * declared, so a consumer can tell "this face covers 100–900" from "this face
 * is 400" instead of inferring it from a single collapsed number.
 */
export type FontWeightRange = { min: number; max: number };

/**
 * Whether `document.fonts.check()` corroborated that a family really rendered.
 *
 * Three states, not a boolean, because "we asked and the answer was no" and
 * "nobody could ask" are different facts with different consequences. happy-dom
 * (this package's test environment) does not implement `document.fonts` at
 * all, and a production caller may legitimately not have a checker to hand;
 * collapsing that absence into `false` would mark every genuinely-rendered
 * font as unrendered, which is precisely the kind of confident-and-wrong claim
 * P0-6 exists to prevent.
 */
export type FontRenderCorroboration = 'rendered' | 'not-rendered' | 'not-corroborated';

/**
 * Injected in place of a bare `document.fonts.check(...)` call. Takes a CSS
 * `font` SHORTHAND string (e.g. `'400 16px "Inter"'`), not a family name — see
 * {@link corroborateFontFace}, which builds the shorthand.
 */
export type FontAvailabilityChecker = (fontShorthand: string) => boolean;

/** One `@font-face` rule, parsed. */
export type ResolvedFontFace = {
  /** The `font-family` descriptor, unquoted, in the case the author wrote. */
  family: string;
  /**
   * The `font-weight` descriptor as a single number. For a variable-font
   * range (`100 900`) this is the range's LOWER bound and `weightRange`
   * carries both ends; picking the lower bound rather than, say, the midpoint
   * keeps this field equal to the declared value in the overwhelmingly common
   * single-value case and never invents a weight that was not declared.
   */
  weight: number;
  /** Both ends of a declared range; null when a single weight was declared. */
  weightRange: FontWeightRange | null;
  /** `oblique` is folded into `italic` — see {@link parseFontFaceStyle}. */
  style: FontStyle;
  /** Every `src` entry, in declared order. */
  sources: FontFaceSrcEntry[];
  /**
   * The downloadable entry a modern browser would most likely actually fetch
   * (see {@link pickPreferredSource}), or null when nothing in the face has a
   * fetchable address — a `local()`-only face, or one whose URLs could not be
   * resolved at all. This is the entry `FontDescriptor.sourceUrl`/`format`
   * should be built from, and the entry fonts/classify.ts classifies: a face's
   * ORIGIN must describe the source whose bytes actually arrive, not whichever
   * fallback happens to be declared first.
   *
   * `preferredSource === null` and `classifyFontFace(...) === 'system'` are
   * two spellings of the same fact and are kept in lockstep by
   * {@link isDownloadableSource}; if you change one predicate, change both.
   */
  preferredSource: FontFaceSrcEntry | null;
  /** Absolute href of the stylesheet this rule came from; null for an inline `<style>`. */
  sheetHref: string | null;
  /** Whether the family actually painted. See {@link FontRenderCorroboration}. */
  rendered: FontRenderCorroboration;
};

/** A stylesheet the walk could not read, and why. */
export type InaccessibleStyleSheet = {
  /** The sheet's href, or null for an inline `<style>` (which cannot throw, so this is rare). */
  href: string | null;
  /**
   * The thrown exception's `name` — `'SecurityError'` for the cross-origin
   * case — or `'not-loaded'` for an `@import` whose target sheet is not
   * attached yet. Carried as data so a caller can distinguish "blocked" from
   * "not ready", and so a future unexpected failure mode is visible rather
   * than indistinguishable from CORS.
   */
  reason: string;
};

/** What the walk gave up on, and why. See the file header's "Bounds" section. */
export type FaceWalkLimits = {
  /** Stylesheets never opened because `MAX_STYLESHEETS` was reached. */
  skippedSheets: number;
  /** True when `MAX_RULES_VISITED` ran out mid-walk. */
  ruleBudgetExhausted: boolean;
  /** Grouping/`@import` rules not descended into because `MAX_NESTING_DEPTH` was reached. */
  depthLimitedRules: number;
};

export type FontFaceCollection = {
  faces: ResolvedFontFace[];
  inaccessibleSheets: InaccessibleStyleSheet[];
  limits: FaceWalkLimits;
  /**
   * `@font-face` rules that were reached and read but declared no usable
   * `font-family` or `src`, and were therefore dropped. Reported rather than
   * silently discarded for the same reason `inaccessibleSheets` is: a dropped
   * rule is a font the capture will not know about, and a zero here is a
   * meaningfully stronger statement than an absence of information.
   *
   * A non-zero value means `faces` is missing at least one declaration. See
   * {@link FontFaceCollection.complete} for why that is reported here and not
   * there, and for what a caller wanting "did I see every font declaration"
   * must actually check — and {@link FontFaceCollection.malformedFamilies} for
   * WHICH families a non-zero count actually affects.
   */
  malformedRules: number;
  /**
   * The `font-family` descriptors of the rules counted in `malformedRules`,
   * deduplicated, in first-seen order — but only for rules where that
   * descriptor was itself readable, which is the usual case, since the far
   * more common defect is an unparseable `src`. A rule with no readable
   * `font-family` at all contributes to `malformedRules` and nothing here,
   * because there is no family to name.
   *
   * This exists to make the precise version of the `malformedRules` caveat
   * possible. A caller deciding whether "no rule declares family X" is
   * EVIDENCE (rather than a gap) must not treat a family listed here as
   * absent: a rule for it was reached and dropped. Without this field the only
   * available fix was the coarse one — treat any malformed rule anywhere as
   * poisoning every family on the page — which lets one author typo suppress
   * a correct 'system' verdict for every other family. M2-6 consumes it
   * exactly that way; see orchestrate.ts's `resolveFonts`.
   *
   * Deliberately raw, unnormalised strings: this module does not own family
   * identity normalisation (`normalizeFamilyName` lives in fonts/classify.ts,
   * and importing it here would pull the CSSOM walk into the classification
   * module's orbit for a report field). A caller joining these against its own
   * family names must normalise BOTH sides with the same function it uses
   * everywhere else.
   */
  malformedFamilies: string[];
  /**
   * True when the walk REACHED every stylesheet and every rule it set out to —
   * no sheet was inaccessible and no bound was hit.
   *
   * Read this precisely, because the obvious misreading is dangerous:
   * `complete: true` does NOT mean "`faces` contains every `@font-face` on the
   * page". It means the walk got everywhere it tried to go. A rule that was
   * reached and then found unusable still increments `malformedRules` and is
   * still absent from `faces`, with `complete` staying true.
   *
   * The two are kept apart because they answer different questions and have
   * different blast radii. `complete` is about COVERAGE — whether whole
   * regions of the document went unseen — and it is what
   * `classifyFamily`'s 'system' verdict depends on: a family missing from an
   * incomplete face list may simply live in a cross-origin sheet. A single
   * author typo in one `@font-face` says nothing about coverage, and folding
   * it into `complete` would make one broken rule invalidate the 'system'
   * verdict for every other family on the page.
   *
   * So, concretely, for M2-6: branch on `complete` when deciding whether a
   * NEGATIVE result ("this family has no webfont") can be trusted; check
   * `complete && malformedRules === 0` when claiming the capture saw every
   * font declaration the page has.
   */
  complete: boolean;
};

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

/**
 * Upper bound on entries taken from `document.styleSheets` — the TOP-LEVEL
 * list only. Sheets pulled in by `@import` are not counted against it and can
 * never appear in `limits.skippedSheets`; they are bounded instead by
 * `MAX_NESTING_DEPTH`, by the visited-sheet set, and by the shared
 * `MAX_RULES_VISITED` budget, which is why an import graph cannot use this
 * bound's slack to run away.
 *
 * Real pages sit in the single digits to low dozens of top-level sheets (every
 * `<link>`, every `<style>`, and one per CSS-in-JS runtime, which is where the
 * count actually grows — styled-components and emotion insert one sheet, not
 * one per component). 200 is far beyond any legitimate page while still
 * bounding a pathological one.
 *
 * Downstream consequence: a page past this bound may be missing `@font-face`
 * rules from the skipped sheets. `limits.skippedSheets` records how many were
 * skipped and `complete` goes false. No statistic another module reads is
 * affected — see the file header.
 */
const MAX_STYLESHEETS = 200;

/**
 * Upper bound on CSS rules visited across the WHOLE walk (all sheets, all
 * nesting levels), not per sheet — a per-sheet bound would let a page with 200
 * large sheets multiply its way past any budget. Work per rule is a couple of
 * property reads and a `getPropertyValue` on the rare `@font-face`, so 50,000
 * of them is a small, single-digit-millisecond slice of M2-6's 2-second
 * capture budget, while still stopping a generated multi-hundred-thousand-rule
 * sheet from dominating it.
 *
 * Downstream consequence: identical to `MAX_STYLESHEETS` — coverage only,
 * reported via `limits.ruleBudgetExhausted` and `complete`.
 */
const MAX_RULES_VISITED = 50_000;

/**
 * How deep the walk will descend through nested grouping rules (`@media`,
 * `@supports`, `@layer`, `@container`) and `@import`ed sheets, which share one
 * depth budget because both are ways of nesting rule lists and both can be
 * chained. Four levels is already unusual in hand-written CSS; 8 leaves
 * generous room while making a cyclic or adversarially deep structure
 * impossible to blow the stack with. (An `@import` cycle is caught first by
 * the visited-sheet set, which is the real cycle guard; this bound is the belt
 * to those braces, and is the ONLY guard for grouping-rule nesting, where
 * there is no sheet identity to deduplicate on.)
 *
 * Downstream consequence: coverage only, via `limits.depthLimitedRules`.
 */
const MAX_NESTING_DEPTH = 8;

/**
 * `CSSRule.type` values, hardcoded rather than read off the ambient `CSSRule`
 * global, for exactly the reason sample.ts hardcodes its `NodeFilter`
 * constants: these are fixed values from the CSSOM spec, and hardcoding them
 * keeps this module's runtime behaviour dependent on nothing but the
 * `document` it is handed. `CSSRule.type` is formally deprecated, so each
 * check below pairs it with a structural fallback that works on an engine
 * which has dropped it.
 */
const CSS_RULE_TYPE_IMPORT = 3;
const CSS_RULE_TYPE_FONT_FACE = 5;

/**
 * Which format a modern browser is most likely to actually download, best
 * first. Browsers pick the first `src` entry in a format they support, and
 * every engine that can run this extension supports woff2 — so when a face
 * offers woff2 alongside legacy fallbacks, woff2 is the one whose bytes are
 * on the wire, regardless of declaration order. Order within the legacy tail
 * follows the same "most likely to be the real, complete file" logic.
 */
const FORMAT_PREFERENCE: readonly FontFormat[] = ['woff2', 'woff', 'otf', 'ttf'];

// ---------------------------------------------------------------------------
// `src` scanner
// ---------------------------------------------------------------------------

/**
 * `format()` keywords, mapped onto the four formats `FontDescriptor` can
 * carry. The `-variations` spellings are the deprecated CSS Fonts 4 draft
 * syntax that shipped in the wild before `tech(variations)` replaced it, and
 * they are still common in generated CSS, so they are recognised.
 *
 * Deliberately absent: `embedded-opentype` (EOT), `svg`, and `collection`
 * (TTC). Those are real, well-formed declarations — they simply have no
 * `FontFormat` member, and mapping EOT onto `ttf` (its nearest neighbour)
 * would put a wrong value into a persisted `Capture`. They surface as
 * `format: null` with `declaredFormat` preserving what was actually written.
 */
const FORMAT_KEYWORDS: ReadonlyMap<string, FontFormat> = new Map([
  ['woff2', 'woff2'],
  ['woff2-variations', 'woff2'],
  ['woff', 'woff'],
  ['woff-variations', 'woff'],
  ['truetype', 'ttf'],
  ['truetype-variations', 'ttf'],
  ['opentype', 'otf'],
  ['opentype-variations', 'otf'],
]);

/** File extensions, for the fallback when `format()` is absent. */
const EXTENSION_FORMATS: ReadonlyMap<string, FontFormat> = new Map([
  ['woff2', 'woff2'],
  ['woff', 'woff'],
  ['ttf', 'ttf'],
  ['otf', 'otf'],
]);

/**
 * `data:` URI MIME types. Needed as its own table because the extension
 * fallback cannot work on a data URI at all — a base64 payload is full of
 * characters including `.`, so "text after the last dot" would return
 * garbage rather than nothing, which is worse than no answer.
 */
const DATA_URI_MIME_FORMATS: ReadonlyMap<string, FontFormat> = new Map([
  ['font/woff2', 'woff2'],
  ['application/font-woff2', 'woff2'],
  ['font/woff', 'woff'],
  ['application/font-woff', 'woff'],
  ['font/ttf', 'ttf'],
  ['font/truetype', 'ttf'],
  ['application/x-font-ttf', 'ttf'],
  ['application/x-font-truetype', 'ttf'],
  ['font/otf', 'otf'],
  ['font/opentype', 'otf'],
  ['application/x-font-opentype', 'otf'],
]);

/**
 * Split a `src` value on its top-level commas.
 *
 * "Top-level" means paren depth 0 and outside any quoted string, which is what
 * makes `url("https://cdn.example.com/f.woff2?a=1,2") format("woff2"),
 * local("X")` split into two entries rather than three. Backslash escapes are
 * honoured both inside and outside quotes so an escaped delimiter — legal, if
 * rare, in an unquoted `url()` — does not terminate a token early.
 */
function splitTopLevelCommas(value: string): string[] {
  const pass = scanTopLevelCommas(value);
  const tail = value.slice(pass.tailStart);

  // The tail is a well-formed final entry only if the pass finished balanced.
  // Otherwise it is damaged, and `recoverDamagedTail`'s cruder rule applies.
  const parts = pass.unbalanced
    ? [...pass.parts, ...recoverDamagedTail(tail)]
    : [...pass.parts, tail];

  return parts.map((part) => part.trim()).filter((part) => part.length > 0);
}

type CommaScan = {
  /** Complete entries closed by a top-level comma before input ran out. */
  parts: string[];
  /** Where the final, still-open entry began. */
  tailStart: number;
  /** True when input ran out inside a quoted string or an unclosed `(`. */
  unbalanced: boolean;
};

function scanTopLevelCommas(value: string): CommaScan {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;

  for (let i = 0; i < value.length; i++) {
    const char = value[i];
    if (char === '\\') {
      i++;
      continue;
    }
    if (quote !== null) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '(') {
      depth++;
    } else if (char === ')') {
      if (depth > 0) depth--;
    } else if (char === ',' && depth === 0) {
      parts.push(value.slice(start, i));
      start = i + 1;
    }
  }

  return { parts, tailStart: start, unbalanced: quote !== null || depth > 0 };
}

/**
 * Salvage entries from a `src` tail that ended inside an unterminated quote or
 * an unclosed `(`, by re-splitting it on EVERY comma — quotes and parentheses
 * ignored.
 *
 * This exists because the alternative is failing open. Once a quote is left
 * open, the scanner above cannot see any of the delimiters after it, so a
 * single stray `"` swallows the entire rest of the list:
 *
 *   src: url("broken.woff2), url(/fonts/good.woff2) format("woff2")
 *
 * would yield NO entries at all, and the perfectly valid second source — a
 * real, fetchable font — would vanish along with the broken first one. Losing
 * the damaged entry is correct and unavoidable; losing its healthy neighbour
 * is a silently missing font in the capture, which is the failure mode this
 * project has been bitten by before.
 *
 * The rule is deliberately cruder than the main scanner, and only ever runs on
 * input already known to be malformed. Its known cost: a comma legitimately
 * quoted INSIDE the damaged tail (`url("/f.woff2?a=1,2")`) is split at, so
 * that entry is lost too. It cannot invent a wrong source, though — a fragment
 * survives only if it contains a complete, balanced `url(...)`/`local(...)`,
 * so the worst case is fewer entries, never a fabricated one.
 *
 * Note this is intentionally MORE forgiving than CSS itself: per the Syntax
 * spec an unterminated string consumes to EOF and the whole declaration is
 * dropped, which is why a conformant engine's own `getPropertyValue('src')`
 * should never hand us damaged input. The recovery is for the exported
 * `parseFontFaceSrc`, which the file header offers for re-parsing a stored
 * `src` string that never passed through a browser's parser.
 */
function recoverDamagedTail(tail: string): string[] {
  return tail.split(',');
}

/** One `name(argument)` token, with `argument` still raw (quoted, un-trimmed). */
type FunctionToken = { name: string; argument: string };

/**
 * Read the functional tokens of one `src` entry, left to right.
 *
 * An entry is at most `url(...) format(...) tech(...)` or `local(...)`, but
 * this makes no assumption about which functions appear or in what order — it
 * simply reports every `name(...)` it finds and lets the caller pick out the
 * ones it understands. That keeps an unfamiliar function (a future `tech()`
 * sibling, a vendor extension) from derailing the parse of the rest of the
 * entry.
 *
 * An unbalanced parenthesis stops the scan at that point rather than
 * discarding what came before it, so a truncated declaration still yields
 * whatever complete tokens preceded the damage. Stopping is right HERE
 * because, within a single entry, there is nothing after an unclosed `(` that
 * can be trusted; isolating damage so it does not reach the NEXT entry is
 * {@link recoverDamagedTail}'s job, one level up.
 */
function scanFunctionTokens(entry: string): FunctionToken[] {
  const tokens: FunctionToken[] = [];
  let cursor = 0;

  while (cursor < entry.length) {
    const open = entry.indexOf('(', cursor);
    if (open === -1) break;

    const name = entry.slice(cursor, open).trim().toLowerCase();
    let depth = 1;
    let quote: string | null = null;
    let close = open + 1;

    for (; close < entry.length; close++) {
      const char = entry[close];
      if (char === '\\') {
        close++;
        continue;
      }
      if (quote !== null) {
        if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
      } else if (char === '(') {
        depth++;
      } else if (char === ')') {
        depth--;
        if (depth === 0) break;
      }
    }

    if (depth !== 0) break;
    tokens.push({ name, argument: entry.slice(open + 1, close) });
    cursor = close + 1;
  }

  return tokens;
}

/**
 * Strip one matched pair of surrounding quotes, then undo `\<char>` escapes.
 *
 * Only the `\<char>` form is undone; a CSS hex escape (`\26 `) is left as
 * literal text — see the file header for why a passthrough beats a
 * half-correct unescape here.
 */
function unquote(raw: string): string {
  const trimmed = raw.trim();
  const first = trimmed[0];
  const inner =
    (first === '"' || first === "'") && trimmed.length >= 2 && trimmed.endsWith(first)
      ? trimmed.slice(1, -1)
      : trimmed;
  return inner.replace(/\\(.)/g, '$1');
}

/**
 * Resolve `url` against `base`, returning null rather than throwing when
 * neither works.
 *
 * The two-step fallback matters: if the caller's base URL is itself
 * unparseable (an exotic scheme, an empty string from a caller that had
 * nothing better) a relative URL genuinely cannot be resolved, but an ABSOLUTE
 * one still can — and an absolute URL is the case classification most depends
 * on getting right, so it should not be lost to a bad base.
 */
function resolveAgainst(url: string, base: string): string | null {
  try {
    return new URL(url, base).href;
  } catch {
    try {
      return new URL(url).href;
    } catch {
      return null;
    }
  }
}

/** The `data:` URI's MIME type, lower-cased, or null if this is not a data URI. */
function dataUriMimeType(url: string): string | null {
  if (!url.toLowerCase().startsWith('data:')) return null;
  const afterScheme = url.slice('data:'.length);
  const end = Math.min(
    ...[afterScheme.indexOf(';'), afterScheme.indexOf(',')]
      .filter((index) => index >= 0)
      .concat([afterScheme.length]),
  );
  return afterScheme.slice(0, end).trim().toLowerCase();
}

/**
 * Guess a format from the URL itself, used only when `format()` was omitted.
 *
 * `data:` URIs go through their MIME type (see {@link DATA_URI_MIME_FORMATS});
 * `blob:` URIs carry no type information at all and honestly return null. For
 * everything else this reads the extension of the last path segment, after
 * stripping any query or fragment — a font URL of the shape
 * `/fonts/inter.woff2?v=3` is extremely common and its `?v=3` must not become
 * part of the extension.
 */
function deriveFormatFromUrl(url: string): FontFormat | null {
  const mime = dataUriMimeType(url);
  if (mime !== null) return DATA_URI_MIME_FORMATS.get(mime) ?? null;
  if (url.toLowerCase().startsWith('blob:')) return null;

  const withoutFragment = url.split('#')[0] ?? '';
  const withoutQuery = withoutFragment.split('?')[0] ?? '';
  const lastSegment = withoutQuery.slice(withoutQuery.lastIndexOf('/') + 1);
  const dot = lastSegment.lastIndexOf('.');
  if (dot < 0) return null;
  return EXTENSION_FORMATS.get(lastSegment.slice(dot + 1).toLowerCase()) ?? null;
}

/**
 * Parse a `@font-face` `src` descriptor into its entries, in declared order.
 *
 * `base` is the URL relative references are resolved against — the owning
 * stylesheet's href when it has one, the document base otherwise. See
 * {@link FontFaceSrcEntry.resolvedUrl} for why that distinction is the most
 * consequential line in this file.
 *
 * Exported because it is the piece most worth testing directly, and because a
 * later milestone re-parsing a stored `src` string should not reimplement it.
 */
export function parseFontFaceSrc(src: string, base: string): FontFaceSrcEntry[] {
  const entries: FontFaceSrcEntry[] = [];

  for (const rawEntry of splitTopLevelCommas(src)) {
    const tokens = scanFunctionTokens(rawEntry);
    const urlToken = tokens.find((token) => token.name === 'url');
    const localToken = tokens.find((token) => token.name === 'local');
    const formatToken = tokens.find((token) => token.name === 'format');

    // An entry with neither `url()` nor `local()` carries no source at all —
    // a `var()` that was never substituted, or a malformed fragment. Dropping
    // it is right: keeping an entry whose only honest content is "something
    // unparseable was here" would make every consumer re-handle the case.
    if (!urlToken && !localToken) continue;

    const declaredFormat = formatToken ? unquote(formatToken.argument).toLowerCase() : null;
    const url = urlToken ? unquote(urlToken.argument) : null;
    const resolvedUrl = url !== null && url.length > 0 ? resolveAgainst(url, base) : null;

    // A RECOGNISED `format()` wins outright: the author's declaration is what
    // the browser's own source selection uses, and an extension can disagree
    // with it (a CDN that serves woff2 from a `.woff` path).
    //
    // An UNRECOGNISED one falls through to the URL rather than suppressing it.
    // That distinction matters because `declaredFormat !== null` does not mean
    // "the format is known" — the legacy CSS Fonts 3 multi-value syntax
    // (`format("woff", "truetype")`) and MIME-shaped values (`format("font/
    // woff2")`) are both still common in generated CSS and neither is a
    // keyword this file recognises. Suppressing the fallback for them left the
    // entry with `format: null`, which made it invisible to
    // `FORMAT_PREFERENCE` and quietly downgraded `pickPreferredSource` to
    // declaration order — i.e. a parsing miss turned into a wrong
    // classification two steps later.
    //
    // This is NOT in tension with the deliberate `embedded-opentype`/`svg`/
    // `collection` → null case (see FORMAT_KEYWORDS): those keywords are
    // absent from EXTENSION_FORMATS too (`.eot`, `.svg`, `.ttc`), so the
    // fallback agrees and the answer stays an honest null. The fallback only
    // ever changes the outcome when the URL genuinely knows something the
    // declaration failed to express.
    //
    // The resolved URL is preferred over the authored one for the fallback
    // because resolution strips nothing an extension lives in but does
    // normalise shapes like a protocol-relative `//cdn/x.woff2`.
    const formatSourceUrl = resolvedUrl ?? url;
    const keywordFormat =
      declaredFormat !== null ? (FORMAT_KEYWORDS.get(declaredFormat) ?? null) : null;
    const format =
      keywordFormat ?? (formatSourceUrl !== null ? deriveFormatFromUrl(formatSourceUrl) : null);

    entries.push({
      url,
      resolvedUrl,
      localFamily: localToken ? unquote(localToken.argument) : null,
      format,
      declaredFormat,
    });
  }

  return entries;
}

/**
 * True when an entry names something a caller could actually go and fetch.
 *
 * The predicate is `resolvedUrl`, NOT the authored `url`, and the difference
 * is load-bearing rather than pedantic. Two entries have a `url` that resolves
 * to nothing: `url()` with an empty argument, and a relative `url(x.woff2)`
 * whose base could not be parsed (an `about:blank`/`srcdoc` iframe, or a
 * caller passing `''`). Keying on `url` counted both as downloadable, so
 * `preferredSource` offered a source with no fetchable address — while
 * fonts/classify.ts, which reads `resolvedUrl`, called the very same face
 * `'system'` ("nothing is downloaded"). A face cannot be both, and M3 reading
 * the two fields would either skip a transfer it should do or attempt one it
 * has no URL for.
 *
 * `classify.ts`'s own predicate is written identically on purpose; if either
 * moves, both must.
 */
function isDownloadableSource(entry: FontFaceSrcEntry): boolean {
  return entry.resolvedUrl !== null && entry.resolvedUrl.trim().length > 0;
}

/**
 * The entry whose bytes a modern browser would most likely actually fetch.
 *
 * `local()` entries are excluded outright — they download nothing, so they can
 * never be the source a `FontDescriptor` points at — as is anything else that
 * fails {@link isDownloadableSource}. Among the rest, format preference beats
 * declaration order (see {@link FORMAT_PREFERENCE}); an entry with an unknown
 * format is the last resort, taken in declared order, which is what a browser
 * falls back to when it cannot tell a source's format either.
 */
function pickPreferredSource(sources: readonly FontFaceSrcEntry[]): FontFaceSrcEntry | null {
  const downloadable = sources.filter(isDownloadableSource);
  if (downloadable.length === 0) return null;
  for (const format of FORMAT_PREFERENCE) {
    const match = downloadable.find((entry) => entry.format === format);
    if (match) return match;
  }
  return downloadable[0] ?? null;
}

// ---------------------------------------------------------------------------
// Descriptor normalisation
// ---------------------------------------------------------------------------

/**
 * `@font-face`'s `font-weight` descriptor: a single weight (`400`, `normal`,
 * `bold`) or, for a variable font, a two-value range (`100 900`).
 *
 * Note that this is NOT the same grammar as the `font-weight` PROPERTY that
 * sample.ts normalises — the descriptor has no `bolder`/`lighter` (there is no
 * inherited weight to be relative to inside an `@font-face` block) and does
 * have the range form, which the property does not. Hence a separate parser
 * rather than a shared one; sharing would mean one function accepting two
 * grammars neither of which it fully describes.
 *
 * An absent or unparseable descriptor gives 400, the CSS initial value.
 */
function parseFontFaceWeight(raw: string): { weight: number; weightRange: FontWeightRange | null } {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0 || trimmed === 'normal') return { weight: 400, weightRange: null };
  if (trimmed === 'bold') return { weight: 700, weightRange: null };

  const parts = trimmed.split(/\s+/);
  const numbers = parts.map((part) => Number.parseFloat(part)).filter((n) => Number.isFinite(n));

  const first = numbers[0];
  if (first === undefined) return { weight: 400, weightRange: null };

  const second = numbers[1];
  if (second === undefined) return { weight: first, weightRange: null };

  const min = Math.min(first, second);
  const max = Math.max(first, second);
  return { weight: min, weightRange: { min, max } };
}

/**
 * `oblique` collapses to `italic`.
 *
 * `FontStyle` (types/capture.ts) is `'normal' | 'italic'` — there is no
 * `oblique` member and inventing one here would change a shared, persisted
 * type from a capture-internal module. Of the two available answers, `italic`
 * is right: `oblique` is a slanted rendering of the upright face and is what a
 * browser reaches for when an italic face is requested and none exists, so a
 * capture that says "italic" reproduces the page's appearance. Recording it
 * as `normal` would not. The lossy step is documented here rather than left
 * for a reader to discover from the mapping table.
 */
function parseFontFaceStyle(raw: string): FontStyle {
  const trimmed = raw.trim().toLowerCase();
  return trimmed.startsWith('italic') || trimmed.startsWith('oblique') ? 'italic' : 'normal';
}

// ---------------------------------------------------------------------------
// `document.fonts.check()` corroboration
// ---------------------------------------------------------------------------

/**
 * Quote a family name for use in a CSS `font` shorthand.
 *
 * Always quoted, never conditionally: deciding whether a name is a valid
 * unquoted `<custom-ident>` sequence means implementing CSS's identifier
 * grammar (leading digits, leading hyphens, non-ASCII, escapes), and getting
 * it wrong produces a malformed shorthand — which is the specific failure
 * `document.fonts.check()` punishes by throwing or, worse, quietly returning
 * false. A quoted string accepts any family name, including the ones with
 * spaces and punctuation that break unquoted.
 *
 * The only names this cannot express are the generic keywords (`serif`,
 * `monospace`): quoted, they name a family literally called "serif". That is
 * irrelevant here — this is only ever called with a family from an
 * `@font-face` rule, and a generic keyword is not a legal `font-family`
 * descriptor value.
 */
function quoteFontFamily(family: string): string {
  return `"${family.replace(/["\\]/g, (char) => `\\${char}`)}"`;
}

/**
 * Ask an injected `document.fonts.check()` whether a family actually rendered.
 *
 * The shorthand is built in the order the CSS `font` shorthand requires —
 * `font-style font-weight font-size font-family` — with an explicit `16px`
 * because `font-size` and `font-family` are the two REQUIRED components; a
 * shorthand missing either is invalid and `check()` throws `SyntaxError` on
 * it. The size is arbitrary as far as the answer goes (availability does not
 * vary with size) and is not derived from the page, so it is stated as a
 * constant rather than threaded through as a parameter that would suggest it
 * mattered.
 *
 * `check` is optional and its absence means `'not-corroborated'`, never
 * `'not-rendered'` — see {@link FontRenderCorroboration}. A throwing checker
 * is treated the same way: an exception means the question could not be
 * answered, which is not evidence about the font.
 *
 * A caveat worth stating plainly: `check()` answers "is a font matching this
 * shorthand available and loaded", which is not quite "this family painted
 * the glyphs on screen". A face that loaded but is used by no element still
 * reports as rendered. That is as close as the platform gets, and it is
 * strictly better than the declared stack alone — but `'rendered'` should be
 * read as "this family was available to render", not as proof of a painted
 * glyph.
 */
export function corroborateFontFace(
  face: { family: string; weight: number; style: FontStyle },
  check?: FontAvailabilityChecker,
): FontRenderCorroboration {
  if (!check) return 'not-corroborated';

  // A control character cannot be expressed in a CSS string without the hex
  // escape form, so rather than emit a shorthand that is guaranteed malformed,
  // decline to answer. Reachable only from a pathological `font-family`
  // descriptor, but "declined" is the honest outcome, not "not rendered".
  // biome-ignore lint/suspicious/noControlCharactersInRegex: detecting them is the point
  if (/[\u0000-\u001f\u007f]/.test(face.family)) return 'not-corroborated';

  const stylePrefix = face.style === 'italic' ? 'italic ' : '';
  const shorthand = `${stylePrefix}${face.weight} 16px ${quoteFontFamily(face.family)}`;

  try {
    return check(shorthand) ? 'rendered' : 'not-rendered';
  } catch {
    return 'not-corroborated';
  }
}

// ---------------------------------------------------------------------------
// CSSOM walk
// ---------------------------------------------------------------------------

/**
 * True for a `@font-face` rule.
 *
 * Deliberately not `rule instanceof CSSFontFaceRule`: that reads an ambient
 * global (against this package's boundary rule) AND is not universally safe —
 * happy-dom, for instance, defines `CSSFontFaceRule` but not `CSSImportRule`,
 * so the same pattern applied consistently would throw a `ReferenceError` in
 * the test environment. The deprecated-but-universally-implemented numeric
 * `type` is the primary check; the structural fallback (a style block, no
 * selector, a non-empty `src`) covers an engine that has dropped `type`, and
 * the `src` requirement keeps it from matching the other selector-less
 * style-block rules — `@page`, `@property`, `@viewport` — none of which
 * declare `src`.
 */
function isFontFaceRule(rule: CSSRule): rule is CSSFontFaceRule {
  const candidate = rule as { type?: unknown; style?: unknown; selectorText?: unknown };
  const style = candidate.style as CSSStyleDeclaration | undefined;
  if (!style || typeof style.getPropertyValue !== 'function') return false;
  if (candidate.type === CSS_RULE_TYPE_FONT_FACE) return true;
  return candidate.selectorText === undefined && style.getPropertyValue('src').trim().length > 0;
}

/**
 * The imported sheet behind an `@import` rule, plus the href it names.
 *
 * An imported sheet is subject to exactly the same cross-origin throw as a
 * top-level one — `@import url(https://use.typekit.net/x.css)` is a very
 * ordinary way to load fonts — so it is walked through the same
 * {@link walkStyleSheet} and gets the same per-sheet catch, rather than being
 * treated as a special case.
 */
function asImportRule(
  rule: CSSRule,
): { href: string | null; styleSheet: CSSStyleSheet | null } | null {
  const candidate = rule as { type?: unknown; href?: unknown; styleSheet?: unknown };
  const href = readSafely(
    () => (typeof candidate.href === 'string' && candidate.href.length > 0 ? candidate.href : null),
    null,
  );
  const looksLikeImport =
    readSafely(() => candidate.type === CSS_RULE_TYPE_IMPORT, false) || href !== null;
  if (!looksLikeImport) return null;
  return {
    href,
    // `CSSImportRule.styleSheet` is the second CSSOM getter that can guard a
    // cross-origin resource, so it gets the same treatment as `cssRules`
    // rather than being trusted to return quietly — see {@link readSafely}.
    styleSheet: readSafely(
      () => (candidate.styleSheet as CSSStyleSheet | null | undefined) ?? null,
      null,
    ),
  };
}

/**
 * The nested rule list of a grouping rule (`@media`, `@supports`, `@layer`,
 * `@container`), or null.
 *
 * Purely structural — "has a `cssRules` list" — which also matches a plain
 * style rule carrying CSS Nesting children, since `CSSStyleRule` extends
 * `CSSGroupingRule` in current engines. Descending into those costs a little
 * rule budget and finds nothing (`@font-face` cannot be nested inside a style
 * rule), which is the right trade: the alternative is enumerating grouping
 * rule types and silently missing whichever at-rule ships next.
 */
function asGroupingRuleList(rule: CSSRule): CSSRuleList | null {
  const candidate = rule as { cssRules?: unknown };
  const rules = candidate.cssRules as CSSRuleList | undefined;
  return rules && typeof rules.length === 'number' ? rules : null;
}

/**
 * Perform a CSSOM property read that a hostile or guarded object could make
 * throw, falling back rather than propagating.
 *
 * `resolveFontFaces` promises never to throw for a stylesheet it cannot read.
 * `cssRules` is the getter that actually throws on today's engines, but a
 * promise that holds only because the OTHER reads happen to be safe is true by
 * accident, not by construction — and `sheet.disabled`, `sheet.href` and
 * `CSSImportRule.styleSheet` sit on the same objects behind the same
 * same-origin machinery. Wrapping them costs a closure on a path that runs
 * once per sheet (not once per rule) and turns the promise into something the
 * code enforces.
 */
function readSafely<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** The thrown value's `name`, without assuming a `DOMException` global exists. */
function describeThrown(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'name' in error) {
    const name = (error as { name: unknown }).name;
    if (typeof name === 'string' && name.length > 0) return name;
  }
  return 'Error';
}

/** A sheet's href as a non-empty string or null (happy-dom reports `undefined`; browsers, `null`). */
function normalizeHref(href: string | null | undefined): string | null {
  return typeof href === 'string' && href.length > 0 ? href : null;
}

type WalkContext = {
  documentBaseUrl: string;
  check: FontAvailabilityChecker | undefined;
  faces: ResolvedFontFace[];
  inaccessibleSheets: InaccessibleStyleSheet[];
  /** Cycle guard for `@import` graphs, which are allowed to be cyclic. */
  visitedSheets: Set<CSSStyleSheet>;
  rulesRemaining: number;
  ruleBudgetExhausted: boolean;
  depthLimitedRules: number;
  malformedRules: number;
  /** Deduplicated, insertion-ordered — see `FontFaceCollection.malformedFamilies`. */
  malformedFamilies: Set<string>;
};

function collectFace(
  rule: CSSFontFaceRule,
  base: string,
  sheetHref: string | null,
  context: WalkContext,
): void {
  const declaration = rule.style;
  const family = unquote(declaration.getPropertyValue('font-family'));
  const rawSrc = declaration.getPropertyValue('src').trim();

  // A dropped rule is recorded BY FAMILY wherever the family is readable, not
  // just counted. `font-family` and `src` fail independently: the overwhelmingly
  // common defect is an `src` this parser cannot use (an unsubstituted `var()`,
  // a truncated declaration) on a rule whose family name is perfectly legible.
  // Counting those without naming them forces every consumer into the coarse
  // "any malformed rule poisons the whole page" reading — see
  // `FontFaceCollection.malformedFamilies`.
  if (family.length === 0 || rawSrc.length === 0) {
    context.malformedRules++;
    if (family.length > 0) context.malformedFamilies.add(family);
    return;
  }

  const sources = parseFontFaceSrc(rawSrc, base);
  if (sources.length === 0) {
    context.malformedRules++;
    context.malformedFamilies.add(family);
    return;
  }

  const { weight, weightRange } = parseFontFaceWeight(declaration.getPropertyValue('font-weight'));
  const style = parseFontFaceStyle(declaration.getPropertyValue('font-style'));

  context.faces.push({
    family,
    weight,
    weightRange,
    style,
    sources,
    preferredSource: pickPreferredSource(sources),
    sheetHref,
    rendered: corroborateFontFace({ family, weight, style }, context.check),
  });
}

function walkRuleList(
  rules: CSSRuleList,
  base: string,
  sheetHref: string | null,
  context: WalkContext,
  depth: number,
): void {
  for (let i = 0; i < rules.length; i++) {
    if (context.rulesRemaining <= 0) {
      context.ruleBudgetExhausted = true;
      return;
    }
    context.rulesRemaining--;

    // Indexed access rather than `.item(i)`: both are specified on
    // `CSSRuleList`/`StyleSheetList`, but happy-dom implements only the
    // indexed getter, and indexing is the form every real engine supports too.
    const rule = rules[i];
    if (!rule) continue;

    if (isFontFaceRule(rule)) {
      collectFace(rule, base, sheetHref, context);
      continue;
    }

    const imported = asImportRule(rule);
    if (imported) {
      if (depth >= MAX_NESTING_DEPTH) {
        context.depthLimitedRules++;
        continue;
      }
      if (imported.styleSheet) {
        walkStyleSheet(imported.styleSheet, context, depth + 1);
      } else {
        // An `@import` whose sheet is not attached: still loading, or it
        // failed. Either way its `@font-face` rules are invisible to us, which
        // is the same coverage gap a cross-origin sheet is and is reported the
        // same way rather than silently dropped.
        //
        // `CSSImportRule.href` is the AUTHORED string and may be relative
        // (`@import "sub/late.css"`), so it is resolved against the importing
        // sheet's own base — every other `inaccessibleSheets` entry carries an
        // absolute href, and a caller listing "fonts I could not see" should
        // not have to work out which entries are relative to what.
        context.inaccessibleSheets.push({
          href:
            imported.href === null ? null : (resolveAgainst(imported.href, base) ?? imported.href),
          reason: 'not-loaded',
        });
      }
      continue;
    }

    const nested = asGroupingRuleList(rule);
    if (nested) {
      if (depth >= MAX_NESTING_DEPTH) {
        context.depthLimitedRules++;
        continue;
      }
      walkRuleList(nested, base, sheetHref, context, depth + 1);
    }
  }
}

function walkStyleSheet(sheet: CSSStyleSheet, context: WalkContext, depth: number): void {
  if (context.visitedSheets.has(sheet)) return;
  context.visitedSheets.add(sheet);

  // Read the href BEFORE anything that can bail out, so the cross-origin
  // report below can name the sheet it could not read. Relative `src` URLs
  // resolve against the STYLESHEET, not the document — see
  // `FontFaceSrcEntry.resolvedUrl`. `sheet.href` is specified to be absolute
  // already, but it is re-resolved against the document base defensively so a
  // non-conformant or synthetic sheet cannot poison every URL beneath it, and
  // so that every href this module reports is absolute.
  const declaredHref = readSafely(() => normalizeHref(sheet.href), null);
  const resolvedHref =
    declaredHref === null
      ? null
      : (resolveAgainst(declaredHref, context.documentBaseUrl) ?? declaredHref);
  const base = resolvedHref ?? context.documentBaseUrl;

  // A disabled sheet's rules do not apply, so its `@font-face` declarations
  // never produced a rendered font. Including them would put fonts into a
  // capture that the page demonstrably did not use — the opposite of this
  // module's job. Deliberate call, not an oversight. A throwing `disabled`
  // falls back to "not disabled" so the sheet still reaches `cssRules` and is
  // reported there, rather than vanishing without a trace.
  if (readSafely(() => sheet.disabled === true, false)) return;

  let rules: CSSRuleList | null;
  try {
    rules = sheet.cssRules;
  } catch (error) {
    context.inaccessibleSheets.push({ href: resolvedHref, reason: describeThrown(error) });
    return;
  }
  if (!rules) return;

  walkRuleList(rules, base, resolvedHref, context, depth);
}

/**
 * Walk a document's stylesheets and resolve every `@font-face` rule it can
 * reach.
 *
 * `document` is injected rather than read off a global (the core-boundary
 * rule; see sample.ts's header). `documentBaseUrl` defaults to the injected
 * document's own `baseURI` — which a production caller gets for free by
 * omitting the argument, exactly as sample.ts's `getBoundingRect` default
 * works — and is overridable because happy-dom pins `baseURI` to its
 * configured URL, and because the whole relative-URL-resolution behaviour is
 * only testable if the base can be chosen. `checkFontAvailability` has NO
 * default: `document.fonts` is absent in happy-dom, and a default that threw
 * there would be worse than an explicit opt-in. Production callers should pass
 * `(shorthand) => document.fonts.check(shorthand)`; without it every face
 * reports `rendered: 'not-corroborated'`.
 *
 * Never throws for a stylesheet it cannot read. See the file header for the
 * cross-origin contract and for what `limits`/`complete` mean.
 */
export function resolveFontFaces(
  document: Document,
  documentBaseUrl: string = document.baseURI,
  checkFontAvailability?: FontAvailabilityChecker,
): FontFaceCollection {
  const context: WalkContext = {
    documentBaseUrl,
    check: checkFontAvailability,
    faces: [],
    inaccessibleSheets: [],
    visitedSheets: new Set<CSSStyleSheet>(),
    rulesRemaining: MAX_RULES_VISITED,
    ruleBudgetExhausted: false,
    depthLimitedRules: 0,
    malformedRules: 0,
    malformedFamilies: new Set<string>(),
  };

  const sheets = document.styleSheets;
  const walkable = Math.min(sheets.length, MAX_STYLESHEETS);
  for (let i = 0; i < walkable; i++) {
    const sheet = sheets[i];
    if (sheet) walkStyleSheet(sheet, context, 0);
  }

  const limits: FaceWalkLimits = {
    skippedSheets: Math.max(0, sheets.length - walkable),
    ruleBudgetExhausted: context.ruleBudgetExhausted,
    depthLimitedRules: context.depthLimitedRules,
  };

  return {
    faces: context.faces,
    inaccessibleSheets: context.inaccessibleSheets,
    limits,
    malformedRules: context.malformedRules,
    malformedFamilies: [...context.malformedFamilies],
    complete:
      context.inaccessibleSheets.length === 0 &&
      limits.skippedSheets === 0 &&
      !limits.ruleBudgetExhausted &&
      limits.depthLimitedRules === 0,
  };
}

// ---------------------------------------------------------------------------
// Design note: what this module deliberately does not do
// ---------------------------------------------------------------------------
//
// - No origin classification. That is fonts/classify.ts, which consumes
//   `FontFaceSrcEntry.resolvedUrl` plus the document's origin. Split because
//   classification is a pure string/URL judgement with no DOM in it, and
//   keeping it out of the CSSOM walk means it can be tested (and revised —
//   the CDN list will need revising) without a document.
// - No `FontDescriptor` construction. `id` hashing, `isIconFont` (M2-5),
//   `commercial`, and `transfer` (M2-6, byte fetching) all need inputs this
//   module does not have. `preferredSource` is the join point.
// - No deduplication or merging of faces across rules. See the file header.
// - No media-query evaluation. An `@font-face` inside `@media print`, or in a
//   `<link media="print">` sheet, is collected exactly like any other — this
//   module reports what the CSSOM declares, and deciding whether a media
//   condition currently matches would need `matchMedia`, i.e. a global this
//   package must not reach for. `rendered` is the honest counterweight: a
//   print-only face on a screen render reports `'not-rendered'` when a checker
//   is supplied. Known gap when one is not.
// - No `unicode-range`, `font-display`, `font-stretch`, `size-adjust`, or
//   metric-override descriptors. `FontDescriptor` has nowhere to put them.
//   M2-5's icon-font detection will want `unicode-range` (PUA codepoints) and
//   should read it from `CSSFontFaceRule.style` the same way this file reads
//   `src` — it is one `getPropertyValue` away, deliberately left for the task
//   that has a use for it rather than added speculatively.
// - No adoptedStyleSheets / shadow-root stylesheets. `document.styleSheets`
//   does not include a shadow root's `adoptedStyleSheets`, so a web component
//   that declares its own `@font-face` inside shadow DOM is invisible here.
//   Reaching those means walking every shadow root in the document, which is a
//   traversal problem (and a cost problem) of its own; it is a real gap, and
//   it is called out here rather than left to be discovered. It is also not
//   silent in practice for the common case, since such a font still shows up
//   in `sampleDocument`'s computed families.
