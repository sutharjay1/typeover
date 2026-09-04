// SPDX-License-Identifier: GPL-3.0-or-later
// Capture orchestration (M2-6): composes M2-1..M2-5 into one validated
// `Capture` — SPEC.md P0-1 ("a capture with at least one family, a weight
// set, and at least three size steps from any normal HTTPS page, in under two
// seconds"). Every module below it answers one question about the page; this
// file is the first place with enough context to answer the questions that
// need two of those answers at once, and those are exactly the places the
// upstream modules deliberately left unguarded:
//
//   - `classifyFamily`'s 'system' verdict needs `FontFaceCollection.complete`
//     (see "Origin honesty" below);
//   - icon exclusion needs both the scan and the samples;
//   - the 2-second budget needs the whole pipeline, since no single phase can
//     see how much of it is left.
//
// Core-boundary rule (design doc §3): nothing here reads a global. The
// `document`, the style reader, and — new in this file — the CLOCK are
// injected function arguments, the same idiom as
// `sampleDocument(document, getComputedStyle, getBoundingRect)`. `pnpm
// guard:core` enforces the no-`chrome.*`/`browser.*` half; biome.json's
// `noRestrictedGlobals` override for `packages/core/src/**` enforces the
// no-`document`/`window`/`globalThis` half. The one unqualified builtin used
// is `URL`, on the same footing faces.ts states: a language-level constructor
// present in Node and every browser, not an ambient page global.
//
// ---------------------------------------------------------------------------
// Phase order, and why it is not literally the plan's order
// ---------------------------------------------------------------------------
//
// The plan names the pipeline "sample → roles → scale → faces → icon
// exclusion". That is the DATA flow and it is what happens; the EXECUTION
// order here is
//
//     sample → icon scan → (icon exclusion) → roles → scale → faces → assemble
//
// for two reasons, both load-bearing:
//
//   1. The exclusion is applied to the SAMPLE population, not to the finished
//      tokens, so the scan has to precede role clustering. Filtering samples
//      rather than tokens makes "icon families never appear in
//      `tokens.typography`" true by construction — there is no icon sample
//      left for `deriveTypeRoles` to build a token out of — instead of true by
//      a post-hoc filter a later refactor can forget. It also keeps the scale
//      honest: a 24px size step that exists only because a row of icons is set
//      at 24px is not a step of the page's TYPE scale, and `deriveTypeScale`
//      collapses on size alone with no idea which family a sample came from.
//      The cost of this choice, stated rather than buried: an icon-detection
//      FALSE POSITIVE now costs a possible scale step as well as a token,
//      where a token-stage filter would have cost only the token. That is the
//      right side of icon-fonts.ts's "Which way to err" — a false positive
//      costs fidelity, a false negative sets the target's body text in an icon
//      font — but it is a real widening of the false positive's blast radius
//      and is named here so it is a decision, not a surprise.
//   2. Running the scan before the face walk means the wall-clock budget can
//      only ever skip the FACE WALK (see "The budget" below). If the scan were
//      the last phase, budget pressure could skip it, and then the clock would
//      silently decide which tokens the capture contains. A bound that can
//      change a statistic a consumer reads is a correctness input; the fix is
//      to arrange the pipeline so it cannot, not to document that it might.
//
// ---------------------------------------------------------------------------
// The budget — what it can and cannot change
// ---------------------------------------------------------------------------
//
// `budgetMs` (default `DEFAULT_BUDGET_MS`) governs exactly ONE decision: the
// `@font-face` walk is skipped if the budget is already spent by the time the
// pipeline reaches it. So:
//
//   - The budget CAN change `capture.fonts` — to empty — and the
//     `origin`/`sourceUrl` provenance that comes with it. `report.coverage`
//     and a `font-faces-skipped-for-budget` warning say so.
//   - The budget CANNOT change `capture.tokens.typography` or `capture.scale`.
//     Those are derived from phases that always run, and are byte-identical
//     whether the clock was fast or slow. This is the property that makes a
//     capture reproducible; it is why the scan is not skippable even though it
//     is the second most expensive phase.
//
// What this budget honestly is NOT: a preemptive deadline. No phase has a
// yield point, so once `sampleDocument` or `scanIconFonts` is running, this
// file cannot interrupt it — it can only decline to START optional work it has
// no time for. Each phase carries its own cost bounds for that reason
// (`MAX_REPRESENTATIVE_CANDIDATES`, `MAX_STYLE_READS`, `MAX_RULES_VISITED`, …),
// and `report.withinBudget` reports the measured truth rather than asserting
// the budget held. Making this a hard deadline would mean threading an abort
// check into M2-1/M2-4/M2-5's inner loops — a change to their signatures and
// their cost model, not something to bolt on from out here.
//
// The instrumentation itself is deterministic: `now()` is called exactly
// `1 + PHASES.length` times, in a fixed order, on every path including the one
// where the face walk is skipped. A scripted clock in a test therefore sees
// the same call sequence as production, which is what makes the timing test a
// test rather than a stopwatch race.
//
// ---------------------------------------------------------------------------
// Origin honesty: why a family can end up with no `FontDescriptor` at all
// ---------------------------------------------------------------------------
//
// `classifyFamily` returns 'system' for a family no `@font-face` rule
// declares. faces.ts's `FontFaceCollection.complete` doc comment is explicit
// that this verdict is only trustworthy when the walk reached everywhere it
// tried to go: a family missing from an INCOMPLETE face list may simply live
// behind a CORS wall in a stylesheet the walk could not read, or in a shadow
// root's `adoptedStyleSheets`, which `document.styleSheets` does not expose at
// all. `classifyFamily` is deliberately not given the collection, so it cannot
// check this itself — this file is the first place that can.
//
// `FontOrigin` has no 'unknown' member, and this file does not add one:
// widening a type that is persisted inside a stored `Capture` would make every
// existing consumer's exhaustive handling incomplete and would need a
// `parseCapture` change, a version bump, and a migration story — far more than
// M2-6's scope, for a case that has a better representation anyway. The
// representation chosen instead is ABSENCE:
//
//   family has ≥1 matching face          → descriptor(s) built from the face;
//                                          origin is whatever the face's byte
//                                          source says (evidence).
//   no face, walk complete, no dropped   → one synthesised descriptor with
//   rule named this family                 `origin: 'system'` (a verified
//                                          negative: we looked everywhere, and
//                                          nothing we read declares it).
//   no face, and either the walk was     → NO descriptor. The family is listed
//   incomplete OR a rule for THIS          in `report.unknownOriginFamilies`
//   family was read and dropped            with an `unknown-font-origin`
//                                          warning.
//
// The second half of that last row is what round 1 of this file got wrong, and
// it is worth stating separately because the mistake is so easy to repeat.
// faces.ts's `complete` flag answers "did the walk go everywhere it meant to",
// and a rule that was READ and then dropped as unusable (an unparseable `src`
// — an unsubstituted `var()`, a truncated declaration) leaves `complete` true
// while removing a real declaration from `faces`. Trusting `complete` alone
// therefore synthesised `origin: 'system'` for a family whose webfont rule the
// walk had just been holding, and wrote a sentence into a persisted capture
// saying the page renders it from an installed system font. faces.ts's own
// guidance has both halves (see `FontFaceCollection.complete`): branch on
// `complete` for a negative's COVERAGE, and check well-formedness before
// claiming you saw every declaration.
//
// The well-formedness half is applied PER FAMILY, via
// `FontFaceCollection.malformedFamilies`, not page-wide. Folding
// `malformedRules === 0` into one flag is the coarse fix and it over-corrects:
// a single typo in one unrelated rule would suppress every correct `system`
// verdict on the page. The narrow version withholds only the families a
// dropped rule actually named.
//
// ---------------------------------------------------------------------------
// A clock that lies
// ---------------------------------------------------------------------------
//
// The clock is injected, so a caller can hand over one that returns `NaN`, or
// counts backwards, or jumps. That must never be able to change what the
// capture CONTAINS — which is the same property the budget itself has to
// respect, arrived at from the other direction. Two rules enforce it:
//
//   - The budget decision asks whether the budget can be PROVEN spent
//     (`Number.isFinite(spent) && spent >= budgetMs`), not whether time
//     appears to remain. Written the other way round, a `NaN` elapsed time
//     compares false against every threshold, so the `@font-face` walk was
//     skipped and every font origin on the page was thrown away because the
//     clock misbehaved. An unmeasurable elapsed time is not evidence that time
//     ran out; it fails toward doing the work.
//   - Every number derived from the clock is clamped before it is published,
//     and `unusable-clock` is warned. `NaN` survives `JSON.stringify` as
//     `null`, and M2-7 sends this report across an extension message boundary
//     where a `number`-typed field arriving as `null` breaks the consumer — a
//     clock fault turning into a protocol fault two milestones away.
//
// A non-finite `budgetMs` falls back to the default for the same reason: `x >=
// NaN` is false, so a `NaN` budget would silently disable both the degradation
// and the overrun warning while `report.budgetMs` still looked like a number.
//
// Nothing is lost from the capture's ability to APPLY the typography in the
// third case: the family name and its full fallback stack still live in
// `tokens.typography`. What is withheld is the provenance CLAIM — precisely
// the confident-and-wrong labelling P0-6 exists to prevent. A reader who wants
// "which families did I fail to resolve" gets a list; a reader who wants "is
// this a system font" correctly gets no answer rather than a wrong one.
//
// ---------------------------------------------------------------------------
// `transfer` at capture time: nothing has been fetched, and it says so
// ---------------------------------------------------------------------------
//
// Every `FontDescriptor` needs a `TransferOutcome`, and M2-6 fetches no bytes
// — M3 owns SPEC §6.4's fallback chain. `{ kind: 'bytes' }` would be a
// fabrication (that variant means the original bytes transferred), and
// `{ kind: 'google-fonts', url }` is past tense too: `describeTransferOutcome`
// renders it "Loaded from Google Fonts (…)", and nothing has been loaded.
// Every capture-time descriptor therefore gets `{ kind: 'family-name-only' }`,
// which is the one variant whose meaning is literally true right now: no bytes
// have moved, and a capture applied in this state renders with the target's
// own fallback.
//
// The two reasons are exported as constants rather than written inline,
// because the difference between them matters to M3 and a caller must not have
// to string-match a sentence to see it:
//   - {@link TRANSFER_PENDING_REASON} — bytes exist and have not been fetched
//     yet. `origin`/`sourceUrl` tell M3 which rung of §6.4 to climb.
//   - {@link TRANSFER_SYSTEM_FONT_REASON} — terminal. There is nothing to
//     fetch, ever; the family renders from an installed face or not at all.
// {@link isTransferPending} is the programmatic form. This is a deliberately
// weak seam and is called out as such in the M2-6 report: the strong fix is a
// `{ kind: 'pending' }` variant on `TransferOutcome` (which would make every
// consumer's `assertNever` fail until it handled the case — the whole point of
// that union), and that is a `types/capture.ts` change with a persisted-shape
// blast radius, so it is proposed rather than taken unilaterally here.

import { classifyFontFace, normalizeFamilyName } from '../fonts/classify.js';
import {
  type Capture,
  type CaptureParseError,
  type FontDescriptor,
  parseCapture,
  type ScaleStep,
  type TransferOutcome,
  type TypeToken,
} from '../types/capture.js';
import {
  type FontAvailabilityChecker,
  type FontFaceCollection,
  type ResolvedFontFace,
  resolveFontFaces,
} from './faces.js';
import {
  type IconComputedStyle,
  type IconFontScan,
  isGenericFamilyKeyword,
  isIconFamilyInScan,
  type PseudoElementSelector,
  scanIconFonts,
} from './icon-fonts.js';
import { deriveTypeRoles } from './roles.js';
import {
  type BoundingRectReader,
  type ComputedStyleReader,
  type ComputedTextStyle,
  sampleDocument,
  type TypeSample,
  UNKNOWN_FAMILY,
} from './sample.js';
import { deriveTypeScale } from './scale.js';

// ---------------------------------------------------------------------------
// Injected dependencies
// ---------------------------------------------------------------------------

/**
 * The one style reader this pipeline needs, covering both shapes its phases
 * ask for: sample.ts's {@link ComputedTextStyle} (element only) and
 * icon-fonts.ts's {@link IconComputedStyle} (element plus pseudo-element).
 *
 * They are merged into one parameter rather than taken as two because a
 * production caller has exactly one function to give —
 * `(element, pseudo) => window.getComputedStyle(element, pseudo)`, whose real
 * `CSSStyleDeclaration` satisfies both halves structurally — and because two
 * separately-injected readers could disagree about the same element, which
 * would make the icon exclusion and the sampled family describe different
 * pages. TypeScript will not accept a two-parameter function where a
 * one-parameter `ComputedStyleReader` is expected, so the adaptation happens
 * here, once, at {@link captureDocument}'s top.
 */
export type CaptureStyleReader = (
  element: Element,
  pseudoElement: PseudoElementSelector | null,
) => ComputedTextStyle & IconComputedStyle;

export type CaptureDependencies = {
  /** Injected, never read off a global — see the file header. */
  document: Document;
  readStyle: CaptureStyleReader;
  /**
   * The capture clock, used ONLY to measure elapsed time between phases.
   * Injected for the boundary rule (`performance` is a global) and because an
   * injected clock is what makes the budget test deterministic rather than a
   * flaky stopwatch race. A production caller passes
   * `() => performance.now()`.
   *
   * Deliberately NOT the source of `capturedAt` — see that field.
   */
  now: () => number;
  /**
   * Wall-clock epoch milliseconds for `capture.source.capturedAt`, supplied
   * separately from {@link CaptureDependencies.now} and required rather than
   * derived from it.
   *
   * The trap this closes: the natural production clock is
   * `performance.now()`, which counts milliseconds since the document was
   * created. Using it for `capturedAt` writes "1834.2" into a persisted
   * capture, and `parseCapture` accepts it happily — it only checks that the
   * field is a finite number, so a monotonic clock leaking into a timestamp
   * field is invisible until a user sees a library entry dated January 1970.
   * Two fields cannot be confused; one field with a doc comment can.
   */
  capturedAt: number;
  /**
   * Defaults to the real `Element.getBoundingClientRect()` inside
   * `sampleDocument` (which is what a production caller gets by omitting it).
   * happy-dom returns an all-zero rect for every element, so tests supply
   * their own — see sample.ts.
   */
  getBoundingRect?: BoundingRectReader;
  /**
   * `document.fonts.check()`, injected. Absent (happy-dom has no
   * `document.fonts`) means every face reports `rendered:
   * 'not-corroborated'` — an honest "nobody could ask", never "not rendered".
   */
  checkFontAvailability?: FontAvailabilityChecker;
  /** Base for resolving relative `@font-face` `src` URLs. Defaults to `document.baseURI`. */
  documentBaseUrl?: string;
  /**
   * The page's origin, for `capture.source.origin` AND for the same-origin
   * comparison that decides `self-hosted` vs `cdn` (fonts/classify.ts step 5).
   * Defaults to the origin of `document.baseURI`; `location` is a global and
   * is never read here.
   */
  origin?: string;
  /** `capture.source.title`. Defaults to `document.title`, then to the origin. */
  title?: string;
  /** Defaults to {@link DEFAULT_BUDGET_MS}. See "The budget" in the file header. */
  budgetMs?: number;
};

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * P0-1's budget, verbatim: "under 2 seconds". Not a tunable heuristic — it is
 * the acceptance criterion, restated in code so the one place that degrades
 * behaviour reads the same number the spec does.
 */
export const DEFAULT_BUDGET_MS = 2000;

/**
 * P0-1's "at least three size steps". A capture with fewer is REPORTED as
 * below baseline (`report.meetsP0Baseline`, plus a warning), never rejected
 * and never padded — see {@link CaptureReport.meetsP0Baseline}.
 */
export const MIN_SCALE_STEPS = 3;

/** See "`transfer` at capture time" in the file header. */
export const TRANSFER_PENDING_REASON =
  'capture recorded this font’s source but fetched no bytes; the transfer is resolved later (SPEC §6.4)';

/** See "`transfer` at capture time" in the file header. */
export const TRANSFER_SYSTEM_FONT_REASON =
  'no @font-face rule declares this family on the source page; it rendered from an installed system font, so there are no bytes to transfer';

/**
 * True when a descriptor's transfer is the capture-time PENDING state rather
 * than a terminal outcome — i.e. M3 still has work to do for this font.
 *
 * Exists so that no caller has to compare against a sentence. It is still a
 * string comparison underneath, which is the weak seam the file header names;
 * centralising it in one exported predicate means there is exactly one place
 * to change when `TransferOutcome` grows a real variant for this state.
 */
export function isTransferPending(descriptor: FontDescriptor): boolean {
  return (
    descriptor.transfer.kind === 'family-name-only' &&
    descriptor.transfer.reason === TRANSFER_PENDING_REASON
  );
}

/**
 * Used when neither an injected origin nor the document's own base URL yields
 * anything usable. `parseCapture` requires a non-blank `source.origin`, and a
 * capture that cannot name where it came from is still more useful than a
 * validation failure — but it must say so rather than claim an origin.
 */
const UNKNOWN_ORIGIN = 'about:blank';

/** `capture.source.title` fallback of last resort; `parseCapture` rejects a blank one. */
const UNTITLED = '(untitled)';

// ---------------------------------------------------------------------------
// Instrumentation
// ---------------------------------------------------------------------------

/**
 * The phases, in execution order — the canonical list {@link CapturePhase} is
 * derived from, and the sequence `report.timings` is asserted against.
 *
 * Written out here because the timing contract depends on the count and the
 * order: every phase closes with exactly one `now()` call whether or not it
 * ran, so a scripted clock in a test faces the same fixed-length sequence
 * production does. See the file header.
 */
const PHASES = ['sample', 'icon-scan', 'roles', 'scale', 'faces', 'assemble'] as const;

export type CapturePhase = (typeof PHASES)[number];

export type PhaseTiming = {
  phase: CapturePhase;
  /** Wall-clock milliseconds this phase took, per the injected clock. */
  ms: number;
  /** False only for a phase the budget declined to start — currently only `faces`. */
  ran: boolean;
};

export type CaptureWarningCode =
  /** `sampleDocument` found no rendered text at all. */
  | 'no-samples'
  /** Fewer than {@link MIN_SCALE_STEPS} steps — P0-1's baseline is not met. */
  | 'fewer-than-three-scale-steps'
  /** `scanIconFonts` hit its own bounds; the exclusion is best-effort. */
  | 'icon-scan-truncated'
  /** The `@font-face` walk could not reach every sheet or rule. */
  | 'incomplete-font-faces'
  /**
   * At least one `@font-face` rule was reached and dropped as unusable. The
   * families it named are withheld from `system` verdicts; a rule whose
   * `font-family` was ALSO unreadable cannot be attributed to any family,
   * which is why this warning fires on the count rather than on the list.
   */
  | 'malformed-font-face-rules'
  /** A used family could not be resolved AND the face list was incomplete. */
  | 'unknown-font-origin'
  /** The budget was already spent before the `@font-face` walk. */
  | 'font-faces-skipped-for-budget'
  /** The measured total exceeded `budgetMs`. */
  | 'budget-exceeded'
  /**
   * The injected clock produced a non-finite elapsed time, so nothing about
   * this capture's cost was measured. The capture itself is unaffected — see
   * the file header's "A clock that lies".
   */
  | 'unusable-clock';

export type CaptureWarning = { code: CaptureWarningCode; detail: string };

/** What the walk/scan actually managed to see. Every field is a fact, not an inference. */
export type CaptureCoverage = {
  /** False when the budget skipped the `@font-face` walk. */
  fontFacesWalked: boolean;
  /**
   * `FontFaceCollection.complete` — the walk reached everywhere it tried to.
   * Read exactly as faces.ts documents it: this is about COVERAGE, and it is
   * the flag the 'system' verdict depends on. False when the walk was skipped,
   * since a walk that did not happen certainly did not cover anything.
   */
  fontFacesComplete: boolean;
  inaccessibleSheets: number;
  malformedFontFaceRules: number;
  /**
   * The families named by those dropped rules. A family listed here is NOT
   * absent from the page and never receives a `system` origin — it is withheld
   * into `unknownOriginFamilies` instead.
   */
  malformedFontFaceFamilies: string[];
  /** `IconFontScan.truncated` — the icon exclusion is best-effort when true. */
  iconScanTruncated: boolean;
};

export type CaptureReport = {
  timings: PhaseTiming[];
  /** Measured total across every phase. Rounded (see {@link CaptureReport.withinBudget}). */
  totalMs: number;
  budgetMs: number;
  /**
   * `totalMs <= budgetMs`, measured rather than asserted — the budget degrades
   * the pipeline but cannot preempt a phase in flight (file header).
   *
   * Both sides are the rounded numbers, so the presentational rounding cannot
   * disagree with the flag; the rounding is to `TIMING_DECIMALS` places, i.e.
   * it can move the comparison by at most half a microsecond.
   */
  withinBudget: boolean;
  /** Samples `sampleDocument` returned, BEFORE icon exclusion. */
  sampleCount: number;
  /** Samples that survived icon exclusion and fed roles + scale. */
  textSampleCount: number;
  /** Distinct families across the emitted tokens, in token order. */
  families: string[];
  /** P0-1's "weight set": distinct token weights, ascending. */
  weights: number[];
  /**
   * Families dropped from the sample population by icon detection, first-seen
   * order.
   *
   * Read precisely: these are the icon families that were SAMPLED and then
   * excluded, not every icon family `scanIconFonts` detected. An icon set
   * rendered purely through `::before` content — the empty-`<i>` markup — has
   * no element text, so sample.ts never samples it and it never appears here.
   * That is not a gap in the exclusion: a family that cannot be sampled cannot
   * become a `TypeToken` either. `IconFontScan.families` is the field to read
   * for "every icon family on this page"; this one answers "what did the
   * exclusion actually take away from the tokens".
   */
  excludedIconFamilies: string[];
  /** Families deliberately given no `FontDescriptor` — see "Origin honesty". */
  unknownOriginFamilies: string[];
  /**
   * P0-1's acceptance criterion, evaluated: at least one family, a non-empty
   * weight set, and at least {@link MIN_SCALE_STEPS} scale steps.
   *
   * Reported rather than enforced. A page too trivial to have three sizes is
   * not an error — it is a page the user can legitimately try to capture, and
   * an error would be untrue ("something went wrong") where a false flag is
   * exactly true ("this page does not have enough typography to meet the
   * baseline"). Padding the scale to three steps was never an option: it puts
   * fiction into a persisted document. P0-1 is a claim about a NORMAL page, so
   * this flag is what a test asserts against a realistic fixture, and what the
   * UI reads before offering a capture as a good one.
   */
  meetsP0Baseline: boolean;
  coverage: CaptureCoverage;
  warnings: CaptureWarning[];
};

export type CaptureOutcome =
  | { ok: true; capture: Capture; report: CaptureReport }
  | { ok: false; error: CaptureParseError; report: CaptureReport };

/**
 * Timings are rounded for legibility. Three decimals is finer than any clock a
 * caller will realistically inject (`performance.now()` is clamped to
 * microseconds or coarser in every shipping browser) and cannot move
 * `withinBudget` by more than 0.0005ms. It affects nothing else: no consumer
 * computes anything from these numbers, they are a report.
 */
const TIMING_DECIMALS = 3;

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

// ---------------------------------------------------------------------------
// `FontDescriptor.id`
// ---------------------------------------------------------------------------

/**
 * FNV-1a, 32 bits, hand-written because this package has zero runtime
 * dependencies and `crypto.subtle` is (a) async and (b) a global.
 *
 * What it IS: a fast, deterministic, dependency-free way to turn a family +
 * weight + style triple into a short stable key. Same input, same output,
 * across processes and across runs — which is all `FontDescriptor.id` needs,
 * since it is a join key: it addresses font bytes in extension session storage
 * (design doc §6.4) and joins a descriptor to them.
 *
 * What it is NOT, stated plainly so nobody has to guess: it is not a
 * cryptographic hash. It is trivially invertible, trivially collidable on
 * purpose, and 32 bits wide — a birthday collision is likely somewhere around
 * 77,000 distinct fonts, which no single capture will ever approach (a capture
 * holds fonts for at most five roles' families) but which makes it unfit for
 * any cross-capture global index without a collision strategy. Never use it to
 * check integrity, to deduplicate untrusted input, or as any part of a
 * security boundary.
 *
 * `charCodeAt` reads UTF-16 code units rather than codepoints. That is fine
 * HERE and only here — a hash needs determinism, not Unicode correctness, and
 * a surrogate pair hashes consistently as its two units. (Contrast
 * icon-fonts.ts, where codepoint iteration is load-bearing because the
 * question being asked is about the codepoint itself.)
 */
function fnv1a32(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    // ×16777619 (the 32-bit FNV prime = 2^24+2^8+2^7+2^4+2^1+1) expressed as
    // shifts and adds: a direct `hash * 16777619` overflows the 53-bit float
    // mantissa and silently loses low bits, which would make the hash
    // platform-dependent nonsense rather than the standard FNV-1a.
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * `FontDescriptor.id` — "stable hash of family + weight + style".
 *
 * The family is folded through `normalizeFamilyName` (fonts/classify.ts's
 * IDENTITY normaliser, not icon-fonts.ts's lossy stem) so that the same family
 * spelled `"Inter"` in a descriptor and `Inter` in a computed stack produces
 * one id rather than two. The `f` prefix guarantees the id is never an
 * all-digit string: `Capture.assets` is keyed by this id, and an all-digit key
 * is the kind of thing a JSON round-trip or an object-to-Map conversion
 * quietly turns into a number.
 */
export function fontDescriptorId(family: string, weight: number, style: string): string {
  return `f${fnv1a32(`${normalizeFamilyName(family)}|${weight}|${style}`)}`;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function nonBlank(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

/**
 * The page's origin, for `source.origin` and for classify.ts's same-origin
 * comparison.
 *
 * `new URL('about:blank').origin` is the literal STRING `'null'` (an opaque
 * origin), and so is any `data:`/`blob:`/`srcdoc` document's. Writing `'null'`
 * into `source.origin` would be meaningless to a user and indistinguishable
 * from a bug, so an opaque origin falls back to the full URL, which at least
 * names the document.
 */
function resolveDocumentOrigin(document: Document, override: string | undefined): string {
  const raw = nonBlank(override) ?? nonBlank(document.baseURI);
  if (raw === undefined) return UNKNOWN_ORIGIN;
  try {
    const parsed = new URL(raw);
    return parsed.origin === 'null' || parsed.origin.length === 0 ? raw : parsed.origin;
  } catch {
    return raw;
  }
}

// ---------------------------------------------------------------------------
// Icon exclusion
// ---------------------------------------------------------------------------

/**
 * Whether a sampled family is an icon family, by BOTH of M2-5's layers
 * (`isIconFamilyInScan` = the maintained denylist OR this page's PUA
 * evidence), memoised per family string.
 *
 * The memo is a pure cost optimisation with no downstream effect: it is keyed
 * on the exact family string and the predicate is a pure function of that
 * string plus the (already-finished) scan, so a cached answer is identical to
 * a recomputed one. It matters because `sampleDocument` can return up to 600
 * samples and a page typically uses a handful of families, so this turns ~600
 * normalise-and-stem passes into a handful.
 *
 * Matched against `TypeSample.fontFamily` — the stack's FIRST named entry —
 * not against the whole declared stack. `isIconFamilyInScan` flags a stack if
 * ANY entry matches, which is right for apply (a stack that lists an icon face
 * anywhere can render icon glyphs) but wrong here: the tail of a stack is the
 * page's fallback chain, and a page that lists an icon font as a late fallback
 * for body copy has not set that body copy in an icon font. Passing the whole
 * stack would drop the BODY token — the single most important one — on the
 * strength of a fallback that never painted a glyph.
 */
function iconFamilyPredicate(scan: IconFontScan): (family: string) => boolean {
  const cache = new Map<string, boolean>();
  return (family: string): boolean => {
    const cached = cache.get(family);
    if (cached !== undefined) return cached;
    const result = isIconFamilyInScan(scan, family);
    cache.set(family, result);
    return result;
  };
}

/**
 * Strip icon families out of a token's declared fallback stack.
 *
 * The exclusion that keeps icon families out of `tokens.typography` matches on
 * the sample's PRIMARY family only, and that is right (see
 * {@link iconFamilyPredicate}) — a page that lists an icon font as a late
 * fallback for body copy has not set that body copy in an icon font, and
 * dropping the token would cost the most important token on the page. But the
 * token still carries the whole declared stack, and M4 emits that stack onto
 * the target: `["Inter", "Font Awesome 6 Free", "sans-serif"]` applied to a
 * target that has Font Awesome loaded and Inter not renders body copy from an
 * icon face. That is design doc §7.3's tofu failure, transplanted onto the
 * target BY the capture — and it also made the acceptance criterion
 * ("icon families never appear in `tokens.typography`") literally false on the
 * happy path, since `stack` is part of `tokens.typography`.
 *
 * So the exclusion is applied twice, to two different questions: which family
 * this token IS (the primary, decided at sample time) and which families this
 * token may FALL BACK to (every entry, decided here). Different questions,
 * different answers, deliberately.
 *
 * `parseCapture` rejects an empty `stack`, so the token's own family is
 * restored if filtering emptied it. That cannot happen today — `token.family`
 * is the stack's first named entry and already passed this same predicate —
 * but this function's contract is "never returns an empty stack", and a
 * contract that holds only because of roles.ts's current internals is a
 * contract by accident.
 */
function stripIconFallbacks(
  token: TypeToken,
  isIconFamily: (family: string) => boolean,
): TypeToken {
  const stack = token.stack.filter((entry) => !isIconFamily(entry));
  return { ...token, stack: stack.length > 0 ? stack : [token.family] };
}

type ExclusionResult = { textSamples: TypeSample[]; excludedFamilies: string[] };

/**
 * Split samples into "text" and "icon", recording the excluded families once
 * each, and hand back the memoised predicate so the stack filter
 * ({@link stripIconFallbacks}) reuses one cache for the whole capture.
 */
function excludeIconSamples(
  samples: readonly TypeSample[],
  isIconFamily: (family: string) => boolean,
): ExclusionResult {
  const textSamples: TypeSample[] = [];
  const excludedFamilies: string[] = [];
  const seenExcluded = new Set<string>();

  for (const sample of samples) {
    if (!isIconFamily(sample.fontFamily)) {
      textSamples.push(sample);
      continue;
    }
    const key = normalizeFamilyName(sample.fontFamily);
    if (!seenExcluded.has(key)) {
      seenExcluded.add(key);
      excludedFamilies.push(sample.fontFamily);
    }
  }

  return { textSamples, excludedFamilies };
}

// ---------------------------------------------------------------------------
// Font descriptors
// ---------------------------------------------------------------------------

const PENDING_TRANSFER: TransferOutcome = {
  kind: 'family-name-only',
  reason: TRANSFER_PENDING_REASON,
};

const SYSTEM_TRANSFER: TransferOutcome = {
  kind: 'family-name-only',
  reason: TRANSFER_SYSTEM_FONT_REASON,
};

function descriptorFromFace(
  face: ResolvedFontFace,
  documentOrigin: string,
  scan: IconFontScan,
): FontDescriptor {
  const preferred = face.preferredSource;
  // Follows `preferredSource`, which is what `classifyFontFace` requires and
  // why faces.ts computes it: the origin must describe the source whose bytes
  // actually arrive, not whichever fallback was declared first.
  const origin = classifyFontFace(face, documentOrigin);
  return {
    id: fontDescriptorId(face.family, face.weight, face.style),
    family: face.family,
    weight: face.weight,
    style: face.style,
    origin,
    sourceUrl: preferred?.resolvedUrl ?? null,
    format: preferred?.format ?? null,
    // Computed rather than hardcoded `false`, because the join that is
    // supposed to make it false is NOT self-enforcing. Descriptors exist only
    // for families that survived icon exclusion, and faces are matched to
    // those families by fonts/classify.ts's IDENTITY normalisation — while
    // icon matching keys on icon-fonts.ts's lossy STEM. The two fold
    // differently (that mismatch is what M2-6's review round 1 found: see
    // `isIconFamilyInScan`), so a face whose `font-family` descriptor is
    // spelled differently from the sampled computed family can still be an
    // icon family here. Asking the question is a handful of string operations
    // per descriptor; assuming the answer is how the last leak happened.
    isIconFont: isIconFamilyInScan(scan, face.family),
    // No licensing data exists at capture time: nothing here knows a foundry
    // or a purchase URL, and SPEC's commercial-font path belongs to the
    // milestone that resolves substitutes. `null` is the honest value; an
    // empty-string foundry would fail `parseCapture` anyway.
    commercial: null,
    // A `local()`-only face is TERMINAL, not pending: `classifyFontFace`
    // returns 'system' for it precisely because it downloads nothing, and
    // `preferredSource` is null for the same reason (faces.ts keeps the two
    // predicates in lockstep on purpose). Handing it the pending reason would
    // say "capture recorded this font's source but fetched no bytes" when no
    // source was recorded, and would make `isTransferPending` — the exported
    // seam M3 branches on — claim there is a transfer to perform. The two
    // constants exist to separate exactly these cases; this is the line that
    // has to honour the distinction.
    transfer: origin === 'system' && preferred === null ? SYSTEM_TRANSFER : PENDING_TRANSFER,
  };
}

/**
 * One synthesised descriptor for a family the page uses and no `@font-face`
 * rule declares — reachable only when the face walk was COMPLETE, so the
 * negative is evidence rather than a coverage gap (see "Origin honesty").
 *
 * `style` is `'normal'` unconditionally, because `TypeToken` has no style
 * field: M2-2 folds an `<em>` into its surrounding cluster and discards the
 * italic flag (roles.ts, "`fontStyle` — deliberately dropped"). Claiming
 * `'italic'` here would be inventing information the pipeline threw away; the
 * upright face is the one the role's representative sample was set in.
 */
function systemDescriptor(family: string, weight: number, scan: IconFontScan): FontDescriptor {
  return {
    id: fontDescriptorId(family, weight, 'normal'),
    family,
    weight,
    style: 'normal',
    origin: 'system',
    sourceUrl: null,
    format: null,
    isIconFont: isIconFamilyInScan(scan, family),
    commercial: null,
    transfer: SYSTEM_TRANSFER,
  };
}

/**
 * Merge two descriptors that hashed to the same id.
 *
 * faces.ts deliberately does not deduplicate — a woff2/woff pair split across
 * two `@font-face` rules for the same family+weight+style is normal, and it
 * keeps both so a consumer can see every source. Here they MUST collapse:
 * `Capture.assets` is keyed by `FontDescriptor.id`, so two descriptors sharing
 * an id would be two rows addressing one asset slot.
 *
 * The rule is "prefer the one that names bytes": a `local()`-only rule
 * classifies as `'system'` with a null `sourceUrl`, and a downloadable rule for
 * the same face is strictly more informative. Beyond that, first-seen wins —
 * declaration order within a sheet is the only tiebreak available and format
 * preference was already applied inside each face by `pickPreferredSource`.
 */
function mergeDescriptors(existing: FontDescriptor, incoming: FontDescriptor): FontDescriptor {
  if (existing.sourceUrl === null && incoming.sourceUrl !== null) return incoming;
  return existing;
}

type FontResolution = { fonts: FontDescriptor[]; unknownOriginFamilies: string[] };

/**
 * Build the capture's `fonts` from the families its tokens actually use.
 *
 * Only used families get descriptors: a page's stylesheets routinely declare
 * `@font-face` rules for faces nothing on the page renders in (a design
 * system's full weight range behind a `font-display: swap`, a print-only
 * face), and carrying those into the capture would ask M3 to fetch bytes for
 * fonts the capture will never apply — cost and a privacy surface for no
 * fidelity. Every face of a USED family is kept, though, including weights no
 * token names: a heading token at 700 and a body token at 400 need two faces,
 * and which weights a capture will want is not knowable from the tokens alone
 * once M4 starts synthesising intermediate weights.
 */
function resolveFonts(
  tokens: readonly TypeToken[],
  collection: FontFaceCollection | null,
  scan: IconFontScan,
  documentOrigin: string,
): FontResolution {
  // Family identity (fonts/classify.ts's normalisation, so the same family
  // spelled two ways joins) → the spelling the tokens used, plus every weight
  // the tokens ask that family for. The weights are needed only for the
  // synthesised-system case below, where there is no face to take a weight
  // from and `FontDescriptor.weight` still has to be a real number the page
  // actually rendered.
  const usedFamilies = new Map<string, { family: string; weights: Set<number> }>();
  for (const token of tokens) {
    const key = normalizeFamilyName(token.family);
    if (key.length === 0) continue;
    // Two token "families" name no real face and must never become a
    // `FontDescriptor`:
    //   - a CSS generic keyword (`sans-serif`, `system-ui`). There is nothing
    //     to fetch and no provenance to state; a descriptor for it would tell
    //     the user their page uses a font called "sans-serif" and would send
    //     M3 looking for its `@font-face`.
    //   - sample.ts's {@link UNKNOWN_FAMILY} sentinel, which is what an
    //     element with a blank computed `font-family` samples as. It reads like
    //     an ordinary family name, which is exactly why it is compared against
    //     the exported constant here rather than left to look real.
    // Both still travel in `tokens.typography` — the typography is applied
    // from the stack regardless — so nothing is lost but a fabricated claim.
    if (isGenericFamilyKeyword(token.family) || key === normalizeFamilyName(UNKNOWN_FAMILY)) {
      continue;
    }
    const entry = usedFamilies.get(key);
    if (entry) {
      entry.weights.add(token.weight);
    } else {
      usedFamilies.set(key, { family: token.family, weights: new Set([token.weight]) });
    }
  }

  const byId = new Map<string, FontDescriptor>();
  const resolvedFamilies = new Set<string>();

  for (const face of collection?.faces ?? []) {
    const key = normalizeFamilyName(face.family);
    if (!usedFamilies.has(key)) continue;
    resolvedFamilies.add(key);
    const descriptor = descriptorFromFace(face, documentOrigin, scan);
    const existing = byId.get(descriptor.id);
    byId.set(descriptor.id, existing ? mergeDescriptors(existing, descriptor) : descriptor);
  }

  const unknownOriginFamilies: string[] = [];

  // Asserting `origin: 'system'` for a family is the claim "I saw every
  // `@font-face` declaration on this page, and none of them declares this
  // family". faces.ts states the test for that claim in two halves
  // (`FontFaceCollection.complete`'s doc comment) and BOTH are needed here:
  //
  //   - `complete` — the coverage half. False means whole regions of the
  //     document went unseen (a cross-origin sheet, a bound hit), so a family's
  //     absence from `faces` is a gap, not evidence. Page-wide.
  //   - `malformedFamilies` — the well-formedness half, and the one M2-6's
  //     first round got wrong. A rule for the family WAS reached and read, and
  //     was dropped because its `src` yielded nothing usable. `complete` stays
  //     true (the walk went everywhere it meant to), so the coverage test alone
  //     waves it through and synthesises a `system` descriptor asserting the
  //     family has no webfont — for a family whose webfont rule the walk was
  //     literally holding. That sentence is then persisted and replayed on
  //     every target page.
  //
  // The second test is PER FAMILY, not page-wide, deliberately. Folding
  // `malformedRules === 0` into the page-wide flag is the coarse fix and it
  // over-corrects: one author typo in one unrelated rule would suppress a
  // correct `system` verdict for every other family on the page. faces.ts
  // records the family of each dropped rule (whenever its `font-family`
  // descriptor was itself readable, which is the common case, since it is
  // almost always `src` that fails) exactly so the withholding can be narrow.
  //
  // Residual, named rather than hidden: a rule whose `font-family` was ALSO
  // unreadable contributes to `malformedRules` and to no family here, so it
  // cannot narrow anything — such a page can still produce a wrong `system`
  // verdict. `malformed-font-face-rules` is warned unconditionally on a
  // non-zero count so that case is at least visible in the report.
  const coverageComplete = collection?.complete === true;
  const malformedFamilyKeys = new Set(
    (collection?.malformedFamilies ?? []).map((family) => normalizeFamilyName(family)),
  );

  for (const [key, { family, weights }] of usedFamilies) {
    if (resolvedFamilies.has(key)) continue;
    if (!coverageComplete || malformedFamilyKeys.has(key)) {
      unknownOriginFamilies.push(family);
      continue;
    }
    for (const weight of [...weights].sort((a, b) => a - b)) {
      const descriptor = systemDescriptor(family, weight, scan);
      if (!byId.has(descriptor.id)) byId.set(descriptor.id, descriptor);
    }
  }

  return { fonts: [...byId.values()], unknownOriginFamilies };
}

// ---------------------------------------------------------------------------
// Orchestration
// ---------------------------------------------------------------------------

/**
 * Run the whole capture pipeline over one document and return a `Capture` that
 * has been through `parseCapture` — that round-trip is what "validated" means
 * here, and it is a real check rather than a formality: the returned value is
 * the parser's OUTPUT, so anything this file builds that `parseCapture` would
 * reject surfaces as `{ ok: false }` at the source rather than as a rejected
 * message three milestones downstream.
 *
 * Never throws for anything the pipeline itself can foresee — an unreadable
 * cross-origin stylesheet, a page with no text, a family it cannot resolve.
 * It does NOT wrap the phases in try/catch: an injected reader that throws is
 * a caller bug, and swallowing it would emit a capture built from partial data
 * whose incompleteness this file could not describe. Turning an engine fault
 * into a typed failure at the extension boundary is M2-7's job, which is where
 * the message protocol lives.
 */
export function captureDocument(deps: CaptureDependencies): CaptureOutcome {
  const { document, readStyle, now } = deps;
  // A non-finite budget falls back to the default rather than being honoured.
  // `spent >= NaN` is false and `total > NaN` is false, so a NaN budget would
  // silently disable both the degradation and the overrun warning while
  // `report.budgetMs` still showed a number-shaped value to whoever read it.
  const requestedBudgetMs = deps.budgetMs ?? DEFAULT_BUDGET_MS;
  const budgetMs = Number.isFinite(requestedBudgetMs) ? requestedBudgetMs : DEFAULT_BUDGET_MS;
  const origin = resolveDocumentOrigin(document, deps.origin);
  const title = nonBlank(deps.title) ?? nonBlank(document.title) ?? nonBlank(origin) ?? UNTITLED;

  const warnings: CaptureWarning[] = [];
  const timings: PhaseTiming[] = [];
  const startedAt = now();
  let lastAt = startedAt;
  // Set by `mark` the moment any measurement comes back non-finite. See "A
  // clock that lies" in the file header for why every number derived from the
  // clock is then clamped rather than published.
  let clockUnusable = false;
  /** Close one phase: exactly one `now()` call, on every path. See the file header. */
  const mark = (phase: CapturePhase, ran: boolean): number => {
    const at = now();
    const elapsed = at - lastAt;
    if (!Number.isFinite(elapsed)) clockUnusable = true;
    timings.push({
      phase,
      ms: Number.isFinite(elapsed) ? round(elapsed, TIMING_DECIMALS) : 0,
      ran,
    });
    lastAt = at;
    return at - startedAt;
  };

  // Phase 1 — sample. sample.ts wants a one-argument reader; the pseudo-aware
  // one is adapted here rather than at every call site.
  const readElementStyle: ComputedStyleReader = (element) => readStyle(element, null);
  const samples = sampleDocument(document, readElementStyle, deps.getBoundingRect);
  mark('sample', true);

  // Phase 2 — icon scan AND the exclusion pass it feeds. The filter is inside
  // this phase's timing rather than leaking into the next one's, so
  // `timings` attributes the cost of icon handling to icon handling. Not
  // budget-skippable, on purpose: see "The budget".
  const iconScan = scanIconFonts(document, readStyle);
  const isIconFamily = iconFamilyPredicate(iconScan);
  const { textSamples, excludedFamilies } = excludeIconSamples(samples, isIconFamily);
  mark('icon-scan', true);

  // Phase 3 — roles, over the icon-free population.
  const tokens = deriveTypeRoles(textSamples);
  mark('roles', true);

  // Phase 4 — scale. Independent of phase 3: roles.ts partitions on
  // (tolerance-size, family, weight-bucket) while scale.ts collapses on size
  // tolerance alone, so `tokens[i].size` and `scale[i].size` are unrelated and
  // a token is NOT guaranteed a step at any particular index. They are two
  // partitions of the same samples, joined only by having come from one page.
  const scale: ScaleStep[] = deriveTypeScale(textSamples);
  mark('scale', true);

  // Phase 5 — `@font-face` walk, the one phase the budget can decline.
  //
  // The test is "can we PROVE the budget is spent", not "is the remaining time
  // not positive". Written as `spentBeforeFaces < budgetMs`, a NaN elapsed time
  // compared false and skipped the walk, throwing away every font origin on the
  // page because the clock misbehaved — a clock fault silently degrading the
  // capture's content. An unmeasurable elapsed time is not evidence that time
  // ran out, so it fails toward doing the work.
  const spentBeforeFaces = lastAt - startedAt;
  const budgetSpent = Number.isFinite(spentBeforeFaces) && spentBeforeFaces >= budgetMs;
  const walkFaces = !budgetSpent;
  const faceCollection = walkFaces
    ? resolveFontFaces(document, deps.documentBaseUrl, deps.checkFontAvailability)
    : null;
  mark('faces', walkFaces);

  // Phase 6 — assemble and validate. The tokens that go INTO the capture have
  // their declared fallback stacks filtered too — see `stripIconFallbacks` for
  // why the primary-family exclusion above is not sufficient on its own.
  const captureTokens = tokens.map((token) => stripIconFallbacks(token, isIconFamily));
  const { fonts, unknownOriginFamilies } = resolveFonts(
    captureTokens,
    faceCollection,
    iconScan,
    origin,
  );

  const families: string[] = [];
  const seenFamilies = new Set<string>();
  for (const token of captureTokens) {
    const key = normalizeFamilyName(token.family);
    if (seenFamilies.has(key)) continue;
    seenFamilies.add(key);
    families.push(token.family);
  }
  const weights = [...new Set(captureTokens.map((token) => token.weight))].sort((a, b) => a - b);

  if (samples.length === 0) {
    warnings.push({
      code: 'no-samples',
      detail: 'no rendered, visible text was found on this document',
    });
  }
  if (scale.length < MIN_SCALE_STEPS) {
    warnings.push({
      code: 'fewer-than-three-scale-steps',
      detail: `derived ${scale.length} scale step(s); P0-1's baseline is ${MIN_SCALE_STEPS}. Reported, not padded — see CaptureReport.meetsP0Baseline`,
    });
  }
  if (iconScan.truncated) {
    warnings.push({
      code: 'icon-scan-truncated',
      detail:
        'the icon-font scan hit its own element/style-read bounds, so icon exclusion is best-effort: a family used only past the cutoff may not have been detected',
    });
  }
  if (!walkFaces) {
    warnings.push({
      code: 'font-faces-skipped-for-budget',
      detail: `the ${budgetMs}ms budget was already spent after ${round(spentBeforeFaces, TIMING_DECIMALS)}ms, so the @font-face walk did not run; capture.fonts is empty and no font origin was resolved`,
    });
  } else if (faceCollection !== null && !faceCollection.complete) {
    warnings.push({
      code: 'incomplete-font-faces',
      detail: `the @font-face walk could not reach everything: ${faceCollection.inaccessibleSheets.length} unreadable stylesheet(s), ${faceCollection.limits.skippedSheets} skipped sheet(s), depth-limited ${faceCollection.limits.depthLimitedRules} rule(s), rule budget exhausted: ${faceCollection.limits.ruleBudgetExhausted}. Shadow-root adoptedStyleSheets are never visible to this walk at all`,
    });
  }
  if (faceCollection !== null && faceCollection.malformedRules > 0) {
    const named = faceCollection.malformedFamilies;
    warnings.push({
      code: 'malformed-font-face-rules',
      detail: `${faceCollection.malformedRules} @font-face rule(s) were read and dropped as unusable${named.length > 0 ? ` (families: ${named.join(', ')})` : ''}; a rule whose font-family was also unreadable cannot be attributed to any family, so its family may still have been reported as a system font`,
    });
  }
  if (unknownOriginFamilies.length > 0) {
    warnings.push({
      code: 'unknown-font-origin',
      detail: `the origin of ${unknownOriginFamilies.join(', ')} could not be established — either the @font-face walk did not reach every sheet, or a rule for the family was read and dropped as unusable — so these families get no FontDescriptor rather than an unverifiable 'system' origin`,
    });
  }

  const draft: Capture = {
    version: 1,
    source: { origin, title, capturedAt: deps.capturedAt },
    tokens: { typography: captureTokens },
    fonts,
    scale,
    // Always empty. `Capture.assets` is typed `Record<string, never>` so that
    // font bytes cannot enter a serialised capture (they live in extension
    // session storage, keyed by `FontDescriptor.id` — design doc §6.4, P0-5),
    // and this file fetches no bytes anyway.
    assets: {},
  };

  const measuredTotalMs = mark('assemble', true);
  // Clamped, not published raw. A non-finite total serialises through
  // `JSON.stringify` as `null`, and M2-7 sends this report across an extension
  // message boundary where a `number`-typed field arriving as `null` breaks the
  // consumer — a clock fault turning into a protocol fault two milestones away.
  const totalMs =
    clockUnusable || !Number.isFinite(measuredTotalMs)
      ? 0
      : round(measuredTotalMs, TIMING_DECIMALS);
  if (clockUnusable) {
    warnings.push({
      code: 'unusable-clock',
      detail:
        'the injected clock produced a non-finite elapsed time, so this capture was not measured: every timing reads 0 and withinBudget is false because nothing was verified, not because the budget was exceeded. The capture itself is unaffected — the clock governs only whether the @font-face walk is attempted, and an unmeasurable clock is treated as "time remains"',
    });
  }
  if (!clockUnusable && totalMs > budgetMs) {
    warnings.push({
      code: 'budget-exceeded',
      detail: `capture took ${totalMs}ms against a ${budgetMs}ms budget; the budget degrades optional work but cannot interrupt a phase already running`,
    });
  }

  const report: CaptureReport = {
    timings,
    totalMs,
    budgetMs,
    // False when the clock was unusable. "We could not measure it" is not
    // grounds for claiming the budget held, and `unusable-clock` says which of
    // the two a false here means.
    withinBudget: !clockUnusable && totalMs <= budgetMs,
    sampleCount: samples.length,
    textSampleCount: textSamples.length,
    families,
    weights,
    excludedIconFamilies: excludedFamilies,
    unknownOriginFamilies,
    meetsP0Baseline: families.length > 0 && weights.length > 0 && scale.length >= MIN_SCALE_STEPS,
    coverage: {
      fontFacesWalked: walkFaces,
      fontFacesComplete: faceCollection?.complete ?? false,
      inaccessibleSheets: faceCollection?.inaccessibleSheets.length ?? 0,
      malformedFontFaceRules: faceCollection?.malformedRules ?? 0,
      malformedFontFaceFamilies: faceCollection?.malformedFamilies ?? [],
      iconScanTruncated: iconScan.truncated,
    },
    warnings,
  };

  const parsed = parseCapture(draft);
  if (!parsed.ok) return { ok: false, error: parsed.error, report };
  return { ok: true, capture: parsed.value, report };
}

// ---------------------------------------------------------------------------
// Design note: what this module deliberately does not do
// ---------------------------------------------------------------------------
//
// - No byte fetching, no substitution, no Google Fonts lookup. SPEC §6.4's
//   fallback chain is M3; every descriptor leaves here with the capture-time
//   `family-name-only` transfer described in the file header.
// - No shadow DOM. `sampleDocument`'s `TreeWalker` does not descend into shadow
//   roots and `document.styleSheets` does not include a shadow root's
//   `adoptedStyleSheets`, so a web component's own typography and `@font-face`
//   rules are invisible to this capture. Reaching them is a traversal problem
//   (and a cost problem, against this same budget) in M2-1/M2-4, not something
//   an orchestrator can paper over — the honest thing available today is that
//   `incomplete-font-faces`' detail line names it. tests/fixtures/shadow-dom
//   pins the current behaviour so the gap is a known quantity rather than a
//   surprise.
// - No media-query evaluation, so an `@font-face` inside `@media print` still
//   produces a descriptor. faces.ts's `rendered` corroboration is the
//   counterweight when a `document.fonts.check()` is injected, and this file
//   does not currently filter on it: `'not-corroborated'` is by far the most
//   common value (happy-dom has no `document.fonts`, and a caller may have no
//   checker), so filtering on it would drop real fonts far more often than
//   print-only ones. The field is carried by `ResolvedFontFace` for a consumer
//   that has a checker and wants to.
// - No retry, no waiting for webfonts to finish loading. A capture is a
//   snapshot of the document as it is when asked; `document.fonts.ready` is a
//   promise and this pipeline is synchronous by design, so that a caller can
//   run it inside one content-script message handler without a partially
//   applied page changing underneath it.
// - No per-phase preemption. See "The budget" in the file header for what that
//   would cost and why it is not bolted on from out here.
