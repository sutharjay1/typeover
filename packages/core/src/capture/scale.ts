// SPDX-License-Identifier: GPL-3.0-or-later
// Type scale derivation (M2-3): turns M2-1's `TypeSample[]` into an ordered
// `ScaleStep[]` — SPEC.md §6.3.3: "sort distinct font sizes, derive the
// ratio, capture the paired line-height and letter-spacing for each step."
//
// Pure function, no `document`/globals/`chrome.*`/`browser.*` — see the core
// boundary rule in sample.ts's header, enforced here by `guard:core`.
//
// ---------------------------------------------------------------------------
// Collapsing near-identical sizes — the tolerance, worked through examples
// ---------------------------------------------------------------------------
//
// A real page's rendered sizes are rarely exact integers once you account
// for sub-pixel layout, `rem`/`em` arithmetic, and browser rounding — one
// `<p>` might compute to 15.98px and another, textually identical in the
// author's CSS, to 16.02px. Left alone, that turns "one body size" into
// dozens of one-off "steps". `groupByToleranceSize` collapses sizes that are
// within `max(SIZE_TOLERANCE_ABS_PX, anchor * SIZE_TOLERANCE_REL)` of the
// smallest value already in their group ("anchor" — see that function's own
// doc comment for why anchoring matters, not just pairwise-adjacent
// distance). With `SIZE_TOLERANCE_ABS_PX = 0.5` and `SIZE_TOLERANCE_REL =
// 0.05` (5%), the brief's own worked examples land exactly where they should:
//
//   - 15.9 vs 16.0:  tolerance = max(0.5, 15.9*0.05=0.795) = 0.795;
//     |16.0-15.9| = 0.1  <= 0.795  → collapse (same step).
//   - 16.0 vs 16.02: tolerance = max(0.5, 16.0*0.05=0.80)  = 0.80;
//     |16.02-16.0| = 0.02 <= 0.80  → collapse (same step).
//   - 14.0 vs 16.0:  tolerance = max(0.5, 14.0*0.05=0.70)  = 0.70;
//     |16.0-14.0| = 2.0  >  0.70   → distinct (two steps).
//
// A page with "40 one-off values (15.9px, 16px, 16.02px…)" collapses to one
// step; 14px and 16px — a real, deliberate two-step difference — do not.
//
// ---------------------------------------------------------------------------
// The ratio — reported honestly, not fabricated
// ---------------------------------------------------------------------------
//
// `ScaleStep` (types/capture.ts, out of scope for this task) has no field
// for "the ratio" — it is `{ size, lineHeight, letterSpacing }` per step,
// nothing global. So "derive the ratio" cannot mean writing a number into
// the persisted `Capture`; there is nowhere to put it. What it does mean,
// and what `analyzeScaleRatio` below provides, is an honest answer to "does
// this page's scale actually behave geometrically" — most real pages do NOT
// use a clean modular scale (SPEC gives no such requirement, and hand-tuned
// design systems routinely break geometric progression for individual
// steps). Computing the ratio between every consecutive pair and checking
// whether they agree (within `RATIO_CONSISTENCY_TOLERANCE`) means:
//   - a page that really does use e.g. a 1.25 ratio throughout gets that
//     ratio reported back, useful for M2-6/UI to describe the capture, and
//   - a page whose steps don't follow one ratio gets `consistent: false`
//     plus the actual per-step ratios, rather than an average that implies a
//     precision the data doesn't have.
// This function is NOT part of the `Capture`-shaped output and is not
// consumed by `deriveTypeScale` — it exists for callers (later UI, this
// task's own worked examples, M2-6's report) that want to describe the scale
// in prose without fabricating a number `ScaleStep[]` has no room for.

import type { ScaleStep } from '../types/capture.js';
import type { TypeSample } from './sample.js';

// ---------------------------------------------------------------------------
// Tunable constants
// ---------------------------------------------------------------------------

/**
 * Mirrors the identical constants in roles.ts — see this file's header above
 * for the worked-example numbers. Kept as a separate, self-contained
 * definition (not a shared import) per this file's own scope; both files
 * document the same numbers so the notion of "near-identical size" is
 * consistent across role clustering and scale derivation even though the
 * implementations are independent.
 */
const SIZE_TOLERANCE_REL = 0.05;
const SIZE_TOLERANCE_ABS_PX = 0.5;

/**
 * Two consecutive-step ratios are considered part of "one consistent ratio"
 * if every ratio is within 10% of the mean ratio. 10% is generous enough to
 * absorb the sub-pixel noise the size tolerance above doesn't fully iron out
 * (a step's median can still land a fraction of a px off a "clean" value)
 * without calling a page consistent when its steps were visibly hand-tuned
 * per-step rather than generated from one multiplier.
 */
const RATIO_CONSISTENCY_TOLERANCE = 0.1;

// ---------------------------------------------------------------------------
// Numeric helpers (see roles.ts for the identical, independently-defined
// versions — duplicated rather than shared for the same reason as the size
// tolerance constants above: each M2-2/M2-3 file stays self-contained).
// ---------------------------------------------------------------------------

function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error('median: empty input');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    const value = sorted[mid];
    if (value === undefined) throw new Error('median: unreachable index');
    return value;
  }
  const lo = sorted[mid - 1];
  const hi = sorted[mid];
  if (lo === undefined || hi === undefined) throw new Error('median: unreachable index');
  return (lo + hi) / 2;
}

function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

function isNearIdenticalSize(anchor: number, size: number): boolean {
  const tolerance = Math.max(SIZE_TOLERANCE_ABS_PX, anchor * SIZE_TOLERANCE_REL);
  return Math.abs(size - anchor) <= tolerance;
}

/**
 * Anchor-based tolerance grouping, sorted ascending. Anchoring each group to
 * its own smallest member (rather than comparing each value only to its
 * immediate predecessor) avoids "chaining": a long run of values each close
 * to its neighbour but drifting far from where the group started must not
 * collapse into one step just because every adjacent pair happens to be
 * near-identical. See roles.ts's identical function for the same rationale.
 */
function groupByToleranceSize(samples: readonly TypeSample[]): TypeSample[][] {
  const sorted = [...samples].sort((a, b) => a.fontSize - b.fontSize);
  const groups: TypeSample[][] = [];
  for (const sample of sorted) {
    const current = groups[groups.length - 1];
    const anchor = current?.[0];
    if (current && anchor && isNearIdenticalSize(anchor.fontSize, sample.fontSize)) {
      current.push(sample);
    } else {
      groups.push([sample]);
    }
  }
  return groups;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Derive an ordered type scale from sampled elements — SPEC §6.3.3.
 *
 * Sorted ascending (smallest step first): there is no requirement on
 * `ScaleStep[]` order, but ascending is the conventional, legible reading
 * for a type scale (xs → xl), and it's what the worked examples in the M2-2/
 * M2-3 report show.
 *
 * Each step's `lineHeight`/`letterSpacing` is the MEDIAN of every sample
 * that collapsed into that step — the same "robust to a stray outlier, not
 * just whichever value is most repeated" reasoning as roles.ts's
 * representative-token choice (see that file's header). `lineHeight`/
 * `letterSpacing` arrive already unitless/em-normalised from M2-1
 * (`TypeSample.lineHeight`/`letterSpacing` — see sample.ts, including its
 * documented `normal` → `1.2` approximation); this function does no further
 * unit conversion, only aggregation.
 *
 * An empty or degenerate `samples` array (fewer than 3, or even 0, distinct
 * sizes) returns however many steps the data actually supports — this
 * function never fabricates a step to hit a minimum count. P0-1's "at least
 * three steps from any normal page" is a property of realistic input data,
 * not something enforced here.
 */
export function deriveTypeScale(samples: readonly TypeSample[]): ScaleStep[] {
  if (samples.length === 0) return [];

  return groupByToleranceSize(samples)
    .map(
      (group): ScaleStep => ({
        size: round(median(group.map((s) => s.fontSize)), 2),
        lineHeight: round(median(group.map((s) => s.lineHeight)), 2),
        letterSpacing: round(median(group.map((s) => s.letterSpacing)), 4),
      }),
    )
    .sort((a, b) => a.size - b.size);
}

/** Honest report of whether a derived scale follows one consistent ratio.
 * See the file header ("The ratio — reported honestly, not fabricated") for
 * why this is a separate function rather than a field on `ScaleStep`. */
export type ScaleRatioAnalysis =
  | { consistent: true; ratio: number }
  | { consistent: false; ratios: number[]; reason: string };

/**
 * Compute the ratio between every consecutive pair of steps in an
 * already-derived (ascending, per `deriveTypeScale`) scale, and report
 * whether they agree closely enough to call the scale "geometric" — see the
 * file header for the full rationale and `RATIO_CONSISTENCY_TOLERANCE`'s
 * value.
 */
export function analyzeScaleRatio(scale: readonly ScaleStep[]): ScaleRatioAnalysis {
  if (scale.length < 2) {
    return {
      consistent: false,
      ratios: [],
      reason: `fewer than two steps (${scale.length}) — no ratio to derive`,
    };
  }

  const ratios: number[] = [];
  for (let i = 1; i < scale.length; i++) {
    const previous = scale[i - 1];
    const current = scale[i];
    if (!previous || !current || previous.size <= 0) continue;
    ratios.push(current.size / previous.size);
  }

  if (ratios.length === 0) {
    return { consistent: false, ratios: [], reason: 'no valid consecutive step pair to compare' };
  }

  const mean = ratios.reduce((sum, r) => sum + r, 0) / ratios.length;
  const maxRelativeDeviation = Math.max(...ratios.map((r) => Math.abs(r - mean) / mean));

  if (maxRelativeDeviation <= RATIO_CONSISTENCY_TOLERANCE) {
    return { consistent: true, ratio: round(mean, 3) };
  }

  return {
    consistent: false,
    ratios: ratios.map((r) => round(r, 3)),
    reason:
      'consecutive-step size ratios vary by more than ' +
      `${Math.round(RATIO_CONSISTENCY_TOLERANCE * 100)}% — this scale is not geometric`,
  };
}
