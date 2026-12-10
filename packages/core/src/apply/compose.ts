// SPDX-License-Identifier: GPL-3.0-or-later
// The apply composer (M4-4) — the one place the whole injected stylesheet is
// assembled, and the only place in this package that emits an at-rule.
//
// M4-1 (stylesheet.ts) decides what a declaration may SAY. M4-2 (selectors.ts)
// decides WHICH ELEMENTS hear it. M4-3 (icon-preservation.ts) decides what must
// be put BACK. This file decides WHAT ORDER they go in, what `@font-face` the
// captured faces get, and which heading level gets which rung of the source's
// own scale. It returns one string, because M4-5 reverts by handing that exact
// string back to `scripting.removeCSS` and M4-6 asserts computed styles
// are identical before capture and after revert — so the string has to be a
// pure, reproducible function of its inputs, byte for byte.
//
// Pure. No DOM, no globals, no `chrome.*`. The target-page scan M4-3 needs is
// the CALLER's to run; its output arrives here as `StyleRuleInput[]`.
//
// ===========================================================================
// SECTION ORDER, AND WHY IT IS FIXED
// ===========================================================================
//
//   1. `@font-face` blocks        the faces the override rules will name
//   2. base + role rules          M4-2's `buildApplyRules`
//   3. the heading ladder         this file (see below)
//   4. icon restoration rules     M4-3's `buildIconPreservation`
//
// `@font-face` first because a face must be declared before a rule names it —
// not strictly required by CSS (the CSSOM resolves faces document-wide,
// regardless of position), but it is the order every hand-written stylesheet
// uses and there is no reason to be surprising in a string a human will read
// in a bug report.
//
// 3 after 2 IS NOT LOAD-BEARING TODAY. An earlier version of this comment said
// it was — that an `h3` ladder rule and the `h2, h3, h4, h5, h6` role rule are
// both (0,0,1) on an `<h3>`, so the ladder has to win the source-order tie — and
// review showed the claim is false as things stand: M4-2 gives `heading` the
// `METRIC_RELATIVE_PROPERTIES` set, which contains NO `font-size` (selectors.ts,
// and DECISION 2 below says so in as many words). There is no tie, because the
// ladder is the only emitter of `font-size` on `h2`-`h6`. Swapping the two
// sections leaves every apply e2e test green and changes nothing a browser can
// observe on any fixture; only this module's own string-order unit assertion
// goes red.
//
// THE ORDER IS KEPT ANYWAY, as a forward-looking constraint rather than a
// measured fact: the specificity analysis above is exactly right about what
// WOULD happen the moment `font-size` were added to `ROLE_PROPERTIES.heading`,
// and at that moment the tie becomes real and the ladder has to be second to win
// it. Placing it correctly now costs nothing and means that change is a
// one-line edit rather than a silent regression. Anyone reordering these two
// lines should read this paragraph as the reason not to, and should not expect a
// test to stop them — the unit assertion pins the ORDER, not its consequence.
//
// 4 last is cosmetic — M4-3's rules carry at least one class, so they are
// (0,1,0) or better and beat everything above them wherever they appear. Last
// is where a reader expects a repair.
//
// ===========================================================================
// DECISION 1 — `@font-face` composition, and what it does NOT try to do
// ===========================================================================
//
// SPEC §6.4's chain has four rungs. Only ONE of them produces an `@font-face`
// this file can build on its own:
//
//   rung 1  real bytes           → `src: url("data:font/woff2;base64,…")`.
//                                  Built here, from {@link ApplyFontFace}.
//   rung 2  Google Fonts         → a STYLESHEET of `@font-face` blocks that
//                                  someone has to fetch from a page context.
//                                  `TransferOutcome` carries only the URL, so
//                                  the text cannot come from the capture. It
//                                  arrives here through
//                                  `googleStylesheets`, and is RE-SANITISED
//                                  here rather than trusted — see below.
//   rung 3  substitute family    → no `@font-face` at all. The substitute name
//                                  is already in the token's `stack`; naming it
//                                  is the whole mechanism.
//   rung 4  family name only     → likewise nothing.
//
// So rungs 1 and 2 are INDEPENDENT INPUTS, not two branches of one flag. That
// is deliberate and it is measured, not assumed: docs/spikes/2026-09-font-src-csp.md
// and docs/spikes/2026-09-google-fonts-csp.md between them record that
// `font-src 'self' data:` blocks rung 2 while rung 1 renders, and
// `font-src 'self' <cdn>` blocks rung 1 while rung 2 renders. A composer with a
// single "is this page strict" boolean would be wrong on both fixtures. This
// one takes both and emits both; deciding which actually PAINTED is
// `FontApplyOutcome`'s question and M4-7's job, and nothing here pretends to
// answer it.
//
// `googleStylesheets` entries are run back through
// `sanitizeGoogleFontsStylesheet` here even though the content script that
// fetched them already did. That is not belt-and-braces ceremony: this function
// is the last thing between a string and a stylesheet injected into a
// third-party page, the string crossed a message boundary from a context that
// shares a world with an untrusted page, and the sanitiser REBUILDS its output
// from what it checked rather than returning its input. Re-running it costs one
// pass over at most 64 KiB and removes "the sender validated it" from the trust
// argument entirely.
//
// ===========================================================================
// DECISION 2 — the per-level heading ladder
// ===========================================================================
//
// M4-2's `heading` rule deliberately emits no `font-size`: one captured size
// against five heading levels flattens `h2`-`h6` and destroys the document
// outline. Its header names the fix and hands it here — `Capture.scale` already
// carries the source's own rungs, and a per-level rule is still (0,0,1), so the
// specificity budget is unchanged.
//
// WHAT THE LADDER DOES TO THE `em` TRAP, WHICH IS THE OPPOSITE OF WHAT IT LOOKS
// LIKE. selectors.ts records a measurement: the body rule ships
// `body { font-size: 17px !important }`, so a target that sizes headings in `em`
// re-anchors off it — `body{font-size:14px} h2{2em}` goes 28px → 34px after
// apply. That is a consequence of NOT declaring a heading size. A ladder rung
// DECLARES one, in px, at (0,0,1)-`!important`, which beats the page's own
// `h2 { font-size: 2em }` outright — so for every level the ladder covers, the
// re-anchoring stops happening at all. The ladder does not have to defend
// against the em case; it closes it.
//
// It closes it only for the levels it covers, and that is the honest limit:
//
//   - A level with no rung left (a capture with fewer than five distinct
//     heading-sized rungs) keeps M4-2's behaviour exactly — no declared size,
//     and the em re-anchoring is back for that level. Emitting a made-up size
//     to fill the gap was rejected: it would be inventing a value in the
//     capture's own domain, which MONO_PRESERVATION_FAMILY's doc comment is
//     explicit is not a precedent this module may follow.
//   - Nothing else on the page is covered. A `.subtitle { font-size: 1.5em }`
//     still re-anchors off the body rule. That is inherent to changing the
//     `em` basis and no selector this module is allowed to emit can see it.
//
// WHICH RUNGS, AND THE PARTITION-KEY TRAP. `roles.ts` clusters on
// (tolerance-size, family, weight-bucket); `scale.ts` collapses on size
// tolerance alone. `tokens.typography[i]` and `scale[i]` therefore do NOT
// correspond, share no index, and need not even be the same length. This file
// never pairs them by position: it uses `scale[].size` only as NUMBERS, filtered
// against the display and body token SIZES as numbers. See
// {@link buildHeadingLadderRules}.
//
// WHY `font-size` ALONE. A `ScaleStep` also carries `lineHeight` and
// `letterSpacing`, and emitting them per level looks more faithful. It is not:
// those two transfer correctly across levels ALREADY, by construction —
// `line-height` is a unitless ratio and `letter-spacing` is in `em`, so the
// heading token's values re-multiply against whatever size each level ends up
// with, ladder rung included. Replacing a mechanism that is correct by
// construction with a value picked out of a differently-partitioned array would
// trade a guarantee for a guess. `font-size` is the one property in the set that
// is absolute, which is exactly why it is the one M4-2 could not share and the
// one this ladder exists for.
//
// ===========================================================================
// WHAT IS NEVER EMITTED
// ===========================================================================
//
// Every style rule this file produces goes through `buildStylesheet`, so the
// eight-property whitelist and every serialiser still gate them. The `@font-face`
// block is the one construct that does not — an at-rule has descriptors, not
// properties, and `buildStyleRule` cannot express one. Its three
// descriptor VALUES that come from data (`font-family`, `font-weight`,
// `font-style`) are nonetheless produced by `serializeDeclaration`, the same
// M4-1 entry point every other value in this package goes through; the only
// genuinely new serialisation here is `src`, which is built from a closed MIME
// table, a closed format set and a base64 payload checked against
// {@link BASE64_PAYLOAD} — an alphabet with no quote, backslash, newline,
// parenthesis, semicolon or brace in it, so a payload cannot terminate the
// `url()` it sits in, the string it sits in, or the block. `font-display` is a
// fixed literal. There is no code path that assembles a descriptor NAME from
// data.

import { type EncodableFontFormat, FONT_MIME_TYPES, fontMimeType } from '../fonts/encode.js';
import { sanitizeGoogleFontsStylesheet } from '../fonts/google.js';
import type { FontStyle, ScaleStep, TypeRole, TypeToken } from '../types/capture.js';
import { buildApplyRules } from './selectors.js';
import { buildStylesheet, type StyleRuleInput, serializeDeclaration } from './stylesheet.js';

// ---------------------------------------------------------------------------
// @font-face
// ---------------------------------------------------------------------------

/**
 * One face whose real bytes travelled (SPEC §6.4 rung 1), as it arrives at the
 * composer.
 *
 * `base64` rather than `Uint8Array` because that is the form the bytes are
 * already in on both sides of this boundary: `storage/broker.ts` stores
 * `FontAsset.base64`, and re-decoding it here only to re-encode it would burn
 * a megabyte-scale round trip to produce the identical string.
 *
 * `family`/`weight`/`style` come from the capture's `FontDescriptor`, which is
 * what makes the emitted `@font-face` match the `font-family` and `font-weight`
 * the override rules go on to ask for. A face whose family does not appear in
 * any token's `stack` is simply an unused declaration — legal, inert, and not
 * this function's problem to detect.
 */
export type ApplyFontFace = {
  family: string;
  weight: number;
  style: FontStyle;
  format: EncodableFontFormat;
  /** Standard base64 (RFC 4648 §4) of the validated font bytes. */
  base64: string;
};

/**
 * The base64 alphabet, anchored, with at most the two legal padding characters
 * and nothing after them.
 *
 * This regex is the whole injection argument for `src`. What it excludes is the
 * point: no `"`, no `'`, no `\`, no `)`, no `;`, no `}`, no whitespace, no
 * newline, no control character. So a payload that passes cannot terminate the
 * `url("…")` it is interpolated into, cannot terminate the declaration, and
 * cannot terminate the block — there is no character in the accepted set that
 * any CSS tokenizer treats as structure.
 *
 * `+` and `/` (not base64url's `-` and `_`) because a `data:` URI's payload is
 * standard-alphabet base64 — see `encodeBase64`, which produces exactly this.
 */
const BASE64_PAYLOAD = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Longest accepted base64 payload, in characters: 2 MiB of raw bytes encoded
 * (`ceil(n/3)*4`), matching `DEFAULT_MAX_FACE_BYTES` in fonts/validate.ts.
 *
 * Not imported from there, and the duplication is deliberate rather than sloppy:
 * validate.ts's cap bounds what may be ACCEPTED from the network, and this one
 * bounds what may be EMITTED into a third-party page's stylesheet. They are the
 * same number today because both are ultimately the session-storage budget, and
 * they answer different questions — a future decision to accept a 4 MiB face for
 * local preview would not automatically be a decision to inject 5.6 MiB of CSS
 * into someone else's page. A face over this is dropped rather than truncated:
 * a truncated font is not a font.
 */
export const MAX_FONT_FACE_BASE64_LENGTH = Math.ceil((2 * 1024 * 1024) / 3) * 4;

/**
 * The RFC 8081 media types this file will put in a `data:` URI, re-checked
 * against a shape rather than trusted from the table.
 *
 * `FONT_MIME_TYPES` is frozen and null-prototyped, so an unknown key is already
 * `undefined` rather than an inherited builtin — but `format` reaches this file
 * off a `FontDescriptor` read back from storage or across a message boundary,
 * and this is the one value that lands in a URI rather than in a quoted string.
 * A second, structural check costs one regex.
 */
const FONT_MIME = /^font\/[a-z0-9]+$/;

/**
 * The CSS `format()` keyword per sniffed format — CSS Fonts 4's `<font-format>`
 * production, which is NOT the file extension and NOT the MIME subtype.
 *
 * THIS TABLE EXISTS BECAUSE ITS ABSENCE WAS A REAL, SILENT DEFECT, caught in
 * M4-4's own e2e rather than by inspection. An earlier version of this file
 * emitted `format("<format>")` straight from the key, which is correct for
 * `woff2`/`woff` by coincidence and WRONG for the other two: the keywords are
 * `truetype` and `opentype`, not `ttf` and `otf`. Measured in Chromium 151
 * against these exact bytes, via `insertCSS` and via a page `<style>` tag
 * alike:
 *
 *   @font-face { … format("ttf") }        face never registers, text falls
 *                                         back (measured advance 0.667em —
 *                                         Arial, not the transferred face)
 *   @font-face { … format("truetype") }   face registers, text paints at the
 *                                         designed 0.500em
 *
 * An unrecognised format hint makes Chromium discard the SOURCE, not just the
 * hint — so the whole rule silently produces no font. It fails identically
 * whether the sheet arrives through `insertCSS` or a `<style>` tag, which is
 * how the diagnosis excluded the injection mechanism.
 *
 * Kept separate from `FONT_MIME_TYPES` rather than derived from it. They are
 * two different vocabularies that happen to agree on two of five members, and
 * a shared table would be exactly the coincidence that produced the bug.
 *
 * `Object.create(null)` + `Object.freeze`, matching `FONT_MIME_TYPES` and for
 * its stated reason: `format` reaches this file off a `FontDescriptor` read
 * back from storage, and with a plain object literal a `format` of
 * `'toString'` resolves to a FUNCTION rather than `undefined`.
 */
export const FONT_FORMAT_KEYWORDS: Readonly<Record<EncodableFontFormat, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<EncodableFontFormat, string>, {
    woff2: 'woff2',
    woff: 'woff',
    ttf: 'truetype',
    otf: 'opentype',
    ttc: 'collection',
  } satisfies Record<EncodableFontFormat, string>),
);

/**
 * The closed alphabet a `format()` keyword may use. See
 * {@link FONT_FORMAT_KEYWORDS}.
 *
 * The digit is not optional: `woff2` is a keyword, and a first draft of this
 * regex was `/^[a-z]+$/`, which refused every format including the two the
 * previous defect got right. Caught immediately by the unit suite, and noted
 * because it is the same class of mistake in the opposite direction — an
 * alphabet written from the shape of one example.
 */
const FONT_FORMAT_KEYWORD = /^[a-z][a-z0-9]*$/;

/**
 * `font-display: swap`, emitted on every face, and it is load-bearing for P0-2
 * rather than a nicety.
 *
 * The default `font-display: auto` gives a face a ~3 second BLOCK period during
 * which text using it renders INVISIBLE. P0-2 requires visible text to
 * re-render within one second; a page whose body rule names a face that is
 * still blocking would show blank text for three times the budget and then
 * pass. `swap` makes the fallback paint immediately and the real face swap in
 * when it is ready, so the one-second claim is about text a user can see.
 *
 * It is also the honest behaviour when a face never arrives at all — a
 * `font-src` CSP blocking the `data:` URI (M1-1) leaves readable text in the
 * page's fallback rather than a blank block that eventually gives up.
 */
const FONT_DISPLAY = 'font-display: swap';

/**
 * Build one `@font-face` block, or `null` if any part of the face fails its
 * gate.
 *
 * Dropped rather than repaired, on every failure path: a face is either
 * declarable exactly as captured or it is not declared, and a half-built
 * `@font-face` (right family, wrong bytes; right bytes, defaulted weight) is a
 * silently wrong preview, which is what P0-6 exists to forbid.
 *
 * `font-family`, `font-weight` and `font-style` are serialised by M4-1's
 * `serializeDeclaration` — the same gate, bounds and escaping every property in
 * this package goes through, so a hostile family name is quoted and escaped
 * here exactly as it would be in a style rule, and an over-long or non-finite
 * value is refused here exactly as it would be there. Only `src` is new.
 */
export function buildFontFaceRule(face: ApplyFontFace): string | null {
  const family = serializeDeclaration('font-family', [face.family]);
  if (family === null) return null;
  // A `@font-face` `font-family` descriptor is a `<family-name>`, and a CSS-wide
  // generic (`monospace`, `system-ui`, `-apple-system`, …) is not one: the
  // descriptor is invalid, the block is discarded, and the bytes silently never
  // load. M4-1's serialiser writes exactly those names as BARE IDENTIFIERS and
  // every real family name as a QUOTED STRING (see `GENERIC_FAMILY_KEYWORDS`),
  // so requiring a leading quote refuses the generics structurally rather than
  // by keeping a second copy of that table here. It also refuses the empty and
  // over-long cases, which `serializeFontFamily` has already turned into `null`
  // above — a name over `MAX_FAMILY_NAME_LENGTH` is skipped per entry, and with
  // one entry that leaves nothing.
  if (!family.value.startsWith('"')) return null;

  const weight = serializeDeclaration('font-weight', face.weight);
  if (weight === null) return null;

  const style = serializeDeclaration('font-style', face.style);
  if (style === null) return null;

  const source = buildFontFaceSource(face.format, face.base64);
  if (source === null) return null;

  return `@font-face { ${family.property}: ${family.value}; ${source}; ${weight.property}: ${weight.value}; ${style.property}: ${style.value}; ${FONT_DISPLAY} }`;
}

/**
 * `src: url("data:<mime>;base64,<payload>") format("<format>")`, or `null`.
 *
 * Every operand is either this file's own punctuation, a value from
 * `FONT_MIME_TYPES` re-checked against {@link FONT_MIME}, a `format` re-checked
 * as a key of that same table, or a payload that matched
 * {@link BASE64_PAYLOAD}. `format` is emitted from the KEY rather than from the
 * caller's string so that the two can never disagree, and it is the sniffed
 * format (M3-2) rather than a URL extension — see `encodeFontDataUri`'s note on
 * why the extension is the wrong source for this.
 */
function buildFontFaceSource(format: EncodableFontFormat, base64: string): string | null {
  const mime = FONT_MIME_TYPES[format];
  if (typeof mime !== 'string' || !FONT_MIME.test(mime)) return null;
  if (mime !== fontMimeType(format)) return null;
  const keyword = FONT_FORMAT_KEYWORDS[format];
  if (typeof keyword !== 'string' || !FONT_FORMAT_KEYWORD.test(keyword)) return null;
  if (base64.length === 0 || base64.length > MAX_FONT_FACE_BASE64_LENGTH) return null;
  if (!BASE64_PAYLOAD.test(base64)) return null;
  return `src: url("data:${mime};base64,${base64}") format("${keyword}")`;
}

/** `family|weight|style` — the identity a `@font-face` block actually declares. */
function faceKey(face: ApplyFontFace): string {
  return `${face.family}\n${face.weight}\n${face.style}`;
}

/**
 * Every face's `@font-face` block, in the order given, first occurrence of a
 * (family, weight, style) winning.
 *
 * Deduplicated because a second block for the same identity adds nothing a
 * browser will use — the later one simply shadows the earlier — while adding
 * its whole base64 payload to a string that is persisted under a session
 * quota and byte-compared to revert. FIRST wins rather than last, matching
 * `tokensByRole`'s reasoning in selectors.ts: "last wins" lets a hostile
 * capture decide which of two same-identity payloads is the one injected.
 */
export function buildFontFaceRules(faces: readonly ApplyFontFace[]): FontFaceEmission {
  const seen = new Set<string>();
  const blocks: string[] = [];
  let dropped = 0;
  let duplicates = 0;
  for (const face of faces) {
    const key = faceKey(face);
    if (seen.has(key)) {
      duplicates += 1;
      continue;
    }
    const block = buildFontFaceRule(face);
    if (block === null) {
      dropped += 1;
      continue;
    }
    // Marked only on success: a face dropped by a gate must not shadow a later,
    // well-formed face of the same identity.
    seen.add(key);
    blocks.push(block);
  }
  return { blocks, dropped, duplicates };
}

/**
 * What {@link buildFontFaceRules} emitted and what it did not.
 *
 * `dropped` and `duplicates` are separate counts rather than one "not emitted"
 * number because they mean opposite things: a duplicate is the composer working
 * as designed, a drop is a face whose bytes travelled all the way here and then
 * failed a gate — which is a P0-6 event (the user is about to see a page without
 * that face and is owed a reason) and a bug report waiting to happen.
 */
export type FontFaceEmission = {
  blocks: string[];
  /** Faces refused by a gate in {@link buildFontFaceRule}. */
  dropped: number;
  /** Faces skipped because an earlier face declared the same (family, weight, style). */
  duplicates: number;
};

// ---------------------------------------------------------------------------
// The heading ladder
// ---------------------------------------------------------------------------

/**
 * The heading levels the ladder may size, largest first.
 *
 * `h1` is in the list but is only ever reached when the capture has NO display
 * token — see {@link buildHeadingLadderRules}. That mirrors M4-2's
 * `HEADING_SELECTOR_WITH_H1` exactly, and for the same reason: with a display
 * token, `h1` is sized by the display rule and a ladder rung on it would fight
 * that rule for no gain.
 */
export const HEADING_LADDER_LEVELS: readonly string[] = Object.freeze([
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
]);

/**
 * One `font-size` rule per heading level, driven off the capture's own scale.
 *
 * Returns `[]` — leaving M4-2's behaviour exactly as it is — when the capture
 * has no `heading` token. The ladder completes the heading rule; with no
 * heading rule there is nothing to complete, and sizing a target's headings off
 * a capture that expressed no heading treatment would be the module inventing a
 * design.
 *
 * ## Which rungs, and the two bounds
 *
 * Rungs are taken from `scale` DESCENDING and assigned to consecutive levels, so
 * `h2` is always larger than `h3`. The outline cannot flatten, and that is
 * enforced HERE rather than inherited from `deriveTypeScale`.
 *
 * The distinctness guard was added in review, and the reason it belongs is
 * consistency rather than a live bug: this function already REFUSES TO TRUST
 * `deriveTypeScale`'s ordering invariant — see the sort below, and its stated
 * grounds that `scale` may have been read back from storage or have crossed a
 * message boundary, where `parseCapture` checks only that each size is finite.
 * Trusting the same array's DISTINCTNESS invariant while re-checking its
 * ordering one was incoherent, and a scale of repeated sizes produced exactly
 * the flattened outline this whole function exists to prevent (`h2` through
 * `h6` all at 20px).
 *
 * Distinctness is judged on the SERIALISED value, through M4-1's own
 * `serializeDeclaration`, not on the raw number. Two rungs 0.0001px apart are
 * different numbers and the identical `font-size: 20px` declaration, which is a
 * flat outline however the array came to hold them; and going through the real
 * serialiser rather than a rounding constant of this file's own means the rule
 * cannot drift from what is actually emitted. It also means a rung the
 * serialiser would REFUSE (past its 512px defacement cap, or non-positive)
 * no longer consumes a level: before this, `slice(0, levels.length)` ran ahead
 * of any validation, so an unusable rung took `h2`, `buildStyleRule` dropped it
 * silently, that level went unsized, and a perfectly good smaller rung was never
 * considered — while `ladderLevelCount` over-reported by one.
 *
 * Two bounds filter the candidates, both comparing NUMBERS to NUMBERS across the
 * two differently-partitioned arrays (see the file header):
 *
 *   - CEILING, when a display token exists: rungs `>=` the display size are
 *     dropped. That rung is `h1`'s, and giving it to `h2` as well would put the
 *     page's second-level heading at hero size.
 *   - FLOOR, when a body token exists: rungs `<=` the body size are dropped. A
 *     heading smaller than the page's own reading text is not a heading, and the
 *     source's scale contains plenty of such rungs — `deriveTypeScale` samples
 *     captions, labels and fine print alongside headings.
 *
 * WITH NO BODY TOKEN THE FLOOR IS SKIPPED ENTIRELY, and the consequence is worth
 * stating rather than leaving to be discovered: the ladder then sizes headings
 * from whatever the scale's smallest rungs are, captions and fine print
 * included, so a capture with a `heading` token but no `body` token can produce
 * `h2: 16px, h3: 15px, … h6: 12px`. No floor is invented to prevent it — the
 * body size is the only principled one available, and picking a number here
 * would be inventing a value in the capture's own domain, which
 * `MONO_PRESERVATION_FAMILY`'s doc comment is explicit is not a precedent this
 * module may follow. The shape is rare (`roles.ts` emits `body` whenever any
 * non-mono, non-ui cluster exists at all, so a heading token without one means
 * the source had headings and no prose) and it fails toward TOO SMALL, which is
 * a mild page rather than a defaced one.
 *
 * With no display token the ceiling is lifted AND `h1` joins the levels, which
 * is the case M4-2 hands over via `HEADING_SELECTOR_WITH_H1`. Getting this wrong
 * is a real inversion rather than a nicety: with no display token and the ladder
 * still starting at `h2`, `h2` takes the capture's largest rung while `h1` keeps
 * whatever the target declared, so a target with a modest `h1` renders its
 * second-level headings LARGER than its first.
 *
 * Fewer surviving rungs than levels is normal and is not padded: the levels that
 * get one are sized, the rest keep M4-2's behaviour.
 */
export function buildHeadingLadderRules(
  scale: readonly ScaleStep[],
  tokens: readonly TypeToken[],
): StyleRuleInput[] {
  let heading: TypeToken | undefined;
  let display: TypeToken | undefined;
  let body: TypeToken | undefined;
  for (const token of tokens) {
    // First wins, matching `tokensByRole` in selectors.ts — the same array may
    // have crossed a message boundary, and "last wins" lets a duplicate decide.
    if (token.role === 'heading' && heading === undefined) heading = token;
    else if (token.role === 'display' && display === undefined) display = token;
    else if (token.role === 'body' && body === undefined) body = token;
  }
  if (heading === undefined) return [];

  const levels = display === undefined ? HEADING_LADDER_LEVELS : HEADING_LADDER_LEVELS.slice(1);
  const ceiling = display?.size;
  const floor = body?.size;

  const candidates = scale
    .filter((step) => Number.isFinite(step.size))
    .filter((step) => (ceiling === undefined ? true : step.size < ceiling))
    .filter((step) => (floor === undefined ? true : step.size > floor))
    // `deriveTypeScale` documents ascending order; sorting here rather than
    // relying on it, because `scale` may have been read back from storage or
    // crossed a message boundary and `parseCapture` does not check ordering.
    .sort((a, b) => b.size - a.size);

  // One pass, taking the first `levels.length` rungs that both serialise and
  // are distinct from every rung already taken. Deliberately NOT a `slice`
  // followed by validation — that is the ordering the guard exists to correct.
  const rules: StyleRuleInput[] = [];
  const declared = new Set<string>();
  for (const step of candidates) {
    if (rules.length >= levels.length) break;
    const size = serializeDeclaration('font-size', step.size);
    if (size === null) continue;
    if (declared.has(size.value)) continue;
    const level = levels[rules.length];
    if (level === undefined) break;
    declared.add(size.value);
    // The raw number is emitted, not `size.value`: `buildStyleRule` runs the
    // same serialiser over it downstream, and handing it a pre-formatted string
    // would send a `px` value into `serializeFontSize`, which takes a number.
    // The call above is a GATE, not a conversion.
    rules.push({ selector: level, declarations: [{ property: 'font-size', value: step.size }] });
  }
  return rules;
}

// ---------------------------------------------------------------------------
// Composition
// ---------------------------------------------------------------------------

/** Everything the composer needs. Nothing here is read from a global. */
export type ApplyCompositionInput = {
  /** `Capture.tokens.typography`. */
  tokens: readonly TypeToken[];
  /** `Capture.scale`. Only the sizes are read; see the file header. */
  scale: readonly ScaleStep[];
  /** SPEC §6.4 rung 1 — faces whose bytes are held in session storage. */
  faces?: readonly ApplyFontFace[];
  /**
   * SPEC §6.4 rung 2 — Google Fonts stylesheet TEXT, one entry per face that
   * resolved that way. Re-sanitised here; see the file header on why the
   * sender's own validation is not part of this function's trust argument.
   */
  googleStylesheets?: readonly string[];
  preserveFamilies?: readonly TypeRole[];
  /** M4-3's `buildIconPreservation(...).rules`, derived from the TARGET page. */
  iconRules?: readonly StyleRuleInput[];
};

/**
 * The composed sheet plus what went into it. The counts are not decoration:
 * they are how a caller (and a test) tells "this section emitted nothing" from
 * "this section was never reached", which a look at `css` alone cannot do.
 */
export type ApplyComposition = {
  /** The exact string to inject. Empty when the capture produced no rules at all. */
  css: string;
  /** `@font-face` blocks emitted from `faces`. */
  fontFaceCount: number;
  /** Faces offered that failed a gate in {@link buildFontFaceRule}. */
  droppedFaceCount: number;
  /** Faces skipped as duplicates of an already-emitted (family, weight, style). */
  duplicateFaceCount: number;
  /** Google Fonts stylesheets that survived re-sanitisation. */
  googleStylesheetCount: number;
  /** Stylesheets offered that did not. */
  droppedGoogleStylesheetCount: number;
  /** Heading levels the ladder sized. */
  ladderLevelCount: number;
  /** Icon restoration rules that survived `buildStyleRule`. */
  iconRuleCount: number;
};

/**
 * Assemble the single stylesheet an apply injects.
 *
 * The output is a pure function of the input — no clock, no randomness, no
 * iteration over an unordered collection — which is what M4-5's byte comparison
 * and M4-6's computed-style comparison both rest on. Calling it twice with the
 * same input returns the identical string; calling it with the same capture
 * against the same unchanged target page does too, because the only
 * target-derived input (`iconRules`) is itself documented as a pure function of
 * the DOM.
 *
 * An empty `css` is a real outcome, not a failure: a capture with no tokens
 * produces no rules (`buildApplyRules` returns `[]` for one), and the caller
 * decides what to do about it. Injecting an empty string is not this function's
 * call to make.
 */
export function composeApplyStylesheet(input: ApplyCompositionInput): ApplyComposition {
  const faces = input.faces ?? [];
  const offeredSheets = input.googleStylesheets ?? [];
  const iconRules = input.iconRules ?? [];

  const fontFaces = buildFontFaceRules(faces);

  const googleBlocks: string[] = [];
  for (const sheet of offeredSheets) {
    const validation = sanitizeGoogleFontsStylesheet(sheet);
    // The sanitiser's own REBUILT text, never the input string.
    if (validation.ok) googleBlocks.push(validation.css);
  }

  const captureRules = buildApplyRules(input.tokens, input.preserveFamilies);
  const ladderRules = buildHeadingLadderRules(input.scale, input.tokens);
  // ICON RULES RIDE ON THE CAPTURE'S RULES AND ARE NOT EMITTED WITHOUT THEM.
  // They exist for exactly one reason — to repair what M4-2's `*` rule breaks —
  // so with no `*` rule there is nothing to repair, and every restoration rule
  // would set an element's family to the family it already has. That is
  // gratuitous CSS on a target nothing else touched, which is the same call
  // `buildApplyRules` makes when it declines to emit even the monospace
  // preservation rule for an empty token set. It also keeps the composer from
  // producing a sheet assembled ENTIRELY from target-derived input, which is a
  // strictly better property for a string that gets injected into that target.
  const appliedIconRules = captureRules.length === 0 ? [] : iconRules;
  const styleRules: StyleRuleInput[] = [...captureRules, ...ladderRules, ...appliedIconRules];
  const styleCss = buildStylesheet(styleRules);

  // Each section already ends in a newline (`buildStylesheet` appends one; the
  // font-face join adds them). Sections are concatenated rather than joined so
  // an empty section contributes nothing at all — a stray blank line would be a
  // byte difference between two runs that agreed on every rule.
  const sections: string[] = [];
  for (const block of fontFaces.blocks) sections.push(`${block}\n`);
  for (const block of googleBlocks) sections.push(block.endsWith('\n') ? block : `${block}\n`);
  if (styleCss.length > 0) sections.push(styleCss);

  // `iconRuleCount` counts what SURVIVED, so a rule whose selector M4-1 refuses
  // is not reported as applied. `buildStylesheet` drops silently, so the count
  // is taken by re-running the same gate rather than by trusting the input
  // length.
  let iconRuleCount = 0;
  for (const rule of appliedIconRules) {
    if (buildStylesheet([rule]).length > 0) iconRuleCount += 1;
  }

  return {
    css: sections.join(''),
    fontFaceCount: fontFaces.blocks.length,
    droppedFaceCount: fontFaces.dropped,
    duplicateFaceCount: fontFaces.duplicates,
    googleStylesheetCount: googleBlocks.length,
    droppedGoogleStylesheetCount: offeredSheets.length - googleBlocks.length,
    ladderLevelCount: ladderRules.length,
    iconRuleCount,
  };
}
