// SPDX-License-Identifier: GPL-3.0-or-later
// The fallback-chain resolver (M3-5) — the one place SPEC §6.4's four rungs
// are put in order.
//
// Until this file, the rungs existed as parts that nothing connected:
// fetch.ts could fail, validate.ts could reject, google.ts could refuse and
// substitute.ts could fall through, and each of those modules carefully told
// its caller "this is NOT a rung-4 verdict, two rungs are still untried" —
// while no code anywhere actually tried them. This is that code, and it is
// deliberately a PURE FUNCTION over facts, not a driver:
//
//   in:  what is known about the font, and what happened at each rung
//   out: one `TransferOutcome`, plus a trace of how it was reached
//
// Nothing here fetches, injects, stores or touches a browser. That is what
// makes the ordering — the part with the actual product decisions in it —
// testable without a browser, and it is why this lives in `packages/core`
// rather than in the extension.
//
// ---------------------------------------------------------------------------
// The order, and the one place it is not 1-2-3-4
// ---------------------------------------------------------------------------
//
// SPEC §6.4 lists the chain as: real bytes, then Google Fonts, then the
// nearest free metric match, then family name only. That is the order below,
// with exactly one documented departure:
//
//   COMMERCIAL FAMILIES SKIP RUNGS 1 AND 2 ENTIRELY.
//
// FONT-LICENSING.md commits to "substitute-by-default for detected commercial
// fonts", and `shouldSubstituteByDefault` (substitute.ts) is the predicate
// that expresses it. The point of that mitigation is that a commercial
// family's bytes are never carried onto a third-party page AT ALL — so rung 3
// runs INSTEAD OF rungs 1 and 2, not after them. Trying rung 1 first and
// falling back to rung 3 when it failed would mean the mitigation applied
// only to fonts we could not fetch, which is the opposite of a mitigation.
//
// Rung 2 is in that skip for a reason that is easy to miss and was measured
// rather than assumed: `fonts.googleapis.com/css2` ANSWERS 200 FOR SEVERAL
// COMMERCIAL FAMILIES, serving them from Google's restricted
// product-licensed delivery path — Helvetica, Helvetica Neue, Proxima Nova,
// Times New Roman, Georgia, Verdana, Avenir and Consolas among them (see
// google.ts's header, and docs/spikes/2026-09-google-fonts-csp.md for the
// commands). Routing a commercial family through rung 2 would hand Google's
// licensed copy to a stranger's website and quietly undo rung 3. Two
// independent things stop that: this skip, and google.ts's catalogue
// containing no `SUBSTITUTION_TABLE` family (asserted by a test).
//
// ---------------------------------------------------------------------------
// Rung 3 runs for everyone, not only for commercial families
// ---------------------------------------------------------------------------
//
// `shouldSubstituteByDefault` answers "substitute WITHOUT the user asking",
// which is a question about ORDER. It is not a gate on rung 3. A freely
// licensed family whose bytes could not be fetched and which is not in the
// Google Fonts catalogue still gets rung 3 — that is what rung 3 is for.
//
// The `'system'` exemption inside `shouldSubstituteByDefault` therefore does
// NOT mean system fonts skip rung 3 here. It means a system font is not
// substituted PRE-EMPTIVELY: nothing was fetched or re-served, so no grant is
// exceeded and there is no reason to lose fidelity. When rungs 1 and 2 have
// actually failed for a system font — the source page rendered Georgia from
// the machine's own copy and the target machine may not have it — rung 3 is
// exactly the right answer, and it runs.
//
// ---------------------------------------------------------------------------
// Why rung 4's reason is composed rather than taken from the last rung
// ---------------------------------------------------------------------------
//
// substitute.ts's fall-through produces `no curated free substitute for "X" —
// Typeover does not guess a match`. True, and on its own it is a misleading
// answer to the question a user is actually asking, which is "why is my font
// not here". It describes the LAST thing that failed and silently discards
// the first — a rung-1 CORS refusal, a 2 MB cap, a family absent from the
// catalogue. P0-6 asks for the honest specific reason, so this file joins the
// reasons of every rung that was tried and failed. The sentence is longer;
// it is also the only version that answers the question.
//
// ---------------------------------------------------------------------------
// What this file is NOT, and what M4 inherits
// ---------------------------------------------------------------------------
//
// It does not decide whether the resulting font RENDERS. That is a property
// of the (capture, target-origin) pair — `FontApplyOutcome`, M4-7 — and the
// M1-1 and M3-5 spikes between them show that a `TransferOutcome` of `bytes`
// or `google-fonts` can still paint nothing on a page with a restrictive
// `font-src`. A resolution is a statement about the SOURCE and about this
// project's catalogues, never about the target.
//
// It also does not run the chain. Something has to call rung 1's fetch, carry
// the bytes across the message boundary and hand the result here; that driver
// is M4's, and the seam it plugs into is exactly {@link FontBytesAttempt} —
// two variants, one of which carries the sentence rung 1 already produced
// (`describeFontFetchFailure` / `describeFontRejection` both return one).

import type { FontOrigin, FontStyle, TransferOutcome } from '../types/capture.js';
import { describeGoogleFontsRefusal, resolveGoogleFontsFace } from './google.js';
import { shouldSubstituteByDefault, substituteFontFamily } from './substitute.js';

// ---------------------------------------------------------------------------
// Inputs
// ---------------------------------------------------------------------------

/**
 * The shape the resolver needs from a font. `FontDescriptor` satisfies it
 * structurally, so the real caller needs no adapter and a test can pass an
 * object literal — the idiom `ClassifiableFace`, `SubstitutionCandidate` and
 * `GoogleFontsFaceRequest` all use.
 *
 * Every field is REQUIRED, including the two that look like flags. A policy
 * input that can be forgotten is a policy that silently takes the wrong
 * branch, which is the argument `ClassifiableFace.preferredSource` makes at
 * length; `isIconFont` defaulting to `false` and `commercial` defaulting to
 * `null` would each turn a missed field into the unsafe answer.
 */
export type ResolvableFont = {
  family: string;
  weight: number;
  style: FontStyle;
  origin: FontOrigin;
  /**
   * SPEC §6.3.5 calls excluding icon fonts "the single highest-leverage
   * detail in the whole spec" — transfer one and every icon on the target
   * page becomes a tofu box. See {@link resolveFontTransfer} for what this
   * file does about it and, just as importantly, what it does not.
   */
  isIconFont: boolean;
  /** `FontDescriptor.commercial` — upstream licensing data, or `null`. */
  commercial: { foundry: string; purchaseUrl: string } | null;
};

/**
 * What rung 1 produced for this face.
 *
 * Deliberately two variants and not the rich unions rung 1 actually has
 * (`FontFetchFailure` in the extension, `FontRejection` in validate.ts). Those
 * live on opposite sides of a message boundary and one of them is not even in
 * this package; importing either here would drag the extension's failure
 * vocabulary into `packages/core` or force validate.ts's into the extension.
 * What the ORDERING needs to know is exactly one bit — did bytes arrive — plus
 * the sentence to show the user if they did not. Both existing failure unions
 * already produce that sentence (`describeFontFetchFailure`,
 * `describeFontRejection`), so the seam is a two-line adaptation at the call
 * site rather than a translation layer.
 */
export type FontBytesAttempt =
  /**
   * Fetched, validated, and encodable. The resolver takes this at face value
   * and does not re-check anything — validate.ts is the single gate, and a
   * second opinion here could disagree with the one that admitted the bytes.
   */
  | { kind: 'available' }
  /**
   * Rung 1 did not produce usable bytes, for the stated reason.
   *
   * Covers "not attempted" too, and that is not sloppiness: a face with no
   * downloadable source was never going to yield bytes, and the honest
   * `reason` for it ("no @font-face rule declares this family…") reads
   * correctly in the composed rung-4 sentence. A third `not-attempted`
   * variant would need its own copy and would be handled identically.
   */
  | { kind: 'unavailable'; reason: string };

export type TransferResolutionInput = {
  font: ResolvableFont;
  bytes: FontBytesAttempt;
};

// ---------------------------------------------------------------------------
// The trace
// ---------------------------------------------------------------------------

/** Which rung of SPEC §6.4 an attempt refers to. */
export type RungNumber = 1 | 2 | 3 | 4;

/**
 * What became of one rung.
 *
 *   - `'used'`    — this rung produced the outcome. Exactly one per resolution.
 *   - `'failed'`  — tried, and it could not deliver.
 *   - `'skipped'` — deliberately not tried. Only ever a POLICY decision (the
 *     commercial mitigation, the icon-font exclusion), never "we gave up".
 *     Keeping these distinct is what lets M3-7's labelling say "Typeover did
 *     not carry this font by choice" rather than "it failed", which are
 *     different things to tell a user about their own site.
 */
export type RungVerdict = 'used' | 'failed' | 'skipped';

export type RungAttempt = {
  rung: RungNumber;
  verdict: RungVerdict;
  /** One clause, user-readable, no trailing punctuation — composed into a sentence. */
  reason: string;
};

/**
 * The resolver's answer: the outcome to persist, and how it was reached.
 *
 * `rungs` is not decoration. It is what M3-7 needs in order to explain the
 * result honestly (P0-6), and it is what makes this function testable at all
 * — a test that only inspects `outcome` cannot tell "rung 2 was tried and
 * refused" from "rung 2 was never reached", and those are the two behaviours
 * most worth pinning about a fallback chain.
 */
export type TransferResolution = {
  outcome: TransferOutcome;
  rungs: readonly RungAttempt[];
};

// ---------------------------------------------------------------------------
// Reasons
// ---------------------------------------------------------------------------

const ICON_FONT_REASON =
  'this is an icon font, and transferring one replaces the target page’s icons with empty boxes, so Typeover never carries it';

const COMMERCIAL_SKIP_REASON =
  'Typeover does not carry a commercially licensed font’s files onto another site, so the original was not transferred';

/**
 * Join rung clauses into the sentence that goes into a `TransferOutcome.reason`.
 *
 * Semicolons rather than "and": the clauses are independent facts about
 * different rungs, and "X and Y and Z" invites the reader to parse them as
 * one causal chain.
 */
function composeReason(clauses: readonly string[]): string {
  return clauses.join('; ');
}

// ---------------------------------------------------------------------------
// The resolver
// ---------------------------------------------------------------------------

/**
 * Walk SPEC §6.4's chain and produce the one outcome that is true.
 *
 * Pure and total: no I/O, no globals, no exceptions. Every path returns a
 * `TransferOutcome`, and every non-`bytes` outcome carries a reason a user
 * can be shown as-is.
 *
 * ## The icon-font branch, precisely scoped
 *
 * An icon font is refused before any rung runs, and the outcome is rung 4
 * with the icon-font reason. Two things about that, because the boundary
 * matters:
 *
 *   - It is a BELT-AND-BRACES check, not the exclusion SPEC §6.3.5 asks for.
 *     The real exclusion is upstream (capture/icon-fonts.ts detects them) and
 *     downstream (M4's apply must not emit a rule for one at all). What this
 *     branch guarantees is narrower and still worth having: the chain can
 *     never hand an icon font a `{ kind: 'bytes' }` or a substitute family,
 *     so a caller that forgets the exclusion degrades to "family name only"
 *     rather than to tofu boxes.
 *   - Rung 4 for an icon font still means the target's own fallback renders,
 *     which for an icon family is the target's own icons or nothing —
 *     correct, and the reason says why.
 */
export function resolveFontTransfer(input: TransferResolutionInput): TransferResolution {
  const { font, bytes } = input;

  if (font.isIconFont) {
    return {
      outcome: { kind: 'family-name-only', reason: ICON_FONT_REASON },
      rungs: [
        { rung: 1, verdict: 'skipped', reason: ICON_FONT_REASON },
        { rung: 2, verdict: 'skipped', reason: ICON_FONT_REASON },
        { rung: 3, verdict: 'skipped', reason: ICON_FONT_REASON },
        { rung: 4, verdict: 'used', reason: ICON_FONT_REASON },
      ],
    };
  }

  const rungs: RungAttempt[] = [];
  const failures: string[] = [];

  // --- Rungs 1 and 2, unless the commercial mitigation skips them -----------
  const substituteByDefault = shouldSubstituteByDefault(font);

  if (substituteByDefault) {
    rungs.push({ rung: 1, verdict: 'skipped', reason: COMMERCIAL_SKIP_REASON });
    rungs.push({ rung: 2, verdict: 'skipped', reason: COMMERCIAL_SKIP_REASON });
    failures.push(COMMERCIAL_SKIP_REASON);
  } else {
    if (bytes.kind === 'available') {
      rungs.push({ rung: 1, verdict: 'used', reason: 'the original font files transferred' });
      return { outcome: { kind: 'bytes' }, rungs };
    }
    rungs.push({ rung: 1, verdict: 'failed', reason: bytes.reason });
    failures.push(bytes.reason);

    const google = resolveGoogleFontsFace(font);
    if (google.ok) {
      rungs.push({
        rung: 2,
        verdict: 'used',
        reason: `${google.entry.family} is served by Google Fonts`,
      });
      return { outcome: google.outcome, rungs };
    }
    const googleReason = describeGoogleFontsRefusal(google.refusal, font.family);
    rungs.push({ rung: 2, verdict: 'failed', reason: googleReason });
    failures.push(googleReason);
  }

  // --- Rung 3, and rung 4 as its fall-through ------------------------------
  const substitution = substituteFontFamily(font.family);
  if (substitution.kind === 'substitute') {
    rungs.push({ rung: 3, verdict: 'used', reason: substitution.reason });
    return { outcome: substitution, rungs };
  }

  rungs.push({ rung: 3, verdict: 'failed', reason: substitution.reason });
  failures.push(substitution.reason);

  // Rung 4. The reason names EVERY rung that was tried or deliberately
  // skipped, in order — see the file header on why the last rung's reason
  // alone would be a true sentence that misleads.
  const reason = composeReason(failures);
  rungs.push({ rung: 4, verdict: 'used', reason });
  return { outcome: { kind: 'family-name-only', reason }, rungs };
}

/**
 * The rung that produced the outcome.
 *
 * Exists so a caller (M3-7's labelling, a test) never has to scan `rungs`
 * for `verdict === 'used'` by hand and never has to map a `TransferOutcome`
 * variant back to a rung number — which is not a total mapping:
 * `family-name-only` is rung 4 in the normal chain, but it is ALSO what an
 * icon font gets, and `substitute` could in principle be reached by a future
 * path. Reading the trace is the only way to get this right.
 *
 * Throws only if the trace has no `'used'` rung, which
 * {@link resolveFontTransfer} cannot produce — every return path pushes
 * exactly one. It is written as a throw rather than a `| null` so that a
 * caller is not forced to handle an impossible case, and so a future edit
 * that broke the invariant would fail loudly in the tests that call it.
 */
export function usedRung(resolution: TransferResolution): RungNumber {
  const used = resolution.rungs.find((attempt) => attempt.verdict === 'used');
  if (used === undefined) {
    throw new Error('TransferResolution has no used rung — resolveFontTransfer is broken');
  }
  return used.rung;
}
