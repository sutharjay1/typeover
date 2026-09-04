// SPDX-License-Identifier: GPL-3.0-or-later
// Font origin classification (M2-4): given where a `@font-face` rule's bytes
// actually live, decide which of `FontOrigin`'s five buckets the font belongs
// to. capture/faces.ts finds and resolves the sources; this file makes the
// judgement call about them.
//
// Split from the CSSOM walk on purpose: everything here is a pure string/URL
// judgement with no `Document` anywhere in it, which means it can be tested —
// and, more to the point, REVISED — without a DOM. The host lists below are
// the part of M2-4 most certain to need editing as the web moves, and a change
// to them should not require reasoning about stylesheet traversal.
//
// Core-boundary rule (design doc §3): no globals. In particular the document's
// own origin is a parameter, never `location.origin`. The `URL` constructor is
// a language-level builtin (Node and browser alike, no DOM needed), not an
// ambient page global of the kind the boundary rule is about.
//
// ---------------------------------------------------------------------------
// Why the host lists are for labelling and the origin check is for correctness
// ---------------------------------------------------------------------------
//
// It is tempting to classify by matching a list of known font CDNs. That
// approach fails in exactly the case that matters: a font served from
// `assets.somestartup.io` while the page is `somestartup.com` is a
// third-party-hosted font, and no list will ever contain it. So the decision
// procedure is inverted —
//
//   1. no downloadable source at all      → 'system'
//   2. `data:` / `blob:`                   → 'self-hosted' (the bytes came with
//                                            the page's own CSS)
//   3. a Google / Adobe host               → 'google' / 'adobe'
//   4. a known third-party CDN host        → 'cdn'
//   5. ORIGIN DIFFERS from the document's  → 'cdn'
//   6. otherwise (same origin)             → 'self-hosted'
//
// — where steps 3 and 4 exist only to give a THIRD PARTY A NAME, and step 5 is
// what makes the answer correct. Deleting the whole host list would still
// classify `assets.somestartup.io` as `cdn`; it would only lose the ability to
// say "Google Fonts" instead of "some CDN". Deleting step 5 would
// misclassify most of the real web as self-hosted.
//
// Steps 3 and 4 run BEFORE step 5 rather than after so that a page which is
// itself served from a font CDN (the CDN's own docs site, a Google property)
// still labels its fonts by provider rather than collapsing them to
// 'self-hosted' on an origin match. That is the rarer case, but it is the one
// where the specific label is most obviously right.

import type { FontOrigin } from '../types/capture.js';

/**
 * The shape {@link classifyFontFace} needs from one `src` entry. Deliberately
 * a minimal structural type rather than an import of
 * `capture/faces.ts`'s `FontFaceSrcEntry`: that type satisfies this one
 * structurally, so the real caller needs no adapter, while this module stays
 * free of any dependency on the CSSOM walk (and a test can pass an object
 * literal).
 */
export type ClassifiableSource = {
  /** Absolute URL of a downloadable source, or null for a `local(...)` entry. */
  resolvedUrl: string | null;
  /** The family a `local(...)` entry names, or null for a `url(...)` entry. */
  localFamily: string | null;
};

/** The shape {@link classifyFontFace}/{@link classifyFamily} need from a face. */
export type ClassifiableFace = {
  family: string;
  sources: readonly ClassifiableSource[];
  /**
   * The source whose bytes a browser would actually fetch — capture/faces.ts's
   * `ResolvedFontFace.preferredSource`, which applies format preference before
   * declaration order. Null when the face downloads nothing.
   *
   * REQUIRED, not optional, and that is the point. Classification has to
   * follow the byte source, because `FontDescriptor.origin` and
   * `FontDescriptor.sourceUrl` are read together: a face declaring a CDN
   * `.woff` fallback ahead of a same-origin `.woff2` yields the woff2 as its
   * source, so an origin computed from declaration order would say `cdn` about
   * a URL that is plainly same-origin. M3 would then pick the wrong transfer
   * path AND show the user the wrong provenance — the exact confident-and-wrong
   * labelling P0-6 exists to prevent.
   *
   * An earlier version of this type omitted the field and the doc claimed
   * classification followed the preferred source anyway. It could not: with
   * nothing to consult, the code fell back to declaration order, and the two
   * disagreed silently. Making it optional would reintroduce that exact
   * failure for any caller that forgot it, so a caller must supply it — pass
   * `null` deliberately if the face really has no preferred source, and see
   * {@link classifyFontFace} for what happens then.
   */
  preferredSource: ClassifiableSource | null;
};

// ---------------------------------------------------------------------------
// Host lists — labelling only. See the file header.
// ---------------------------------------------------------------------------

/**
 * `fonts.googleapis.com` serves the CSS, `fonts.gstatic.com` serves the font
 * binaries — a face resolved from a Google Fonts stylesheet will point at
 * gstatic, but the googleapis host is listed too because an `@import` or a
 * self-hosted copy of the CSS can leave a googleapis URL in a `src`. The
 * `.cn` mirrors are Google's own China-accessible endpoints and are common
 * enough on real sites to be worth naming rather than filing under 'cdn'.
 */
const GOOGLE_HOSTS: ReadonlySet<string> = new Set([
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'fonts.googleapis.cn',
  'fonts.gstatic.cn',
  'themes.googleusercontent.com',
]);

/**
 * Typekit is Adobe Fonts' delivery domain (`use.` for the kit CSS, `p.` for
 * the binaries); `use.edgefonts.net` is the legacy Edge Web Fonts endpoint,
 * still live on older sites. The `.typekit.net` suffix rule catches the
 * per-kit subdomains Adobe also serves from, which cannot be enumerated.
 */
const ADOBE_HOSTS: ReadonlySet<string> = new Set([
  'use.typekit.net',
  'use.typekit.com',
  'p.typekit.net',
  'use.edgefonts.net',
]);

const ADOBE_HOST_SUFFIXES: readonly string[] = ['.typekit.net'];

/**
 * Third-party hosts worth naming as a CDN. Purely for labelling — anything
 * cross-origin lands in 'cdn' regardless (file header, step 5) — so this list
 * being incomplete degrades the label, never the classification. Ordered
 * roughly by how often they show up: the generic package CDNs, then the
 * font-specific services, then the bundled-icon-font hosts.
 */
const CDN_HOSTS: ReadonlySet<string> = new Set([
  'cdn.jsdelivr.net',
  'fastly.jsdelivr.net',
  'unpkg.com',
  'cdnjs.cloudflare.com',
  'fonts.bunny.net',
  'api.fontshare.com',
  'cdn.fontshare.com',
  'fonts.cdnfonts.com',
  'rsms.me',
  'use.fontawesome.com',
  'kit.fontawesome.com',
  'ka-f.fontawesome.com',
  'maxcdn.bootstrapcdn.com',
  'stackpath.bootstrapcdn.com',
  'netdna.bootstrapcdn.com',
  'fonts.maxcdn.com',
]);

/**
 * Schemes whose bytes travelled with the page rather than being fetched from
 * a third party. A `data:` URI is the font inlined into the page's own CSS; a
 * `blob:` URL was minted by the page's own script from bytes it already had.
 * Neither has a comparable origin (`new URL('data:...').origin` is the string
 * `"null"`), so they are settled by scheme before any origin comparison —
 * otherwise the "origin differs from the document's" rule would file every
 * inlined font as a third-party CDN font, which is exactly backwards.
 */
const SELF_CONTAINED_PROTOCOLS: ReadonlySet<string> = new Set(['data:', 'blob:']);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/**
 * Reduce whatever the caller passed as "the document's origin" to a comparable
 * origin string. Accepts a bare origin (`https://example.com`) or a full
 * document URL (`https://example.com/a/b?c`) — both are things a caller
 * plausibly has to hand, and requiring one exact shape would just move the
 * normalisation to every call site. An unparseable value falls through as-is,
 * which then matches nothing and pushes every absolute URL into 'cdn': wrong,
 * but conservatively wrong in the direction of "this font is not ours", and
 * far better than throwing from a classification function.
 */
function normalizeOrigin(documentOrigin: string): string {
  return parseUrl(documentOrigin)?.origin ?? documentOrigin.trim();
}

function hostMatches(
  hostname: string,
  hosts: ReadonlySet<string>,
  suffixes: readonly string[] = [],
): boolean {
  if (hosts.has(hostname)) return true;
  return suffixes.some((suffix) => hostname.endsWith(suffix));
}

/**
 * Normalise a font family name for comparison: unquoted, trimmed, internal
 * whitespace collapsed, lower-cased.
 *
 * The same family routinely arrives spelled three ways in one capture —
 * `"Helvetica Neue"` from a `@font-face` descriptor, `Helvetica Neue` from
 * computed style, and `'helvetica neue'` from a hand-written stack.
 *
 * `toLowerCase()` case-folds the FULL Unicode range, which is deliberately
 * more permissive than CSS's own rule (identifier matching is ASCII
 * case-insensitive, so a conformant engine would not match `SÖHNE` against
 * `Söhne`). Permissive is the right direction here: this function exists to
 * join a family name written in one place against the same family written in
 * another, and the failure that costs something is missing a real match. The
 * theoretical cost — two DIFFERENT families distinguished only by the case of
 * a non-ASCII letter being merged — is not a thing that happens in font
 * naming. Exported because M2-5/M2-6
 * need to join `@font-face` families against sampled computed families and
 * must use the same rule this file does; two independent normalisations that
 * drift apart would silently stop matching.
 *
 * NOT interchangeable with `normalizeIconFamilyStem` in
 * `capture/icon-fonts.ts` — see that function's note. It folds to a lossy
 * stem for denylist membership (`Font Awesome 6 Free` -> `font awesome`),
 * erasing distinctions this function must preserve. Use this one for
 * identity, that one for icon matching.
 */
export function normalizeFamilyName(family: string): string {
  return family
    .trim()
    .replace(/^["']|["']$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

// ---------------------------------------------------------------------------
// Classification
// ---------------------------------------------------------------------------

/**
 * Classify one already-resolved, absolute font URL.
 *
 * `url` must be absolute — capture/faces.ts resolves relative `src` values
 * against the OWNING STYLESHEET's href before they get here, which is what
 * makes `url(inter.woff2)` inside a CDN-hosted stylesheet classify as `cdn`
 * rather than `self-hosted`. Handing this function a raw relative URL would
 * quietly reintroduce that bug, so a value that does not parse as absolute is
 * treated as same-origin ('self-hosted') — see below.
 *
 * `null` means "there is no downloadable source", i.e. 'system'.
 */
export function classifyFontUrl(url: string | null, documentOrigin: string): FontOrigin {
  if (url === null || url.trim().length === 0) return 'system';

  const parsed = parseUrl(url);
  if (parsed === null) {
    // Not absolute (or not a URL at all). Reachable only when faces.ts could
    // not resolve the source — which requires the injected document base to
    // itself be unparseable — or when a caller passed a raw relative URL.
    // `FontOrigin` has no 'unknown' member, so some answer must be picked:
    // 'self-hosted' is chosen because a relative URL, by construction,
    // resolves against a base and therefore lands on that base's origin far
    // more often than not. This is a guess and is labelled as one rather than
    // hidden.
    return 'self-hosted';
  }

  if (SELF_CONTAINED_PROTOCOLS.has(parsed.protocol)) return 'self-hosted';

  const hostname = parsed.hostname.toLowerCase();
  if (hostMatches(hostname, GOOGLE_HOSTS)) return 'google';
  if (hostMatches(hostname, ADOBE_HOSTS, ADOBE_HOST_SUFFIXES)) return 'adobe';
  if (hostMatches(hostname, CDN_HOSTS)) return 'cdn';

  return parsed.origin === normalizeOrigin(documentOrigin) ? 'self-hosted' : 'cdn';
}

/**
 * True when a source names something a caller could actually go and fetch.
 *
 * Keyed on `resolvedUrl` rather than on "was a `url()` written", so that an
 * empty `url()` and a relative URL that could not be resolved both count as
 * nothing to download. capture/faces.ts's `isDownloadableSource` is written
 * identically and picks `preferredSource` with it; the two must agree, or a
 * face ends up with a preferred source AND a 'system' origin, which are
 * contradictory instructions for M3's transfer step.
 */
function isDownloadableSource(source: ClassifiableSource): boolean {
  return source.resolvedUrl !== null && source.resolvedUrl.trim().length > 0;
}

/**
 * Classify a whole `@font-face` rule.
 *
 * A face with nothing fetchable — `src: local("Helvetica")`, or sources whose
 * URLs could not be resolved — is 'system': it downloads nothing and renders
 * only if the machine already has the font installed. That is a genuinely
 * different thing from a webfont and `FontOrigin` distinguishes them. Note
 * `local()` alongside a real download does NOT make a face system
 * (`src: local("Inter"), url(...)` is classified by the URL, because that is
 * the byte source a machine without Inter installed will use).
 *
 * When several downloadable entries disagree — a same-origin woff2 beside a
 * CDN woff fallback — `preferredSource` decides, because that is the entry
 * whose bytes actually arrive. Declaration order is used ONLY as a fallback,
 * for a caller that built a face by hand and left `preferredSource` null while
 * still supplying downloadable sources; returning 'system' there would be a
 * worse answer than an imperfect one, and faces.ts never produces that shape.
 */
export function classifyFontFace(face: ClassifiableFace, documentOrigin: string): FontOrigin {
  const preferred = face.preferredSource;
  if (preferred !== null && isDownloadableSource(preferred)) {
    return classifyFontUrl(preferred.resolvedUrl, documentOrigin);
  }
  for (const source of face.sources) {
    if (isDownloadableSource(source)) return classifyFontUrl(source.resolvedUrl, documentOrigin);
  }
  return 'system';
}

/**
 * Classify a font family used by the page, given every `@font-face` rule found
 * on it.
 *
 * This is the entry point that can return the fifth bucket honestly: a family
 * that appears in computed style but has NO `@font-face` rule anywhere is a
 * system font (`font-family: Georgia, serif` on a machine that has Georgia),
 * and no amount of looking at `src` values will tell you that — you have to
 * know the family was looked for and not found.
 *
 * Important caveat for the caller: "not found" is only trustworthy when the
 * face list is complete. `resolveFontFaces` returns
 * `FontFaceCollection.complete`, and a family missing from an INCOMPLETE face
 * list may simply live in a cross-origin stylesheet the walk could not read —
 * it is not evidence of a system font. M2-6 must check `complete` before
 * presenting a 'system' verdict as fact; this function cannot check it,
 * because it is deliberately given only the faces, not the collection.
 *
 * When several faces share a family (the usual weight/style set, or a
 * woff2/woff pair split across rules) the first non-'system' classification
 * wins, so a family with both a `local()`-only face and a downloadable one is
 * reported by where its bytes come from rather than by whichever rule was
 * written first.
 */
export function classifyFamily(
  family: string,
  faces: readonly ClassifiableFace[],
  documentOrigin: string,
): FontOrigin {
  const target = normalizeFamilyName(family);
  if (target.length === 0) return 'system';

  for (const face of faces) {
    if (normalizeFamilyName(face.family) !== target) continue;
    const origin = classifyFontFace(face, documentOrigin);
    if (origin !== 'system') return origin;
  }

  // Falling through means one of two things — no rule declares this family, or
  // every rule that does is `local()`-only — and they collapse to the same
  // verdict on purpose: in both cases nothing is downloaded and the machine's
  // own installed copy renders the text, which is what 'system' means. The two
  // are distinguishable by the caller (`faces.some(f => matches)`) if a future
  // consumer ever needs to tell "declared as local-only" from "never declared".
  return 'system';
}
