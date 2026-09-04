// SPDX-License-Identifier: GPL-3.0-or-later
// Icon-font detection (M2-5). SPEC.md §6.3, point 5 calls this "the single
// highest-leverage detail in the whole spec": miss an icon font and every
// icon on the page renders as tofu (□□□), which is what a stranger sees when
// they judge whether this extension is broken.
//
// ---------------------------------------------------------------------------
// Why this module is bidirectional
// ---------------------------------------------------------------------------
//
// SPEC §6.3 only covers not *stealing* the source page's icon font. It does
// not cover not *clobbering* the target page's — and per design doc §7.3 that
// second case is the one that actually produces the wall of tofu: a broad
// `font-family` override with `!important` hits the target's own
// `<i class="fa">` elements regardless of what the SOURCE page used. So icon
// detection runs in both directions, from this one module:
//
//   - Capture (M2-6) excludes detected families from the token set. It mostly
//     wants the cheap, pure, name-only predicate ({@link isDenylistedIconFamily})
//     applied to already-sampled `TypeToken.family` values, plus the scan's
//     family set for the long tail.
//   - Apply (M4-3) scans the TARGET page ({@link scanIconFonts}) before
//     generating the stylesheet, and emits higher-specificity restoration
//     rules for whatever it finds.
//
// Those are different enough that this module exports two things rather than
// one: a pure `string -> boolean` predicate with no DOM anywhere near it, and
// a bounded DOM scan that layers the Private Use Area heuristic on top of the
// same predicate.
//
// Core-boundary rule (design doc §3, and see sample.ts's header for the full
// explanation): no `chrome.*`/`browser.*`, and no reaching for the global
// `document`/`window`/`getComputedStyle`. `document` and a style reader are
// injected function arguments — the same idiom as
// `sampleDocument(document, getComputedStyle, getBoundingRect)` — which is
// what lets this run under Vitest with no real browser. `pnpm guard:core`
// enforces the first half; biome.json's `noRestrictedGlobals` override for
// `packages/core/src/**` enforces the second.
//
// ---------------------------------------------------------------------------
// Layer 1 — the denylist, and why matching is anchored rather than substring
// ---------------------------------------------------------------------------
//
// Real family names arrive in every spelling a font vendor ever shipped:
// `"Font Awesome 6 Free"`, `"FontAwesome"`, `"font awesome 5 pro"`,
// `"FontAwesome5Free-Solid"`, `"fa-solid-900"`, `"Material Icons Outlined"`,
// `"Material Symbols Rounded"`. {@link normalizeIconFamilyStem} folds all of them
// onto a small stem by lowercasing, unquoting, splitting compound spellings
// (`FontAwesome` -> `font awesome`, `FontAwesome5Free` -> `font awesome 5
// free`), collapsing `-`/`_`/whitespace, and dropping version numbers and
// style qualifiers (Free/Pro/Solid/Regular/Brands/Outlined/Rounded/Sharp/
// Filled/Two Tone/...). Matching is then EQUALITY against a denylist stem,
// compared with all spaces removed so `"remixicon"` and `"Remix Icon"` land
// on the same key.
//
// Substring matching (`name.includes('feather')`) is the trap here, and it
// fails in both directions:
//   - `"Lucida Grande"` must not match `lucide`, and `"Phosphorus"` must not
//     match `phosphor` — a bare `includes()` over a stem list gets the second
//     one wrong immediately.
//   - `"Symbols"` and `"Icons"` are ordinary English words that appear in
//     plenty of text-face names; as bare substrings they would flag anything
//     called `"Symbola"`, `"Iconic Slab"`, and so on.
// Equality on the normalised stem gets all of those right. The cost is that
// the denylist must carry each genuinely-distinct real-world family name as
// its own entry (both `glyphicons` and `glyphicons halflings`, for instance)
// rather than relying on one substring to cover a family; that is a
// maintenance cost paid deliberately, and `ICON_FONT_DENYLIST`'s comment says
// how to pay it.
//
// The one name-matching case that cannot be solved by any amount of care:
// `"Feather"` is both a well-known icon set and a perfectly plausible display
// typeface name. It is on the denylist because SPEC names it, so a display
// face literally called `"Feather"` is a KNOWN false positive — see the
// asymmetry argument under "Which way to err" below, and the test that pins
// this behaviour so it is a decision rather than a surprise.
//
// ---------------------------------------------------------------------------
// Layer 2 — the Private Use Area heuristic, and the numbers behind it
// ---------------------------------------------------------------------------
//
// The denylist cannot cover the long tail (a site's own `AcmeGlyphs.woff2`),
// so the scan also looks at what characters each family is actually asked to
// render. Icon fonts map their glyphs into the Unicode Private Use Area:
// U+E000-U+F8FF (BMP), U+F0000-U+FFFFD (plane 15) and U+100000-U+10FFFD
// (plane 16). {@link isPrivateUseCodepoint} tests all three.
//
// Codepoints, not UTF-16 code units: this module iterates strings with
// `for...of` (which yields whole codepoints) and never indexes `charCodeAt`.
// A plane-15 icon at U+F0100 is the surrogate pair D840/DD00 in UTF-16, and
// NEITHER surrogate falls in U+E000-U+F8FF, so a `charCodeAt` loop would
// silently miss every supplementary-plane icon font. There is a test for
// exactly this.
//
// "Any PUA codepoint present" would be a disastrous rule, and this module
// does not use it. Legitimate TEXT faces ship PUA glyphs all the time: Apple's
// logo at U+F8FF, ligature/small-cap variants in older webfonts, and
// scholarly/linguistic text that encodes characters Unicode has not
// standardised. So the heuristic is a RATIO with a minimum sample FLOOR:
//
//   PUA_CHARACTER_RATIO           = 0.5   (of non-whitespace sampled codepoints)
//   MIN_ICON_GLYPH_RUN_ELEMENTS   = 3     (the floor, counted in ELEMENTS)
//   ICON_GLYPH_RUN_MAX_CODEPOINTS = 4     (what counts as a "glyph run")
//
// A family is flagged only if it has at least 3 "glyph run" elements — an
// element whose entire visible text is 1-4 codepoints and every one of them
// is PUA, i.e. the `<i></i>` shape icon markup actually has — AND at
// least half of all the codepoints ever seen under that family are PUA.
// Whitespace counts on neither side of the ratio and is ignored inside a
// glyph run, so an icon element survives pretty-printed markup, a trailing
// space, and the `&nbsp;` authors put between two stacked icons.
// Worked through the cases on both sides of the line:
//
//   - Font Awesome-shaped page: 40 empty `<i>` elements, one PUA codepoint
//     each. glyph runs 40 >= 3; ratio 40/40 = 1.00 >= 0.50. FLAGGED.
//   - The acceptance criterion's false positive: a body face used for 40,000
//     characters of prose (about 34,000 once inter-word spaces are dropped)
//     that also renders the Apple logo (U+F8FF) in three one-character
//     `<span>`s. Glyph runs 3, which CLEARS the floor — the floor alone would
//     flag it. Ratio 3/34,003 = 0.00009, nowhere near 0.50. NOT FLAGGED.
//     This is why the ratio exists.
//   - A one-off decorative PUA bullet in a single `<span>`: glyph runs 1 < 3.
//     NOT FLAGGED. This is why the floor exists — without it, a family whose
//     only sampled character happened to be that bullet would score a ratio
//     of 1.00.
//   - Legacy PUA-encoded TEXT (an academic Sinhala/Klingon/medievalist face
//     whose whole alphabet lives in the PUA): ratio 1.00, but its text comes
//     in ordinary sentence-length runs, so glyph runs 0 < 3. NOT FLAGGED.
//     This is why a glyph run is capped at 4 codepoints rather than being
//     "any all-PUA element".
//   - An icon family that also renders a few short labels (a toolbar with
//     `font-family: AcmeGlyphs, Inter` where 12 children are icons and 2 are
//     6-character labels): ratio 12/24 = 0.50, exactly at the threshold.
//     FLAGGED. This case is why the ratio is 0.5 and not 0.9: at 0.9 this
//     page tofus.
//
// Why 0.5 and not lower (0.2, say): a family that is mostly ordinary text IS
// a text face, whatever else it also draws. "More than half the characters
// this family was asked to render are private-use" is the weakest claim that
// still means "this family's job is drawing glyphs, not words".
//
// Why the floor is counted in ELEMENTS and not in characters: the brief's
// framing ("95% PUA across 200 characters") suggests a character floor, and
// that was rejected because icon text is pathologically short — one codepoint
// per element. A 200-character floor would mean "this page must contain 200
// icons before we believe it has an icon font", which misses a header with
// six icons entirely, and missing it is tofu. Counting independent ELEMENTS
// keeps the floor's real purpose (don't conclude anything from one stray
// character) without requiring an implausible volume of evidence. 3 is the
// smallest count that is not "a one-off"; 10 would already miss real,
// small pages.
//
// ---------------------------------------------------------------------------
// Which way to err
// ---------------------------------------------------------------------------
//
// The two failure modes are NOT symmetric, and every threshold above is
// tuned with that in mind:
//   - False negative (a real icon family not detected): on apply, the
//     target's icons become tofu — SPEC P0-4 fails and the product looks
//     broken. On capture, an icon family leaks into the token set and the
//     target page gets text set in an icon font, which is worse than tofu.
//   - False positive (a text family wrongly detected): on capture, one real
//     family is dropped from the tokens, so the applied typography is less
//     faithful. On apply, one family on the target page is preserved that
//     didn't need preserving — the page keeps its own font for that text.
// A false positive degrades fidelity; a false negative breaks the page. So
// where a judgement call is close (dropping weight-ish qualifiers such as
// `Light`/`Thin`, keeping bare `feather` on the denylist, a 0.5 rather than
// 0.9 ratio), this module errs toward detecting.

// ---------------------------------------------------------------------------
// Injected DOM access — see the core-boundary note in the file header
// ---------------------------------------------------------------------------

/** The two pseudo-elements that can carry `content` glyphs. */
export type PseudoElementSelector = '::before' | '::after';

/**
 * The subset of a resolved computed style this module reads. Narrower than
 * the real `CSSStyleDeclaration` for the same two reasons `ComputedTextStyle`
 * in sample.ts is narrower: a real `getComputedStyle()` result satisfies this
 * structurally with no adapter at the call site, and a test can hand back a
 * plain object literal.
 */
export type IconComputedStyle = {
  fontFamily: string;
  /**
   * The computed `content` value, read only for `::before`/`::after`. A real
   * browser resolves CSS escapes at computed-value time, so
   * `content: "\f019"` is reported as a quoted string containing the literal
   * U+F019 character — this module therefore does NOT unescape `\XXXX`
   * sequences itself (see {@link pseudoContentText}). On the element itself
   * this is `'normal'` and is ignored.
   */
  content: string;
};

/**
 * Injected in place of a bare `getComputedStyle(element, pseudoElement)`
 * global call. `pseudoElement` is `null` for the element itself.
 *
 * A production caller passes
 * `(element, pseudo) => window.getComputedStyle(element, pseudo)`; the real
 * `CSSStyleDeclaration` it returns satisfies {@link IconComputedStyle}
 * structurally. There is deliberately no default value (unlike sample.ts's
 * `getBoundingRect`): the default would have to close over the global
 * `getComputedStyle`, which is exactly what the core-boundary rule forbids.
 */
export type IconFontStyleReader = (
  element: Element,
  pseudoElement: PseudoElementSelector | null,
) => IconComputedStyle;

// ---------------------------------------------------------------------------
// Layer 1: the maintained denylist
// ---------------------------------------------------------------------------

/**
 * Known icon families, as NORMALISED STEMS (the output of
 * {@link normalizeIconFamilyStem}), sorted alphabetically. Matching is equality
 * after normalisation, with spaces removed on both sides — see the file
 * header for why substring matching is not used.
 *
 * The families here are exactly the ones design doc §7.3 enumerates: Font
 * Awesome, Material Icons and Symbols, Remix, Phosphor, Bootstrap Icons,
 * Ionicons, Feather, Octicons, Lucide, Glyphicons, Typicons, dashicons.
 * Several need more than one entry because the shipped `font-family` name is
 * not just the product name (`Glyphicons Halflings` is what Bootstrap 3
 * declares; `fa-solid-900` is the FA6 webfont's own internal name).
 *
 * ## How to add an entry
 *
 * 1. Get the family name as it appears in a real `@font-face` `font-family`
 *    descriptor or a computed `font-family` on a real page — NOT the icon
 *    set's marketing name. `"Feather Icons"` the product ships as
 *    `font-family: feather`.
 * 2. Run it through {@link normalizeIconFamilyStem} and add THAT string here, in
 *    alphabetical order. If normalisation already folds it onto an existing
 *    entry (`"Material Icons Two Tone"` -> `material icons`), no entry is
 *    needed — add a test case instead.
 * 3. Check it against the near-miss tests in icon-fonts.test.ts: an entry
 *    that is also a plausible text-face name (`feather` is the standing
 *    example) needs an explicit note here and a test pinning the tradeoff.
 *
 * ## What is deliberately NOT here
 *
 * Every other icon font in existence — Fontello, Themify, Elusive, Weather
 * Icons, Simple Line Icons, Nucleo, Streamline, and the thousands of
 * site-specific `icons.woff2` builds. That is the long tail the PUA heuristic
 * exists to catch, and an entry with no evidence behind it is a liability:
 * each one is a name that can collide with a real text face. Add a name here
 * only when a real page has been seen using it.
 */
export const ICON_FONT_DENYLIST: readonly string[] = [
  'bootstrap icons',
  'dashicons',
  // The FA6 webfont files declare themselves as `fa-solid-900`,
  // `fa-brands-400`, `fa-regular-400`; normalisation strips the digits and
  // the style qualifier, leaving a bare `fa`. Kept despite being only two
  // characters because equality matching makes it safe — it flags a family
  // named exactly "FA"/"Fa"/"fa" and nothing else.
  'fa',
  // KNOWN FALSE-POSITIVE RISK: also a plausible display-typeface name. Kept
  // because SPEC names Feather and because a false positive costs fidelity
  // while a false negative costs tofu — see "Which way to err" in the file
  // header.
  'feather',
  'font awesome',
  'glyphicons',
  // Bootstrap 3's actual declared family, which does not normalise onto the
  // bare `glyphicons` stem above ("halflings" is not a style qualifier).
  'glyphicons halflings',
  'ionicons',
  'lucide',
  'lucide icons',
  'material icons',
  'material symbols',
  'octicons',
  'phosphor',
  // Ships as `font-family: remixicon`; the stem's space is irrelevant because
  // matching removes spaces from both sides.
  'remix icon',
  'typicons',
];

/**
 * Tokens dropped from a family name before matching: style/weight/variant
 * qualifiers that vendors append to one underlying family. `"Font Awesome 6
 * Free"`, `"Font Awesome 6 Brands"` and `"Font Awesome 6 Pro"` are the same
 * icon set; `"Material Icons Outlined"`, `"Material Icons Round"` and
 * `"Material Icons Two Tone"` likewise.
 *
 * The weight-ish entries (`light`, `thin`, `bold`, `black`) are the load-bearing
 * risk: they exist for Phosphor, which really does ship `Phosphor-Light` and
 * `Phosphor-Thin` as separate families, and their presence means a display
 * face called `"Feather Light"` normalises onto the `feather` stem and gets
 * flagged. That is the "Which way to err" tradeoff taken knowingly — missing
 * `Phosphor-Thin` on a target page is tofu; over-preserving a display face is
 * a fidelity loss. There is a test pinning both halves.
 *
 * Deliberately NOT here: `icons`, `icon`, `symbols`, `font`, `awesome`,
 * `material`. Those are load-bearing parts of real stems (`material icons`,
 * `font awesome`), and dropping them would collapse distinct families onto
 * each other.
 */
const FAMILY_QUALIFIERS: ReadonlySet<string> = new Set([
  'black',
  'bold',
  'brands',
  'duotone',
  'fill',
  'filled',
  'free',
  'italic',
  'light',
  'line',
  'normal',
  'oblique',
  'outline',
  'outlined',
  'pro',
  'regular',
  'round',
  'rounded',
  'sharp',
  'solid',
  'thin',
  'tone',
  'two',
  'webfont',
]);

/**
 * CSS generic family keywords and global values. These never identify a real
 * face, so text rendered under a stack that resolves to one of them is
 * attributed to no family at all rather than to a fake one called
 * "sans-serif". Compared against the raw (unquoted, lowercased) stack entry
 * rather than the normalised stem, since normalisation would turn
 * `sans-serif` into `sans serif`.
 */
const GENERIC_FAMILIES: ReadonlySet<string> = new Set([
  '-apple-system',
  'blinkmacsystemfont',
  'cursive',
  'emoji',
  'fangsong',
  'fantasy',
  'inherit',
  'initial',
  'math',
  'monospace',
  'none',
  'revert',
  'sans-serif',
  'serif',
  'system-ui',
  'ui-monospace',
  'ui-rounded',
  'ui-sans-serif',
  'ui-serif',
  'unset',
]);

/**
 * Insert separators at the boundaries inside a compound spelling, so that
 * `FontAwesome` -> `Font Awesome` and `FontAwesome5Free` -> `Font Awesome 5
 * Free`. Without this, the version number and the `Free`/`Solid` qualifier
 * stay glued to the stem and no amount of token filtering can reach them.
 *
 * Only lower-to-upper and letter-to-digit boundaries are split. An all-caps
 * spelling (`FONTAWESOME`) has no boundary to find, which is why matching
 * additionally compares with spaces removed — that spelling normalises to the
 * single token `fontawesome`, which compares equal to the `font awesome`
 * stem once both sides lose their spaces.
 */
function splitCompoundSpelling(raw: string): string {
  return raw
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([A-Za-z])/g, '$1 $2');
}

function isDigitsOnly(token: string): boolean {
  return /^[0-9]+$/.test(token);
}

/**
 * Fold one `font-family` name onto a comparable stem: unquote, split compound
 * spellings, lowercase, collapse `-`/`_`/whitespace into single spaces, and
 * drop version numbers and style qualifiers. Exported because both matching
 * halves of this module and both consumers (capture's token filter, apply's
 * restoration-rule generator) need to compare names the same way.
 *
 *   'Font Awesome 6 Free'    -> 'font awesome'
 *   'FontAwesome'            -> 'font awesome'
 *   'FontAwesome5Free-Solid' -> 'font awesome'
 *   'fa-solid-900'           -> 'fa'
 *   'Material Symbols Rounded' -> 'material symbols'
 *   'Lucida Grande'          -> 'lucida grande'
 *
 * If dropping qualifiers would leave nothing at all (a face genuinely named
 * `"Regular"`), the unfiltered tokens are kept instead — an empty stem would
 * be meaningless and, worse, would compare equal to another empty stem.
 *
 * NOT interchangeable with `normalizeFamilyName` in `fonts/classify.ts`,
 * despite both being "normalise a family name". That one folds for
 * IDENTITY — joining the same family spelled differently in two places
 * (`"Helvetica Neue"` from a descriptor against `helvetica neue` from a
 * stack) — and is deliberately lossless about which family you have. This
 * one folds to a lossy STEM for denylist MEMBERSHIP, deliberately erasing
 * the distinctions that one preserves: `Material Symbols Rounded` and
 * `Material Symbols Sharp` are different families that share the stem
 * `material symbols`. Using this function to join families would silently
 * merge them; using that one to match the denylist would miss
 * `FontAwesome5Free-Solid`. Keep them separate.
 */
export function normalizeIconFamilyStem(raw: string): string {
  const unquoted = raw.trim().replace(/^["']|["']$/g, '');
  const tokens = splitCompoundSpelling(unquoted)
    .toLowerCase()
    .split(/[\s\-_]+/)
    .filter((token) => token.length > 0);
  const meaningful = tokens.filter(
    (token) => !isDigitsOnly(token) && !FAMILY_QUALIFIERS.has(token),
  );
  return (meaningful.length > 0 ? meaningful : tokens).join(' ');
}

/** The space-free comparison key — see `splitCompoundSpelling`'s doc comment. */
function matchKey(normalized: string): string {
  return normalized.replace(/ /g, '');
}

const DENYLIST_KEYS: ReadonlySet<string> = new Set(
  ICON_FONT_DENYLIST.map((stem) => matchKey(stem)),
);

/**
 * The named faces in a CSS `font-family` value: unquoted, trimmed, with
 * generic keywords and empty entries dropped. A single family name is just a
 * one-entry stack, so this accepts either.
 *
 * Splitting on `,` is unconditionally safe: a comma cannot appear inside a
 * family name, quoted or not.
 */
function stackEntries(familyOrStack: string): string[] {
  const entries: string[] = [];
  for (const rawEntry of familyOrStack.split(',')) {
    const entry = rawEntry
      .trim()
      .replace(/^["']|["']$/g, '')
      .trim();
    if (entry.length === 0) continue;
    if (GENERIC_FAMILIES.has(entry.toLowerCase())) continue;
    entries.push(entry);
  }
  return entries;
}

/**
 * The stack's first entry that names a real face, or `null` if it resolves to
 * generic keywords only — the face text rendered under this stack is
 * attributed to.
 *
 * Carries the same caveat sample.ts documents for `TypeSample.fontFamily`:
 * computed style reports the DECLARED stack, and which entry actually painted
 * glyphs needs `document.fonts.check()` corroboration (M2-4). For icon
 * detection the first entry is the right one to use anyway — an author who
 * writes `font-family: 'AcmeGlyphs', sans-serif` on an icon element means the
 * icon face, and if it failed to load the element is already tofu for reasons
 * this module cannot fix.
 */
function primaryFamily(fontFamily: string): string | null {
  return stackEntries(fontFamily)[0] ?? null;
}

/**
 * The cheap half of detection: does this `font-family` value name a known
 * icon font? Pure, allocation-light, no DOM — this is what capture (M2-6)
 * runs over already-sampled `TypeToken.family` values to keep icon families
 * out of the token set, and what apply (M4-3) runs over a family it has not
 * scanned.
 *
 * `familyOrStack` is a CSS `font-family` VALUE, so it takes either one name
 * (`'FontAwesome'`) or a whole stack (`'"Font Awesome 5 Free", sans-serif'`,
 * `TypeToken.stack.join(', ')`, a computed `style.fontFamily`). An earlier
 * signature named this `family` and answered `false` for any stack, which is
 * a trap for a caller holding a computed style — that is a public-API footgun
 * the parameter name and this behaviour together remove.
 *
 * ANY entry matching flags the value, not only the first. That errs toward
 * detection, per the module's stated asymmetry: a stack that lists an icon
 * face anywhere is a stack that can render icon glyphs.
 *
 * Case, quoting, hyphenation and version/style qualifiers are all normalised
 * away first, so `"FONT AWESOME 6 PRO"`, `"font-awesome"` and `"FontAwesome"`
 * all answer `true`. Matching is equality on the normalised stem, never
 * substring containment — `"Lucida Grande"` and `"Phosphorus"` answer
 * `false`.
 */
export function isDenylistedIconFamily(familyOrStack: string): boolean {
  return stackEntries(familyOrStack).some((entry) => {
    const key = matchKey(normalizeIconFamilyStem(entry));
    return key.length > 0 && DENYLIST_KEYS.has(key);
  });
}

// ---------------------------------------------------------------------------
// Layer 2: the Private Use Area heuristic
// ---------------------------------------------------------------------------

/**
 * At least half of a family's sampled NON-WHITESPACE codepoints must be
 * Private Use for it to be flagged by the heuristic. See the file header for
 * the worked examples on both sides of this number, including why it is not
 * 0.9, and {@link WHITESPACE} for why spaces count on neither side.
 */
export const PUA_CHARACTER_RATIO = 0.5;

/**
 * The minimum sample floor, counted in ELEMENTS whose whole text is a short
 * all-PUA run. Three independent elements, not three characters — see the
 * file header for why a character floor was rejected.
 *
 * "Element" means element: an `<i>` whose `::before` AND `::after` both carry
 * a glyph contributes ONE, not two. The scan merges an element's pseudo
 * contributions per family before tallying, specifically so this counter
 * matches what this sentence promises.
 */
export const MIN_ICON_GLYPH_RUN_ELEMENTS = 3;

/**
 * An element's text counts as a "glyph run" only if it is this many
 * non-whitespace codepoints or fewer, and every one of them is PUA. Icon
 * markup is one codepoint per element; 4 leaves room for the multi-codepoint
 * compositions duotone icon sets use, and for an element holding a couple of
 * stacked icons. Above 4, an all-PUA run is far more likely to be legacy
 * PUA-ENCODED TEXT — an academic or pre-Unicode-standardisation face whose
 * ordinary alphabet lives in the PUA — which is a text face and must not be
 * flagged.
 *
 * Whitespace is excluded rather than counted-and-tolerated because it is not
 * a glyph the face was chosen to draw. Counting it made
 * `<i class="acme">&#xe900; &#xe900;</i>` score 2 PUA of 3 codepoints — not
 * an all-PUA run, therefore not a glyph run, therefore a page whose only icon
 * markup is that shape was missed completely.
 */
export const ICON_GLYPH_RUN_MAX_CODEPOINTS = 4;

/**
 * True for the three Private Use Areas: U+E000-U+F8FF (BMP), U+F0000-U+FFFFD
 * (plane 15) and U+100000-U+10FFFD (plane 16). The plane 15/16 upper bounds
 * stop two short of the plane end because U+*FFFE/U+*FFFF are noncharacters,
 * not private-use.
 *
 * Exported because the tofu check on the apply side (M4-3's e2e assertion)
 * needs the same range definition, and two independent copies of a Unicode
 * range are two chances to get it wrong.
 */
export function isPrivateUseCodepoint(codepoint: number): boolean {
  if (codepoint >= 0xe000 && codepoint <= 0xf8ff) return true;
  if (codepoint >= 0xf0000 && codepoint <= 0xffffd) return true;
  return codepoint >= 0x100000 && codepoint <= 0x10fffd;
}

/**
 * Whitespace is not a glyph any face was chosen to draw, so it is excluded
 * from both sides of the ratio and from the glyph-run test. `\s` covers the
 * ASCII set plus NBSP and the Unicode space separators, which is exactly the
 * set that shows up between two stacked icons (`&nbsp;`) or around one in
 * pretty-printed markup.
 *
 * No `g` flag: a global regex carries `lastIndex` state across `.test()`
 * calls and would skip every other match.
 */
const WHITESPACE = /\s/u;

/** Codepoint counts for one piece of text. */
type GlyphCounts = { total: number; privateUse: number };

/**
 * Count the non-whitespace codepoints in `text`, and how many of them are
 * private-use.
 *
 * `for...of` iterates whole CODEPOINTS. Indexing with `charCodeAt` would read
 * UTF-16 code units instead, and a plane-15 icon (U+F0100) is the surrogate
 * pair D840/DD00 — neither half of which is in U+E000-U+F8FF — so every
 * supplementary-plane icon font would be silently missed. The string is never
 * sliced, so no surrogate pair is ever cut in half.
 *
 * Deliberately UNBOUNDED — see "Why there is no per-element character cap" in
 * the Bounds section below. An earlier version stopped at 512 codepoints and
 * that cap provably moved verdicts in both directions.
 */
function countGlyphCodepoints(text: string, into: GlyphCounts): void {
  for (const character of text) {
    if (WHITESPACE.test(character)) continue;
    into.total++;
    const codepoint = character.codePointAt(0);
    if (codepoint !== undefined && isPrivateUseCodepoint(codepoint)) into.privateUse++;
  }
}

/**
 * True if `counts` describes icon markup rather than text: a short run of
 * nothing but private-use codepoints. See {@link ICON_GLYPH_RUN_MAX_CODEPOINTS}.
 */
function isGlyphRun(counts: GlyphCounts): boolean {
  return (
    counts.total > 0 &&
    counts.total <= ICON_GLYPH_RUN_MAX_CODEPOINTS &&
    counts.privateUse === counts.total
  );
}

// ---------------------------------------------------------------------------
// Bounds — what they cost and what they can move
// ---------------------------------------------------------------------------
//
// M2-1 shipped a per-signature sampling quota that correctly bounded cost but
// also, as a side effect, capped a COUNT that roles.ts depended on to tell
// body copy from a footer nav; it passed review and still had to be fixed.
// So each bound below states what it does and does not affect downstream.
//
// The statistics this module produces are `IconFontEvidence`'s counters, and
// they have exactly one consumer that makes a decision from them:
// `isIconLike` in this same file. M4-3 reads `family`/`reason`, not the
// counters. So the question for each bound is only ever "can this flip
// `isIconLike`", and it is answered per-bound.

/**
 * Upper bound on elements the tree walk will visit at all. Bounds the walk
 * itself on a pathological DOM (hundreds of thousands of empty wrappers, none
 * of which ever yield a style read). Mirrors `MAX_REPRESENTATIVE_CANDIDATES`
 * in sample.ts — cheap-work bound — and, like it, does not attempt a
 * wall-clock budget; that stays M2-6/M4's job across the whole pipeline.
 *
 * DOWNSTREAM EFFECT: same as `MAX_STYLE_READS` below, since visiting is what
 * feeds reading. See there.
 */
export const MAX_ELEMENTS_VISITED = 20000;

/**
 * Upper bound on calls to the injected style reader — the expensive half (a
 * real `getComputedStyle` resolves the full cascade). Mirrors
 * `MAX_REPRESENTATIVE_SAMPLES` in sample.ts.
 *
 * DOWNSTREAM EFFECT — stated plainly, because this one IS a correctness
 * input, not only a cost bound: the scan stops in DOCUMENT ORDER, so on a
 * page with more than ~6,000 text-bearing or icon-candidate elements, a
 * family's ratio is computed from its first appearances only. A family whose
 * PUA usage is front-loaded (a nav of icons) and whose prose comes after the
 * cutoff would score a higher ratio than the whole page justifies. Accepted
 * for two reasons: a family must ALSO clear the glyph-run floor, so the
 * truncation can only mislead when the first 6,000 elements contain three
 * icon-shaped uses of a family and essentially none of its prose — implausible
 * for a body face, which appears in the first screenful of any page; and the
 * failure direction is over-detection, which costs fidelity rather than
 * causing tofu (see "Which way to err"). `IconFontScan.truncated` reports
 * whether either bound was hit, so a caller that cares can say so.
 */
export const MAX_STYLE_READS = 6000;

// ---------------------------------------------------------------------------
// Why there is no per-element character cap
// ---------------------------------------------------------------------------
//
// There were two, and both were removed in review because they were
// correctness inputs wearing a cost bound's clothes — precisely the M2-1
// mistake this section exists to prevent, made again:
//
//   - `MAX_CODEPOINTS_PER_ELEMENT = 512` stopped counting an element's text
//     after 512 codepoints. Its doc comment claimed it could "only shrink the
//     denominator" and that "no false negative is possible". Both were FALSE:
//     truncation discards the tail, so it truncates the ratio's NUMERATOR too
//     whenever the PUA sits there. Reviewer's two reproductions, now regression
//     tests:
//       * FALSE NEGATIVE: a family with a true ratio of 0.80 (512 ASCII then
//         2,000 PUA in one <p>, plus three clean glyph-run spans) scored
//         3/515 = 0.006 and was not flagged at all — tofu on apply.
//       * FALSE POSITIVE: a family with a true ratio of 0.075 (403 PUA among
//         5,403 codepoints) reported `codepoints: 515, privateUse: 403` — a
//         ratio of 0.78 — and WAS flagged.
//   - `directTextOf` separately stopped concatenating direct child text nodes
//     after 1,024 UTF-16 units, dropping whole later text nodes. Undocumented
//     entirely, and the same class of bug: two text nodes of 1,024 ASCII then
//     2,000 PUA made the family vanish.
//
// The half-fix of counting the full length into the denominator while
// PUA-testing only a prefix was rejected: it cures the false positive and
// leaves the false negative exactly as it was.
//
// So the counting is now exhaustive, and the honest cost statement is this:
// counting an element costs O(that element's own direct text length), and
// every text node in the document has exactly ONE parent element, so the sum
// across the whole scan is one linear pass over the page's text — the same
// order as the `textContent` reads the walk already performs, with no
// re-reading and no string copies (`countGlyphCodepoints` iterates each text
// node in place rather than concatenating). A pathological 10MB text node
// costs roughly 10M iterations of a two-branch loop, tens of milliseconds
// inside M2-6's 2-second budget, once.
//
// The general rule this leaves behind: `MAX_ELEMENTS_VISITED` and
// `MAX_STYLE_READS` bound how much of the page is looked at, and both set
// `IconFontScan.truncated` when they bite. Nothing silently bounds what is
// counted from the part that IS looked at, so no bound can move a ratio
// without also announcing itself.

// ---------------------------------------------------------------------------
// DOM scan
// ---------------------------------------------------------------------------

/** Why a family was flagged. `denylist` short-circuits the heuristic. */
export type IconFontReason = 'denylist' | 'private-use-area';

/** One detected icon family and the evidence behind it. */
export type IconFontEvidence = {
  /** The family name as computed style reported it (original casing/spacing). */
  family: string;
  /** {@link normalizeIconFamilyStem} of `family` — the comparison key. */
  normalizedFamily: string;
  reason: IconFontReason;
  /**
   * How many ELEMENTS contributed sampled text to this family — one per
   * element, however many of its pseudo-elements carried glyphs.
   *
   * `0` is normal and not a contradiction: it means the family was SEEN on
   * the page (so a `denylist` detection still fires, and apply still emits a
   * restoration rule for it) but rendered no text this scan sampled — an
   * empty `<div>` inheriting the family, say. A `private-use-area` detection
   * can never have `0` here, since it needs glyph runs to exist.
   */
  textElements: number;
  /** Of those, how many were a short all-PUA run — the floor's counter. */
  glyphRunElements: number;
  /**
   * Non-whitespace codepoints sampled for this family — the ratio's
   * denominator. Counted in full for every element the scan reaches: no
   * per-element cap truncates this (see "Why there is no per-element
   * character cap"). It IS limited to the part of the page the scan reached
   * at all, which `IconFontScan.truncated` reports.
   */
  codepoints: number;
  /** Of those, how many were private-use — the ratio's numerator. */
  privateUseCodepoints: number;
};

export type IconFontScan = {
  /** Detected families, in first-seen document order (deterministic). */
  families: IconFontEvidence[];
  /** `normalizedFamily` of every entry in `families`, for cheap membership tests. */
  normalizedFamilies: ReadonlySet<string>;
  elementsVisited: number;
  stylesRead: number;
  /**
   * True if `MAX_ELEMENTS_VISITED` or `MAX_STYLE_READS` cut the scan short.
   *
   * These are the ONLY two bounds in this module, so this flag now covers
   * every way the evidence can be incomplete. It previously did not: two
   * per-element counting caps truncated evidence silently, and the one that
   * provably moved verdicts was the one that never set this flag. Both are
   * gone (see "Why there is no per-element character cap"), which is what
   * makes this field's guarantee true rather than approximate.
   */
  truncated: boolean;
};

/**
 * Tags whose entire subtree is skipped. Same reasoning as sample.ts's
 * identical set: none of these render author-visible flowed text, and `<svg>`
 * subtrees in particular are a large source of irrelevant elements (an icon
 * SPRITE is not an icon FONT and needs no preservation — it is unaffected by
 * a `font-family` override).
 */
const SKIP_SUBTREE_TAGS: ReadonlySet<string> = new Set([
  'noscript',
  'script',
  'style',
  'svg',
  'template',
  'textarea',
]);

/**
 * Replaced and void elements, where `::before`/`::after` generate no boxes at
 * all. Skipping their pseudo probes is not an optimisation that trades
 * accuracy for speed — these pseudo-elements cannot render a glyph — and it
 * removes the single largest category of empty leaves on a real page
 * (`<img>`, `<br>`, `<input>`) from the style-read budget.
 */
const NO_PSEUDO_CONTENT_TAGS: ReadonlySet<string> = new Set([
  'area',
  'audio',
  'base',
  'br',
  'canvas',
  'col',
  'embed',
  'hr',
  'iframe',
  'img',
  'input',
  'link',
  'meta',
  'object',
  'param',
  'source',
  'track',
  'video',
  'wbr',
]);

const PSEUDO_ELEMENTS: readonly PseudoElementSelector[] = ['::before', '::after'];

// Node-type / NodeFilter constants, hardcoded rather than read off the
// ambient `Node`/`NodeFilter` globals — same rationale as sample.ts: fixed
// values from the DOM spec, and hardcoding them keeps this module's runtime
// behaviour dependent on nothing but the `document` it is handed.
const SHOW_ELEMENT = 1;
const FILTER_ACCEPT = 1;
const FILTER_REJECT = 2;
const TEXT_NODE = 3;

/**
 * Count the element's OWN text — direct child text nodes only, not
 * `textContent`. Descendant text belongs to the descendant's computed family,
 * not this element's: a `<button>` wrapping an icon `<span>` plus a label must
 * not attribute the icon's codepoint to the button's family, or a page's body
 * face would inherit the PUA evidence of every icon nested under it.
 *
 * EVERY direct text node is counted, in place, with no concatenation and no
 * cap — an earlier version stopped after 1,024 UTF-16 units and silently
 * dropped whole later text nodes, which made a family disappear. See "Why
 * there is no per-element character cap".
 */
function countDirectText(element: Element): GlyphCounts {
  const counts: GlyphCounts = { total: 0, privateUse: 0 };
  for (const child of element.childNodes) {
    if (child.nodeType !== TEXT_NODE) continue;
    const value = child.textContent;
    if (value) countGlyphCodepoints(value, counts);
  }
  return counts;
}

/**
 * The glyphs a computed `content` value actually renders, or `''` for values
 * that render none.
 *
 * Only a leading quoted string is read. `none`/`normal` render nothing;
 * `url(...)`, `attr(...)`, `counter(...)`, `image-set(...)` and the quote
 * keywords render something that is not a font glyph this module can test. A
 * compound value (`counter(x) "."`) that does not START with a quote is
 * ignored rather than partially parsed — it is not icon markup.
 *
 * No CSS escape (`\f019`) handling: a browser resolves those at
 * computed-value time and hands back the literal character. A caller that
 * passes DECLARED rather than computed style would see escapes here and get a
 * false negative; that is the documented cost of not writing a CSS string
 * tokenizer for a case the injected-reader contract says cannot happen.
 */
function pseudoContentText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === 'none' || trimmed === 'normal') return '';
  const match = /^"((?:[^"\\]|\\.)*)"|^'((?:[^'\\]|\\.)*)'/.exec(trimmed);
  if (!match) return '';
  return match[1] ?? match[2] ?? '';
}

type FamilyTally = {
  family: string;
  normalizedFamily: string;
  denylisted: boolean;
  textElements: number;
  glyphRunElements: number;
  codepoints: number;
  privateUseCodepoints: number;
};

/**
 * The heuristic's verdict for one family: denylist short-circuit, else the
 * floor AND the ratio together. See the file header for the worked examples
 * that pin both numbers.
 */
function isIconLike(tally: FamilyTally): boolean {
  if (tally.denylisted) return true;
  if (tally.glyphRunElements < MIN_ICON_GLYPH_RUN_ELEMENTS) return false;
  // No divide-by-zero guard needed: clearing the floor above means at least
  // `MIN_ICON_GLYPH_RUN_ELEMENTS` glyph runs were counted, and a glyph run is
  // at least one codepoint, so `codepoints >= 3` here. An explicit
  // `codepoints === 0` check was removed rather than left as unreachable
  // defensive code that no test could ever exercise.
  return tally.privateUseCodepoints / tally.codepoints >= PUA_CHARACTER_RATIO;
}

/**
 * Scan a live page for the icon families in use — design doc §7.3's shared
 * detection step, used by capture (to exclude those families from the token
 * set) and by apply (to emit restoration rules so a broad `!important`
 * override does not turn the target's own icons into tofu).
 *
 * `document` and `readStyle` are injected rather than read off globals — the
 * core-boundary rule; see the file header and sample.ts's.
 *
 * What gets a style read, and why only those:
 *   - An element with its own direct text: its family is credited with that
 *     text. This is `<span class="material-icons">home</span>` and
 *     `<i class="fa"></i>` alike.
 *   - An element with no text and no element children (an empty leaf), unless
 *     it is a replaced/void tag: its `::before`/`::after` are read, because
 *     the other dominant icon markup is an empty `<i>` whose glyph lives in
 *     `content`. The pseudo's computed `font-family` inherits from the
 *     element, so this also yields the element's own family for the denylist
 *     check at no extra read.
 * Everything else contributes nothing and costs no style read.
 */
export function scanIconFonts(document: Document, readStyle: IconFontStyleReader): IconFontScan {
  const tallies = new Map<string, FamilyTally>();
  let elementsVisited = 0;
  let stylesRead = 0;
  let truncated = false;

  /**
   * Record that `fontFamily` was seen, and credit it with ONE element's worth
   * of `counts`. Callers must pre-merge everything one element contributed to
   * one family (see the pseudo-element loop below) so that `textElements` and
   * `glyphRunElements` really are per-element, as their docs promise.
   *
   * A family with no counts still gets an entry: the sighting alone is enough
   * for a denylist detection, which is what keeps an `<i class="fa">` that
   * rendered nothing this scan could sample from being dropped on apply. Its
   * `textElements` stays 0, which the field documents as exactly this case.
   */
  const tally = (fontFamily: string, counts: GlyphCounts): void => {
    const family = primaryFamily(fontFamily);
    if (family === null) return;

    const normalizedFamily = normalizeIconFamilyStem(family);
    let entry = tallies.get(normalizedFamily);
    if (!entry) {
      entry = {
        family,
        normalizedFamily,
        denylisted: isDenylistedIconFamily(family),
        textElements: 0,
        glyphRunElements: 0,
        codepoints: 0,
        privateUseCodepoints: 0,
      };
      tallies.set(normalizedFamily, entry);
    }
    if (counts.total === 0) return;

    entry.textElements++;
    entry.codepoints += counts.total;
    entry.privateUseCodepoints += counts.privateUse;
    if (isGlyphRun(counts)) entry.glyphRunElements++;
  };

  const root = document.body ?? document.documentElement;
  if (root) {
    const walker = document.createTreeWalker(root, SHOW_ELEMENT, {
      acceptNode(node: Node): number {
        const element = node as Element;
        if (SKIP_SUBTREE_TAGS.has(element.tagName.toLowerCase())) return FILTER_REJECT;
        return FILTER_ACCEPT;
      },
    });

    let node = walker.nextNode();
    while (node) {
      if (elementsVisited >= MAX_ELEMENTS_VISITED || stylesRead >= MAX_STYLE_READS) {
        truncated = true;
        break;
      }
      elementsVisited++;

      const element = node as Element;
      const own = countDirectText(element);
      if (own.total > 0) {
        stylesRead++;
        tally(readStyle(element, null).fontFamily, own);
      } else if (
        element.childElementCount === 0 &&
        !NO_PSEUDO_CONTENT_TAGS.has(element.tagName.toLowerCase())
      ) {
        // Both pseudo-elements are merged per family BEFORE tallying, so an
        // `<i>` carrying a ::before AND an ::after glyph counts as ONE element
        // against `MIN_ICON_GLYPH_RUN_ELEMENTS`. Tallying them separately made
        // the documented "three independent elements" floor behave as 1.5
        // elements for that markup — harmless in direction (over-detection),
        // but the code and the comment have to agree.
        const perFamily = new Map<string, { fontFamily: string; counts: GlyphCounts }>();
        for (const pseudo of PSEUDO_ELEMENTS) {
          stylesRead++;
          const style = readStyle(element, pseudo);
          const family = primaryFamily(style.fontFamily);
          if (family === null) continue;
          const key = normalizeIconFamilyStem(family);
          const merged = perFamily.get(key) ?? {
            fontFamily: style.fontFamily,
            counts: { total: 0, privateUse: 0 },
          };
          countGlyphCodepoints(pseudoContentText(style.content), merged.counts);
          perFamily.set(key, merged);
        }
        for (const { fontFamily, counts } of perFamily.values()) {
          tally(fontFamily, counts);
        }
      }

      node = walker.nextNode();
    }
  }

  const families: IconFontEvidence[] = [];
  const normalizedFamilies = new Set<string>();
  for (const entry of tallies.values()) {
    if (!isIconLike(entry)) continue;
    families.push({
      family: entry.family,
      normalizedFamily: entry.normalizedFamily,
      reason: entry.denylisted ? 'denylist' : 'private-use-area',
      textElements: entry.textElements,
      glyphRunElements: entry.glyphRunElements,
      codepoints: entry.codepoints,
      privateUseCodepoints: entry.privateUseCodepoints,
    });
    normalizedFamilies.add(entry.normalizedFamily);
  }

  return { families, normalizedFamilies, elementsVisited, stylesRead, truncated };
}

/**
 * Both layers in one question, for a `font-family` value a caller already
 * has: is this an icon family, either by name or by what the scanned page did
 * with it? Capture uses this to filter `TypeToken.family`; apply uses it to
 * decide whether a family needs a restoration rule.
 *
 * Like {@link isDenylistedIconFamily}, `familyOrStack` takes one name or a
 * whole stack, and any matching entry answers `true`.
 *
 * BOTH branches compare {@link matchKey}s — the stem with its spaces removed —
 * and that symmetry is load-bearing rather than tidy. The denylist branch has
 * always done it; the scan-membership branch used to compare bare stems
 * against `scan.normalizedFamilies`, and the two disagree for any family whose
 * spelling has a camelCase boundary, because {@link splitCompoundSpelling} runs
 * BEFORE lowercasing. `AcmeGlyphs` stems to `acme glyphs`; `acmeglyphs` — the
 * same family, and identity-equal under fonts/classify.ts's
 * `normalizeFamilyName` — stems to `acmeglyphs`. A page that spells one icon
 * family both ways had the second spelling sail straight through the scan
 * layer, into a capture's token set and its type scale. There is a regression
 * test for exactly that page.
 *
 * The key set is rebuilt per call rather than cached on {@link IconFontScan}.
 * `scan.families` is the icon families DETECTED on a page — zero to a handful,
 * never more — so this is a few string operations, and a derived field on the
 * scan would be a second representation of the same fact for a caller to get
 * out of sync with.
 *
 * What this deliberately does NOT change: `scanIconFonts` still TALLIES
 * evidence per bare stem, so `AcmeGlyphs` and `acmeglyphs` accumulate
 * codepoints and glyph runs separately. Merging those tallies looks like the
 * same fix and is not — it would let one spelling's prose dilute the other
 * spelling's icon ratio and could flip a family from detected to undetected,
 * i.e. tofu. The residual cost of not merging is a page that splits its icon
 * markup across spellings finely enough that neither tally clears
 * {@link MIN_ICON_GLYPH_RUN_ELEMENTS}; once either one does, this function
 * covers every spelling of it.
 */
export function isIconFamilyInScan(scan: IconFontScan, familyOrStack: string): boolean {
  const scannedKeys = new Set<string>();
  for (const normalized of scan.normalizedFamilies) scannedKeys.add(matchKey(normalized));

  return stackEntries(familyOrStack).some((entry) => {
    if (isDenylistedIconFamily(entry)) return true;
    return scannedKeys.has(matchKey(normalizeIconFamilyStem(entry)));
  });
}

/**
 * True for a CSS generic family keyword or global value (`sans-serif`,
 * `system-ui`, `monospace`, `inherit`, …) — a value that names no real face.
 *
 * Exported because M2-6 needs the same judgement this module already makes
 * internally when attributing sampled text ({@link stackEntries} drops these
 * before picking a primary family): a capture must not synthesise a
 * `FontDescriptor` for "sans-serif", since there is nothing to fetch and no
 * provenance to state about it. Sharing the one list rather than duplicating
 * it is the point — two copies would drift, and the drift would be silent.
 *
 * Compared against the raw name (unquoted, lower-cased), never the normalised
 * stem, because normalisation turns `sans-serif` into `sans serif`.
 */
export function isGenericFamilyKeyword(family: string): boolean {
  return GENERIC_FAMILIES.has(
    family
      .trim()
      .replace(/^["']|["']$/g, '')
      .trim()
      .toLowerCase(),
  );
}

// ---------------------------------------------------------------------------
// Design note: what this module deliberately does not do
// ---------------------------------------------------------------------------
//
// - No LIGATURE-based icon detection beyond the denylist. Material Icons'
//   documented markup is `<span class="material-icons">home</span>` — plain
//   ASCII, rendered as an icon by a font ligature, with not one PUA codepoint
//   involved. The denylist catches Material because it is named there, but a
//   CUSTOM ligature-driven icon font is invisible to the PUA heuristic and is
//   this module's most important known false negative. Catching it would need
//   glyph-coverage inspection of the font bytes (does the face have a `liga`
//   table and no Latin coverage?), which is font-parsing work well outside
//   M2-5 and would need the bytes M3 fetches.
// - No `::before`/`::after` probing of elements that ALSO have their own
//   text. `.btn::before { font-family: FontAwesome; content: "\f019" }` on a
//   `<button>Save</button>` is missed: the button has direct text, so only
//   its own style is read. Probing every text element's two pseudo-elements
//   would triple the style-read budget for a pattern that is much rarer than
//   the empty-`<i>` one; the bound was spent on the common case deliberately.
//   If real fixtures show this pattern mattering, the fix is a third probe
//   under its own budget, not a change to the heuristic.
// - No font-byte or glyph-coverage inspection at all (`unicodeRange` on the
//   `@font-face` rule would be a genuinely strong signal — an icon font
//   commonly declares `unicode-range: U+E000-F8FF`). That data lives in
//   M2-4's face resolution, and threading an unused parameter through this
//   signature ahead of a consumer would be worse than this note.
// - No decision about what to DO with a detection. Excluding families from
//   the token set is M2-6; emitting higher-specificity restoration rules on
//   the target page is M4-3. This module only answers "which families are
//   icon families".
// - No wall-clock budget. The bounds above cap work, not time; enforcing the
//   2-second capture budget across the whole pipeline stays M2-6's job, the
//   same split sample.ts documents.
