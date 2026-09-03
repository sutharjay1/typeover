// SPDX-License-Identifier: GPL-3.0-or-later
// Role clustering (M2-2): buckets M2-1's `TypeSample[]` into the five
// `TypeRole`s — display, heading, body, mono, ui — SPEC.md §6.3.2: "Cluster
// by family + weight + size rather than by tag, so a `<div>` styled as a
// heading gets caught." Real sites restyle semantic tags freely and style
// `<div>`s as headings constantly, so any tag-based rule fails on most
// modern pages — this module never branches on `tagName` to decide
// display/heading/body, only on the element's *appearance*. Tag is used
// exactly once, deliberately, for the `ui` role (see `isUiCluster` below) —
// that is a case where the element's *function*, not its rendered size, is
// the real signal, and appearance alone can't distinguish "a small label"
// from "a small footnote".
//
// Pure function, no `document`/globals/`chrome.*`/`browser.*` — see the core
// boundary rule in sample.ts's header, enforced here by `guard:core`.
//
// ---------------------------------------------------------------------------
// The clustering algorithm, in one pass
// ---------------------------------------------------------------------------
//
// 1. Split off monospace samples first (`isMonospaceSample`) — a monospace
//    family is a strong, appearance-only signal that overrides everything
//    else. A `<button>` in a code editor's toolbar set in a monospace font
//    becomes `mono`, not `ui`; that ordering is a deliberate choice (see the
//    note on `isMonospaceSample` below).
// 2. Cluster the rest by (near-identical size, family, weight-bucket) —
//    `buildClusters`. "Near-identical" uses the same tolerance rationale as
//    scale.ts (see that file for the worked-example numbers); it exists here
//    for the same reason: 200 `<p>` tags at 15.98px and 16.02px must land in
//    one cluster, not fragment into many count-1 clusters that would make
//    "the most common style" impossible to detect.
// 3. Split clusters whose samples are mostly UI-tagged (`isUiCluster`) into
//    `ui` candidates; the rest are `heading`/`body`/`display` candidates.
// 4. `body` = the highest-*count* non-UI, non-mono cluster. On a real page,
//    body copy is by far the most-repeated style (many `<p>`/`<li>`/`<a>`
//    share it); a hero headline or one-off caption almost never wins a count
//    contest against paragraph text. This is the single most load-bearing
//    heuristic in this file — see "Why count, not size, for body" below.
// 5. Everything at least `HEADING_MIN_RATIO` bigger than body's size is a
//    heading-scale candidate. Sizes are compared as a *ratio to the page's
//    own body size*, never an absolute px threshold — SPEC gives no fixed
//    number and sites differ wildly (a body size of 14px vs 20px on two
//    different pages makes any hardcoded px cutoff meaningless).
// 6. Among heading-scale candidates: if the single largest one is at least
//    `DISPLAY_JUMP_RATIO` bigger than the *next* heading-scale candidate,
//    that gap is treated as evidence of a genuinely separate "hero" tier —
//    the largest becomes `display`, and the rest become `heading` (again
//    represented by whichever is most-repeated). If there's no second
//    heading-scale candidate to compare against, or the two are close
//    together, there is no basis to claim a distinct display tier exists —
//    the largest (or the whole close-together band) becomes `heading`
//    instead. This is why a single styled `<div>` at heading scale becomes
//    `heading`, never `display`: one data point can't demonstrate a "jump".
//
// A role with no evidence — no heading-scale cluster, no UI-tagged cluster,
// no monospace sample — is simply never pushed into the output array. There
// is no default/placeholder token for any role.
//
// ---------------------------------------------------------------------------
// Why count, not size, for body
// ---------------------------------------------------------------------------
//
// The brief asks explicitly which proxy to use when several samples cluster
// into one role: most common, largest, or weighted by text coverage.
// `TypeSample` does not carry rendered text length (M2-1 deliberately keeps
// the sample shape narrow — see that file), so true "how much text this
// covers" weighting isn't available without re-deriving it from the DOM,
// which would break this module's purity. Element *count* is used as the
// documented approximation: an element that appears 50 times on a page is
// overwhelmingly likely to be body copy, and an element that appears once is
// overwhelmingly likely to be a headline, a callout, or noise — count alone
// gets this right in the common case that matters (P0-1: a normal page).
// Size is deliberately NOT used to pick body, because "the largest cluster"
// and "the most common cluster" are different questions, and body text is
// defined by ubiquity, not magnitude.
//
// Fix round 2: "count" here means `clusterOccurrenceCount` (sum of each kept
// sample's `TypeSample.occurrences`), NOT `cluster.samples.length`. Once
// sample.ts started capping how many samples of a repeated style it keeps
// (`SIGNATURE_REPEAT_QUOTA`, for layout-cost reasons), `samples.length`
// stopped reflecting true element volume for any heavily-repeated style —
// including body copy, which is almost always the MOST heavily repeated
// style on the page. A page with 200 `<p>` (capped to 5 kept samples) and an
// 8-element footer `<a>` cluster (also capped to 5, since it's under the
// quota) used to look like a tie decided by document order; `occurrences`
// restores the true 200-vs-8 comparison. See sample.ts's `TypeSample.occurrences`
// doc comment for the accounting.
//
// ---------------------------------------------------------------------------
// Representative token per cluster
// ---------------------------------------------------------------------------
//
// A cluster can contain samples whose exact size/line-height/letter-spacing
// differ slightly (that's the point of the tolerance grouping). To emit one
// `TypeToken`, this module:
//   - takes the MEDIAN of each numeric field (size, weight, line-height,
//     letter-spacing) across the cluster's samples — robust to a stray
//     outlier without needing a separate outlier-rejection pass, and doesn't
//     silently favour whichever exact value happens to be most repeated
//     (which could just be an accident of markup structure);
//   - then anchors `stack`/`sampleSelector` to the one real sample whose
//     `fontSize` is closest to that computed median (`pickAnchorSample`), so
//     every emitted token is traceable to an actual rendered element rather
//     than a synthetic composite that never existed on the page.
//
// ---------------------------------------------------------------------------
// `fontStyle` — deliberately dropped
// ---------------------------------------------------------------------------
//
// `TypeSample.fontStyle` (M2-1) is read here but never appears in the output:
// `TypeToken` (types/capture.ts, out of scope for this task) has no style
// field. Per the M2-1 report's own framing of this as an open question: an
// italicised sample is folded into the SAME cluster as its upright
// counterpart (the clustering key below never looks at `fontStyle`) rather
// than spawning a separate role — an `<em>` inside body copy is still body
// copy, not a new role. The italic/oblique information is simply discarded
// once a cluster's representative token is built. If italics ever need their
// own representation, `TypeToken` needs a new field — a `types/capture.ts`
// change out of this task's scope (see the M2-2/M2-3 report's concerns for
// M2-6).

import type { TypeRole, TypeToken } from '../types/capture.js';
import type { TypeSample } from './sample.js';

// ---------------------------------------------------------------------------
// Tunable constants — every threshold here is documented at its use site
// above; kept together so a reviewer can see every magic number in one place.
// ---------------------------------------------------------------------------

/**
 * Two sizes are "near-identical" if their difference is within the larger of
 * a flat px floor and a percentage of the smaller (anchor) value. Mirrors the
 * identical constants in scale.ts (kept as a separate, self-contained
 * definition per this file's own scope rather than a shared import — see
 * that file's header for the same numbers worked through the brief's own
 * examples: 15.9/16/16.02 collapse, 14/16 do not).
 */
const SIZE_TOLERANCE_REL = 0.05;
const SIZE_TOLERANCE_ABS_PX = 0.5;

/** Font weights are rounded to the nearest multiple of 100 before grouping,
 * so e.g. a variable font's 398 and 402 land in the same cluster as a
 * declared 400, without treating a real difference (400 vs 500) as noise. */
const WEIGHT_BUCKET_STEP = 100;

/**
 * A cluster must be at least this many times bigger than body's size to
 * count as "heading-scale" at all. 1.15 (15%) is chosen to clear ordinary
 * rendering/rounding noise (a 16px vs 17px body-adjacent element should
 * never register as a heading) while still catching the smallest real
 * sub-heads (a body of 16px and an h4 of 18-19px is a common, deliberately
 * subtle real-world ratio).
 */
const HEADING_MIN_RATIO = 1.15;

/**
 * The largest heading-scale cluster must be at least this many times bigger
 * than the *next* heading-scale cluster to be called out as a separate
 * `display` tier rather than folded into `heading`. 1.3 (30%) reflects that
 * real type scales usually step headings by a much smaller ratio (1.1-1.25)
 * than the deliberate, attention-grabbing jump to hero/display copy.
 */
const DISPLAY_JUMP_RATIO = 1.3;

/**
 * Tags treated as UI chrome by function, not appearance — see the file
 * header for why `ui` is the one role allowed to use tag as a signal.
 * `<a>` is deliberately excluded: it is used constantly for plain in-flow
 * body links, so tag alone would misclassify ordinary link text as UI.
 *
 * Fix round 2 asked whether this set is too narrow, given that a repeated
 * non-UI secondary cluster (a footer's 8 `<a>`s, a sidebar's repeated `<li>`
 * nav) is now capped by the same `SIGNATURE_REPEAT_QUOTA` as body copy and
 * competes head-to-head with it (that head-to-head competition is exactly
 * what `occurrences` above fixes — the true-volume accounting doesn't care
 * whether the competing cluster is UI-ish or not). Left UNCHANGED here,
 * deliberately:
 *   - Widening it to include `<a>`/`<li>` would misclassify the much more
 *     common case of ordinary in-flow body links and list items as `ui`
 *     (exactly the failure mode the existing `<a>`-exclusion comment above
 *     already documents) — a nav's `<li>` and an article's `<li>` are
 *     structurally identical from this module's point of view; only
 *     surrounding context (e.g. is it inside a `<nav>`/`<footer>`) could
 *     disambiguate them, and that's DOM-structure information this module
 *     deliberately doesn't have (`TypeSample` carries no ancestry).
 *   - With `occurrences` now fixed, misclassifying a footer nav as `body`
 *     (rather than `ui`) is a much smaller failure than the round-1 bug: the
 *     true body cluster still wins on volume, so the footer nav simply gets
 *     no role at all (dropped, since it won't win `body` and isn't
 *     heading-scale) rather than actively displacing the real body token.
 *   - If this DOES need fixing later, the right lever is probably an
 *     ancestor-tag check threaded through from sample.ts (e.g. "is this
 *     element inside a `<nav>`/`<footer>`/`<aside>`"), not widening `UI_TAGS`
 *     — that's a structural signal, not a tag-identity one, and would need a
 *     `TypeSample` field addition of its own to carry it here.
 */
const UI_TAGS: ReadonlySet<string> = new Set(['button', 'input', 'select', 'textarea', 'label']);

/** A cluster counts as UI only if at least half its samples are UI-tagged —
 * a stray `<label>` sharing a body-text style shouldn't hijack the cluster. */
const UI_MAJORITY_THRESHOLD = 0.5;

/**
 * Family names outside the reliable `monospace` generic-keyword / `mono`
 * substring signals (see `isMonospaceSample`) that are nonetheless common,
 * well-known monospace faces. Not exhaustive — a denylist of every monospace
 * font that exists is neither possible nor the point; the generic-keyword
 * check below covers the overwhelming majority of real pages, since authors
 * who reach for a code font virtually always include the `monospace`
 * fallback. This list exists only to catch the handful of common exceptions
 * whose names don't happen to contain "mono".
 */
const KNOWN_MONOSPACE_FAMILIES: ReadonlySet<string> = new Set([
  'consolas',
  'menlo',
  'courier',
  'courier new',
  'monaco',
  'inconsolata',
  'cascadia code',
  'source code pro',
  'lucida console',
]);

// ---------------------------------------------------------------------------
// Monospace detection
// ---------------------------------------------------------------------------

/**
 * True if `sample` is set in a monospace family, independent of tag —
 * SPEC's explicit acceptance criterion. Two signals, both appearance-only:
 *   1. The computed `font-family` fallback stack includes the CSS generic
 *      keyword `monospace` — extremely reliable, since authors reaching for
 *      a code font almost universally include this fallback (it's also how
 *      a real browser's own font substitution ultimately resolves an
 *      unavailable custom monospace face).
 *   2. The primary family name contains "mono" (catches "SF Mono",
 *      "JetBrains Mono", "Roboto Mono", "Space Mono", ...) or matches the
 *      short known-exceptions list above.
 */
function isMonospaceSample(sample: TypeSample): boolean {
  if (sample.fontFamilyStack.some((entry) => entry.trim().toLowerCase() === 'monospace')) {
    return true;
  }
  const primary = sample.fontFamily.trim().toLowerCase();
  if (primary.includes('mono')) return true;
  return KNOWN_MONOSPACE_FAMILIES.has(primary);
}

// ---------------------------------------------------------------------------
// Numeric helpers
// ---------------------------------------------------------------------------

/** Median of a non-empty list. Throws on empty input — every call site below
 * only ever calls this with a cluster's own (guaranteed non-empty) samples,
 * so a throw here would indicate a logic error, not bad input data. */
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

function partition<T>(items: readonly T[], predicate: (item: T) => boolean): [T[], T[]] {
  const yes: T[] = [];
  const no: T[] = [];
  for (const item of items) {
    (predicate(item) ? yes : no).push(item);
  }
  return [yes, no];
}

// ---------------------------------------------------------------------------
// Clustering
// ---------------------------------------------------------------------------

type Cluster = {
  family: string;
  weight: number;
  representativeSize: number;
  samples: TypeSample[];
};

/**
 * First pass: bucket samples into size bands using anchor-based tolerance
 * grouping (sorted ascending, each bucket anchored to its own smallest
 * member) rather than pairwise-adjacent comparison, specifically to avoid
 * "chaining" — a long run of values each within tolerance of its neighbour
 * but drifting far from where the group started (14.0, 14.4, 14.8, ...,
 * 16.0) must NOT collapse into one band just because every adjacent pair is
 * close. Anchoring to the first (smallest) value in the current band means
 * the whole band is bounded by one fixed tolerance window, not a moving one.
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

/**
 * Second pass, within each size band: split by family (case-insensitive) and
 * weight-bucket. Two passes (size-then-family/weight, rather than one
 * combined key) because the tolerance grouping for size is fuzzy/anchored
 * while family/weight grouping is exact-after-bucketing — mixing both into a
 * single string key would either lose the anchor semantics or need the same
 * two-step logic inlined anyway.
 */
function buildClusters(samples: readonly TypeSample[]): Cluster[] {
  if (samples.length === 0) return [];

  const clusters: Cluster[] = [];
  for (const sizeGroup of groupByToleranceSize(samples)) {
    const byFamilyWeight = new Map<string, TypeSample[]>();
    for (const sample of sizeGroup) {
      const weightBucket = Math.round(sample.fontWeight / WEIGHT_BUCKET_STEP) * WEIGHT_BUCKET_STEP;
      const key = `${sample.fontFamily.trim().toLowerCase()}|${weightBucket}`;
      const existing = byFamilyWeight.get(key);
      if (existing) {
        existing.push(sample);
      } else {
        byFamilyWeight.set(key, [sample]);
      }
    }

    for (const groupSamples of byFamilyWeight.values()) {
      const first = groupSamples[0];
      if (!first) continue; // unreachable: Map values here are always non-empty
      clusters.push({
        family: first.fontFamily,
        weight: median(groupSamples.map((s) => s.fontWeight)),
        representativeSize: median(groupSamples.map((s) => s.fontSize)),
        samples: groupSamples,
      });
    }
  }
  return clusters;
}

/**
 * A cluster's true element volume — the sum of each kept sample's
 * `occurrences` (see that field's doc comment in sample.ts), NOT
 * `cluster.samples.length`. Fix round 2: `sample.ts`'s `SIGNATURE_REPEAT_QUOTA`
 * caps how many samples of a heavily-repeated style are ever KEPT (for
 * layout-cost reasons), independent of how many real elements actually share
 * that style. Counting `.length` here would silently re-introduce the exact
 * bug this round fixes: a capped 5-sample body-copy cluster would look
 * identical in "count" to a capped 5-sample secondary cluster (e.g. a footer
 * nav), even when the body cluster represents hundreds of real elements and
 * the footer represents only the handful it's capped at. Summing
 * `occurrences` restores the true relative volume regardless of capping.
 */
function clusterOccurrenceCount(cluster: Cluster): number {
  return cluster.samples.reduce((sum, s) => sum + s.occurrences, 0);
}

function isUiCluster(cluster: Cluster): boolean {
  const uiCount = cluster.samples
    .filter((s) => UI_TAGS.has(s.tagName))
    .reduce((sum, s) => sum + s.occurrences, 0);
  return uiCount / clusterOccurrenceCount(cluster) >= UI_MAJORITY_THRESHOLD;
}

/** The sample in `samples` whose `fontSize` is closest to `targetSize` — see
 * "Representative token per cluster" in the file header for why. */
function pickAnchorSample(samples: readonly TypeSample[], targetSize: number): TypeSample {
  let best: TypeSample | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const sample of samples) {
    const distance = Math.abs(sample.fontSize - targetSize);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = sample;
    }
  }
  if (!best) throw new Error('pickAnchorSample: empty cluster');
  return best;
}

/** The most-repeated cluster by TRUE element volume (`clusterOccurrenceCount`,
 * not `samples.length` — see that function's doc comment for why the
 * distinction matters post-fix-round-2) — the "body/ui/mono" proxy for "most
 * representative"; see "Why count, not size, for body" above. Ties keep
 * whichever cluster was encountered first, which is deterministic for a
 * given input (clusters are built in a fixed order: ascending size, then Map
 * insertion order within a size band). */
function pickLargestByCount(clusters: readonly Cluster[]): Cluster | undefined {
  let best: Cluster | undefined;
  let bestCount = Number.NEGATIVE_INFINITY;
  for (const cluster of clusters) {
    const count = clusterOccurrenceCount(cluster);
    if (!best || count > bestCount) {
      best = cluster;
      bestCount = count;
    }
  }
  return best;
}

function clusterToToken(cluster: Cluster, role: TypeRole): TypeToken {
  const anchor = pickAnchorSample(cluster.samples, cluster.representativeSize);
  return {
    role,
    family: cluster.family,
    stack: anchor.fontFamilyStack,
    weight: round(cluster.weight, 0),
    size: round(cluster.representativeSize, 2),
    lineHeight: round(median(cluster.samples.map((s) => s.lineHeight)), 2),
    letterSpacing: round(median(cluster.samples.map((s) => s.letterSpacing)), 4),
    sampleSelector: anchor.selector,
  };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Bucket sampled elements into role tokens — SPEC §6.3.2. See the file
 * header for the full algorithm and the rationale behind every threshold.
 *
 * Returns at most one `TypeToken` per role, in `display, heading, body, ui,
 * mono` evidence order (the array is built in that emission order; a caller
 * that needs a fixed `TypeRole` ordering should sort/index by `.role`
 * itself). A role with no supporting evidence is simply absent — this
 * function never fabricates a token.
 */
export function deriveTypeRoles(samples: readonly TypeSample[]): TypeToken[] {
  const tokens: TypeToken[] = [];
  if (samples.length === 0) return tokens;

  const [monoSamples, nonMonoSamples] = partition(samples, isMonospaceSample);

  const clusters = buildClusters(nonMonoSamples);
  const [uiClusters, textClusters] = partition(clusters, isUiCluster);

  const bodyCluster = pickLargestByCount(textClusters);
  if (bodyCluster) {
    const headingCandidates = textClusters
      .filter((c) => c !== bodyCluster)
      .filter((c) => c.representativeSize >= bodyCluster.representativeSize * HEADING_MIN_RATIO)
      .sort((a, b) => b.representativeSize - a.representativeSize);

    const largest = headingCandidates[0];
    const second = headingCandidates[1];

    if (
      largest &&
      second &&
      largest.representativeSize >= second.representativeSize * DISPLAY_JUMP_RATIO
    ) {
      tokens.push(clusterToToken(largest, 'display'));
      const restRep = pickLargestByCount(headingCandidates.slice(1)) ?? second;
      tokens.push(clusterToToken(restRep, 'heading'));
    } else if (largest) {
      const headingRep = pickLargestByCount(headingCandidates) ?? largest;
      tokens.push(clusterToToken(headingRep, 'heading'));
    }

    tokens.push(clusterToToken(bodyCluster, 'body'));
  }

  const uiRep = pickLargestByCount(uiClusters);
  if (uiRep) tokens.push(clusterToToken(uiRep, 'ui'));

  if (monoSamples.length > 0) {
    const monoRep = pickLargestByCount(buildClusters(monoSamples));
    if (monoRep) tokens.push(clusterToToken(monoRep, 'mono'));
  }

  return tokens;
}
