// SPDX-License-Identifier: GPL-3.0-or-later
// Metric-similarity substitution (M3-6) — rung 3 of SPEC §6.4's font-transfer
// fallback chain: "nearest free match by metric similarity (x-height ratio,
// width, contrast, terminal style) → apply, and label it visibly".
//
// Pure string/data judgement, no DOM, no globals, no `@font-face` anywhere in
// it — the same split classify.ts makes, and for the same reason: the CURATED
// TABLE below is the part of this module most certain to need editing, and
// editing it should never require reasoning about stylesheet traversal or
// apply-time injection.
//
// ---------------------------------------------------------------------------
// Why this module exists at all, and why it is a legal artefact
// ---------------------------------------------------------------------------
//
// FONT-LICENSING.md states the project's position plainly: most commercial web
// font licences are domain-locked, so rendering Site A's licensed font on Site
// B falls outside the grant Site A's owner holds, and "it's only a preview" is
// a mitigating fact about the design rather than a defence. One of the
// mitigations that document commits to is "substitute-by-default for detected
// commercial fonts". This module is that mitigation's implementation, so two
// of its properties are legal claims and not merely code quality:
//
//   1. EVERY TARGET IS GENUINELY FREELY LICENSED. `FREE_SUBSTITUTE_TARGETS`
//      records the specific licence for each, `FreeFontLicence` is a closed
//      union so adding a licence is a reviewable diff rather than a typo, and
//      every target's licence is mirrored in FONT-LICENSING.md (there is a
//      test that reads that file and fails if a target is missing from it).
//      A family whose licence could not be established with confidence is NOT
//      in the catalogue — see "What is deliberately not here".
//   2. AN UNKNOWN FAMILY FALLS THROUGH TO RUNG 4, IT IS NEVER GUESSED. See
//      "The fall-through discipline" below.
//
// ---------------------------------------------------------------------------
// The fall-through discipline — the sharpest rule in this file
// ---------------------------------------------------------------------------
//
// A plausible-looking wrong substitute is WORSE than no substitute. SPEC §6.4
// closes with "never silently substitute — a wrong preview presented as right
// is worse than no preview", and P0-6 requires the user be told honestly what
// happened; a confident wrong answer defeats exactly that. So
// {@link substituteFontFamily} returns a `TransferOutcome` variant, never a
// bare family string:
//
//   - a family in the table  → `{ kind: 'substitute', substituteFamily, reason }`  (rung 3)
//   - anything else          → `{ kind: 'family-name-only', reason }`              (rung 4)
//
// There is no third path, no "closest by string distance", no "it's a sans, so
// use Inter". `TransferOutcome`'s whole design intent (see its doc comment in
// types/capture.ts) is that a silent substitution is a compile error rather
// than a code-review question, and returning the union rather than a string is
// how this module honours that. The nearest-match search happens once, by a
// human, at the time an entry is added — it is not performed at runtime over
// an incomplete metric database, because a search over incomplete data always
// returns *something*, and "something" is the failure mode being avoided.
//
// ---------------------------------------------------------------------------
// What "metric similarity" is modelled as, and why it is four fields
// ---------------------------------------------------------------------------
//
// SPEC names four properties, and they are named rather than merely implied
// because together they determine whether swapping one family for another
// preserves a layout AND its texture:
//
//   - `xHeightRatio` — x-height as a fraction of the em. Two families set at
//     the same `font-size` with different x-heights read as different SIZES,
//     not as different fonts. This is the property a reader notices first.
//   - `width`        — the horizontal proportion class. Width drives advance
//     widths, so it drives line breaks: a condensed → normal swap reflows
//     every paragraph on the page.
//   - `contrast`     — thick/thin stroke modulation. Sets the page's colour
//     (its grey value) and whether the face reads as text or as display.
//   - `terminals`    — how strokes end. Contributes nothing to layout and
//     everything to identity; it is what separates a substitution that reads
//     as "the same kind of typeface" from one that reads as a mistake.
//
// The values below are RECORDED, not measured at runtime. This module never
// parses a font binary — `packages/core` has zero runtime dependencies and no
// font parser, and rung 3 has to answer for a family whose bytes it may never
// have been able to fetch in the first place (that is often WHY rung 3 was
// reached). The numbers are approximate, given to two decimal places, taken
// from published metrics where available and estimated from specimens
// otherwise; {@link MAX_X_HEIGHT_DELTA} is set wide enough that a ±0.01 error
// in any single figure cannot flip a pairing. They earn their place by making
// every pairing CHECKABLE — {@link checkPairing} states the four rules as code
// and the test suite runs it over the whole table, so a future contributor
// cannot add "Font X → Font Y, trust me" without the numbers agreeing.
//
// This is deliberately NOT a font-matching engine. There is no distance
// metric, no ranking, no nearest-neighbour search. It is a curated table with
// visible reasoning and a machine-checked consistency rule.
//
// ---------------------------------------------------------------------------
// Which way to err
// ---------------------------------------------------------------------------
//
// icon-fonts.ts errs toward detecting, because there a false negative breaks
// the page. Here the asymmetry runs the other way and every judgement in this
// file follows it:
//
//   - False negative (a commercial family absent from the table): rung 4. The
//     target page renders its own fallback stack and the user is told exactly
//     that. The preview is less faithful; nothing is claimed that isn't true.
//   - False positive (a family paired with a poor match): the user is shown a
//     substitute labelled as a good metric match when it isn't, which is the
//     confident-and-wrong labelling P0-6 exists to prevent — and, if the
//     "commercial" judgement was wrong, a needless fidelity loss on a font
//     that could legitimately have transferred.
//
// So a pairing that cannot be justified is omitted, and the table stays short.

import type { FontOrigin, TransferOutcome } from '../types/capture.js';
import { normalizeFamilyName } from './classify.js';

// ---------------------------------------------------------------------------
// Metric vocabulary
// ---------------------------------------------------------------------------

/**
 * Horizontal proportion class. Coarse on purpose: the distinction that matters
 * for substitution is "will this reflow the page", and that is a three-bucket
 * question, not a continuous one.
 *
 * No entry in the current table is `'condensed'` or `'extended'` — every
 * family covered so far is a normal-width text face. The classes exist so that
 * a future entry cannot silently pair across widths: {@link checkPairing}
 * rejects that outright, which is the one metric rule with no tolerance at all.
 */
export type FontWidth = 'condensed' | 'normal' | 'extended';

/**
 * Stroke-contrast class — the ratio between a family's thickest and thinnest
 * strokes.
 *
 *   - `'low'`      — near-monoline. Grotesques, geometric sans, most monos.
 *   - `'moderate'` — visible modulation but no hairlines. Georgia, most
 *                    screen-oriented text serifs.
 *   - `'high'`     — thin strokes markedly thinner than thick ones. Times New
 *                    Roman, Didones, most display serifs.
 */
export type StrokeContrast = 'low' | 'moderate' | 'high';

/**
 * How strokes end. Contributes nothing to layout and everything to identity —
 * see the file header.
 *
 *   - `'horizontal'`      — cut flat, perpendicular to the vertical axis
 *                           (Helvetica, Futura, Inter).
 *   - `'sheared'`         — cut at an angle following the stroke (Arial,
 *                           Myriad, most humanist sans).
 *   - `'rounded'`         — terminals visibly rounded off (Nunito, Quicksand).
 *   - `'bracketed-serif'` — serifs joined to the stem by a curve (Times New
 *                           Roman, Georgia, Garamonds).
 *   - `'slab-serif'`      — rectangular, unbracketed or barely bracketed serifs
 *                           (Courier New, Roboto Slab).
 *
 * `'rounded'` is unused by the current table and kept deliberately: it is part
 * of the vocabulary a contributor needs in order to classify a candidate
 * honestly, and a contributor who has no term for "rounded" will reach for
 * `'horizontal'` and record something false.
 */
export type TerminalStyle = 'horizontal' | 'sheared' | 'rounded' | 'bracketed-serif' | 'slab-serif';

/** The four properties SPEC §6.4 names, recorded per family. */
export type FontMetrics = {
  /**
   * x-height divided by units-per-em, to two decimal places. Approximate —
   * see the file header on where these numbers come from and why
   * {@link MAX_X_HEIGHT_DELTA} is set wide enough to absorb the error.
   */
  xHeightRatio: number;
  width: FontWidth;
  contrast: StrokeContrast;
  terminals: TerminalStyle;
};

// ---------------------------------------------------------------------------
// The free-target catalogue — the legal claim
// ---------------------------------------------------------------------------

/**
 * Licences this project accepts as "genuinely freely licensed" for the purpose
 * of substitution: they permit redistribution and use on any site, by anyone,
 * with no domain lock and no fee. A closed union rather than a bare `string`
 * so that widening the definition of "free" is a reviewable one-line diff
 * with this comment attached to it, not an unnoticed value in a table row.
 *
 * `'Apache 2.0'` is listed because several Google-published families were
 * released under it before the Open Font Licence became Google Fonts' norm,
 * and a future entry may legitimately need it. No current target uses it.
 */
export type FreeFontLicence = 'SIL OFL 1.1' | 'Apache 2.0';

/** The families this module is willing to substitute IN. */
export type FreeSubstituteFamily =
  | 'Arimo'
  | 'Cousine'
  | 'Gelasio'
  | 'Inconsolata'
  | 'Inter'
  | 'Jost'
  | 'Montserrat'
  | 'Source Sans 3'
  | 'Tinos';

export type FreeFontTarget = {
  family: FreeSubstituteFamily;
  licence: FreeFontLicence;
  /** Who publishes it and where its licence text lives, in prose. */
  provenance: string;
  /**
   * Whether the family is published on Google Fonts.
   *
   * Load-bearing, not trivia. A substitute the target page cannot actually
   * fetch renders as the target's own fallback, which is rung 4 wearing rung
   * 3's label — the user is told "substituted with X" and sees something else.
   * Google Fonts is the one delivery route the apply step already has (it is
   * rung 2's mechanism), so a target that is not on it has no way to arrive.
   * Every current target is `true`, and a test pins that; an entry that is not
   * on Google Fonts needs a delivery route designed for it before it can be
   * listed here. This is why, for example, Microsoft's Selawik (SIL OFL 1.1,
   * metric-compatible with Segoe UI, and otherwise an ideal target) is absent.
   *
   * ONE NOTION, TWO RECORDINGS. Since M3-5, `fonts/google.ts` holds the
   * catalogue that makes this flag operational — the verified family list and
   * the CSS2 URL rung 2 actually uses. This field is not a second opinion
   * about it: `google.test.ts` asserts every `FreeSubstituteFamily` appears in
   * `GOOGLE_FONTS_CATALOGUE`, so the two cannot drift. This field stays
   * because a reviewer reading a target row should see the claim inline
   * rather than having to cross-reference another file, and because it is the
   * field the "how to add a target" procedure below tells a contributor to
   * fill in.
   *
   * A WARNING FOR THAT PROCEDURE, learned the expensive way in M3-5: "I
   * searched fonts.google.com and got a result" is NOT sufficient evidence.
   * The public CSS2 endpoint answers 200 for Helvetica, Helvetica Neue,
   * Proxima Nova, Times New Roman, Georgia, Avenir and Consolas — every one
   * of them a row in the table below — plus Verdana, which is not a row.
   * It serves them from Google's RESTRICTED product-licensed path
   * (`gstatic.com/l/font?kit=…`) rather than the open catalogue's
   * (`gstatic.com/s/…`). See google.ts's header for the check that
   * distinguishes them.
   */
  onGoogleFonts: boolean;
  metrics: FontMetrics;
};

/**
 * Every family this module will ever name as a substitute, with the licence
 * that makes it safe to name.
 *
 * ## How to add a target
 *
 * 1. Establish the licence FROM THE FONT'S OWN DISTRIBUTION — the `OFL.txt` /
 *    `LICENSE` shipped in the repository or archive the fonts come from, not a
 *    blog post, a "free fonts" aggregator, or a Google Fonts category page. If
 *    you cannot establish it with confidence, the target does not go in. A
 *    short table beats a long one with a wrong row: a wrong row here is a
 *    licensing claim this project makes in public and cannot support.
 * 2. Record the exact licence in `licence`, add the family to
 *    FONT-LICENSING.md's substitution-target table, and note any licence
 *    HISTORY in `provenance` rather than silently picking one of two answers —
 *    several Google-published families shipped under Apache 2.0 before moving
 *    to the OFL, and a reader deserves to know which fact they are relying on.
 * 3. Confirm `onGoogleFonts` by finding the family on fonts.google.com. If it
 *    is not there, do not add it — see the field's doc comment.
 * 4. Record `metrics` and pair it with a source family. `checkPairing` and the
 *    table tests will tell you if the pairing does not hold up.
 *
 * ## What is deliberately not here
 *
 * Targets whose licence has a history this file cannot summarise honestly in
 * one line, and targets that are not distributable through the one delivery
 * route apply has. Both exclusions cost fidelity and nothing else: the source
 * families they would have served fall through to rung 4, which is a labelled,
 * honest outcome.
 */
export const FREE_SUBSTITUTE_TARGETS: Record<FreeSubstituteFamily, FreeFontTarget> = {
  Arimo: {
    family: 'Arimo',
    licence: 'SIL OFL 1.1',
    provenance:
      'Steve Matteson / Google, published on Google Fonts. Originally released in 2010 as part of the Chrome OS core fonts under Apache 2.0 and later redistributed under the OFL; both are free licences, so the family is safe to substitute either way.',
    onGoogleFonts: true,
    // Drawn to Arial's advance widths, which is the whole point of the family.
    metrics: { xHeightRatio: 0.52, width: 'normal', contrast: 'low', terminals: 'sheared' },
  },
  Cousine: {
    family: 'Cousine',
    licence: 'SIL OFL 1.1',
    provenance:
      'Steve Matteson / Google, published on Google Fonts. Same Chrome OS core-fonts release and same Apache-2.0-then-OFL history as Arimo.',
    onGoogleFonts: true,
    metrics: { xHeightRatio: 0.42, width: 'normal', contrast: 'low', terminals: 'slab-serif' },
  },
  Gelasio: {
    family: 'Gelasio',
    licence: 'SIL OFL 1.1',
    provenance: 'Eben Sorkin, published on Google Fonts under the OFL.',
    onGoogleFonts: true,
    metrics: {
      xHeightRatio: 0.48,
      width: 'normal',
      contrast: 'moderate',
      terminals: 'bracketed-serif',
    },
  },
  Inconsolata: {
    family: 'Inconsolata',
    licence: 'SIL OFL 1.1',
    provenance: 'Raph Levien, published on Google Fonts under the OFL.',
    onGoogleFonts: true,
    metrics: { xHeightRatio: 0.52, width: 'normal', contrast: 'low', terminals: 'horizontal' },
  },
  Inter: {
    family: 'Inter',
    licence: 'SIL OFL 1.1',
    provenance:
      'Rasmus Andersson, github.com/rsms/inter (LICENSE.txt in the repository root — the OFL 1.1 text; the file is not named OFL.txt); also published on Google Fonts.',
    onGoogleFonts: true,
    metrics: { xHeightRatio: 0.55, width: 'normal', contrast: 'low', terminals: 'horizontal' },
  },
  Jost: {
    family: 'Jost',
    licence: 'SIL OFL 1.1',
    provenance: 'Owen Earl / indestructible type*, published on Google Fonts under the OFL.',
    onGoogleFonts: true,
    // 460/1000, declared identically by every master in the upstream sources
    // (`sources/UFO/400.ufo/fontinfo.plist` through `900.ufo`). An earlier
    // revision of this table recorded 0.48 from a specimen estimate. It was
    // wrong, and it was the one figure this file had singled out as the
    // judgement a pairing turned on — take numbers off the font, not off a
    // specimen.
    metrics: { xHeightRatio: 0.46, width: 'normal', contrast: 'low', terminals: 'horizontal' },
  },
  Montserrat: {
    family: 'Montserrat',
    licence: 'SIL OFL 1.1',
    provenance: 'Julieta Ulanovsky and contributors, published on Google Fonts under the OFL.',
    onGoogleFonts: true,
    metrics: { xHeightRatio: 0.52, width: 'normal', contrast: 'low', terminals: 'horizontal' },
  },
  'Source Sans 3': {
    family: 'Source Sans 3',
    licence: 'SIL OFL 1.1',
    provenance:
      "Paul D. Hunt / Adobe, github.com/adobe-fonts/source-sans (Adobe's first open-source family, OFL from its 2012 release as Source Sans Pro); also published on Google Fonts.",
    onGoogleFonts: true,
    metrics: { xHeightRatio: 0.49, width: 'normal', contrast: 'low', terminals: 'sheared' },
  },
  Tinos: {
    family: 'Tinos',
    licence: 'SIL OFL 1.1',
    provenance:
      'Steve Matteson / Google, published on Google Fonts. Same Chrome OS core-fonts release and same Apache-2.0-then-OFL history as Arimo.',
    onGoogleFonts: true,
    metrics: {
      xHeightRatio: 0.45,
      width: 'normal',
      contrast: 'high',
      terminals: 'bracketed-serif',
    },
  },
};

// ---------------------------------------------------------------------------
// The substitution table
// ---------------------------------------------------------------------------

export type SubstitutionEntry = {
  /** Canonical family name, spelled as the foundry spells it. */
  family: string;
  /**
   * Other real spellings of the SAME family, matched identically to `family`.
   *
   * Data, not algorithm — see "Family-name matching" below. Every alias here
   * is a spelling that appears in real page CSS: a compound spelling
   * (`HelveticaNeue`), a PostScript name (`ArialMT`), an Adobe Fonts kit name
   * (`proxima-nova`, which is how an Adobe Fonts kit declares its families),
   * or a foundry variant that shares the parent's metrics closely enough for
   * the same pairing to hold.
   *
   * NOT here: weight and style suffixes (`HelveticaNeue-Light`,
   * `Circular Std Book`). They are combinatorially many, and an unmatched
   * spelling falls through to rung 4 — the safe direction. See "Known
   * limitations" at the bottom of this file.
   */
  aliases: readonly string[];
  /**
   * Who licenses this family commercially today. Every entry in this table is
   * a commercial family, which is what makes {@link shouldSubstituteByDefault}
   * able to answer without being asked.
   *
   * There is deliberately no purchase URL here. `FontDescriptor.commercial`
   * wants `{ foundry, purchaseUrl }`, but a purchase URL is a link this
   * product would SHOW A USER, and a wrong or rotted one is a worse defect
   * than a missing one; sourcing and maintaining those links is SPEC P1-4's
   * job (commercial-font labelling + Buy link), together with the UI that
   * renders them. This table supplies the half P1-4 cannot derive on its own —
   * which families are commercial, and who by.
   */
  foundry: string;
  metrics: FontMetrics;
  target: FreeSubstituteFamily;
  /** Why this pairing, in one sentence, for a reader auditing the table. */
  note: string;
};

/**
 * Commercial families mapped to the nearest freely licensed match, sorted
 * alphabetically by `family`.
 *
 * ## How to add an entry, and what evidence justifies one
 *
 * 1. Confirm the family is actually commercial and name the foundry that
 *    licenses it. This has the same legal-care requirement as the target
 *    catalogue, in the opposite direction: marking a FREE family commercial
 *    substitutes it needlessly and costs fidelity for no legal gain.
 * 2. Record its four metrics. Published foundry specimens give x-height
 *    directly for some families; otherwise measure from a specimen and round
 *    to two decimal places. Do not record a number you would not defend.
 * 3. Pick the target. The rule, in order: prefer a target designed to be
 *    METRIC-COMPATIBLE with the source (Arimo for Arial, Tinos for Times New
 *    Roman, Cousine for Courier New, Gelasio for Georgia — these share advance
 *    widths by design, so line breaks survive exactly); otherwise prefer the
 *    nearest match on the four recorded properties.
 * 4. Run the tests. {@link checkPairing} enforces the four rules mechanically;
 *    if it rejects your pairing, the answer is a different target or no entry,
 *    never a wider tolerance.
 * 5. Add aliases only for spellings you have actually seen on a real page,
 *    the same evidence bar `ICON_FONT_DENYLIST` sets in capture/icon-fonts.ts.
 *
 * ## What is deliberately not here
 *
 * Most of the commercial web. Founders Grotesk, Tiempos, Suisse Int'l, Lyon,
 * Canela, Whitney, Sofia Pro, Brandon Grotesque and every bespoke corporate
 * face are all common enough to be worth covering and are all absent, because
 * for each one either the source metrics or the best free target could not be
 * established confidently enough to defend. They fall through to rung 4, which
 * is a labelled, honest outcome — see "Which way to err" in the file header.
 *
 * ## This table is not a register of commercial fonts
 *
 * A family's ABSENCE here is not evidence that it is freely licensed; it only
 * means this module has no curated substitute for it. Tiempos is commercial
 * and is not in this table. {@link shouldSubstituteByDefault} therefore also
 * honours a caller-supplied `commercial` field, so a family identified as
 * commercial upstream still substitutes by default even though the outcome
 * for it will be rung 4.
 */
export const SUBSTITUTION_TABLE: readonly SubstitutionEntry[] = [
  {
    family: 'Aktiv Grotesk',
    // Adobe Fonts kits declare their families in lowercase-hyphenated form.
    aliases: ['aktiv-grotesk'],
    foundry: 'Dalton Maag',
    metrics: { xHeightRatio: 0.52, width: 'normal', contrast: 'low', terminals: 'horizontal' },
    target: 'Inter',
    note: 'Neutral neo-grotesque in the same x-height band as Inter, with the same flat terminals.',
  },
  {
    family: 'Arial',
    aliases: ['ArialMT', 'Arial MT'],
    foundry: 'Monotype',
    metrics: { xHeightRatio: 0.52, width: 'normal', contrast: 'low', terminals: 'sheared' },
    target: 'Arimo',
    note: 'Arimo is metric-compatible with Arial by design — identical advance widths, so line breaks are preserved exactly rather than approximately. This is the strongest pairing in the table.',
  },
  {
    family: 'Avenir',
    aliases: ['Avenir LT Std'],
    foundry: 'Monotype',
    metrics: { xHeightRatio: 0.47, width: 'normal', contrast: 'low', terminals: 'horizontal' },
    target: 'Jost',
    // 0.468 measured from the font's OS/2 sxHeight over head.unitsPerEm.
    note: 'Geometric sans with a modest x-height and long extenders; Jost sits in the same proportion band, where Montserrat and Poppins are both markedly larger on the x-height.',
  },
  {
    family: 'Avenir Next',
    // A separate entry rather than an alias of Avenir: Avenir Next is a
    // redrawing with a larger x-height, and folding it into Avenir's row would
    // record a figure for it that is not its own.
    aliases: ['AvenirNext'],
    foundry: 'Monotype',
    metrics: { xHeightRatio: 0.49, width: 'normal', contrast: 'low', terminals: 'horizontal' },
    target: 'Jost',
    note: 'As Avenir, but measurably larger on the x-height — 0.468 against 0.498, measured off the two fonts — which is what makes it a row of its own rather than an alias.',
  },
  {
    family: 'Circular',
    aliases: ['Circular Std', 'CircularStd'],
    foundry: 'Lineto',
    metrics: { xHeightRatio: 0.5, width: 'normal', contrast: 'low', terminals: 'horizontal' },
    target: 'Montserrat',
    note: 'Geometric sans with a double-storey "a" and near-circular bowls; Montserrat matches on both counts where Poppins (single-storey "a") does not.',
  },
  {
    family: 'Consolas',
    aliases: [],
    foundry: 'Microsoft',
    metrics: { xHeightRatio: 0.51, width: 'normal', contrast: 'low', terminals: 'horizontal' },
    target: 'Inconsolata',
    note: 'Inconsolata was drawn explicitly as an open humanist monospace in the Consolas mould; the x-heights sit one hundredth apart.',
  },
  {
    family: 'Courier New',
    aliases: ['CourierNewPSMT', 'Courier'],
    foundry: 'Monotype',
    metrics: { xHeightRatio: 0.42, width: 'normal', contrast: 'low', terminals: 'slab-serif' },
    target: 'Cousine',
    note: "Cousine is metric-compatible with Courier New by design. `Courier` is aliased in because it shares Courier New's metrics and is routinely written as a synonym for it in CSS.",
  },
  {
    family: 'Futura',
    aliases: ['futura-pt', 'Futura PT', 'Futura Std'],
    // Futura is sold in several independent releases (Monotype, ParaType's
    // Futura PT, Neufville's Futura ND). None of them is freely licensed, and
    // the foundry named here is the one most commonly licensed for web use.
    foundry: 'Monotype',
    metrics: { xHeightRatio: 0.46, width: 'normal', contrast: 'low', terminals: 'horizontal' },
    target: 'Jost',
    note: "Jost* is an explicitly Futura-derived design and the only free geometric sans that holds Futura's famously small x-height — both measure 0.46, so this is an exact match rather than the weakest row in the table.",
  },
  {
    family: 'GT America',
    aliases: [],
    foundry: 'Grilli Type',
    metrics: { xHeightRatio: 0.52, width: 'normal', contrast: 'low', terminals: 'horizontal' },
    target: 'Inter',
    note: 'American-gothic/Swiss-grotesque hybrid; Inter matches its x-height band, monoline weight and flat terminals.',
  },
  {
    family: 'Georgia',
    aliases: ['Georgia Pro'],
    foundry: 'Microsoft',
    metrics: {
      xHeightRatio: 0.48,
      width: 'normal',
      contrast: 'moderate',
      terminals: 'bracketed-serif',
    },
    target: 'Gelasio',
    note: 'Gelasio is metric-compatible with Georgia by design, matching both its advance widths and its unusually large x-height for a text serif.',
  },
  {
    family: 'Gotham',
    aliases: ['Gotham SSm', 'Gotham HTF'],
    foundry: 'Hoefler&Co',
    metrics: { xHeightRatio: 0.51, width: 'normal', contrast: 'low', terminals: 'horizontal' },
    target: 'Montserrat',
    note: 'Montserrat was drawn from the same lineage of geometric urban signage lettering and lands within a hundredth of Gotham on the x-height.',
  },
  {
    family: 'Graphik',
    aliases: [],
    foundry: 'Commercial Type',
    metrics: { xHeightRatio: 0.52, width: 'normal', contrast: 'low', terminals: 'horizontal' },
    target: 'Inter',
    note: 'Neutral geometric-grotesque hybrid; Inter is the closest free family on all four properties.',
  },
  {
    family: 'Helvetica',
    // Neue Haas Grotesk is Monotype's re-release of Helvetica's original
    // drawings under its pre-Helvetica name, so the text cut belongs on this
    // row rather than in one of its own.
    //
    // `Neue Haas Grotesk Display` is deliberately NOT aliased here. It is a
    // display cut, and a display cut carries a materially smaller x-height
    // than its text sibling — folding it onto this row would attribute 0.52 to
    // a face that does not have it, which is exactly the qualifier fold this
    // file rejects under "Family-name matching" and exactly the gap conceded
    // under "Known limitations". Aliasing it in while conceding the table
    // cannot express it was a contradiction. It falls through to rung 4 until
    // someone measures the cut and gives it a row.
    aliases: ['Neue Haas Grotesk', 'Neue Haas Grotesk Text'],
    foundry: 'Monotype',
    metrics: { xHeightRatio: 0.52, width: 'normal', contrast: 'low', terminals: 'horizontal' },
    target: 'Inter',
    // Arimo was the obvious alternative and lost on terminals: Arial's angled
    // cuts against Helvetica's horizontal ones are the textbook difference
    // between the two faces, and Inter reproduces the horizontal cut. Arimo's
    // exact-width guarantee is inherited from Arial, which was drawn to
    // Helvetica's widths — a real but second-hand claim this file would rather
    // not lean on when a same-texture match is available.
    note: 'Inter is a screen-oriented neo-grotesque with the same horizontal terminals and a marginally larger x-height.',
  },
  {
    family: 'Helvetica Neue',
    aliases: ['HelveticaNeue', 'Helvetica Neue LT Std'],
    foundry: 'Monotype',
    metrics: { xHeightRatio: 0.52, width: 'normal', contrast: 'low', terminals: 'horizontal' },
    target: 'Inter',
    note: "As Helvetica. Helvetica Neue's widths were redrawn, so no free family is metric-compatible with it and the pairing is on texture and proportion alone.",
  },
  {
    family: 'Myriad Pro',
    aliases: ['myriad-pro', 'Myriad'],
    foundry: 'Adobe',
    metrics: { xHeightRatio: 0.48, width: 'normal', contrast: 'low', terminals: 'sheared' },
    target: 'Source Sans 3',
    note: "Adobe's own open humanist sans, drawn in the same tradition as Myriad and the closest free match on every property.",
  },
  {
    family: 'Proxima Nova',
    aliases: ['proxima-nova', 'ProximaNova', 'Proxima Nova Alt'],
    foundry: 'Mark Simonson Studio',
    metrics: { xHeightRatio: 0.49, width: 'normal', contrast: 'low', terminals: 'horizontal' },
    target: 'Montserrat',
    note: 'Geometric skeleton with humanist proportions; Montserrat is the standard free stand-in and sits within three hundredths on the x-height.',
  },
  {
    family: 'Söhne',
    // The ASCII spelling sites reach for when they would rather not put a
    // non-ASCII character in a CSS identifier.
    aliases: ['Soehne'],
    foundry: 'Klim Type Foundry',
    metrics: { xHeightRatio: 0.52, width: 'normal', contrast: 'low', terminals: 'horizontal' },
    target: 'Inter',
    note: "Akzidenz-derived neo-grotesque drawn for screens, which is Inter's own brief; they share x-height band, monoline weight and flat terminals.",
  },
  {
    family: 'Times New Roman',
    aliases: ['TimesNewRomanPSMT', 'Times New Roman PS MT', 'Times'],
    foundry: 'Monotype',
    metrics: {
      xHeightRatio: 0.45,
      width: 'normal',
      contrast: 'high',
      terminals: 'bracketed-serif',
    },
    target: 'Tinos',
    note: 'Tinos is metric-compatible with Times New Roman by design. `Times` is aliased in as the Linotype cut of the same design, whose metrics match closely enough for the same pairing.',
  },
];

// ---------------------------------------------------------------------------
// The pairing rules
// ---------------------------------------------------------------------------

/**
 * How far two families' x-height ratios may differ and still be called a
 * metric match.
 *
 * Two families set at the same `font-size` whose x-height ratios differ by `d`
 * appear to differ in size by roughly `d / x`, where `x` is around 0.50 for a
 * text face — so the apparent size difference is about `2d`. Worked through:
 *
 *   - Gotham 0.51 vs Montserrat 0.52: d = 0.01, about 2% apparent size
 *     difference. Invisible outside a side-by-side overlay.
 *   - Helvetica 0.52 vs Inter 0.55: d = 0.03, about 6%. Noticeable when the
 *     two are compared directly; reads as the same typeface at a slightly
 *     different optical size, which is what a substitute is.
 *   - At the 0.04 budget: about 8%. The outer edge of "same size, different
 *     font" — a designer would accept this from a fallback stack.
 *   - Futura 0.46 vs Inter 0.55: d = 0.09, about 18%. The substitute reads as
 *     a different SIZE rather than a different font, which is the failure this
 *     number exists to prevent. Rejected, correctly.
 *
 * The budget is deliberately several times the ±0.01 uncertainty in the
 * recorded figures (see the file header), so no pairing in the table turns on
 * a digit that could not be defended. It is a ceiling, not a target: the
 * largest gap in the current table is 0.03.
 *
 * Note this does not bound reflow. x-height does not drive advance widths;
 * `width` does, which is why that rule below has no tolerance at all.
 */
export const MAX_X_HEIGHT_DELTA = 0.04;

/**
 * x-height ratios are recorded to two decimal places, so the comparison is
 * done in hundredths as integers rather than on the raw floats.
 *
 * Not pedantry: `0.55 - 0.04` is `0.5099999999999999` in binary floating
 * point, so a pairing sitting exactly on the budget fails a naive `>` check by
 * about 4e-17. A rule whose verdict depends on the representation error of a
 * number the table records to two places is not a rule, and the failure would
 * show up as an inexplicably rejected pairing rather than as anything a
 * contributor could act on.
 */
function hundredths(ratio: number): number {
  return Math.round(ratio * 100);
}

/** Ordered so "within one step" is a meaningful statement about contrast. */
const CONTRAST_ORDER: readonly StrokeContrast[] = ['low', 'moderate', 'high'];

function contrastStep(contrast: StrokeContrast): number {
  const index = CONTRAST_ORDER.indexOf(contrast);
  // `StrokeContrast` and `CONTRAST_ORDER` are declared together above, so a
  // miss is unreachable rather than merely unlikely; throwing beats returning
  // a number that would silently pass the rule.
  if (index < 0) throw new Error(`contrastStep: unknown contrast ${contrast}`);
  return index;
}

/** One reason a pairing fails, with the numbers that made it fail. */
export type PairingViolation = {
  /** Which of the four rules was broken. */
  rule: 'x-height' | 'width' | 'contrast' | 'terminals';
  detail: string;
};

/**
 * Check one table row against the four metric rules. An empty array means the
 * pairing holds.
 *
 * Exported and run over the whole table by the test suite, which is what makes
 * the recorded metrics load-bearing rather than decorative: a contributor
 * cannot add a pairing whose own numbers contradict it. It is NOT called at
 * runtime by {@link substituteFontFamily} — the table is a constant, so
 * re-validating it on every lookup would be work with no possible outcome
 * other than the one the test already pinned.
 *
 * The four rules, and why they have the tolerances they have:
 *
 *   1. x-height within {@link MAX_X_HEIGHT_DELTA}. See that constant.
 *   2. Width class EQUAL, no tolerance. Width drives advance widths, which
 *      drive line breaks; a condensed → normal swap reflows every paragraph,
 *      and a substitution that reflows the page has failed at the one thing
 *      metric similarity is for.
 *   3. Contrast within one step on low → moderate → high. One step is a
 *      visible change in the page's grey value but not in what kind of face it
 *      is; two steps (low → high) means swapping a monoline grotesque for a
 *      Didone, which is not a substitution, it is a different design.
 *   4. Terminal style EQUAL. Terminals cost nothing to match — there is
 *      almost always a free family with the right ones — so there is no
 *      reason to spend a tolerance here, and they are what makes a substitute
 *      read as the same kind of typeface. This rule is why Helvetica pairs
 *      with Inter rather than with Arimo; see that row's comment.
 */
export function checkPairing(entry: SubstitutionEntry): PairingViolation[] {
  const target = FREE_SUBSTITUTE_TARGETS[entry.target];
  const source = entry.metrics;
  const violations: PairingViolation[] = [];

  const delta = Math.abs(hundredths(source.xHeightRatio) - hundredths(target.metrics.xHeightRatio));
  if (delta > hundredths(MAX_X_HEIGHT_DELTA)) {
    violations.push({
      rule: 'x-height',
      detail: `${entry.family} ${source.xHeightRatio.toFixed(2)} vs ${target.family} ${target.metrics.xHeightRatio.toFixed(2)} — delta ${(delta / 100).toFixed(2)} exceeds ${MAX_X_HEIGHT_DELTA}`,
    });
  }

  if (source.width !== target.metrics.width) {
    violations.push({
      rule: 'width',
      detail: `${entry.family} is ${source.width}, ${target.family} is ${target.metrics.width} — width classes must match exactly`,
    });
  }

  const contrastSteps = Math.abs(
    contrastStep(source.contrast) - contrastStep(target.metrics.contrast),
  );
  if (contrastSteps > 1) {
    violations.push({
      rule: 'contrast',
      detail: `${entry.family} is ${source.contrast}, ${target.family} is ${target.metrics.contrast} — more than one step apart`,
    });
  }

  if (source.terminals !== target.metrics.terminals) {
    violations.push({
      rule: 'terminals',
      detail: `${entry.family} has ${source.terminals} terminals, ${target.family} has ${target.metrics.terminals} — terminal style must match exactly`,
    });
  }

  return violations;
}

// ---------------------------------------------------------------------------
// Family-name matching
// ---------------------------------------------------------------------------
//
// This module uses `normalizeFamilyName` from classify.ts — the IDENTITY
// normaliser — and deliberately does not write a third one.
//
// There are already two in this codebase and they mean different things:
// `normalizeFamilyName` folds for identity (unquote, collapse whitespace,
// lowercase), joining the same family spelled differently; and
// `normalizeIconFamilyStem` in capture/icon-fonts.ts folds to a lossy STEM for
// denylist membership, splitting compound spellings and dropping version and
// style qualifiers. Conflating the two has already caused one bug on this
// project (see `isIconFamilyInScan` in capture/orchestrate.ts).
//
// Identity is the right rule here, and the stem rule would be actively wrong:
// it would fold `Söhne Mono` onto `söhne` and substitute a monospace face's
// text with a proportional one, and fold `Helvetica Neue` and `Helvetica` onto
// distinct stems while merging `Circular Std Book` into `circular std`. Two
// families that differ only by a qualifier routinely have different metrics,
// and metrics are the entire basis on which this module makes a claim.
//
// The cost is that a spelling the table has never seen does not match. That is
// paid deliberately and in the safe direction: an unmatched spelling is rung 4
// with an honest label, not a wrong substitution. Known real spellings are
// carried as `aliases` — data, the same way `ICON_FONT_DENYLIST` carries each
// genuinely distinct real-world name rather than relying on a clever rule.

/**
 * Normalised family/alias → entry, built once at module load.
 *
 * A duplicate key would silently drop a row; `SUBSTITUTION_TABLE` is exported
 * and the test suite recomputes these keys and asserts they are unique, which
 * catches that at test time rather than at import time — throwing here would
 * take down every consumer of `packages/core` over a table typo.
 */
const ENTRIES_BY_NAME: ReadonlyMap<string, SubstitutionEntry> = new Map(
  SUBSTITUTION_TABLE.flatMap((entry) =>
    [entry.family, ...entry.aliases].map((name) => [normalizeFamilyName(name), entry] as const),
  ),
);

/**
 * The table row for a family, or `null` if there is none.
 *
 * Matching is equality on the identity-normalised name, so case, surrounding
 * quotes and internal whitespace runs are all absorbed (`'"HELVETICA  NEUE"'`
 * matches), but nothing else is. Never substring matching: `Helvetica` must
 * not match a family called `Helvetica Rounded`, which is a different design
 * with different metrics.
 */
export function findSubstitutionEntry(family: string): SubstitutionEntry | null {
  return ENTRIES_BY_NAME.get(normalizeFamilyName(family)) ?? null;
}

// ---------------------------------------------------------------------------
// Rung 3
// ---------------------------------------------------------------------------

/**
 * What rung 3 can produce: its own outcome, or the rung 4 fall-through.
 *
 * Written as `Extract<...>` over `TransferOutcome` rather than as a fresh
 * union so the two stay the same types, not merely the same shapes — a change
 * to `TransferOutcome`'s substitute variant lands here automatically, and the
 * return value drops into `FontDescriptor.transfer` with no adapter.
 *
 * That rung 4 is IN the return type is the point: a caller cannot receive a
 * substitute family name without also having handled the case where there
 * isn't one, because there is no bare-string path out of this module.
 */
export type SubstitutionOutcome = Extract<
  TransferOutcome,
  { kind: 'substitute' } | { kind: 'family-name-only' }
>;

/**
 * Rung 3 of SPEC §6.4: apply the nearest freely licensed match, or fall
 * through to rung 4.
 *
 * Callers reach this having already failed (or, for a commercial family,
 * deliberately skipped — see {@link shouldSubstituteByDefault}) rungs 1 and 2.
 * The `reason` on both variants is written to be shown to a user more or less
 * as-is: `describeTransferOutcome` in types/capture.ts wraps it in a sentence,
 * and P0-6 requires that sentence be true and specific rather than reassuring.
 */
export function substituteFontFamily(family: string): SubstitutionOutcome {
  const entry = findSubstitutionEntry(family);
  if (entry === null) {
    return {
      kind: 'family-name-only',
      // Names the family back so the message is checkable by the person
      // reading it, and says plainly that no guess was made — the alternative
      // phrasing ("no match found") invites the reader to assume the search
      // was exhaustive, when what actually happened is that a curated table
      // has no row for this family.
      reason: `no curated free substitute for "${family.trim()}" — Typeover does not guess a match`,
    };
  }

  const target = FREE_SUBSTITUTE_TARGETS[entry.target];
  return {
    kind: 'substitute',
    substituteFamily: target.family,
    reason: `${entry.family} is commercially licensed (${entry.foundry}), so Typeover substitutes a free family by default; ${target.family} (${target.licence}) is the curated match on x-height, width, stroke contrast and terminal style`,
  };
}

/**
 * The shape {@link shouldSubstituteByDefault} needs from a font.
 * `FontDescriptor` satisfies it structurally, so the real caller needs no
 * adapter and a test can pass an object literal — the same idiom
 * `ClassifiableFace` uses in classify.ts.
 */
export type SubstitutionCandidate = {
  family: string;
  /**
   * REQUIRED, not optional, and for the reason `ClassifiableFace.preferredSource`
   * is required in classify.ts: a policy input that can be forgotten is a
   * policy that silently takes the wrong branch. Callers hold a
   * `FontDescriptor`, which always has it.
   */
  origin: FontOrigin;
  /** `FontDescriptor.commercial` — upstream licensing data, or `null`. */
  commercial: { foundry: string; purchaseUrl: string } | null;
};

/**
 * Should this font be substituted WITHOUT the user asking?
 *
 * FONT-LICENSING.md commits to "substitute-by-default for detected commercial
 * fonts": a commercial family's bytes are not carried over at all, so rung 3
 * runs INSTEAD OF rungs 1 and 2 rather than after them. That ordering is the
 * whole mitigation, and this predicate is where a caller expresses it.
 *
 * Two independent sources of "this is commercial", because neither is
 * sufficient alone:
 *
 *   - `commercial !== null` — upstream identified a foundry for this family.
 *     Honoured even when the table has no row, in which case the font ends at
 *     rung 4: that is the correct outcome, because refusing to transfer bytes
 *     matters more than having a substitute to offer.
 *   - a `SUBSTITUTION_TABLE` row — every row is a commercial family (see the
 *     table's doc comment). This is what makes "without being asked" true
 *     today, since nothing upstream populates `FontDescriptor.commercial` yet:
 *     capture/orchestrate.ts sets it to `null` unconditionally, and the
 *     purchase URL that field requires is SPEC P1-4's work, not this
 *     module's. Absence from the table is NOT evidence a family is free.
 *
 * The `'system'` exemption is the one case that is deliberately excluded, and
 * it is not a technicality. A system font is one the target machine already
 * has installed under its own licence — nothing is fetched, nothing is
 * re-served, and no grant is exceeded. Substituting Arial for Arimo on a
 * machine that has Arial would lose fidelity for no legal gain whatsoever.
 * Commercial families that are ALSO commonly self-hosted as webfonts (Arial,
 * Georgia, Times New Roman, Courier New all are) still substitute in that
 * case, because their origin is then `'self-hosted'`, not `'system'`.
 */
export function shouldSubstituteByDefault(font: SubstitutionCandidate): boolean {
  if (font.origin === 'system') return false;
  if (font.commercial !== null) return true;
  return findSubstitutionEntry(font.family) !== null;
}

// ---------------------------------------------------------------------------
// Known limitations
// ---------------------------------------------------------------------------
//
//   - Weight- and style-suffixed family names (`HelveticaNeue-Light`,
//     `Circular Std Book`, `ProximaNova-Bold`) do not match. Self-hosted
//     webfont builds do sometimes declare families that way. Stripping
//     suffixes would need the lossy stem fold this module explicitly rejects
//     above, so the cost is paid as rung 4 rather than as a wrong match.
//   - The metrics are recorded per FAMILY, from its regular text weight, not
//     per weight or optical size. An earlier version of this note excused that
//     by claiming x-height ratio is essentially constant across weights. It is
//     not, and geometric sans families — the ones this table leans on hardest —
//     are the worst offenders. Measured off the fonts:
//
//         Avenir Next  Ultra Light 0.460 -> Heavy 0.526   spread 0.066
//         Futura       Light       0.468 -> Bold  0.534   spread 0.066
//         Avenir       Light       0.462 -> Black 0.486   spread 0.024
//
//     Two of those spreads exceed MAX_X_HEIGHT_DELTA on their own, so a
//     pairing justified at the regular weight can drift past the budget at an
//     extreme one without the table noticing. The recorded figure is the
//     weight most text is actually set in, which is the right single number if
//     you only get one — but it IS only one, and the table cannot say "the
//     Display cut is a different pairing from the Text cut" (see the Helvetica
//     row, which declines to alias a display cut for this reason).
//   - `normalizeFamilyName` matches on the raw string and does not NFC-fold,
//     so a family name written with a combining diaeresis does not match the
//     precomposed `Söhne` row. Safe direction — rung 4, not a wrong match —
//     and pinned by a test so it stays a known limitation rather than a
//     surprise.
//   - `SUBSTITUTION_TABLE` covers a small, defensible slice of the commercial
//     web. Growing it is ordinary maintenance; the entry bar above is what
//     keeps growth from turning into guessing.
