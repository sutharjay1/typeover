// SPDX-License-Identifier: GPL-3.0-or-later
// Google Fonts delivery (M3-5) — rung 2 of SPEC §6.4's font-transfer fallback
// chain: "same family available on Google Fonts → load from there".
//
// Pure string/data judgement. No DOM, no `fetch`, no globals — the same split
// classify.ts and substitute.ts make, and for the same reason: the CATALOGUE
// below is the part of this module most certain to need editing, and editing
// it should never require reasoning about network code or apply-time
// injection. This module decides WHETHER rung 2 is available and WHAT URL it
// would use; the extension's `fonts/google.ts` is what actually loads it, and
// only ever on an explicit user action.
//
// ---------------------------------------------------------------------------
// SPEC §8.3's carve-out, and its exact boundary
// ---------------------------------------------------------------------------
//
// SPEC §8.3 forbids "any key, token, account, or login" and any
// developer-operated backend, and then names the one thing that is NOT a
// violation: "fetching a font file from Google Fonts' public CDN as a
// FALLBACK, INITIATED BY THE USER'S ACTION. It's a public CDN, no key, and
// it's the same request the source site was already making."
//
// Three constraints follow, and every decision in this file traces to one:
//
//   1. NO API KEY. Google Fonts' Developer API (`/webfonts/v1/webfonts`) is
//      the obvious way to answer "does this family exist on Google Fonts",
//      and it needs a key, so it is unavailable. See "The membership
//      problem" below for what is done instead and why.
//   2. USER-INITIATED ONLY. A request must be a consequence of an explicit
//      user action — never of a page load, a capture, or a background task.
//      This module issues no requests at all, which is the cheapest possible
//      way to honour that: the only thing that can fire one is the loader in
//      the extension, and it is reachable only from a user-driven message.
//   3. NOT DEVELOPER-CONTROLLED. P0-8's zero-egress rule is about requests to
//      infrastructure this project operates. fonts.googleapis.com is not
//      that, and §8.3 says so explicitly. There is still no telemetry here,
//      and the request carries nothing but a family name and a weight.
//
// ---------------------------------------------------------------------------
// The membership problem — why a CURATED CATALOGUE and not a live probe
// ---------------------------------------------------------------------------
//
// "The family exists on Google Fonts" has to be answered without an API key.
// The two candidate designs were a bundled list and a probe of the public
// CSS2 endpoint (`https://fonts.googleapis.com/css2?family=X`, interpreting
// its response). The probe was measured before being rejected, and it did not
// merely turn out ambiguous — it turned out WRONG, in the one direction this
// project cannot afford. Measured against the live endpoint on 2026-09-05
// (Chromium UA; every command is in docs/spikes/2026-09-google-fonts-csp.md
// so a reader can re-run them):
//
//   - A family that is not published at all answers `400 Font family not
//     found` — for example `Circular`, `Gotham`, `Graphik`, `Söhne`,
//     `GT America`, `Selawik`, `Avenir Next`. So far so good.
//   - THE 400 CARRIES NO `access-control-allow-origin` HEADER, while the 200
//     carries `access-control-allow-origin: *`. A cross-origin `fetch` — which
//     is the only kind this extension can make, since `host_permissions` is
//     empty (SPEC §6.6) — therefore CANNOT READ THE 400 AT ALL. It surfaces
//     as an opaque `TypeError`, indistinguishable from being offline, from
//     DNS failure, and from a captive portal. This is the same wall
//     `fonts/fetch.ts`'s `network-or-cors` failure documents and the same one
//     tests/e2e/font-fetch.spec.ts pins for cross-origin 404s.
//   - AND, DECISIVELY: a 200 DOES NOT MEAN "on Google Fonts" IN THE SENSE
//     SPEC §6.4 MEANS IT. The endpoint also serves families Google licenses
//     for its own products, from a different, restricted delivery path
//     (`https://fonts.gstatic.com/l/font?kit=…&skey=…` rather than the open
//     catalogue's `https://fonts.gstatic.com/s/<family>/v<n>/…`). Measured
//     200s on that restricted path include **Helvetica, Helvetica Neue,
//     Proxima Nova, Times New Roman, Georgia, Verdana, Avenir and Consolas**
//     — eight commercial families, SEVEN OF WHICH are rows in
//     `SUBSTITUTION_TABLE`, i.e. families this project has decided in
//     substitute.ts and FONT-LICENSING.md that it must NOT carry onto a
//     third-party page. (Verdana is the eighth: commonly self-hosted, so
//     worth measuring, but it has no substitution row and never had one.)
//
// So a probe-based membership test would have answered "yes, Helvetica is on
// Google Fonts", built a rung-2 URL for it, and served Monotype's Helvetica
// onto someone else's site — skipping the substitute-by-default mitigation
// FONT-LICENSING.md commits to, on the strength of an HTTP status code. That
// is not a tuning problem; it is the wrong oracle for the question.
//
// Hence {@link GOOGLE_FONTS_CATALOGUE}: a curated list of families verified
// by hand to be in the OPEN catalogue, in exactly the spirit of
// substitute.ts's `FREE_SUBSTITUTE_TARGETS.onGoogleFonts` — which is the same
// notion, recorded once, and cross-checked against this file by a test rather
// than maintained as a second parallel truth (see "One notion of 'on Google
// Fonts'" below).
//
// ---------------------------------------------------------------------------
// Which way this errs, and what it costs
// ---------------------------------------------------------------------------
//
// A curated allowlist is INCOMPLETE BY CONSTRUCTION. Google Fonts publishes
// well over a thousand families; this file names 76. So the error is
// overwhelmingly in one direction, deliberately:
//
//   - FALSE "NO" (a real Google family absent from the catalogue): rung 2 is
//     skipped and the chain drops to rung 3, then 4. The user is told,
//     honestly, that the family was not recognised — `describeTransferOutcome`
//     renders a true sentence and nothing is claimed that did not happen. The
//     cost is fidelity, and it is recoverable: adding a row is a one-line
//     diff with a verification command attached.
//   - FALSE "YES" (a family listed here that Google does not actually serve
//     under that exact spelling, or at that weight): the injected `@font-face`
//     points at a URL that answers 400 with an HTML error page. Nothing
//     renders, and — worse — `TransferOutcome` says `{ kind: 'google-fonts' }`,
//     which `describeTransferOutcome` renders as "Loaded from Google Fonts",
//     a sentence that is FALSE. That is precisely the confident-and-wrong
//     labelling P0-6 exists to prevent, and it is why the weight data below
//     exists at all.
//
// Erring toward "no" is the same choice substitute.ts makes ("Which way to
// err") and for the same reason: a missing answer is a smaller failure than a
// wrong one.
//
// ---------------------------------------------------------------------------
// What rung 2 does NOT escape — read before assuming it is a way past rung 1
// ---------------------------------------------------------------------------
//
// The M1-1 spike (docs/spikes/2026-09-font-src-csp.md) established that a
// strict `font-src` blocks an extension-injected `data:` font, killing rung 1
// on any page with a restrictive `font-src` or a bare `default-src`. It is
// tempting to read rung 2 as the escape hatch from that. It is not — and it is
// not merely a second way to lose either. The M3-5 spike
// (docs/spikes/2026-09-google-fonts-csp.md) measured every cell:
//
//   - `font-src` governs a Google Fonts URL for the identical reason it
//     governs a `data:` URI — extension-injected CSS gets no `font-src`
//     exemption. On `font-src 'self'` and on a bare `default-src 'self'`,
//     RUNGS 1 AND 2 BOTH FAIL. Confirmed on both fixtures and on github.com.
//   - But they are NOT one point of failure, and neither dominates: each is
//     allowed by source-list entries the other is not. On `font-src 'self'
//     data:` rung 1 renders and rung 2 is blocked. On `font-src 'self'
//     https://fonts.gstatic.com` — WHAT EVERY SITE THAT USES GOOGLE FONTS
//     SENDS — rung 1 is blocked and RUNG 2 RENDERS. Measured both ways round.
//     That second case is rung 2's constituency and it is not small.
//
// Nothing in this module should be read as a promise that the font loads.
// Whether it does is a property of the (capture, target-origin) pair,
// discovered at apply time and modelled by `FontApplyOutcome` — never here.
//
// One consequence worth carrying forward, because it is not this module's to
// fix: RUNG 3 IS DELIVERED BY RUNG 2'S MECHANISM. A metric substitute is a
// different family NAME, but it is fetched from Google Fonts like anything
// else, so wherever rung 2 is blocked, rung 3 announces a substitute that
// also does not arrive — rung 4's outcome under rung 3's label, which is a
// confident wrong answer under P0-6. The spike's write-up states the concrete
// ask for M4-7: the post-apply outcome check has to cover every rung's face,
// and the label shown to a user must come from what actually painted.
//
// ---------------------------------------------------------------------------
// One notion of "on Google Fonts"
// ---------------------------------------------------------------------------
//
// substitute.ts's `FreeFontTarget.onGoogleFonts` already asks this question,
// because a rung-3 substitute that cannot be delivered is rung 4 wearing rung
// 3's label. That field is NOT re-derived here and this catalogue is not a
// second opinion about it: every `FreeSubstituteFamily` is required to appear
// below, and google.test.ts fails if one does not. So the two files record one
// fact — substitute.ts as a per-target flag a reviewer reads inline, this file
// as the delivery route that flag is asserting exists — and they cannot drift
// apart silently.

import type { FontStyle, TransferOutcome } from '../types/capture.js';
import { normalizeFamilyName } from './classify.js';

// ---------------------------------------------------------------------------
// Endpoints
// ---------------------------------------------------------------------------

/**
 * Where the stylesheet comes from. `css2` is the current API (the older `css`
 * endpoint is still live but takes a different, weight-list-only syntax).
 *
 * Hard-coded `https:` with no configuration seam, on purpose: a settable
 * origin is a settable exfiltration target, and P0-8's zero-egress promise is
 * only checkable if the one host this project ever talks to is written in the
 * source as a literal.
 */
export const GOOGLE_FONTS_CSS_ORIGIN = 'https://fonts.googleapis.com';

/**
 * Where the font binaries come from — the host a target page's `font-src`
 * must allow for rung 2 to render. Not used to build any URL here (the
 * stylesheet names the exact per-subset files, and they are versioned and
 * UA-conditional, so they cannot be constructed); exported because the CSP
 * question above is asked about this host and a caller reasoning about it
 * should not have to retype it.
 */
export const GOOGLE_FONTS_ASSET_ORIGIN = 'https://fonts.gstatic.com';

/**
 * `font-display` for a rung-2 face.
 *
 * `swap` rather than the `block` the M1-1 spike's probe used: this is a
 * live user-facing preview, and `block` renders invisible text for up to
 * three seconds on a slow connection, which reads as a broken page rather
 * than as a loading font. `swap` shows the target's own fallback immediately
 * and repaints when the real face lands — the same choice
 * fonts.googleapis.com's own copy-paste snippets make.
 */
const FONT_DISPLAY = 'swap';

// ---------------------------------------------------------------------------
// The catalogue
// ---------------------------------------------------------------------------

/**
 * One family this project is willing to name as a rung-2 source.
 *
 * `weights` and `italic` are here because the CSS2 endpoint IS STRICT about
 * them and answers `400` for an axis value a family does not have. Measured:
 * `css2?family=Lato:wght@450` is a 400 (Lato ships 100/300/400/700/900),
 * while `css2?family=Lato:wght@400;700` is a 200. Without this data, a
 * captured weight of 450 would produce a URL that 400s and a
 * `TransferOutcome` claiming the font loaded from Google Fonts when nothing
 * did — the exact false-"yes" the file header calls the expensive direction.
 */
export type GoogleFontsEntry = {
  /**
   * The canonical spelling, EXACTLY as the CSS2 endpoint expects it.
   *
   * Case matters: `css2?family=inter` and `css2?family=INTER` are both 400s
   * while `css2?family=Inter` is a 200. That is why lookup goes through
   * {@link findGoogleFontsEntry} (which folds case for MATCHING) and the URL
   * is then built from this field (which preserves case for the REQUEST) —
   * a URL built from the caller's spelling would 400 about a third of the
   * time on real page CSS.
   */
  family: string;
  /** Ascending. The `wght` values the endpoint serves for this family. */
  weights: readonly number[];
  /** Whether the endpoint serves an `ital` axis for this family. */
  italic: boolean;
};

/**
 * Every family this module will ever point at Google Fonts.
 *
 * ## How this list was built, and how to re-verify it
 *
 * ```sh
 * pnpm spike:catalogue   # ~670 live requests, a few seconds, exits non-zero on any drift
 * ```
 *
 * `scripts/probe-google-fonts.mjs` checks every row of this table against the
 * live endpoint — membership, the exact spelling, the open-vs-restricted
 * delivery path, every declared weight individually, and the italic flag in
 * BOTH directions — and writes what it saw to
 * `docs/spikes/evidence/2026-09-google-fonts-catalogue.json`. Run it before
 * editing this table and again afterwards. It is deliberately not in CI: it
 * makes hundreds of requests to a third party, and a test suite that fails
 * when Google has a bad minute is a suite people learn to ignore.
 *
 * Every row was checked that way on 2026-09-05. The individual commands are
 * below, because a contributor adding one family should not have to read a
 * script to know what is being asserted about it:
 *
 * ```sh
 * # membership + canonical spelling: 200 means published under that exact spelling
 * curl -s -o /dev/null -w '%{http_code}\n' \
 *   "https://fonts.googleapis.com/css2?family=${F// /+}"
 *
 * # OPEN catalogue, not Google's restricted product-licensed set:
 * # the body must contain fonts.gstatic.com/s/ URLs and NO /l/font?kit= URLs
 * curl -s "https://fonts.googleapis.com/css2?family=${F// /+}" \
 *   | grep -c 'fonts.gstatic.com/l/font?kit='   # must print 0
 *
 * # each weight, individually: 200 means the wght value is real
 * curl -s -o /dev/null -w '%{http_code}\n' \
 *   "https://fonts.googleapis.com/css2?family=${F// /+}:wght@700"
 *
 * # italic
 * curl -s -o /dev/null -w '%{http_code}\n' \
 *   "https://fonts.googleapis.com/css2?family=${F// /+}:ital,wght@1,400"
 * ```
 *
 * THE SECOND CHECK IS THE ONE THAT MATTERS LEGALLY and is the one a
 * contributor is most likely to skip. A 200 alone is not evidence a family is
 * freely licensed — see the file header on Helvetica, Proxima Nova, Georgia
 * and friends, all of which answer 200 from Google's restricted delivery
 * path. A row added on the strength of a status code alone can put a
 * commercial font on a stranger's website.
 *
 * ## What is deliberately not here
 *
 * Most of Google Fonts. This is the head of a long tail — the nine
 * `FreeSubstituteFamily` targets substitute.ts already depends on (required,
 * and pinned by a test), plus the families that actually turn up on real
 * pages. The tail costs fidelity when it is missed and nothing else, because
 * a miss falls through to rung 3 with an honest label.
 *
 * Also deliberately not here: any family in `SUBSTITUTION_TABLE`, including
 * the eight that answer 200 from the restricted path. A test asserts that
 * intersection is empty, which is what stops rung 2 from quietly undoing the
 * substitute-by-default mitigation rung 3 exists to apply.
 */
export const GOOGLE_FONTS_CATALOGUE: readonly GoogleFontsEntry[] = [
  { family: 'Alegreya', weights: [400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Anton', weights: [400], italic: false },
  { family: 'Archivo', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Arimo', weights: [400, 500, 600, 700], italic: true },
  { family: 'Assistant', weights: [200, 300, 400, 500, 600, 700, 800], italic: false },
  { family: 'Barlow', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Bebas Neue', weights: [400], italic: false },
  { family: 'Bitter', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Cabin', weights: [400, 500, 600, 700], italic: true },
  { family: 'Cormorant Garamond', weights: [300, 400, 500, 600, 700], italic: true },
  { family: 'Cousine', weights: [400, 700], italic: true },
  { family: 'Crimson Text', weights: [400, 600, 700], italic: true },
  { family: 'DM Sans', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'DM Serif Display', weights: [400], italic: true },
  { family: 'Dosis', weights: [200, 300, 400, 500, 600, 700, 800], italic: false },
  { family: 'EB Garamond', weights: [400, 500, 600, 700, 800], italic: true },
  { family: 'Epilogue', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Exo 2', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Figtree', weights: [300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Fira Code', weights: [300, 400, 500, 600, 700], italic: false },
  { family: 'Fira Sans', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Geist', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Geist Mono', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Gelasio', weights: [400, 500, 600, 700], italic: true },
  { family: 'Heebo', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: false },
  { family: 'Hind', weights: [300, 400, 500, 600, 700], italic: false },
  { family: 'IBM Plex Mono', weights: [100, 200, 300, 400, 500, 600, 700], italic: true },
  { family: 'IBM Plex Sans', weights: [100, 200, 300, 400, 500, 600, 700], italic: true },
  { family: 'Inconsolata', weights: [200, 300, 400, 500, 600, 700, 800, 900], italic: false },
  { family: 'Instrument Sans', weights: [400, 500, 600, 700], italic: true },
  { family: 'Inter', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Inter Tight', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'JetBrains Mono', weights: [100, 200, 300, 400, 500, 600, 700, 800], italic: true },
  { family: 'Josefin Sans', weights: [100, 200, 300, 400, 500, 600, 700], italic: true },
  { family: 'Jost', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Karla', weights: [200, 300, 400, 500, 600, 700, 800], italic: true },
  // 100/300/400/700/900 — the family the file header's false-"yes" example is
  // built on. `Lato:wght@450`, `:wght@500` and `:wght@600` are all 400s.
  { family: 'Lato', weights: [100, 300, 400, 700, 900], italic: true },
  { family: 'Libre Baskerville', weights: [400, 500, 600, 700], italic: true },
  { family: 'Lora', weights: [400, 500, 600, 700], italic: true },
  { family: 'Manrope', weights: [200, 300, 400, 500, 600, 700, 800], italic: false },
  { family: 'Merriweather', weights: [300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Montserrat', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Mulish', weights: [200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Noto Sans', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  {
    family: 'Noto Sans Mono',
    weights: [100, 200, 300, 400, 500, 600, 700, 800, 900],
    italic: false,
  },
  { family: 'Noto Serif', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Nunito', weights: [200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Nunito Sans', weights: [200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Open Sans', weights: [300, 400, 500, 600, 700, 800], italic: true },
  { family: 'Oswald', weights: [200, 300, 400, 500, 600, 700], italic: false },
  { family: 'Outfit', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: false },
  { family: 'Overpass', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'PT Sans', weights: [400, 700], italic: true },
  { family: 'PT Serif', weights: [400, 700], italic: true },
  { family: 'Playfair Display', weights: [400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Plus Jakarta Sans', weights: [200, 300, 400, 500, 600, 700, 800], italic: true },
  { family: 'Poppins', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Public Sans', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Quicksand', weights: [300, 400, 500, 600, 700], italic: false },
  { family: 'Raleway', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Roboto', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Roboto Mono', weights: [100, 200, 300, 400, 500, 600, 700], italic: true },
  { family: 'Roboto Slab', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: false },
  { family: 'Rubik', weights: [300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Sora', weights: [100, 200, 300, 400, 500, 600, 700, 800], italic: false },
  { family: 'Source Code Pro', weights: [200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Source Sans 3', weights: [200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Source Serif 4', weights: [200, 300, 400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Space Grotesk', weights: [300, 400, 500, 600, 700], italic: false },
  { family: 'Space Mono', weights: [400, 700], italic: true },
  { family: 'Spectral', weights: [200, 300, 400, 500, 600, 700, 800], italic: true },
  // 500 and 800 are absent, which no naive "static families ship round
  // hundreds" rule would predict. Kept as a row a contributor can check the
  // verification procedure against.
  { family: 'Titillium Web', weights: [200, 300, 400, 600, 700, 900], italic: true },
  { family: 'Tinos', weights: [400, 700], italic: true },
  { family: 'Ubuntu', weights: [300, 400, 500, 700], italic: true },
  { family: 'Vollkorn', weights: [400, 500, 600, 700, 800, 900], italic: true },
  { family: 'Work Sans', weights: [100, 200, 300, 400, 500, 600, 700, 800, 900], italic: true },
];

/**
 * Normalised family name → entry, built once at module load.
 *
 * The same identity fold substitute.ts uses (`normalizeFamilyName` from
 * classify.ts), and deliberately not a third normaliser: case, surrounding
 * quotes and whitespace runs are absorbed, and nothing else is. Never
 * substring or stem matching — `Roboto` must not match `Roboto Condensed`,
 * which is a different family with different metrics and its own URL.
 *
 * A duplicate key would silently drop a row; google.test.ts recomputes these
 * keys and asserts uniqueness, rather than throwing at import time and taking
 * down every consumer of `packages/core` over a table typo (the same call
 * substitute.ts's `ENTRIES_BY_NAME` makes).
 */
const ENTRIES_BY_NAME: ReadonlyMap<string, GoogleFontsEntry> = new Map(
  GOOGLE_FONTS_CATALOGUE.map((entry) => [normalizeFamilyName(entry.family), entry] as const),
);

/** The catalogue row for a family, or `null` if there is none. */
export function findGoogleFontsEntry(family: string): GoogleFontsEntry | null {
  return ENTRIES_BY_NAME.get(normalizeFamilyName(family)) ?? null;
}

/**
 * Is this family one rung 2 can serve?
 *
 * Read the file header before treating a `false` as "not on Google Fonts":
 * it means "not in Typeover's verified catalogue", which is a strictly
 * smaller claim and the only one this project can make without an API key.
 */
export function isGoogleFontsFamily(family: string): boolean {
  return findGoogleFontsEntry(family) !== null;
}

// ---------------------------------------------------------------------------
// URL construction
// ---------------------------------------------------------------------------

/**
 * Percent-encode a family name for the `family=` parameter.
 *
 * `encodeURIComponent` and not a `' ' -> '+'` replacement: `+` works
 * (`family=Source+Sans+3` is a 200) but so does `%20`, and hand-rolling the
 * encoding of one character while ignoring every other one that needs it is
 * how an injection gets in. Every `family` reaching this function comes from
 * the catalogue above, so the input is already a known-good literal — the
 * encoding is defence in depth for the day someone widens the caller.
 */
function encodeFamily(family: string): string {
  return encodeURIComponent(family);
}

/**
 * Build the CSS2 stylesheet URL for one face.
 *
 * Uses the `ital,wght` two-axis form even for a normal-style face
 * (`ital,wght@0,400`) rather than the shorter `wght@400`, so that the URL
 * shape does not change with the style — one shape is one thing to check in
 * a test and one thing to read in a `TransferOutcome.reason`. Both forms are
 * 200s; measured.
 *
 * Not exported. A URL is only ever produced through
 * {@link resolveGoogleFontsFace}, which will not build one for a family or a
 * weight the catalogue has not verified — the whole point of that function is
 * that there is no path to a URL that skips the check.
 */
function googleFontsCssUrl(entry: GoogleFontsEntry, weight: number, style: FontStyle): string {
  const ital = style === 'italic' ? 1 : 0;
  return `${GOOGLE_FONTS_CSS_ORIGIN}/css2?family=${encodeFamily(entry.family)}:ital,wght@${ital},${weight}&display=${FONT_DISPLAY}`;
}

// ---------------------------------------------------------------------------
// The stylesheet gate
// ---------------------------------------------------------------------------
//
// How rung 2 is delivered, and why it is fetch-and-inline rather than
// `@import`.
//
// The obvious design is to put `@import url("<css2 url>");` at the top of the
// stylesheet the extension's `scripting.insertCSS` call injects (spelled
// without its namespace prefix throughout this file: guard:core is a
// plain-text scan and flags a real-looking extension-API accessor even inside
// a comment, deliberately), and let the browser fetch
// Google's CSS and the fonts it names. That design was WRITTEN, MEASURED AND
// DISCARDED — the M3-5 spike ran it against a fixture with NO CSP AT ALL and
// the font did not load: no `securitypolicyviolation`, no console error, no
// `FontFace` entry in `document.fonts`, and the probe element identical in
// width to its fallback. Chromium simply does not resolve an `@import` in a
// stylesheet injected through `insertCSS`. See
// docs/spikes/2026-09-google-fonts-csp.md, target `control-no-csp`, probe
// `rung2-import`. It is a silent no-op, which is the worst possible failure
// shape: shipping it would have produced a `TransferOutcome` of
// `{ kind: 'google-fonts' }` — "Loaded from Google Fonts" — for a font that
// never arrived, on every page, forever.
//
// So rung 2 fetches the CSS2 stylesheet itself and injects its TEXT. Three
// consequences, all improvements:
//
//   1. ONE CSP HURDLE, NOT TWO. The injected text names `fonts.gstatic.com`
//      files directly, so only `font-src` governs it — the same single
//      directive rung 1 answers to. The `style-src` question the `@import`
//      design raised does not arise.
//   2. THE FETCH IS OURS, so it can be made to happen only on an explicit
//      user action, which is exactly what SPEC §8.3's carve-out requires and
//      what M3-5's acceptance criteria measure. An `@import` fires whenever
//      the browser feels like it.
//   3. THE RESPONSE IS REMOTE CONTENT ABOUT TO BE INJECTED INTO SOMEONE
//      ELSE'S PAGE, so it has to be checked — which is what
//      {@link sanitizeGoogleFontsStylesheet} below is for, and is the reason
//      that function lives here rather than in the extension.

/**
 * The largest CSS2 response this module will accept.
 *
 * Real responses are small: measured, `Inter:ital,wght@0,400` is 2.6 KB
 * across seven `unicode-range` subsets and `Noto Sans` — one of the widest —
 * is 3.3 KB across eight. 64 KiB is ~20x the largest observed, so a response
 * that reaches it is not a stylesheet this project asked for.
 *
 * A cost bound, not a correctness input. The same warning validate.ts's
 * timeout carries applies: exceeding it says nothing about the FAMILY, only
 * that this response was not usable, and it must never be read as "not on
 * Google Fonts".
 */
export const MAX_GOOGLE_FONTS_STYLESHEET_LENGTH = 64 * 1024;

/** The most `@font-face` blocks one response may declare. Measured maximum is
 * eight (one per `unicode-range` subset); 64 leaves room for a family with far
 * more script coverage while still bounding what gets injected. */
export const MAX_GOOGLE_FONTS_FACES = 64;

/**
 * Why a fetched stylesheet was refused.
 *
 * Typed, exhaustively switched, and never thrown — the posture validate.ts
 * takes toward font bytes, for the same reason: this is remote content that
 * is about to be injected into a page the user does not control, so every
 * refusal has to be a value a caller must handle.
 *
 * No variant carries the response body or an attacker-chosen URL verbatim.
 * `unexpected-source` carries a parsed ORIGIN (or the fixed string for one
 * that would not parse) and nothing else — no path, no query, no fragment —
 * for the same reason `FontRejection.leadingBytesHex` is hex.
 *
 * That the origin is reported AT ALL is a deliberate trade, stated rather than
 * left implicit because it does put remote-influenced text into user-facing
 * copy. Against it: a hostname is attacker-chosen if the attacker controls the
 * response. For it: "Typeover refused a stylesheet that pointed at X" is the
 * one sentence a user or a bug report can act on, a hostname has no structure
 * to smuggle anything through, and controlling this body already requires
 * having compromised fonts.googleapis.com or the TLS connection to it — at
 * which point the attacker owns rung 2 outright and a redacted diagnostic buys
 * nothing. tests/e2e/google-fallback.spec.ts pins both halves: the origin is
 * present, the rest of the token is not.
 */
export type GoogleFontsStylesheetRejection =
  /** Nothing came back, or only whitespace. */
  | { kind: 'empty' }
  /** Over {@link MAX_GOOGLE_FONTS_STYLESHEET_LENGTH}. */
  | { kind: 'too-large'; length: number; maxLength: number }
  /**
   * Something other than a run of `@font-face` blocks. The realistic case is
   * the endpoint's own `400: Font family not found` page, which is HTML — a
   * cross-origin caller cannot read that response's STATUS (the 400 carries
   * no `access-control-allow-origin`; see the file header), so this content
   * check is the only place that failure can be caught.
   */
  | { kind: 'not-font-faces'; atOffset: number }
  /** Well-formed but declares no faces — nothing to inject. */
  | { kind: 'no-font-face' }
  /** More than {@link MAX_GOOGLE_FONTS_FACES} blocks. */
  | { kind: 'too-many-faces'; count: number; maxCount: number }
  /**
   * A `url()` pointing somewhere other than `fonts.gstatic.com`. THE
   * IMPORTANT ONE: it is what stops an intercepted or changed response from
   * making the target page fetch from an arbitrary host.
   */
  | { kind: 'unexpected-source'; origin: string }
  /**
   * A `url()` token containing a backslash — a CSS escape.
   *
   * Refused rather than interpreted, and it is the same defence
   * `unexpected-source` is, closing a hole that defeated it. `\\` means one
   * thing to the WHATWG URL parser (a path separator, for a special scheme)
   * and another to the CSS tokenizer (an escape, so `\\2e ` and `\\.` both
   * become `.`). A host check run on the first reading validates a string the
   * browser will never fetch, and the browser goes and fetches the second
   * one. There is no reading this file and the browser are guaranteed to
   * agree on, so the only safe answer is to refuse the token — which costs
   * nothing, because Google emits no backslashes (measured, ten live
   * responses).
   */
  | { kind: 'escaped-url' }
  /**
   * A `url(` that could not be read as a complete token.
   *
   * Its own variant rather than folding into `not-font-faces`, because it is
   * the tripwire for a specific failure the old implementation had: a token
   * the scanner cannot read is a token that was NOT CHECKED, and "not
   * checked" must never be reported as "fine". Anything unreadable here is by
   * definition not what Google's machine-generated output looks like.
   */
  | { kind: 'malformed-url' };

export type GoogleFontsStylesheetValidation =
  | {
      ok: true;
      /**
       * The CSS to inject — REBUILT from the blocks that were validated, not
       * the response text.
       *
       * That is the point rather than tidiness: what gets injected is exactly
       * what was checked, so no comment, whitespace oddity or trailing byte
       * the validator skipped over can ride along into a stranger's page.
       */
      css: string;
      faceCount: number;
    }
  | { ok: false; rejection: GoogleFontsStylesheetRejection };

/**
 * Replace CSS comments with a single space.
 *
 * A space, not the empty string, so that removing a comment cannot join two
 * tokens that were separate (`@font-face/*x* /{` must not become
 * `@font-face{` by accident of the comment's position — harmless here, but
 * the class of bug is not).
 *
 * An unterminated comment consumes the rest of the input, which is what CSS
 * itself does. Comments do not nest in CSS, so a single scan is correct.
 */
function stripCssComments(css: string): string {
  let out = '';
  let index = 0;
  for (;;) {
    const start = css.indexOf('/*', index);
    if (start < 0) {
      out += css.slice(index);
      return out;
    }
    out += css.slice(index, start);
    const end = css.indexOf('*/', start + 2);
    if (end < 0) return `${out} `;
    out += ' ';
    index = end + 2;
  }
}

/**
 * The opening of a `url()` function, matched case-insensitively because CSS
 * at-keywords and function names are ASCII case-insensitive (`URL(` is legal).
 *
 * Only the OPENER is matched by pattern. The token's contents are read by
 * {@link readUrlToken}, a hand-written scanner, because the thing that must be
 * true here is "every `url(` in this block was read and checked" — and a regex
 * that fails to match a token silently reports NOTHING TO CHECK, which is
 * indistinguishable from "all clear". That is not a hypothetical: the loose
 * regex this replaced could not match `url(https://…\\2e evil.com/x.woff2)`
 * at all, so a hostile token passed the origin check by never reaching it.
 */
const URL_FUNCTION_OPENER = 'url(';

const FONT_FACE_AT_RULE = '@font-face';

/**
 * Check a fetched Google Fonts stylesheet and return the CSS that may be
 * injected.
 *
 * Never throws. Pure — this is why the gate lives in `packages/core` rather
 * than beside the `fetch` that produced the text.
 *
 * ## What it enforces, and why these two rules and not more
 *
 *   1. THE TEXT IS NOTHING BUT `@font-face` BLOCKS (plus comments and
 *      whitespace). Any other rule, at-rule or stray token is a refusal. This
 *      is the rule that matters: without it, whatever this host returns
 *      becomes arbitrary CSS applied to a third-party page — a `body { … }`
 *      that restyles it, an `@import` that fetches somewhere else, a
 *      `background: url(…)` that phones home. A `@font-face` block cannot do
 *      any of those; it can only describe a font.
 *   2. EVERY `url()` RESOLVES TO `fonts.gstatic.com`. Compared by parsed
 *      ORIGIN, never by prefix, so `https://fonts.gstatic.com.example.invalid/`
 *      is refused rather than matched. A relative URL, a `data:` URI and
 *      anything unparseable all fail the same way.
 *
 * DECLARATION-LEVEL VALIDATION IS DELIBERATELY NOT DONE. Allowlisting the
 * descriptors inside a block (`font-family`, `src`, `unicode-range`, …) would
 * add nothing — the block-level rule already bounds what the CSS can affect —
 * and would make rung 2 fail wholesale the day Google adds a descriptor. That
 * failure would be silent-ish and global, which is a worse trade than the
 * risk it removes.
 *
 * This is a filter, not a proof, exactly as validate.ts's magic-number sniff
 * is: it establishes that the response is shaped like a font stylesheet and
 * points only where it should, not that Google served it.
 */
export function sanitizeGoogleFontsStylesheet(cssText: string): GoogleFontsStylesheetValidation {
  if (cssText.length > MAX_GOOGLE_FONTS_STYLESHEET_LENGTH) {
    return {
      ok: false,
      rejection: {
        kind: 'too-large',
        length: cssText.length,
        maxLength: MAX_GOOGLE_FONTS_STYLESHEET_LENGTH,
      },
    };
  }
  if (cssText.trim().length === 0) return { ok: false, rejection: { kind: 'empty' } };

  const css = stripCssComments(cssText);
  const blocks: string[] = [];
  let index = 0;

  while (index < css.length) {
    // Skip whitespace between blocks.
    while (index < css.length && /\s/.test(css.charAt(index))) index += 1;
    if (index >= css.length) break;

    const head = css.slice(index, index + FONT_FACE_AT_RULE.length).toLowerCase();
    if (head !== FONT_FACE_AT_RULE) {
      return { ok: false, rejection: { kind: 'not-font-faces', atOffset: index } };
    }
    index += FONT_FACE_AT_RULE.length;

    while (index < css.length && /\s/.test(css.charAt(index))) index += 1;
    if (css.charAt(index) !== '{') {
      return { ok: false, rejection: { kind: 'not-font-faces', atOffset: index } };
    }

    const close = css.indexOf('}', index);
    if (close < 0) return { ok: false, rejection: { kind: 'not-font-faces', atOffset: index } };
    const body = css.slice(index + 1, close);

    // A `{` or `@` inside means this is not a flat `@font-face` block — a
    // nested rule, or an at-rule smuggled inside one. Refused rather than
    // parsed: the scan above found the FIRST `}`, so a nested block would
    // leave the tail of the outer one to be misread as top level.
    if (body.includes('{') || body.includes('@')) {
      return { ok: false, rejection: { kind: 'not-font-faces', atOffset: index } };
    }

    const urlRejection = checkUrlTokens(body);
    if (urlRejection !== null) return { ok: false, rejection: urlRejection };

    blocks.push(body.trim());
    index = close + 1;
  }

  if (blocks.length === 0) return { ok: false, rejection: { kind: 'no-font-face' } };
  if (blocks.length > MAX_GOOGLE_FONTS_FACES) {
    return {
      ok: false,
      rejection: {
        kind: 'too-many-faces',
        count: blocks.length,
        maxCount: MAX_GOOGLE_FONTS_FACES,
      },
    };
  }

  const rebuilt = blocks.map((body) => `@font-face { ${body} }`).join('\n');
  return { ok: true, css: `${rebuilt}\n`, faceCount: blocks.length };
}

/**
 * Check every `url()` token in one `@font-face` body.
 *
 * Returns the rejection for the first token that fails, or `null` when every
 * one of them resolves to `fonts.gstatic.com`.
 *
 * ---------------------------------------------------------------------------
 * Why this is a scanner and not `new URL()` over a regex's captures
 * ---------------------------------------------------------------------------
 *
 * The earlier version handed the RAW token text to `new URL()` and compared
 * origins. That was bypassable, and the bypass produced real requests to an
 * attacker-chosen host from a third party's page — the exact capability this
 * function exists to deny. Two independent holes, both now closed:
 *
 *   1. TWO PARSERS, TWO ANSWERS. The WHATWG URL parser treats `\` as `/` for
 *      special schemes, so `new URL('https://fonts.gstatic.com\.evil.com/x')`
 *      reports host `fonts.gstatic.com` — it read the backslash as a path
 *      separator. The browser's CSS tokenizer does something else entirely: it
 *      UNESCAPES `\.` to `.` and `\2e ` to `.`, yielding the host
 *      `fonts.gstatic.com.evil.com`. Since the sanitiser re-emits the token
 *      verbatim, the browser's reading is the one that ships, and the check
 *      validated a string nobody would ever fetch.
 *   2. A TOKEN THE PATTERN DID NOT MATCH WAS NEVER CHECKED. The old regex
 *      required an unquoted token to be whitespace-free, so
 *      `url(https://…\2e evil.com/x.woff2)` simply did not match — and "no
 *      match" was treated as "nothing to check". Absence of evidence read as
 *      evidence of absence.
 *
 * So: every `url(` is located by substring search and MUST parse as a complete
 * token, or the stylesheet is refused; and any token carrying a backslash is
 * refused outright rather than interpreted. Refusing beats interpreting here
 * because there is no reading of a CSS escape that this file and the browser
 * are guaranteed to agree on, and because the cost of refusing is zero:
 * measured across ten live CSS2 responses (2026-09-05, `Inter`, `Roboto`,
 * `Noto Sans`, `Lato`, `Anton`, `Gelasio`, `Source Sans 3`, `EB Garamond`,
 * `Titillium Web`, `Geist Mono`), Google emits **no backslash anywhere in a
 * response, and no `url()` token containing whitespace**. The command is in
 * docs/spikes/2026-09-google-fonts-csp.md.
 */
function checkUrlTokens(body: string): GoogleFontsStylesheetRejection | null {
  const lower = body.toLowerCase();
  let from = 0;
  for (;;) {
    const at = lower.indexOf(URL_FUNCTION_OPENER, from);
    if (at < 0) return null;

    const token = readUrlToken(body, at + URL_FUNCTION_OPENER.length);
    // Unreadable means unchecked, and unchecked must never be silent — this
    // is hole 2 above, turned from a silent pass into a loud refusal.
    if (token === null) return { kind: 'malformed-url' };

    // Hole 1. Checked BEFORE parsing, because parsing is the step that
    // disagrees with the browser.
    if (token.value.includes('\\')) return { kind: 'escaped-url' };

    // An unquoted `url()` token cannot contain unescaped whitespace in CSS, so
    // one that does is either malformed or an escape this file refused to
    // interpret. Belt and braces alongside the backslash rule.
    if (!token.quoted && /\s/.test(token.value)) return { kind: 'malformed-url' };

    let origin: string;
    try {
      origin = new URL(token.value).origin;
    } catch {
      // Relative, `data:`, or not a URL at all. Reported as an inert
      // placeholder rather than echoing remote text — see the rejection type.
      return { kind: 'unexpected-source', origin: '(unparseable)' };
    }
    // Origin equality, never a prefix test: `https://fonts.gstatic.com.evil`
    // starts with the right characters and is a different host.
    if (origin !== GOOGLE_FONTS_ASSET_ORIGIN) return { kind: 'unexpected-source', origin };

    from = token.end;
  }
}

/**
 * Read one `url()` token whose contents begin at `start`, or `null` if what is
 * there is not a complete, well-formed token.
 *
 * `quoted` is returned rather than discarded because the whitespace rule
 * differs between the two forms: a quoted token may legitimately contain a
 * space, an unquoted one may not.
 *
 * Deliberately strict. Every `null` from here becomes a refusal of the whole
 * stylesheet, which is the safe direction: Google's own output is machine
 * generated and uniform, so anything this scanner cannot read is by
 * definition not the thing we asked for.
 */
function readUrlToken(
  body: string,
  start: number,
): { value: string; quoted: boolean; end: number } | null {
  let index = start;
  while (index < body.length && /\s/.test(body.charAt(index))) index += 1;

  const quote = body.charAt(index);
  let value: string;
  const quoted = quote === '"' || quote === "'";
  if (quoted) {
    const close = body.indexOf(quote, index + 1);
    if (close < 0) return null;
    value = body.slice(index + 1, close);
    index = close + 1;
  } else {
    const close = body.indexOf(')', index);
    if (close < 0) return null;
    value = body.slice(index, close).trim();
    index = close;
  }

  while (index < body.length && /\s/.test(body.charAt(index))) index += 1;
  // The closing paren must actually be here. For a quoted token this catches
  // trailing junk between the quote and the paren; for an unquoted one the
  // slice above already stopped at the paren.
  if (body.charAt(index) !== ')') return null;
  return { value, quoted, end: index + 1 };
}

/**
 * Exhaustive-switch consumer over {@link GoogleFontsStylesheetRejection}.
 *
 * Phrased as facts about the RESPONSE, never about the family: none of these
 * is evidence the family is unavailable, and a user told "your font is not on
 * Google Fonts" because a stylesheet arrived truncated would have been told
 * something false.
 */
export function describeGoogleFontsStylesheetRejection(
  rejection: GoogleFontsStylesheetRejection,
): string {
  switch (rejection.kind) {
    case 'empty':
      return 'Google Fonts returned an empty stylesheet';
    case 'too-large':
      return `Google Fonts returned ${rejection.length} characters, over the ${rejection.maxLength} limit`;
    case 'not-font-faces':
      return 'the Google Fonts response was not a font stylesheet';
    case 'no-font-face':
      return 'the Google Fonts stylesheet declared no fonts';
    case 'too-many-faces':
      return `the Google Fonts stylesheet declared ${rejection.count} faces, over the ${rejection.maxCount} limit`;
    case 'unexpected-source':
      return `the Google Fonts stylesheet pointed at an unexpected host (${rejection.origin})`;
    case 'escaped-url':
      // Deliberately does not name the host the escape was hiding: this file
      // declines to decode the escape at all, so it does not KNOW the host,
      // and printing the one `new URL()` reported would be printing the wrong
      // answer with a straight face.
      return 'the Google Fonts stylesheet used an escaped font address, which Typeover will not interpret';
    case 'malformed-url':
      return 'the Google Fonts stylesheet contained a font address Typeover could not read';
    default:
      return assertNeverRefusal(rejection);
  }
}

// ---------------------------------------------------------------------------
// Rung 2
// ---------------------------------------------------------------------------

/** What rung 2 can produce. Written as an `Extract` over `TransferOutcome` for the
 * reason substitute.ts's `SubstitutionOutcome` is: a change to the persisted
 * union lands here automatically, and the value drops into
 * `FontDescriptor.transfer` with no adapter. */
export type GoogleFontsOutcome = Extract<TransferOutcome, { kind: 'google-fonts' }>;

/**
 * Why rung 2 declined a face.
 *
 * A discriminated union rather than a boolean, for the same reason
 * `FontRejection` and `FontFetchFailure` are ones: the cases mean different
 * things to a user (P0-6), and "we do not know this family" is a very
 * different sentence from "we know it but not in that weight".
 *
 * NONE OF THESE IS A RUNG-4 VERDICT. Rung 2 declining leaves rung 3 (a metric
 * substitute) untried, and this module cannot evaluate it. `resolve.ts` is
 * the only thing that decides the chain is exhausted.
 */
export type GoogleFontsRefusal =
  /** No catalogue row for this family. The common case, and see the file header. */
  | { kind: 'not-in-catalogue' }
  /** In the catalogue, but the endpoint does not serve this `wght` value. */
  | { kind: 'weight-unavailable'; weight: number; available: readonly number[] }
  /** In the catalogue, but the family has no italic cut. */
  | { kind: 'italic-unavailable' };

export type GoogleFontsResolution =
  | {
      ok: true;
      entry: GoogleFontsEntry;
      /** The CSS2 stylesheet URL, also carried on `outcome.url`. */
      url: string;
      /** Ready for `FontDescriptor.transfer`. */
      outcome: GoogleFontsOutcome;
    }
  | { ok: false; refusal: GoogleFontsRefusal };

/** The shape {@link resolveGoogleFontsFace} needs. `FontDescriptor` satisfies it
 * structurally, so the real caller needs no adapter and a test can pass an
 * object literal — the idiom `ClassifiableFace` and `SubstitutionCandidate`
 * both use. */
export type GoogleFontsFaceRequest = {
  family: string;
  /** `FontDescriptor.weight`. Matched EXACTLY against the catalogue — see below. */
  weight: number;
  style: FontStyle;
};

/**
 * Rung 2 of SPEC §6.4: can this exact face be loaded from Google Fonts, and
 * at what URL?
 *
 * Never throws, never fetches, and never returns a URL it has not checked
 * both halves of. A caller reaches this having failed rung 1 (or, for a
 * commercial family, having deliberately skipped both — see
 * `shouldSubstituteByDefault`).
 *
 * ## The weight is matched exactly, and is NOT snapped to the nearest
 *
 * Snapping 450 to Lato's 400 was considered and rejected. It would render
 * something, and `describeTransferOutcome` would call it "Loaded from Google
 * Fonts" — true about the family, false about the face, and the user has no
 * way to see the difference because `TransferOutcome`'s `google-fonts`
 * variant carries only a URL. Widening that variant to record the snap is a
 * change to the persisted capture document, which is types/capture.ts's to
 * make and not this task's (encode.ts declined to widen `FontFormat` on the
 * same grounds). Until it can be recorded, it is not done: an exact miss
 * falls to rung 3 with a reason that names the weights that DO exist, which
 * is a smaller, honest failure.
 *
 * In practice the miss is rare. A face reaching rung 2 with an odd weight got
 * that weight off a self-hosted `@font-face` descriptor, not off Google — a
 * page that loads a family FROM Google necessarily asked for a weight Google
 * has.
 */
export function resolveGoogleFontsFace(request: GoogleFontsFaceRequest): GoogleFontsResolution {
  const entry = findGoogleFontsEntry(request.family);
  if (entry === null) return { ok: false, refusal: { kind: 'not-in-catalogue' } };

  if (request.style === 'italic' && !entry.italic) {
    return { ok: false, refusal: { kind: 'italic-unavailable' } };
  }

  if (!entry.weights.includes(request.weight)) {
    return {
      ok: false,
      refusal: {
        kind: 'weight-unavailable',
        weight: request.weight,
        available: entry.weights,
      },
    };
  }

  const url = googleFontsCssUrl(entry, request.weight, request.style);
  return { ok: true, entry, url, outcome: { kind: 'google-fonts', url } };
}

/**
 * Exhaustive-switch consumer over {@link GoogleFontsRefusal} — same shape and
 * purpose as `describeFontRejection` and `describeFontFetchFailure`: add a
 * variant without a `case` here and `pnpm typecheck` fails.
 *
 * The strings are user-facing (P0-6) and are phrased as facts about THIS
 * PROJECT'S catalogue rather than as verdicts about Google's. "Not on Google
 * Fonts" would be a claim this module cannot support without the API key SPEC
 * §8.3 forbids; "not in Typeover's verified list" is what is actually known,
 * and it tells a user something they can act on (file an issue naming the
 * family) instead of something they cannot.
 *
 * `family` is passed in rather than carried on the refusal so the union stays
 * a fact about the lookup, and because the caller already has the name.
 */
export function describeGoogleFontsRefusal(refusal: GoogleFontsRefusal, family: string): string {
  const quoted = `"${family.trim()}"`;
  switch (refusal.kind) {
    case 'not-in-catalogue':
      return `${quoted} is not in Typeover's verified Google Fonts list`;
    case 'weight-unavailable':
      return `Google Fonts serves ${quoted} at ${refusal.available.join(', ')} but not at ${refusal.weight}`;
    case 'italic-unavailable':
      return `Google Fonts has no italic cut of ${quoted}`;
    default:
      return assertNeverRefusal(refusal);
  }
}

/**
 * Local exhaustiveness guard.
 *
 * types/capture.ts's `assertNever` is the project-wide one and would do the
 * same job, but importing it here would make fonts/google.ts depend on
 * types/capture.ts for a runtime value rather than only for types, and this
 * module is otherwise type-only against that file. Ten lines of duplication
 * against a dependency edge is the right trade in a package with zero runtime
 * dependencies; if a third copy ever appears, promote it.
 */
function assertNeverRefusal(x: never): never {
  throw new Error(`Unhandled GoogleFontsRefusal: ${JSON.stringify(x)}`);
}

// ---------------------------------------------------------------------------
// Known limitations
// ---------------------------------------------------------------------------
//
//   - THE CATALOGUE GOES STALE IN BOTH DIRECTIONS. Google adds families
//     (a miss → rung 3, harmless) and, more rarely, re-cuts one so a weight
//     it used to serve 400s (a false "yes" → a rung-2 URL that fails). The
//     second is the one that costs. Two things address it, neither automatic:
//     `pnpm spike:catalogue` re-verifies every row against the live endpoint
//     in a few seconds and exits non-zero on any drift — so detecting
//     staleness is one command, though running that command is still a human
//     decision — and at apply time M4-7's outcome-based detector observes
//     that the face never loaded and degrades to family-name-only, exactly as
//     it does for a CSP-blocked rung 1, so a stale row is a fidelity loss
//     with a correct label rather than a permanently wrong one. The second is
//     a claim about M4-7's behaviour, not about anything in this file.
//   - Weight- and style-suffixed family names (`Roboto-Bold`,
//     `OpenSans-Regular`) do not match, the same gap substitute.ts records
//     for the same reason: the fix is a lossy stem fold that would merge
//     families with different URLs. Paid as rung 3, the safe direction.
//   - Variable-font axes beyond `wght`/`ital` (`opsz`, `slnt`, `GRAD`, and
//     the per-family axes several of these families expose) are not
//     requested, so a source page using them gets the default axis position.
//     Recording them would need per-family axis data an order of magnitude
//     larger than the weight lists above, for a fidelity gain that only shows
//     up on the handful of sites that set them.
//   - No `text=` subsetting parameter. It would cut bytes substantially for a
//     preview, and it also changes what the endpoint returns per request in a
//     way that makes the response uncacheable across pages. Not attempted
//     here; worth revisiting once M4 knows what text is actually on screen.
