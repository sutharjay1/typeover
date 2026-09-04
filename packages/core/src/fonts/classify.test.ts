// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for font origin classification (M2-4).
//
// classify.ts is a pure URL/string judgement, which is why it lives apart from
// the CSSOM walk, and most fixtures below are plain object literals in the
// shape `capture/faces.ts`'s `FontFaceSrcEntry`/`ResolvedFontFace` produce —
// those types satisfy `ClassifiableSource`/`ClassifiableFace` structurally, so
// the literals stand in for real walk output without an adapter.
//
// Hand-built literals alone were the gap that let two bugs through review,
// though: they can only assert what this file believes faces.ts produces, and
// both bugs lived exactly in that belief. The final describe block closes the
// seam by driving a real happy-dom `<style>` through `resolveFontFaces` and
// straight into these functions — no literals, no assumptions.
import { describe, expect, it } from 'vitest';
import { resolveFontFaces } from '../capture/faces.js';
import {
  type ClassifiableFace,
  type ClassifiableSource,
  classifyFamily,
  classifyFontFace,
  classifyFontUrl,
  normalizeFamilyName,
} from './classify.js';

const ORIGIN = 'https://example.com';

function urlSource(resolvedUrl: string) {
  return { resolvedUrl, localFamily: null };
}

function localSource(localFamily: string) {
  return { resolvedUrl: null, localFamily };
}

/**
 * `preferredSource` defaults to the first downloadable entry — declaration
 * order — which is what faces.ts picks when no source has a recognisable
 * format. Tests that care about format preference beating declaration order
 * pass it explicitly.
 */
function face(
  family: string,
  sources: ClassifiableFace['sources'],
  preferredSource?: ClassifiableSource,
): ClassifiableFace {
  return {
    family,
    sources,
    preferredSource: preferredSource ?? sources.find((s) => s.resolvedUrl !== null) ?? null,
  };
}

// ---------------------------------------------------------------------------
// The five buckets
// ---------------------------------------------------------------------------

describe('classifyFontUrl — the five categories', () => {
  it('classifies a same-origin URL as self-hosted', () => {
    expect(classifyFontUrl('https://example.com/fonts/inter.woff2', ORIGIN)).toBe('self-hosted');
  });

  it('classifies Google Fonts hosts as google', () => {
    expect(classifyFontUrl('https://fonts.gstatic.com/s/inter/v13/x.woff2', ORIGIN)).toBe('google');
    expect(classifyFontUrl('https://fonts.googleapis.com/css2?family=Inter', ORIGIN)).toBe(
      'google',
    );
  });

  it('classifies Adobe/Typekit hosts as adobe', () => {
    expect(classifyFontUrl('https://use.typekit.net/af/abc/l.woff2', ORIGIN)).toBe('adobe');
    expect(classifyFontUrl('https://p.typekit.net/p.css?s=1', ORIGIN)).toBe('adobe');
    expect(classifyFontUrl('https://use.edgefonts.net/source-sans-pro.js', ORIGIN)).toBe('adobe');
  });

  it('classifies a known third-party CDN as cdn', () => {
    expect(classifyFontUrl('https://cdn.jsdelivr.net/npm/x/f.woff2', ORIGIN)).toBe('cdn');
    expect(classifyFontUrl('https://fonts.bunny.net/inter/files/x.woff2', ORIGIN)).toBe('cdn');
    expect(classifyFontUrl('https://rsms.me/inter/font-files/Inter.var.woff2', ORIGIN)).toBe('cdn');
  });

  it('classifies a null source as system', () => {
    expect(classifyFontUrl(null, ORIGIN)).toBe('system');
  });
});

describe('classifyFontUrl — origin comparison, not the host list', () => {
  it('classifies an unlisted third-party host as cdn on origin difference alone', () => {
    // The point of the whole design: no denylist would ever contain this host.
    expect(classifyFontUrl('https://assets.somestartup.io/f/inter.woff2', ORIGIN)).toBe('cdn');
  });

  it('treats a different subdomain of the same site as a third party', () => {
    // Correct per the same-origin rule, and the honest answer: static.example.com
    // is a separate origin whose availability is not implied by example.com's.
    expect(classifyFontUrl('https://static.example.com/f.woff2', ORIGIN)).toBe('cdn');
  });

  it('treats a different scheme or port as a different origin', () => {
    expect(classifyFontUrl('http://example.com/f.woff2', ORIGIN)).toBe('cdn');
    expect(classifyFontUrl('https://example.com:8443/f.woff2', ORIGIN)).toBe('cdn');
  });

  it('accepts a full document URL as the origin argument, not just a bare origin', () => {
    expect(classifyFontUrl('https://example.com/f.woff2', 'https://example.com/a/b?c=1#d')).toBe(
      'self-hosted',
    );
  });

  it('labels a provider by name even when the page is served from that provider', () => {
    // A Google property loading its own fonts is same-origin, but 'google' is
    // the more useful and more specific truth.
    expect(
      classifyFontUrl('https://fonts.gstatic.com/s/x.woff2', 'https://fonts.gstatic.com'),
    ).toBe('google');
  });
});

describe('classifyFontUrl — schemes that carry their own bytes', () => {
  it('classifies a data: URI as self-hosted', () => {
    expect(classifyFontUrl('data:font/woff2;base64,d09GMg', ORIGIN)).toBe('self-hosted');
  });

  it('classifies a blob: URL as self-hosted', () => {
    expect(classifyFontUrl('blob:https://example.com/1234-5678', ORIGIN)).toBe('self-hosted');
  });
});

describe('classifyFontUrl — degenerate input', () => {
  it('falls back to self-hosted for an unresolvable (non-absolute) URL', () => {
    expect(classifyFontUrl('../fonts/inter.woff2', ORIGIN)).toBe('self-hosted');
  });

  it('treats an empty string like a missing source', () => {
    expect(classifyFontUrl('   ', ORIGIN)).toBe('system');
  });

  it('does not throw on an unparseable document origin', () => {
    expect(classifyFontUrl('https://example.com/f.woff2', 'not a url')).toBe('cdn');
  });
});

// ---------------------------------------------------------------------------
// Whole faces
// ---------------------------------------------------------------------------

describe('classifyFontFace', () => {
  it('classifies a local()-only face as system', () => {
    expect(classifyFontFace(face('Helvetica Neue', [localSource('Helvetica Neue')]), ORIGIN)).toBe(
      'system',
    );
  });

  it('classifies by the downloadable source when local() sits alongside a url()', () => {
    expect(
      classifyFontFace(
        face('Inter', [localSource('Inter'), urlSource('https://fonts.gstatic.com/x.woff2')]),
        ORIGIN,
      ),
    ).toBe('google');
  });

  it('classifies an empty source list as system', () => {
    expect(classifyFontFace(face('Nothing', []), ORIGIN)).toBe('system');
  });

  it('takes the first downloadable source when several disagree and none is preferred', () => {
    // No `preferredSource` override, so declaration order decides — which is
    // also what faces.ts does when no source has a recognisable format.
    expect(
      classifyFontFace(
        face('Mixed', [
          urlSource('https://example.com/inter.woff2'),
          urlSource('https://cdn.jsdelivr.net/inter.woff'),
        ]),
        ORIGIN,
      ),
    ).toBe('self-hosted');
  });

  // C2: the source a browser actually fetches is the one whose provenance the
  // capture must report. Declaration order and format preference disagree
  // here, and the previous fixture could not tell them apart because its
  // declaration order happened to coincide with format preference.
  it('classifies by preferredSource, not by declaration order', () => {
    const sameOriginWoff2 = urlSource('https://example.com/fonts/inter.woff2');
    expect(
      classifyFontFace(
        face(
          'Inter',
          [urlSource('https://cdn.jsdelivr.net/inter.woff'), sameOriginWoff2],
          sameOriginWoff2,
        ),
        ORIGIN,
      ),
    ).toBe('self-hosted');
  });

  it('classifies by preferredSource in the mirror-image case too', () => {
    const cdnWoff2 = urlSource('https://cdn.jsdelivr.net/inter.woff2');
    expect(
      classifyFontFace(
        face('Inter', [urlSource('https://example.com/fonts/inter.woff'), cdnWoff2], cdnWoff2),
        ORIGIN,
      ),
    ).toBe('cdn');
  });

  it('falls back to declaration order when preferredSource is null but sources are downloadable', () => {
    // Defensive: a caller that builds a face by hand and forgets
    // `preferredSource` must still get a real answer, not 'system'.
    expect(
      classifyFontFace(
        {
          family: 'Handmade',
          sources: [urlSource('https://cdn.jsdelivr.net/x.woff2')],
          preferredSource: null,
        },
        ORIGIN,
      ),
    ).toBe('cdn');
  });
});

describe('classifyFamily', () => {
  const faces: ClassifiableFace[] = [
    face('Inter', [urlSource('https://example.com/inter.woff2')]),
    face('Söhne', [urlSource('https://use.typekit.net/af/x.woff2')]),
    face('Helvetica Neue', [localSource('Helvetica Neue')]),
  ];

  it('returns system for a family with no @font-face rule anywhere', () => {
    // The fifth bucket, and the only one that cannot be decided from a `src`.
    expect(classifyFamily('Georgia', faces, ORIGIN)).toBe('system');
  });

  it('returns system for a family whose only rule is local()-only', () => {
    expect(classifyFamily('Helvetica Neue', faces, ORIGIN)).toBe('system');
  });

  it('matches case-insensitively and ignores quoting and extra whitespace', () => {
    expect(classifyFamily('  "inter"  ', faces, ORIGIN)).toBe('self-hosted');
    expect(classifyFamily('SÖHNE', faces, ORIGIN)).toBe('adobe');
  });

  it('prefers a downloadable rule over a local()-only rule for the same family', () => {
    const split: ClassifiableFace[] = [
      face('Inter', [localSource('Inter')]),
      face('Inter', [urlSource('https://cdn.jsdelivr.net/inter.woff2')]),
    ];
    expect(classifyFamily('Inter', split, ORIGIN)).toBe('cdn');
  });

  it('returns system for an empty family name', () => {
    expect(classifyFamily('   ', faces, ORIGIN)).toBe('system');
  });
});

describe('normalizeFamilyName', () => {
  it('unquotes, trims, collapses whitespace and lower-cases', () => {
    expect(normalizeFamilyName('  "Helvetica   Neue"  ')).toBe('helvetica neue');
    expect(normalizeFamilyName("'JetBrains Mono'")).toBe('jetbrains mono');
    expect(normalizeFamilyName('Inter')).toBe('inter');
  });

  it('case-folds beyond ASCII, deliberately more permissively than CSS requires', () => {
    expect(normalizeFamilyName('SÖHNE')).toBe(normalizeFamilyName('Söhne'));
  });
});

// ---------------------------------------------------------------------------
// End to end: real stylesheets → resolveFontFaces → classify
//
// Every describe above builds its faces by hand, which means it can only test
// what this file BELIEVES the walk produces. The two bugs review found (C2 and
// I3) both lived in that belief rather than in either function alone, so these
// tests take real happy-dom `<style>` output and feed it straight through.
// ---------------------------------------------------------------------------

function facesFrom(css: string, base = 'https://example.com/blog/post.html') {
  document.head.innerHTML = `<style>${css}</style>`;
  return resolveFontFaces(document, base).faces;
}

describe('faces → classify, end to end', () => {
  it('classifies the source the browser would fetch, across the real walk', () => {
    // A same-origin woff2 declared AFTER a CDN legacy fallback: faces.ts
    // prefers the woff2, so classification must say self-hosted. Declaration
    // order alone would say cdn.
    const [inter] = facesFrom(`
      @font-face {
        font-family: "Inter";
        src: url("https://cdn.jsdelivr.net/npm/inter/inter.woff") format("woff"),
             url("/fonts/inter.woff2") format("woff2");
      }
    `);
    if (!inter) throw new Error('fixture produced no face');
    expect(inter.preferredSource?.resolvedUrl).toBe('https://example.com/fonts/inter.woff2');
    expect(classifyFontFace(inter, ORIGIN)).toBe('self-hosted');
  });

  it('agrees with faces.ts about whether a face has anything to download', () => {
    // An unparseable base (an `about:blank`/srcdoc iframe, or a caller with
    // nothing better to pass) makes a relative src unresolvable. faces.ts and
    // classify.ts must reach the same verdict: a face with a preferred source
    // is never 'system', and a 'system' face never offers one. Disagreeing
    // means M3 either skips a transfer it should do or attempts one it cannot.
    const faces = facesFrom(
      `
        @font-face { font-family: Rel; src: url(rel.woff2); }
        @font-face { font-family: Abs; src: url(https://cdn.jsdelivr.net/a.woff2); }
        @font-face { font-family: Loc; src: local("Loc"); }
      `,
      '',
    );
    expect(faces).toHaveLength(3);
    for (const f of faces) {
      expect(`${f.family}: ${f.preferredSource !== null}`).toBe(
        `${f.family}: ${classifyFontFace(f, ORIGIN) !== 'system'}`,
      );
    }
  });

  it('walks a realistic mixed page into all five buckets', () => {
    const faces = facesFrom(`
      @font-face { font-family: "Inter"; src: url("/fonts/inter.woff2") format("woff2"); }
      @font-face { font-family: "Roboto"; src: url("https://fonts.gstatic.com/s/roboto/r.woff2") format("woff2"); }
      @font-face { font-family: "Söhne"; src: url("https://use.typekit.net/af/x.woff2") format("woff2"); }
      @font-face { font-family: "Fira Code"; src: url("https://cdn.jsdelivr.net/npm/fira/f.woff2") format("woff2"); }
      @font-face { font-family: "Helvetica Neue"; src: local("Helvetica Neue"); }
    `);
    expect(faces).toHaveLength(5);
    expect(faces.map((f) => classifyFontFace(f, ORIGIN))).toEqual([
      'self-hosted',
      'google',
      'adobe',
      'cdn',
      'system',
    ]);
    // And the family-level entry point, including the bucket that can only be
    // reached by NOT finding a rule.
    expect(classifyFamily('Georgia', faces, ORIGIN)).toBe('system');
    expect(classifyFamily('inter', faces, ORIGIN)).toBe('self-hosted');
    expect(classifyFamily('Söhne', faces, ORIGIN)).toBe('adobe');
  });

  it('classifies a relatively-referenced font by the stylesheet that declared it', () => {
    // The single most consequential resolution rule, proven through the real
    // walk rather than through a pre-resolved literal: a bare `url(x.woff2)`
    // inside a CDN-hosted sheet is a CDN font. happy-dom never fetches a
    // <link>, so the sheet is synthesised — but the face and its
    // classification are the genuine article.
    const rule = {
      type: 5,
      style: {
        getPropertyValue: (name: string) =>
          name === 'src' ? 'url(inter.woff2)' : name === 'font-family' ? 'Inter' : '',
      },
    };
    const sheet = {
      href: 'https://cdn.jsdelivr.net/npm/inter/dist/inter.css',
      disabled: false,
      cssRules: { length: 1, 0: rule },
    };
    const doc = {
      baseURI: 'https://example.com/',
      styleSheets: { length: 1, 0: sheet },
    } as unknown as Document;

    const [face] = resolveFontFaces(doc, 'https://example.com/').faces;
    if (!face) throw new Error('fixture produced no face');
    expect(face.preferredSource?.resolvedUrl).toBe(
      'https://cdn.jsdelivr.net/npm/inter/dist/inter.woff2',
    );
    expect(classifyFontFace(face, ORIGIN)).toBe('cdn');
  });
});
