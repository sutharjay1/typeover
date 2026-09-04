// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for `@font-face` resolution (M2-4).
//
// Two fixture styles, for two different jobs — the same split sample.test.ts
// makes, and for the same reason:
//
//   - REAL happy-dom `<style>` elements drive the parsing tests. happy-dom
//     implements CSSOM parsing properly (verified against this task's
//     fixtures: `CSSFontFaceRule` with a working `style.getPropertyValue`,
//     `@media`/`@supports` nesting with populated `cssRules`), so these tests
//     exercise the real path a browser takes rather than a mock of it.
//   - SYNTHETIC stylesheet objects drive everything happy-dom cannot produce:
//     a cross-origin sheet whose `cssRules` getter throws, a sheet with an
//     `href` (happy-dom never fetches a `<link>`, so its sheets are always
//     inline and href-less), `@import` chains, and the walk's bounds. These
//     are cast to `CSSStyleSheet`/`Document`, which is honest — the module
//     only ever touches `document.styleSheets` and `document.baseURI`, so a
//     fixture that provides exactly those is a faithful stand-in.
//
// happy-dom does not implement `document.fonts` at all, which is precisely why
// `resolveFontFaces` takes an injected checker; the corroboration tests supply
// their own.
import { beforeEach, describe, expect, it } from 'vitest';
import {
  corroborateFontFace,
  type FontAvailabilityChecker,
  parseFontFaceSrc,
  resolveFontFaces,
} from './faces.js';

const DOC_BASE = 'https://example.com/blog/post.html';

/** Install `css` as the document's only stylesheet and walk it. */
function walkInlineCss(css: string, check?: FontAvailabilityChecker) {
  document.head.innerHTML = `<style>${css}</style>`;
  return resolveFontFaces(document, DOC_BASE, check);
}

// ---------------------------------------------------------------------------
// Synthetic-sheet fixtures
// ---------------------------------------------------------------------------

type FakeRule = Record<string, unknown>;

/** A `CSSRuleList` stand-in. Indexed access only — see faces.ts's note on `.item()`. */
function ruleList(rules: readonly FakeRule[]): CSSRuleList {
  const list: Record<number, FakeRule> & { length: number } = { length: rules.length };
  rules.forEach((rule, index) => {
    list[index] = rule;
  });
  return list as unknown as CSSRuleList;
}

function fontFaceRule(descriptors: Record<string, string>): FakeRule {
  return {
    type: 5,
    style: { getPropertyValue: (name: string) => descriptors[name] ?? '' },
  };
}

function mediaRule(rules: readonly FakeRule[]): FakeRule {
  return { type: 4, cssRules: ruleList(rules) };
}

function importRule(href: string, styleSheet: CSSStyleSheet | null): FakeRule {
  return { type: 3, href, styleSheet };
}

function sheet(options: { href?: string | null; rules?: readonly FakeRule[] }): CSSStyleSheet {
  return {
    href: options.href ?? null,
    disabled: false,
    cssRules: ruleList(options.rules ?? []),
  } as unknown as CSSStyleSheet;
}

/**
 * A sheet that behaves exactly like a real cross-origin one: reading
 * `cssRules` throws a `SecurityError` `DOMException`. Defined as a getter so
 * the throw happens on access, not on construction — the whole point is that
 * the walk cannot know in advance which sheets are readable.
 */
function crossOriginSheet(href: string): CSSStyleSheet {
  const fake = { href, disabled: false };
  Object.defineProperty(fake, 'cssRules', {
    get() {
      throw new DOMException('Cannot access rules', 'SecurityError');
    },
  });
  return fake as unknown as CSSStyleSheet;
}

function disabledSheet(rules: readonly FakeRule[]): CSSStyleSheet {
  return { href: null, disabled: true, cssRules: ruleList(rules) } as unknown as CSSStyleSheet;
}

/** A `Document` stand-in exposing only what `resolveFontFaces` reads. */
function docWith(sheets: readonly CSSStyleSheet[]): Document {
  const list: Record<number, CSSStyleSheet> & { length: number } = { length: sheets.length };
  sheets.forEach((value, index) => {
    list[index] = value;
  });
  return { baseURI: DOC_BASE, styleSheets: list } as unknown as Document;
}

beforeEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

// ---------------------------------------------------------------------------
// src parsing
// ---------------------------------------------------------------------------

describe('parseFontFaceSrc — quoting variants', () => {
  it('accepts double-quoted, single-quoted, and bare url() targets alike', () => {
    const entries = parseFontFaceSrc(
      `url("a.woff2") format("woff2"), url('b.woff') format('woff'), url(c.ttf)`,
      DOC_BASE,
    );
    expect(entries.map((e) => e.url)).toEqual(['a.woff2', 'b.woff', 'c.ttf']);
    expect(entries.map((e) => e.format)).toEqual(['woff2', 'woff', 'ttf']);
  });

  it('does not split a quoted URL that contains a comma', () => {
    const entries = parseFontFaceSrc(
      `url("https://cdn.example.net/f.woff2?sig=a,b,c") format("woff2"), local("Fallback")`,
      DOC_BASE,
    );
    expect(entries).toHaveLength(2);
    expect(entries[0]?.url).toBe('https://cdn.example.net/f.woff2?sig=a,b,c');
    expect(entries[1]?.localFamily).toBe('Fallback');
  });

  it('does not split a quoted URL that contains parentheses', () => {
    const entries = parseFontFaceSrc(
      `url("/fonts/Inter (Regular).woff2") format("woff2")`,
      DOC_BASE,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.url).toBe('/fonts/Inter (Regular).woff2');
  });
});

describe('parseFontFaceSrc — format resolution', () => {
  it('falls back to the file extension when format() is absent', () => {
    const entries = parseFontFaceSrc('url(/fonts/inter.woff2)', DOC_BASE);
    expect(entries[0]?.declaredFormat).toBeNull();
    expect(entries[0]?.format).toBe('woff2');
  });

  it('ignores a query string when reading the extension', () => {
    const entries = parseFontFaceSrc('url(/fonts/inter.woff?v=3#hash)', DOC_BASE);
    expect(entries[0]?.format).toBe('woff');
  });

  it('reports null rather than guessing when neither format() nor an extension exists', () => {
    const entries = parseFontFaceSrc('url(/fonts/generated-blob)', DOC_BASE);
    expect(entries[0]?.format).toBeNull();
  });

  it('trusts format() over a disagreeing extension', () => {
    const entries = parseFontFaceSrc(`url(/fonts/inter.woff) format("woff2")`, DOC_BASE);
    expect(entries[0]?.format).toBe('woff2');
  });

  it('maps the legacy keyword spellings onto FontFormat', () => {
    const entries = parseFontFaceSrc(
      `url(a) format("truetype"), url(b) format("opentype"), url(c) format("woff2-variations")`,
      DOC_BASE,
    );
    expect(entries.map((e) => e.format)).toEqual(['ttf', 'otf', 'woff2']);
  });

  it('keeps a real-but-unrepresentable format as declaredFormat with format null', () => {
    const entries = parseFontFaceSrc(`url(a.eot) format("embedded-opentype")`, DOC_BASE);
    expect(entries[0]?.declaredFormat).toBe('embedded-opentype');
    expect(entries[0]?.format).toBeNull();
  });

  // I2: an unrecognised `format()` must not suppress the extension fallback.
  // A recognised-but-unrepresentable keyword (embedded-opentype, above) still
  // yields null because its extension is unrepresentable too; these two cases
  // are different and only the second should stay null.
  it('falls back to the extension for the legacy CSS Fonts 3 multi-value format()', () => {
    const entries = parseFontFaceSrc(`url(/f.woff) format("woff", "truetype")`, DOC_BASE);
    expect(entries[0]?.declaredFormat).toBe('woff", "truetype');
    expect(entries[0]?.format).toBe('woff');
  });

  it('falls back to the extension for a MIME-type-shaped format()', () => {
    const entries = parseFontFaceSrc(`url(/f.woff2) format("font/woff2")`, DOC_BASE);
    expect(entries[0]?.format).toBe('woff2');
  });

  it('still reports null when neither an unrecognised format() nor the URL knows', () => {
    const entries = parseFontFaceSrc(`url(/f.eot) format("embedded-opentype")`, DOC_BASE);
    expect(entries[0]?.format).toBeNull();
  });

  it('reads a data: URI format from its MIME type, never its "extension"', () => {
    const entries = parseFontFaceSrc('url(data:font/woff2;base64,d09GMgAB.AAA)', DOC_BASE);
    expect(entries[0]?.format).toBe('woff2');
  });
});

describe('parseFontFaceSrc — local() and degenerate entries', () => {
  it('records a local() entry with no url', () => {
    const entries = parseFontFaceSrc(`local("Helvetica Neue")`, DOC_BASE);
    expect(entries).toEqual([
      {
        url: null,
        resolvedUrl: null,
        localFamily: 'Helvetica Neue',
        format: null,
        declaredFormat: null,
      },
    ]);
  });

  it('drops an entry that carries neither url() nor local()', () => {
    const entries = parseFontFaceSrc('url(a.woff2), var(--font-src), local(X)', DOC_BASE);
    expect(entries).toHaveLength(2);
    expect(entries[1]?.localFamily).toBe('X');
  });

  it('ignores tech() without letting it derail the entry', () => {
    const entries = parseFontFaceSrc(
      `url(a.woff2) format("woff2") tech(color-COLRv1, variations)`,
      DOC_BASE,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.format).toBe('woff2');
  });

  it('handles a nested parenthesis inside an ignored function', () => {
    const entries = parseFontFaceSrc(`url(a.woff2) tech(features(aalt))`, DOC_BASE);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.url).toBe('a.woff2');
  });

  it('honours a backslash-escaped comma inside an unquoted url()', () => {
    const entries = parseFontFaceSrc(String.raw`url(a\,b.woff2)`, DOC_BASE);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.url).toBe('a,b.woff2');
  });

  it('yields nothing for an unterminated url() rather than inventing a source', () => {
    expect(parseFontFaceSrc('url(/a.woff2', DOC_BASE)).toEqual([]);
  });

  it('keeps the complete tokens that precede an unbalanced one', () => {
    const entries = parseFontFaceSrc(`url(/a.woff2) format("woff2"`, DOC_BASE);
    expect(entries).toHaveLength(1);
    // `format()` never closed, so it is not read — the extension fallback
    // supplies the format instead.
    expect(entries[0]?.declaredFormat).toBeNull();
    expect(entries[0]?.format).toBe('woff2');
  });

  it('reports no format for a blob: URL, which carries no type information', () => {
    const entries = parseFontFaceSrc('url(blob:https://example.com/8b1c-4d)', DOC_BASE);
    expect(entries[0]?.format).toBeNull();
  });
});

// I1: a scanner that fails open swallows every entry after the damage. The
// failure mode this guards against is not "the broken entry is lost" — that is
// correct and unavoidable — but "the VALID entry after it is lost too", which
// silently drops a real, fetchable font.
describe('parseFontFaceSrc — damage is isolated to the entry that carries it', () => {
  it('recovers the valid entry after an unterminated quote', () => {
    const entries = parseFontFaceSrc(
      `url("broken.woff2), url(/fonts/good.woff2) format("woff2")`,
      DOC_BASE,
    );
    expect(entries.map((e) => e.url)).toEqual(['/fonts/good.woff2']);
    expect(entries[0]?.format).toBe('woff2');
  });

  it('recovers the valid entry after an unclosed url(', () => {
    const entries = parseFontFaceSrc(
      `url(/fonts/a.woff2, url(/fonts/good.woff2) format("woff2")`,
      DOC_BASE,
    );
    expect(entries.map((e) => e.url)).toEqual(['/fonts/good.woff2']);
  });

  it('recovers a valid entry that precedes the damage as well as one that follows it', () => {
    const entries = parseFontFaceSrc(
      `url(/first.woff2) format("woff2"), url("mid.woff2), url(/last.otf)`,
      DOC_BASE,
    );
    expect(entries.map((e) => e.url)).toEqual(['/first.woff2', '/last.otf']);
  });

  it('still yields nothing when every entry is damaged', () => {
    expect(parseFontFaceSrc(`url("a, url("b`, DOC_BASE)).toEqual([]);
  });
});

describe('parseFontFaceSrc — URL resolution base', () => {
  it('resolves a relative url against the base it is given', () => {
    const entries = parseFontFaceSrc('url(../fonts/inter.woff2)', DOC_BASE);
    expect(entries[0]?.resolvedUrl).toBe('https://example.com/fonts/inter.woff2');
  });

  it('leaves an absolute url alone', () => {
    const entries = parseFontFaceSrc('url(https://cdn.jsdelivr.net/f.woff2)', DOC_BASE);
    expect(entries[0]?.resolvedUrl).toBe('https://cdn.jsdelivr.net/f.woff2');
  });

  it('still resolves an absolute url when the base itself is unusable', () => {
    const entries = parseFontFaceSrc('url(https://cdn.jsdelivr.net/f.woff2), url(rel.woff2)', '');
    expect(entries[0]?.resolvedUrl).toBe('https://cdn.jsdelivr.net/f.woff2');
    expect(entries[1]?.resolvedUrl).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// The CSSOM walk, against real happy-dom stylesheets
// ---------------------------------------------------------------------------

describe('resolveFontFaces — descriptor extraction', () => {
  it('reads family, weight, style and src from a plain @font-face rule', () => {
    const result = walkInlineCss(`
      @font-face {
        font-family: "Inter";
        src: url("/fonts/inter-700.woff2") format("woff2");
        font-weight: 700;
        font-style: italic;
      }
    `);
    expect(result.faces).toHaveLength(1);
    const face = result.faces[0];
    expect(face?.family).toBe('Inter');
    expect(face?.weight).toBe(700);
    expect(face?.weightRange).toBeNull();
    expect(face?.style).toBe('italic');
    expect(face?.preferredSource?.resolvedUrl).toBe('https://example.com/fonts/inter-700.woff2');
    expect(face?.sheetHref).toBeNull();
    expect(result.complete).toBe(true);
  });

  it('defaults an omitted font-weight/font-style to 400 normal', () => {
    const result = walkInlineCss(`@font-face { font-family: Inter; src: url(/a.woff2); }`);
    expect(result.faces[0]?.weight).toBe(400);
    expect(result.faces[0]?.style).toBe('normal');
  });

  // Synthetic rather than happy-dom-parsed on purpose: happy-dom validates
  // `font-weight` against the PROPERTY grammar (a single value) even inside an
  // `@font-face` block, where the DESCRIPTOR grammar allows a two-value range,
  // and silently drops the declaration — `getPropertyValue('font-weight')`
  // comes back empty. Real engines keep `100 900`, so testing this through
  // happy-dom would be testing happy-dom's gap rather than this module's
  // parser (the same reasoning sample.test.ts gives for stubbing computed
  // style).
  it('records a variable-font weight range and keeps its lower bound as `weight`', () => {
    const result = resolveFontFaces(
      docWith([
        sheet({
          rules: [
            fontFaceRule({
              'font-family': 'Inter',
              src: 'url(/v.woff2)',
              'font-weight': '100 900',
            }),
          ],
        }),
      ]),
      DOC_BASE,
    );
    expect(result.faces[0]?.weight).toBe(100);
    expect(result.faces[0]?.weightRange).toEqual({ min: 100, max: 900 });
  });

  it('orders a reversed weight range rather than trusting declaration order', () => {
    const result = resolveFontFaces(
      docWith([
        sheet({
          rules: [
            fontFaceRule({ 'font-family': 'X', src: 'url(/x.woff2)', 'font-weight': '900 100' }),
          ],
        }),
      ]),
      DOC_BASE,
    );
    expect(result.faces[0]?.weightRange).toEqual({ min: 100, max: 900 });
  });

  it('folds oblique into italic — FontStyle has no oblique member', () => {
    const result = walkInlineCss(`
      @font-face { font-family: Inter; src: url(/o.woff2); font-style: oblique 14deg; }
    `);
    expect(result.faces[0]?.style).toBe('italic');
  });

  it('normalises the keyword weights', () => {
    const result = walkInlineCss(`
      @font-face { font-family: A; src: url(/a.woff2); font-weight: bold; }
      @font-face { font-family: B; src: url(/b.woff2); font-weight: normal; }
    `);
    expect(result.faces.map((f) => f.weight)).toEqual([700, 400]);
  });

  it('counts an @font-face with no src as malformed instead of dropping it silently', () => {
    const result = walkInlineCss(`@font-face { font-family: "Ghost"; font-weight: 400; }`);
    expect(result.faces).toHaveLength(0);
    expect(result.malformedRules).toBe(1);
    // A malformed rule is a rule-validity fact, not a coverage gap.
    expect(result.complete).toBe(true);
  });

  it('counts a non-empty src that yields no usable entry as malformed', () => {
    const result = resolveFontFaces(
      docWith([
        sheet({ rules: [fontFaceRule({ 'font-family': 'Ghost', src: 'var(--font-src)' })] }),
      ]),
      DOC_BASE,
    );
    expect(result.faces).toEqual([]);
    expect(result.malformedRules).toBe(1);
  });

  it('falls back to 400 for an unparseable font-weight', () => {
    const result = resolveFontFaces(
      docWith([
        sheet({
          rules: [
            fontFaceRule({ 'font-family': 'X', src: 'url(/x.woff2)', 'font-weight': 'heavyish' }),
          ],
        }),
      ]),
      DOC_BASE,
    );
    expect(result.faces[0]?.weight).toBe(400);
    expect(result.faces[0]?.weightRange).toBeNull();
  });

  it('recognises a @font-face rule structurally on an engine with no CSSRule.type', () => {
    // The forward-compatibility path: `CSSRule.type` is deprecated, so the
    // detector must not depend on it alone.
    const typeless = {
      style: {
        getPropertyValue: (name: string) => (name === 'src' ? 'url(/t.woff2)' : 'Typeless'),
      },
    };
    const result = resolveFontFaces(docWith([sheet({ rules: [typeless] })]), DOC_BASE);
    expect(result.faces.map((f) => f.family)).toEqual(['Typeless']);
  });

  it('ignores a style rule, which carries a selector and no src', () => {
    const styleRule = {
      type: 1,
      selectorText: '.body',
      style: { getPropertyValue: () => '' },
    };
    const result = resolveFontFaces(docWith([sheet({ rules: [styleRule] })]), DOC_BASE);
    expect(result.faces).toEqual([]);
    expect(result.malformedRules).toBe(0);
  });
});

describe('resolveFontFaces — preferred source selection', () => {
  it('prefers woff2 over a legacy fallback declared before it', () => {
    const result = walkInlineCss(`
      @font-face {
        font-family: Inter;
        src: local("Inter"),
             url("/fonts/inter.ttf") format("truetype"),
             url("/fonts/inter.woff2") format("woff2");
      }
    `);
    expect(result.faces[0]?.sources).toHaveLength(3);
    expect(result.faces[0]?.preferredSource?.format).toBe('woff2');
  });

  it('falls back to declaration order when no source has a recognisable format', () => {
    const result = walkInlineCss(`
      @font-face { font-family: Inter; src: url("/fonts/first"), url("/fonts/second"); }
    `);
    expect(result.faces[0]?.preferredSource?.url).toBe('/fonts/first');
  });

  // I3: `preferredSource` is what a caller fetches and what classify.ts reads,
  // so "downloadable" must mean "has a URL we could actually request" — a
  // resolvedUrl — not merely "the declaration had a url() token". The two
  // diverge for an empty url() and for a src that cannot be resolved at all.
  it('does not offer an empty url() as a preferred source', () => {
    const result = resolveFontFaces(
      docWith([
        sheet({ rules: [fontFaceRule({ 'font-family': 'E', src: 'url(), url(/real.woff2)' })] }),
      ]),
      DOC_BASE,
    );
    expect(result.faces[0]?.sources).toHaveLength(2);
    expect(result.faces[0]?.preferredSource?.url).toBe('/real.woff2');
  });

  it('offers no preferred source when nothing in the face could be resolved', () => {
    // Unparseable base: a relative src has no fetchable URL, so there is
    // nothing to prefer. Reporting one here would contradict classify.ts,
    // which reads `resolvedUrl` and would call the same face 'system'.
    const result = resolveFontFaces(
      docWith([sheet({ rules: [fontFaceRule({ 'font-family': 'Rel', src: 'url(rel.woff2)' })] })]),
      '',
    );
    expect(result.faces[0]?.sources[0]?.url).toBe('rel.woff2');
    expect(result.faces[0]?.sources[0]?.resolvedUrl).toBeNull();
    expect(result.faces[0]?.preferredSource).toBeNull();
  });

  it('reports no preferred source for a local()-only face', () => {
    const result = walkInlineCss(`
      @font-face { font-family: "Helvetica Neue"; src: local("Helvetica Neue"), local("HelveticaNeue"); }
    `);
    expect(result.faces[0]?.preferredSource).toBeNull();
    expect(result.faces[0]?.sources.every((s) => s.url === null)).toBe(true);
  });
});

describe('resolveFontFaces — nested rules', () => {
  it('finds an @font-face nested inside @media', () => {
    const result = walkInlineCss(`
      @media screen and (min-width: 600px) {
        @font-face { font-family: "Nested"; src: url("/n.woff2") format("woff2"); }
      }
    `);
    expect(result.faces.map((f) => f.family)).toEqual(['Nested']);
  });

  it('finds an @font-face nested inside @supports', () => {
    const result = walkInlineCss(`
      @supports (display: grid) {
        @font-face { font-family: "Supported"; src: url("/s.woff2"); }
      }
    `);
    expect(result.faces.map((f) => f.family)).toEqual(['Supported']);
  });

  it('finds top-level and nested faces together, in document order', () => {
    const result = walkInlineCss(`
      @font-face { font-family: "Top"; src: url(/t.woff2); }
      @media print {
        @font-face { font-family: "Print"; src: url(/p.woff2); }
      }
      @font-face { font-family: "After"; src: url(/a.woff2); }
    `);
    expect(result.faces.map((f) => f.family)).toEqual(['Top', 'Print', 'After']);
  });
});

// ---------------------------------------------------------------------------
// Cross-origin, imports, and coverage reporting
// ---------------------------------------------------------------------------

describe('resolveFontFaces — cross-origin stylesheets', () => {
  it('skips a sheet that throws on .cssRules without aborting the walk', () => {
    const result = resolveFontFaces(
      docWith([
        crossOriginSheet('https://use.typekit.net/abc.css'),
        sheet({
          href: null,
          rules: [fontFaceRule({ 'font-family': 'Local', src: 'url(/l.woff2)' })],
        }),
      ]),
      DOC_BASE,
    );

    // The sheet AFTER the throwing one was still walked — the throw was caught
    // per-sheet, not at the top of the walk.
    expect(result.faces.map((f) => f.family)).toEqual(['Local']);
    expect(result.inaccessibleSheets).toEqual([
      { href: 'https://use.typekit.net/abc.css', reason: 'SecurityError' },
    ]);
  });

  it('reports incompleteness as data rather than as a thrown error or a silent gap', () => {
    const result = resolveFontFaces(
      docWith([crossOriginSheet('https://fonts.googleapis.com/css2?family=Inter')]),
      DOC_BASE,
    );
    expect(result.faces).toEqual([]);
    expect(result.complete).toBe(false);
    // The distinction this is all for: "no fonts found" and "fonts I could not
    // see" must not look the same to the caller.
    expect(result.inaccessibleSheets).toHaveLength(1);
  });

  it('names a thrown non-Error generically rather than assuming a DOMException shape', () => {
    const odd = { href: 'https://weird.example/x.css', disabled: false };
    Object.defineProperty(odd, 'cssRules', {
      get() {
        throw 'nope';
      },
    });
    const result = resolveFontFaces(docWith([odd as unknown as CSSStyleSheet]), DOC_BASE);
    expect(result.inaccessibleSheets).toEqual([
      { href: 'https://weird.example/x.css', reason: 'Error' },
    ]);
  });

  // M1: `resolveFontFaces` promises never to throw for a stylesheet it cannot
  // read. `cssRules` is the getter that throws today, but the promise has to
  // hold for the neighbouring reads too, or it is only true by accident.
  it('never throws when sheet.disabled or sheet.href is the getter that throws', () => {
    const hostile = { disabled: false };
    Object.defineProperty(hostile, 'disabled', {
      get() {
        throw new DOMException('nope', 'SecurityError');
      },
    });
    Object.defineProperty(hostile, 'href', {
      get() {
        throw new DOMException('nope', 'SecurityError');
      },
    });
    Object.defineProperty(hostile, 'cssRules', {
      get() {
        throw new DOMException('nope', 'SecurityError');
      },
    });
    const result = resolveFontFaces(docWith([hostile as unknown as CSSStyleSheet]), DOC_BASE);
    expect(result.inaccessibleSheets).toEqual([{ href: null, reason: 'SecurityError' }]);
  });

  it("never throws when an @import rule's styleSheet is the getter that throws", () => {
    const hostileImport = { type: 3, href: 'https://cdn.example.org/x.css' };
    Object.defineProperty(hostileImport, 'styleSheet', {
      get() {
        throw new DOMException('nope', 'SecurityError');
      },
    });
    const result = resolveFontFaces(docWith([sheet({ rules: [hostileImport] })]), DOC_BASE);
    expect(result.inaccessibleSheets).toEqual([
      { href: 'https://cdn.example.org/x.css', reason: 'not-loaded' },
    ]);
  });

  it('tolerates a sheet whose cssRules is null (not yet parsed)', () => {
    const empty = { href: null, disabled: false, cssRules: null } as unknown as CSSStyleSheet;
    const result = resolveFontFaces(docWith([empty]), DOC_BASE);
    expect(result.faces).toEqual([]);
    // Not an access failure, so not reported as one.
    expect(result.inaccessibleSheets).toEqual([]);
  });

  it('keeps walking after several inaccessible sheets in a row', () => {
    const result = resolveFontFaces(
      docWith([
        crossOriginSheet('https://a.example/1.css'),
        crossOriginSheet('https://b.example/2.css'),
        sheet({ rules: [fontFaceRule({ 'font-family': 'Survivor', src: 'url(/s.woff2)' })] }),
      ]),
      DOC_BASE,
    );
    expect(result.faces.map((f) => f.family)).toEqual(['Survivor']);
    expect(result.inaccessibleSheets.map((s) => s.href)).toEqual([
      'https://a.example/1.css',
      'https://b.example/2.css',
    ]);
  });
});

describe('resolveFontFaces — stylesheet-relative URL resolution', () => {
  it('resolves a relative src against a CDN-hosted stylesheet, not the document', () => {
    const result = resolveFontFaces(
      docWith([
        sheet({
          href: 'https://cdn.jsdelivr.net/npm/pkg/dist/fonts.css',
          rules: [fontFaceRule({ 'font-family': 'CdnFont', src: 'url(./files/x.woff2)' })],
        }),
      ]),
      DOC_BASE,
    );
    expect(result.faces[0]?.preferredSource?.resolvedUrl).toBe(
      'https://cdn.jsdelivr.net/npm/pkg/dist/files/x.woff2',
    );
    expect(result.faces[0]?.sheetHref).toBe('https://cdn.jsdelivr.net/npm/pkg/dist/fonts.css');
  });

  it('falls back to the document base for an inline <style>', () => {
    const result = resolveFontFaces(
      docWith([
        sheet({ href: null, rules: [fontFaceRule({ 'font-family': 'X', src: 'url(f/y.woff2)' })] }),
      ]),
      DOC_BASE,
    );
    expect(result.faces[0]?.preferredSource?.resolvedUrl).toBe(
      'https://example.com/blog/f/y.woff2',
    );
  });
});

describe('resolveFontFaces — @import', () => {
  it('walks an imported stylesheet and resolves against the imported sheet href', () => {
    const imported = sheet({
      href: 'https://cdn.example.org/kit/fonts.css',
      rules: [fontFaceRule({ 'font-family': 'Imported', src: 'url(bin/i.woff2)' })],
    });
    const result = resolveFontFaces(
      docWith([sheet({ rules: [importRule('https://cdn.example.org/kit/fonts.css', imported)] })]),
      DOC_BASE,
    );
    expect(result.faces[0]?.family).toBe('Imported');
    expect(result.faces[0]?.preferredSource?.resolvedUrl).toBe(
      'https://cdn.example.org/kit/bin/i.woff2',
    );
  });

  it('reports an @import whose sheet is not attached instead of ignoring it', () => {
    const result = resolveFontFaces(
      docWith([sheet({ rules: [importRule('https://cdn.example.org/late.css', null)] })]),
      DOC_BASE,
    );
    expect(result.inaccessibleSheets).toEqual([
      { href: 'https://cdn.example.org/late.css', reason: 'not-loaded' },
    ]);
    expect(result.complete).toBe(false);
  });

  // M6: every other `inaccessibleSheets` entry carries an absolute href, and a
  // caller listing "fonts I could not see" should not have to guess which
  // entries are relative to what.
  it('reports an unloaded @import by absolute href even when authored relatively', () => {
    const result = resolveFontFaces(
      docWith([
        sheet({
          href: 'https://cdn.example.org/kit/main.css',
          rules: [importRule('sub/late.css', null)],
        }),
      ]),
      DOC_BASE,
    );
    expect(result.inaccessibleSheets).toEqual([
      { href: 'https://cdn.example.org/kit/sub/late.css', reason: 'not-loaded' },
    ]);
  });

  it('applies the same per-sheet catch to a cross-origin imported sheet', () => {
    const blocked = crossOriginSheet('https://p.typekit.net/x.css');
    const result = resolveFontFaces(
      docWith([sheet({ rules: [importRule('https://p.typekit.net/x.css', blocked)] })]),
      DOC_BASE,
    );
    expect(result.inaccessibleSheets).toEqual([
      { href: 'https://p.typekit.net/x.css', reason: 'SecurityError' },
    ]);
  });

  it('does not loop forever on a self-importing stylesheet', () => {
    const selfRef = sheet({ href: 'https://example.com/a.css' }) as CSSStyleSheet & {
      cssRules: CSSRuleList;
    };
    Object.defineProperty(selfRef, 'cssRules', {
      value: ruleList([
        importRule('https://example.com/a.css', selfRef),
        fontFaceRule({ 'font-family': 'Cyclic', src: 'url(/c.woff2)' }),
      ]),
    });
    const result = resolveFontFaces(docWith([selfRef]), DOC_BASE);
    expect(result.faces.map((f) => f.family)).toEqual(['Cyclic']);
  });
});

describe('resolveFontFaces — bounds and coverage reporting', () => {
  it('skips disabled sheets, whose rules never applied', () => {
    const result = resolveFontFaces(
      docWith([disabledSheet([fontFaceRule({ 'font-family': 'Off', src: 'url(/o.woff2)' })])]),
      DOC_BASE,
    );
    expect(result.faces).toEqual([]);
    expect(result.complete).toBe(true);
  });

  it('reports skippedSheets once a document exceeds MAX_STYLESHEETS', () => {
    const sheets = Array.from({ length: 205 }, (_, i) =>
      sheet({ rules: [fontFaceRule({ 'font-family': `F${i}`, src: `url(/${i}.woff2)` })] }),
    );
    const result = resolveFontFaces(docWith(sheets), DOC_BASE);
    expect(result.faces).toHaveLength(200);
    expect(result.limits.skippedSheets).toBe(5);
    expect(result.complete).toBe(false);
  });

  it('stops descending past MAX_NESTING_DEPTH and says so', () => {
    // 10 levels of @media nesting; the bound is 8.
    let innermost: FakeRule = mediaRule([
      fontFaceRule({ 'font-family': 'TooDeep', src: 'url(/d.woff2)' }),
    ]);
    for (let i = 0; i < 9; i++) innermost = mediaRule([innermost]);

    const result = resolveFontFaces(docWith([sheet({ rules: [innermost] })]), DOC_BASE);
    expect(result.faces).toEqual([]);
    expect(result.limits.depthLimitedRules).toBe(1);
    expect(result.complete).toBe(false);
  });

  it('stops following @import chains past MAX_NESTING_DEPTH', () => {
    // `@import` and grouping-rule nesting share one depth budget, so an import
    // buried under 9 @media levels is refused for the same reason a 10th
    // @media would be.
    const imported = sheet({
      href: 'https://cdn.example.org/deep.css',
      rules: [fontFaceRule({ 'font-family': 'DeepImport', src: 'url(/d.woff2)' })],
    });
    // Exactly 8 @media wrappers puts the @import itself at depth 8 — the first
    // depth the bound refuses — so it is the import branch that trips, not the
    // grouping branch above it.
    let nest: FakeRule = importRule('https://cdn.example.org/deep.css', imported);
    for (let i = 0; i < 8; i++) nest = mediaRule([nest]);

    const result = resolveFontFaces(docWith([sheet({ rules: [nest] })]), DOC_BASE);
    expect(result.faces).toEqual([]);
    expect(result.limits.depthLimitedRules).toBe(1);
  });

  it('finds a face nested just inside the depth bound', () => {
    let innermost: FakeRule = mediaRule([
      fontFaceRule({ 'font-family': 'DeepEnough', src: 'url(/d.woff2)' }),
    ]);
    for (let i = 0; i < 6; i++) innermost = mediaRule([innermost]);

    const result = resolveFontFaces(docWith([sheet({ rules: [innermost] })]), DOC_BASE);
    expect(result.faces.map((f) => f.family)).toEqual(['DeepEnough']);
    expect(result.complete).toBe(true);
  });

  it('exhausts the rule budget on a pathological sheet and reports it', () => {
    const filler = Array.from({ length: 50_050 }, () => ({ type: 1, selectorText: '.x' }));
    const result = resolveFontFaces(
      docWith([
        sheet({ rules: filler }),
        sheet({ rules: [fontFaceRule({ 'font-family': 'Unreached', src: 'url(/u.woff2)' })] }),
      ]),
      DOC_BASE,
    );
    expect(result.limits.ruleBudgetExhausted).toBe(true);
    expect(result.faces).toEqual([]);
    expect(result.complete).toBe(false);
  });

  it('defaults documentBaseUrl to the injected document.baseURI', () => {
    document.head.innerHTML = `<style>@font-face { font-family: D; src: url(rel.woff2); }</style>`;
    const result = resolveFontFaces(document);
    // happy-dom's default base is http://localhost:3000/ — the point is only
    // that the default came from the injected document, not from a global.
    expect(result.faces[0]?.preferredSource?.resolvedUrl).toBe(
      new URL('rel.woff2', document.baseURI).href,
    );
  });
});

// ---------------------------------------------------------------------------
// document.fonts.check() corroboration
// ---------------------------------------------------------------------------

describe('corroborateFontFace', () => {
  it('is "not-corroborated" — never "not-rendered" — when no checker is supplied', () => {
    expect(corroborateFontFace({ family: 'Inter', weight: 400, style: 'normal' })).toBe(
      'not-corroborated',
    );
  });

  it('builds a valid CSS font shorthand with a quoted family', () => {
    const seen: string[] = [];
    corroborateFontFace({ family: 'Helvetica Neue', weight: 700, style: 'normal' }, (shorthand) => {
      seen.push(shorthand);
      return true;
    });
    expect(seen).toEqual(['700 16px "Helvetica Neue"']);
  });

  it('puts font-style first, as the shorthand grammar requires', () => {
    const seen: string[] = [];
    corroborateFontFace({ family: 'Inter', weight: 300, style: 'italic' }, (shorthand) => {
      seen.push(shorthand);
      return true;
    });
    expect(seen).toEqual(['italic 300 16px "Inter"']);
  });

  it('escapes a quote inside a family name rather than emitting a broken shorthand', () => {
    const seen: string[] = [];
    corroborateFontFace({ family: 'He said "hi"', weight: 400, style: 'normal' }, (shorthand) => {
      seen.push(shorthand);
      return true;
    });
    expect(seen).toEqual(['400 16px "He said \\"hi\\""']);
  });

  it('maps the checker answers onto rendered / not-rendered', () => {
    const face = { family: 'Inter', weight: 400, style: 'normal' } as const;
    expect(corroborateFontFace(face, () => true)).toBe('rendered');
    expect(corroborateFontFace(face, () => false)).toBe('not-rendered');
  });

  it('treats a throwing checker as "could not ask", not as evidence of absence', () => {
    expect(
      corroborateFontFace({ family: 'Inter', weight: 400, style: 'normal' }, () => {
        throw new SyntaxError('bad shorthand');
      }),
    ).toBe('not-corroborated');
  });

  it('declines to build a shorthand for a family with a control character', () => {
    let called = false;
    const result = corroborateFontFace({ family: 'Bro\nken', weight: 400, style: 'normal' }, () => {
      called = true;
      return false;
    });
    expect(result).toBe('not-corroborated');
    expect(called).toBe(false);
  });
});

describe('resolveFontFaces — corroboration wiring', () => {
  it('corroborates every face against the injected checker', () => {
    const asked: string[] = [];
    const result = walkInlineCss(
      `
        @font-face { font-family: "Inter"; src: url(/i.woff2); font-weight: 600; }
        @font-face { font-family: "Ghosted"; src: url(/g.woff2); }
      `,
      (shorthand) => {
        asked.push(shorthand);
        return shorthand.includes('Inter');
      },
    );
    expect(asked).toEqual(['600 16px "Inter"', '400 16px "Ghosted"']);
    expect(result.faces.map((f) => f.rendered)).toEqual(['rendered', 'not-rendered']);
  });

  it('reports not-corroborated for every face when no checker is injected', () => {
    const result = walkInlineCss(`@font-face { font-family: Inter; src: url(/i.woff2); }`);
    expect(result.faces[0]?.rendered).toBe('not-corroborated');
  });
});

// ---------------------------------------------------------------------------
// Malformed rules, by family (M2-6 review round 1, C1)
// ---------------------------------------------------------------------------

describe('resolveFontFaces — malformed rules are named, not just counted', () => {
  it('records the family of a rule whose src yields nothing usable', () => {
    // The common shape: a perfectly readable `font-family`, and an `src` this
    // parser cannot turn into a single entry. `complete` stays true — the walk
    // went everywhere it meant to — so a consumer that reads only `complete`
    // concludes "no rule declares Inter", which is false.
    const result = walkInlineCss(`
      @font-face { font-family: 'Inter'; src: var(--brand-font-src); font-weight: 400; }
    `);

    expect(result.complete).toBe(true);
    expect(result.faces).toEqual([]);
    expect(result.malformedRules).toBe(1);
    expect(result.malformedFamilies).toEqual(['Inter']);
  });

  it('deduplicates and reports only families it could actually read', () => {
    const result = walkInlineCss(`
      @font-face { font-family: 'Inter'; src: var(--a); }
      @font-face { font-family: 'Inter'; src: var(--b); }
      @font-face { font-family: 'Söhne'; src: ''; }
    `);

    expect(result.malformedRules).toBe(3);
    expect(result.malformedFamilies).toEqual(['Inter', 'Söhne']);
  });

  it('counts but cannot name a rule whose font-family is unreadable too', () => {
    // Named as a residual rather than papered over: nothing downstream can
    // narrow the withholding for this rule, because there is no family to
    // withhold.
    const result = walkInlineCss(`
      @font-face { src: url(/x.woff2) format('woff2'); }
    `);

    expect(result.malformedRules).toBe(1);
    expect(result.malformedFamilies).toEqual([]);
  });
});
