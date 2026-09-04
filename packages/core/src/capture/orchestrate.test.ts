// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for the capture orchestrator (M2-6).
//
// Three fixture styles, each for the job it is the only honest choice for —
// the same split sample.test.ts and faces.test.ts make, extended one step:
//
//   - REAL files from tests/fixtures/. `loadFixture` below reads them off
//     disk, so the icon-exclusion test runs against the actual markup the e2e
//     suite uses (real Font Awesome / Material family names, real PUA
//     codepoints as HTML entities) rather than a paraphrase of it that could
//     drift from the file. `expectFixtureSelectors` asserts the hooks each
//     test depends on still exist, so a change to a fixture fails loudly here
//     instead of silently turning a test vacuous.
//   - REAL happy-dom `<style>` elements for the `@font-face` paths, since
//     happy-dom parses CSSOM properly (verified in faces.test.ts).
//   - SYNTHETIC `document.styleSheets` for everything happy-dom cannot
//     produce: a cross-origin sheet whose `cssRules` getter throws, and
//     therefore the `complete: false` coverage state. `withStyleSheets`
//     installs an own property that shadows happy-dom's prototype getter and
//     is removed again in `beforeEach`.
//
// happy-dom runs no cascade and no layout, so BOTH injected readers are
// supplied by every test: `makeStyleReader` is a mini-cascade over
// `element.matches()` rules (inherited font properties walk the ancestor
// chain, exactly as CSS does, so a fixture's `body { font-family: … }` reaches
// its paragraphs), and the rect reader reports a fixed visible box.
//
// The clock is injected too, which is what makes the budget test a test: a
// scripted clock returns a fixed sequence, so "the budget was already spent"
// is a value in an array rather than a stopwatch race on CI.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { parseCapture } from '../types/capture.js';
import {
  type CaptureDependencies,
  type CaptureStyleReader,
  captureDocument,
  DEFAULT_BUDGET_MS,
  fontDescriptorId,
  isTransferPending,
  MIN_SCALE_STEPS,
} from './orchestrate.js';
import type { ElementRect } from './sample.js';

// ---------------------------------------------------------------------------
// Injected readers
// ---------------------------------------------------------------------------

type Style = ReturnType<CaptureStyleReader>;

const BASE_STYLE: Style = {
  display: 'block',
  visibility: 'visible',
  opacity: '1',
  overflow: 'visible',
  fontFamily: 'system-ui, sans-serif',
  fontWeight: '400',
  fontSize: '16px',
  lineHeight: '1.5',
  letterSpacing: 'normal',
  fontStyle: 'normal',
  content: 'normal',
};

/** The CSS properties that inherit — the only ones an ancestor rule contributes. */
const INHERITED = [
  'fontFamily',
  'fontWeight',
  'fontSize',
  'lineHeight',
  'letterSpacing',
  'fontStyle',
] as const;

type StyleRule = {
  selector: string;
  /** Present for a `::before`/`::after` rule; absent for an ordinary one. */
  pseudo?: '::before' | '::after';
  style: Partial<Style>;
};

const VISIBLE_RECT: ElementRect = {
  top: 0,
  left: 0,
  right: 300,
  bottom: 40,
  width: 300,
  height: 40,
};
const visibleRect = (): ElementRect => VISIBLE_RECT;

/**
 * A miniature cascade: later rules win, and the six inherited font properties
 * are collected down the ancestor chain before the element's own rules apply.
 *
 * Faithful enough for what the orchestrator reads, and no more — it does not
 * implement specificity (declaration order decides) because none of these
 * fixtures needs it, and a specificity engine in a test helper would be a
 * second implementation of the thing under test's dependencies.
 */
function makeStyleReader(rules: readonly StyleRule[]): CaptureStyleReader {
  const patchFor = (element: Element, pseudo: '::before' | '::after' | null): Partial<Style> => {
    let patch: Partial<Style> = {};
    for (const rule of rules) {
      if ((rule.pseudo ?? null) !== pseudo) continue;
      if (!element.matches(rule.selector)) continue;
      patch = { ...patch, ...rule.style };
    }
    return patch;
  };

  return (element, pseudo) => {
    const chain: Element[] = [];
    for (let node: Element | null = element; node !== null; node = node.parentElement) {
      chain.unshift(node);
    }

    const style: Style = { ...BASE_STYLE };
    for (const node of chain) {
      const inheritedPatch = patchFor(node, null);
      for (const key of INHERITED) {
        const value = inheritedPatch[key];
        if (value !== undefined) style[key] = value;
      }
    }
    Object.assign(style, patchFor(element, null));

    if (pseudo === null) return style;
    // A pseudo-element renders nothing unless `content` says otherwise, and it
    // inherits the element's font — which is what makes an empty `<i>`'s glyph
    // attributable to the icon family in the first place.
    return { ...style, content: 'none', ...patchFor(element, pseudo) };
  };
}

const PLAIN_READER = makeStyleReader([]);

/** A clock that hands back a scripted sequence, then repeats its last value. */
function scriptedClock(values: readonly number[]) {
  let index = 0;
  const calls: number[] = [];
  const now = (): number => {
    const value = values[Math.min(index, values.length - 1)] ?? 0;
    index++;
    calls.push(value);
    return value;
  };
  return { now, callCount: () => index, calls };
}

/** A clock that never advances — every phase measures 0ms. */
const frozenClock = (): number => 0;

function capture(overrides: Partial<CaptureDependencies> = {}) {
  const deps: CaptureDependencies = {
    document,
    readStyle: PLAIN_READER,
    now: frozenClock,
    capturedAt: 1_757_000_000_000,
    getBoundingRect: visibleRect,
    ...overrides,
  };
  return captureDocument(deps);
}

function okCapture(overrides: Partial<CaptureDependencies> = {}) {
  const result = capture(overrides);
  if (!result.ok) throw new Error(`capture failed validation at ${result.error.path}`);
  return result;
}

// ---------------------------------------------------------------------------
// Fixtures on disk
// ---------------------------------------------------------------------------

const FIXTURE_ROOT = join(import.meta.dirname, '../../../../tests/fixtures');

/** Every fixture directory the M2-6 budget criterion names. */
const FIXTURE_NAMES = [
  'default-src-csp',
  'google-fonts',
  'icon-fonts',
  'permissive-csp',
  'self-hosted-webfont',
  'shadow-dom',
  'strict-csp',
] as const;

/**
 * A per-fixture cascade, so the budget loop below exercises each fixture's own
 * markup instead of flattening all seven onto one style.
 *
 * `GENERIC_TAG_RULES` gives every fixture a real type hierarchy (these pages
 * are typographically flat by design — they exist for CSP and font-source
 * behaviour — so their own CSS declares one family and no sizes at all, and a
 * reader that reproduced it exactly would produce a one-token capture from
 * each). The per-fixture entries restate the families those fixtures really do
 * declare, copied from the files.
 */
const GENERIC_TAG_RULES: readonly StyleRule[] = [
  { selector: 'body', style: { fontFamily: 'system-ui, sans-serif' } },
  { selector: 'h1', style: { fontSize: '32px', fontWeight: '700', lineHeight: '1.2' } },
  { selector: 'p', style: { fontSize: '16px', fontWeight: '400', lineHeight: '1.6' } },
  { selector: 'i, span', style: { fontSize: '20px' } },
];

const FIXTURE_RULES: Partial<Record<(typeof FIXTURE_NAMES)[number], readonly StyleRule[]>> = {
  'icon-fonts': [
    {
      selector: '.fa-icon',
      style: { fontFamily: '"Font Awesome 6 Free", sans-serif', fontWeight: '900' },
    },
    { selector: '.material-icon-codepoint', style: { fontFamily: '"Material Icons", sans-serif' } },
    {
      selector: '.material-icon-ligature',
      style: { fontFamily: '"Material Symbols Outlined", sans-serif' },
    },
  ],
  'self-hosted-webfont': [
    { selector: '#sample', style: { fontFamily: '"Typeover Test Sans", sans-serif' } },
  ],
  'strict-csp': [
    { selector: '#allowed', style: { fontFamily: '"Typeover Test Sans", sans-serif' } },
  ],
};

function fixtureReader(name: (typeof FIXTURE_NAMES)[number]): CaptureStyleReader {
  return makeStyleReader([...GENERIC_TAG_RULES, ...(FIXTURE_RULES[name] ?? [])]);
}

function section(html: string, tag: string): string {
  return new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(html)?.[1] ?? '';
}

/**
 * Load a real fixture into the happy-dom document.
 *
 * `<head>` and `<body>` are assigned separately rather than through
 * `documentElement.innerHTML`: the whole-document form re-parses into a
 * structure whose text nodes did not survive entity decoding here, which would
 * have quietly removed every PUA codepoint the icon fixture exists to provide
 * — a test that passes for the wrong reason. `expectFixtureSelectors` is the
 * standing guard against that class of silence.
 *
 * `<link rel="stylesheet">` elements are stripped. happy-dom really does fetch
 * them, and the google-fonts fixture points at the live
 * `fonts.googleapis.com` (deliberately — see that fixture's own comment), so
 * loading it unmodified would make this suite depend on Google's servers and
 * on network timing, inside the very test that asserts a time budget. The
 * behaviour that link would have exercised — a stylesheet the walk cannot read
 * — is covered hermetically by the synthetic cross-origin sheet above.
 *
 * The shadow-dom fixture's inline `<script>` does not run either (assigning
 * `innerHTML` never executes scripts), so its shadow roots are not attached.
 * That understates nothing this file asserts: `document.styleSheets` excludes a
 * shadow root's `adoptedStyleSheets` in a real browser too, so the capture
 * would miss that content either way — see orchestrate.ts's design note.
 */
function loadFixture(name: string): void {
  const html = readFileSync(join(FIXTURE_ROOT, name, 'index.html'), 'utf8');
  document.head.innerHTML = section(html, 'head').replace(/<link\b[^>]*>/gi, '');
  document.body.innerHTML = section(html, 'body');
}

function expectFixtureSelectors(...selectors: string[]): void {
  for (const selector of selectors) {
    expect(document.querySelector(selector), `fixture is missing ${selector}`).not.toBeNull();
  }
}

// ---------------------------------------------------------------------------
// Synthetic stylesheets
// ---------------------------------------------------------------------------

type FakeRule = Record<string, unknown>;

function ruleList(rules: readonly FakeRule[]): CSSRuleList {
  const list: Record<number, FakeRule> & { length: number } = { length: rules.length };
  rules.forEach((rule, index) => {
    list[index] = rule;
  });
  return list as unknown as CSSRuleList;
}

function fontFaceRule(descriptors: Record<string, string>): FakeRule {
  return { type: 5, style: { getPropertyValue: (name: string) => descriptors[name] ?? '' } };
}

function readableSheet(href: string | null, rules: readonly FakeRule[]): unknown {
  return { href, disabled: false, cssRules: ruleList(rules) };
}

/** A cross-origin sheet: reading `cssRules` throws `SecurityError`, as a browser's does. */
function crossOriginSheet(href: string): unknown {
  return {
    href,
    disabled: false,
    get cssRules(): CSSRuleList {
      const error = new Error('cannot access rules');
      error.name = 'SecurityError';
      throw error;
    },
  };
}

/** Shadow happy-dom's `document.styleSheets` with a synthetic list. Undone in `beforeEach`. */
function withStyleSheets(sheets: readonly unknown[]): void {
  const list: Record<number, unknown> & { length: number } = { length: sheets.length };
  sheets.forEach((sheet, index) => {
    list[index] = sheet;
  });
  Object.defineProperty(document, 'styleSheets', {
    configurable: true,
    get: () => list as unknown as StyleSheetList,
  });
}

beforeEach(() => {
  Reflect.deleteProperty(document, 'styleSheets');
  document.head.innerHTML = '<title>Test page</title>';
  document.body.innerHTML = '';
});

// ---------------------------------------------------------------------------
// A realistic page, end to end
// ---------------------------------------------------------------------------

/**
 * An ordinary article: one hero, sub-heads, a lot of body copy, a nav button,
 * an inline code span, a footer note. Deliberately built here rather than
 * taken from tests/fixtures/ — those seven fixtures exist to exercise CSP and
 * font-source behaviour and are typographically flat (one size, one family),
 * so none of them can demonstrate P0-1's "at least three size steps". They ARE
 * used, in full, for the budget criterion below.
 */
const ARTICLE_HTML = `
  <h1 class="hero">A headline that dwarfs everything else</h1>
  <h2>A section heading</h2>
  <p>First paragraph of ordinary body copy.</p>
  <p>Second paragraph of ordinary body copy.</p>
  <p>Third paragraph of ordinary body copy.</p>
  <p>Fourth paragraph of ordinary body copy.</p>
  <h2>Another section heading</h2>
  <p>Fifth paragraph of ordinary body copy.</p>
  <p>Sixth paragraph of ordinary body copy.</p>
  <code>const answer = 42;</code>
  <button type="button">Subscribe</button>
  <p class="footnote">A small footnote.</p>
`;

const ARTICLE_RULES: readonly StyleRule[] = [
  { selector: 'body', style: { fontFamily: 'Inter, "Helvetica Neue", sans-serif' } },
  { selector: 'h1', style: { fontSize: '48px', fontWeight: '700', lineHeight: '1.1' } },
  { selector: 'h2', style: { fontSize: '28px', fontWeight: '700', lineHeight: '1.25' } },
  { selector: 'p', style: { fontSize: '16px', fontWeight: '400', lineHeight: '1.6' } },
  { selector: '.footnote', style: { fontSize: '12px' } },
  { selector: 'button', style: { fontSize: '14px', fontWeight: '500' } },
  { selector: 'code', style: { fontFamily: 'JetBrains Mono, monospace', fontSize: '13px' } },
];

function loadArticle(): CaptureStyleReader {
  document.body.innerHTML = ARTICLE_HTML;
  return makeStyleReader(ARTICLE_RULES);
}

describe('captureDocument — a realistic page (P0-1)', () => {
  it('produces a capture that parseCapture accepts, with a family, a weight set and 3+ steps', () => {
    const readStyle = loadArticle();

    const result = okCapture({ readStyle });

    // The returned value IS parseCapture's output, but re-parsing it is the
    // assertion the acceptance criterion actually makes: the document is
    // valid, not merely built by code that intended to be valid.
    expect(parseCapture(result.capture).ok).toBe(true);
    expect(result.report.families.length).toBeGreaterThanOrEqual(1);
    expect(result.report.weights.length).toBeGreaterThanOrEqual(1);
    expect(result.capture.scale.length).toBeGreaterThanOrEqual(MIN_SCALE_STEPS);
    expect(result.report.meetsP0Baseline).toBe(true);
    expect(result.report.warnings).toEqual([]);
  });

  it('assigns roles by appearance and reports the weight set', () => {
    const readStyle = loadArticle();

    const { capture: value, report } = okCapture({ readStyle });
    const roles = value.tokens.typography.map((token) => token.role);

    expect(roles).toContain('body');
    expect(roles).toContain('display');
    expect(roles).toContain('heading');
    expect(roles).toContain('mono');
    expect(report.weights).toEqual([...report.weights].sort((a, b) => a - b));
    expect(report.weights).toContain(400);
    expect(report.weights).toContain(700);
  });

  it('does not assume a token has a scale step at the same index', () => {
    // roles.ts partitions on (tolerance-size, family, weight-bucket); scale.ts
    // collapses on size tolerance alone. This page has 5 distinct sizes and
    // fewer roles than that, so the two arrays cannot be index-aligned — a
    // consumer that zips them is wrong, and this pins the fact.
    const readStyle = loadArticle();

    const { capture: value } = okCapture({ readStyle });

    expect(value.scale.length).not.toBe(value.tokens.typography.length);
    expect(value.scale.map((step) => step.size)).toEqual(
      [...value.scale.map((step) => step.size)].sort((a, b) => a - b),
    );
  });

  it('records source metadata and an empty asset map', () => {
    const readStyle = loadArticle();

    const { capture: value } = okCapture({ readStyle, origin: 'https://example.com/a/b?c' });

    expect(value.source.origin).toBe('https://example.com');
    expect(value.source.title).toBe('Test page');
    expect(value.source.capturedAt).toBe(1_757_000_000_000);
    expect(value.assets).toEqual({});
  });

  it('falls back to an honest origin and title when the document has neither', () => {
    document.head.innerHTML = '';
    document.body.innerHTML = '<p>Text.</p>';

    const { capture: value } = okCapture({ origin: 'about:blank' });

    // `new URL('about:blank').origin` is the string 'null'; reporting that as
    // the source origin would be indistinguishable from a bug.
    expect(value.source.origin).toBe('about:blank');
    expect(value.source.title).toBe('about:blank');
  });

  it('keeps an unparseable origin rather than throwing out of classification', () => {
    document.body.innerHTML = '<p>Text.</p>';

    const { capture: value } = okCapture({ origin: 'not a url at all' });

    expect(value.source.origin).toBe('not a url at all');
  });
});

// ---------------------------------------------------------------------------
// Icon exclusion — both layers
// ---------------------------------------------------------------------------

describe('captureDocument — icon families never reach tokens.typography', () => {
  it('excludes a denylisted family, using the real tests/fixtures/icon-fonts page', () => {
    loadFixture('icon-fonts');
    expectFixtureSelectors('.fa-icon', '.material-icon-codepoint', '#not-an-icon');

    // The fixture's own CSS, restated as reader rules because happy-dom runs
    // no cascade. Family names are copied verbatim from the fixture.
    const readStyle = makeStyleReader([
      { selector: 'body', style: { fontFamily: 'system-ui, sans-serif' } },
      {
        selector: '.fa-icon',
        style: { fontFamily: '"Font Awesome 6 Free", sans-serif', fontWeight: '900' },
      },
      {
        selector: '.material-icon-codepoint',
        style: { fontFamily: '"Material Icons", sans-serif' },
      },
      {
        selector: '.material-icon-ligature',
        style: { fontFamily: '"Material Symbols Outlined", sans-serif' },
      },
    ]);

    const { capture: value, report } = okCapture({ readStyle });
    const families = value.tokens.typography.map((token) => token.family);

    expect(families.join(' | ')).not.toMatch(/font awesome|material/i);
    expect(report.excludedIconFamilies.join(' | ')).toMatch(/Font Awesome/i);
    // The ligature case carries no PUA codepoint at all — only the denylist
    // can catch it, which is exactly why the denylist exists.
    expect(report.excludedIconFamilies.join(' | ')).toMatch(/Material Symbols/i);
    expect(families.length).toBeGreaterThan(0);
  });

  it('excludes a custom family the denylist has never heard of, via the PUA layer', () => {
    // Three `<i>` elements each holding one PUA codepoint as its own text:
    // MIN_ICON_GLYPH_RUN_ELEMENTS is 3 and the ratio is 1.00. Written as
    // direct text rather than `::before` content on purpose — a glyph that
    // only ever exists in a pseudo-element is never SAMPLED (sample.ts reads
    // element text, not generated content), so it could not have reached
    // `tokens.typography` in the first place and the exclusion would be
    // untested. This shape is the one that can actually leak.
    document.body.innerHTML = `
      <p>Ordinary body copy that must survive.</p>
      <p>More ordinary body copy.</p>
      <p>Still more ordinary body copy.</p>
      <i class="glyph">\u{e900}</i><i class="glyph">\u{e901}</i><i class="glyph">\u{e902}</i>
    `;
    const readStyle = makeStyleReader([
      { selector: 'body', style: { fontFamily: 'Inter, sans-serif' } },
      { selector: '.glyph', style: { fontFamily: 'AcmeGlyphs', fontSize: '24px' } },
    ]);

    const { capture: value, report } = okCapture({ readStyle });

    expect(report.excludedIconFamilies).toContain('AcmeGlyphs');
    expect(value.tokens.typography.map((token) => token.family)).not.toContain('AcmeGlyphs');
    expect(value.tokens.typography.map((token) => token.family)).toContain('Inter');
    // The exclusion happens to the SAMPLE population, so the icon family's
    // 24px size is absent from the scale too — see the file header's note on
    // why that is deliberate.
    expect(value.scale.map((step) => step.size)).not.toContain(24);
  });

  it('does not drop a text family that merely lists an icon font as a fallback', () => {
    // `isIconFamilyInScan` flags a whole STACK if any entry matches, which
    // would take the body token with it. The orchestrator matches on the
    // primary family only, on purpose.
    document.body.innerHTML = '<p>Body copy.</p><p>More body copy.</p><p>Yet more.</p>';
    const readStyle = makeStyleReader([
      { selector: 'p', style: { fontFamily: 'Inter, FontAwesome, sans-serif' } },
    ]);

    const { capture: value } = okCapture({ readStyle });

    expect(value.tokens.typography.map((token) => token.family)).toContain('Inter');
  });
});

// ---------------------------------------------------------------------------
// Cross-origin stylesheets and the `complete: false` contract
// ---------------------------------------------------------------------------

const GEORGIA_PAGE = '<p>Body copy.</p><p>More body copy.</p><p>Yet more body copy.</p>';
const GEORGIA_RULES: readonly StyleRule[] = [
  { selector: 'p', style: { fontFamily: 'Georgia, serif' } },
];

describe('captureDocument — cross-origin stylesheets', () => {
  it('does not abort the capture when a stylesheet cannot be read', () => {
    document.body.innerHTML = GEORGIA_PAGE;
    withStyleSheets([
      crossOriginSheet('https://use.typekit.net/abc.css'),
      readableSheet('https://example.com/site.css', [
        fontFaceRule({
          'font-family': 'Georgia',
          src: 'url(/fonts/georgia.woff2) format("woff2")',
          'font-weight': '400',
        }),
      ]),
    ]);

    const { capture: value, report } = okCapture({
      readStyle: makeStyleReader(GEORGIA_RULES),
      origin: 'https://example.com',
      documentBaseUrl: 'https://example.com/index.html',
    });

    // The walk continued past the throwing sheet and still found the face in
    // the sheet after it.
    expect(value.fonts).toHaveLength(1);
    expect(value.fonts[0]?.origin).toBe('self-hosted');
    expect(value.fonts[0]?.sourceUrl).toBe('https://example.com/fonts/georgia.woff2');
    expect(report.coverage.inaccessibleSheets).toBe(1);
    expect(report.coverage.fontFacesComplete).toBe(false);
    expect(report.warnings.map((w) => w.code)).toContain('incomplete-font-faces');
  });

  it('withholds the origin instead of asserting `system` when coverage is incomplete', () => {
    document.body.innerHTML = GEORGIA_PAGE;
    withStyleSheets([crossOriginSheet('https://use.typekit.net/abc.css')]);

    const { capture: value, report } = okCapture({
      readStyle: makeStyleReader(GEORGIA_RULES),
      origin: 'https://example.com',
    });

    // Georgia has no `@font-face` — but the walk could not read one sheet, so
    // "no rule declares it" is not evidence. No descriptor is emitted at all.
    expect(value.fonts).toEqual([]);
    expect(report.unknownOriginFamilies).toContain('Georgia');
    expect(report.warnings.map((w) => w.code)).toContain('unknown-font-origin');
    // The typography itself is untouched: the family and its stack still
    // travel with the capture, only the provenance claim is withheld.
    expect(value.tokens.typography.map((token) => token.family)).toContain('Georgia');
    expect(value.tokens.typography[0]?.stack).toContain('serif');
  });

  it('does assert `system` once the walk is complete — the verified negative', () => {
    document.body.innerHTML = GEORGIA_PAGE;
    withStyleSheets([readableSheet(null, [])]);

    const { capture: value, report } = okCapture({
      readStyle: makeStyleReader(GEORGIA_RULES),
      origin: 'https://example.com',
    });

    expect(report.coverage.fontFacesComplete).toBe(true);
    expect(report.unknownOriginFamilies).toEqual([]);
    expect(value.fonts).toHaveLength(1);
    expect(value.fonts[0]?.origin).toBe('system');
    expect(value.fonts[0]?.sourceUrl).toBeNull();
    expect(value.fonts[0]?.transfer).toEqual({
      kind: 'family-name-only',
      reason: expect.stringContaining('installed system font'),
    });
    expect(isTransferPending(value.fonts[0] as never)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Font descriptors
// ---------------------------------------------------------------------------

describe('captureDocument — font descriptors', () => {
  it('resolves a real same-origin @font-face through happy-dom CSSOM', () => {
    loadFixture('self-hosted-webfont');
    expectFixtureSelectors('#sample');
    const readStyle = makeStyleReader([
      { selector: 'body', style: { fontFamily: 'system-ui, sans-serif' } },
      { selector: '#sample', style: { fontFamily: '"Typeover Test Sans", sans-serif' } },
      { selector: 'h1', style: { fontSize: '32px', fontWeight: '700' } },
    ]);

    const { capture: value } = okCapture({
      readStyle,
      origin: 'https://example.com',
      documentBaseUrl: 'https://example.com/index.html',
    });
    const face = value.fonts.find((font) => font.family === 'Typeover Test Sans');

    expect(face).toBeDefined();
    expect(face?.origin).toBe('self-hosted');
    expect(face?.format).toBe('woff2');
    expect(face?.sourceUrl).toBe('https://example.com/assets/typeover-test-sans.woff2');
    expect(face?.isIconFont).toBe(false);
    expect(face?.commercial).toBeNull();
  });

  it('marks every capture-time transfer as pending rather than fabricating bytes', () => {
    loadFixture('self-hosted-webfont');
    const readStyle = makeStyleReader([
      { selector: 'body', style: { fontFamily: 'system-ui, sans-serif' } },
      { selector: '#sample', style: { fontFamily: '"Typeover Test Sans", sans-serif' } },
      { selector: 'h1', style: { fontSize: '32px', fontWeight: '700' } },
    ]);

    const { capture: value } = okCapture({
      readStyle,
      origin: 'https://example.com',
      documentBaseUrl: 'https://example.com/index.html',
    });
    const face = value.fonts.find((font) => font.family === 'Typeover Test Sans');

    expect(face?.transfer.kind).toBe('family-name-only');
    expect(face && isTransferPending(face)).toBe(true);
    expect(value.fonts.some((font) => font.transfer.kind === 'bytes')).toBe(false);
  });

  it('collapses two rules for one face onto one id, preferring the one with bytes', () => {
    document.body.innerHTML = '<p>Body copy.</p><p>More body copy.</p><p>Yet more.</p>';
    withStyleSheets([
      readableSheet('https://cdn.example.net/kit.css', [
        // A `local()`-only rule classifies as 'system' with no sourceUrl…
        fontFaceRule({ 'font-family': 'Inter', src: 'local("Inter")', 'font-weight': '400' }),
        // …and a downloadable rule for the SAME face is strictly better.
        fontFaceRule({
          'font-family': 'Inter',
          src: 'url(/i.woff2) format("woff2")',
          'font-weight': '400',
        }),
      ]),
    ]);

    const { capture: value } = okCapture({
      readStyle: makeStyleReader([{ selector: 'p', style: { fontFamily: 'Inter, sans-serif' } }]),
      origin: 'https://example.com',
    });

    expect(value.fonts).toHaveLength(1);
    expect(value.fonts[0]?.id).toBe(fontDescriptorId('Inter', 400, 'normal'));
    expect(value.fonts[0]?.origin).toBe('cdn');
    expect(value.fonts[0]?.sourceUrl).toBe('https://cdn.example.net/i.woff2');
  });

  it('does not let a later local()-only rule downgrade a face that already has bytes', () => {
    // The same pair as above in the opposite declaration order. The merge must
    // be order-independent: whichever rule comes first, the descriptor that
    // names fetchable bytes is the one M3 needs.
    document.body.innerHTML = '<p>Body copy.</p><p>More body copy.</p><p>Yet more.</p>';
    withStyleSheets([
      readableSheet('https://cdn.example.net/kit.css', [
        fontFaceRule({
          'font-family': 'Inter',
          src: 'url(/i.woff2) format("woff2")',
          'font-weight': '400',
        }),
        fontFaceRule({ 'font-family': 'Inter', src: 'local("Inter")', 'font-weight': '400' }),
      ]),
    ]);

    const { capture: value } = okCapture({
      readStyle: makeStyleReader([{ selector: 'p', style: { fontFamily: 'Inter, sans-serif' } }]),
      origin: 'https://example.com',
    });

    expect(value.fonts).toHaveLength(1);
    expect(value.fonts[0]?.sourceUrl).toBe('https://cdn.example.net/i.woff2');
    expect(value.fonts[0]?.origin).toBe('cdn');
  });

  it('emits ids that are stable, family-name-normalised, and never all-digits', () => {
    expect(fontDescriptorId('Inter', 400, 'normal')).toBe(fontDescriptorId('Inter', 400, 'normal'));
    expect(fontDescriptorId('  "Inter"  ', 400, 'normal')).toBe(
      fontDescriptorId('inter', 400, 'normal'),
    );
    expect(fontDescriptorId('Inter', 700, 'normal')).not.toBe(
      fontDescriptorId('Inter', 400, 'normal'),
    );
    expect(fontDescriptorId('Inter', 400, 'italic')).not.toBe(
      fontDescriptorId('Inter', 400, 'normal'),
    );
    expect(fontDescriptorId('Inter', 400, 'normal')).toMatch(/^f[0-9a-f]{8}$/);
  });

  it('ignores @font-face rules for families the page never uses', () => {
    document.body.innerHTML = '<p>Body copy.</p><p>More body copy.</p><p>Yet more.</p>';
    withStyleSheets([
      readableSheet(null, [
        fontFaceRule({ 'font-family': 'Unused Display', src: 'url(/u.woff2) format("woff2")' }),
      ]),
    ]);

    const { capture: value } = okCapture({
      readStyle: makeStyleReader([{ selector: 'p', style: { fontFamily: 'Georgia, serif' } }]),
      origin: 'https://example.com',
    });

    expect(value.fonts.map((font) => font.family)).not.toContain('Unused Display');
  });
});

// ---------------------------------------------------------------------------
// The budget
// ---------------------------------------------------------------------------

describe('captureDocument — the 2-second budget', () => {
  it('calls the injected clock a fixed number of times, on every path', () => {
    const readStyle = loadArticle();
    const fast = scriptedClock([0, 1, 2, 3, 4, 5, 6]);
    const slow = scriptedClock([0, 1, 2, 3, 9_999, 9_999, 9_999]);

    okCapture({ readStyle, now: fast.now });
    okCapture({ readStyle, now: slow.now });

    // 1 start mark + one per phase. Equal on both paths, including the one
    // where the face walk was skipped — which is what lets a scripted clock
    // stand in for a real one.
    expect(fast.callCount()).toBe(7);
    expect(slow.callCount()).toBe(7);
  });

  it('skips only the @font-face walk when the budget is already spent', () => {
    loadFixture('self-hosted-webfont');
    const readStyle = makeStyleReader([
      { selector: '#sample', style: { fontFamily: '"Typeover Test Sans", sans-serif' } },
      { selector: 'h1', style: { fontSize: '32px', fontWeight: '700' } },
    ]);
    // Elapsed after the scale phase is 2500ms — past the 2000ms budget.
    const clock = scriptedClock([0, 500, 1_200, 1_900, 2_500, 2_500, 2_510]);

    const { capture: value, report } = okCapture({ readStyle, now: clock.now });

    expect(report.timings.map((timing) => timing.phase)).toEqual([
      'sample',
      'icon-scan',
      'roles',
      'scale',
      'faces',
      'assemble',
    ]);
    expect(report.timings.find((timing) => timing.phase === 'faces')?.ran).toBe(false);
    expect(report.coverage.fontFacesWalked).toBe(false);
    expect(value.fonts).toEqual([]);
    expect(report.warnings.map((w) => w.code)).toContain('font-faces-skipped-for-budget');
    expect(report.warnings.map((w) => w.code)).toContain('budget-exceeded');
    expect(report.withinBudget).toBe(false);
    expect(report.totalMs).toBe(2_510);
  });

  it('cannot change the tokens or the scale, however slow the clock says it was', () => {
    loadFixture('self-hosted-webfont');
    const readStyle = makeStyleReader([
      { selector: '#sample', style: { fontFamily: '"Typeover Test Sans", sans-serif' } },
      { selector: 'h1', style: { fontSize: '32px', fontWeight: '700' } },
    ]);

    const fast = okCapture({ readStyle, now: scriptedClock([0, 1, 2, 3, 4, 5, 6]).now });
    const slow = okCapture({
      readStyle,
      now: scriptedClock([0, 500, 1_200, 1_900, 2_500, 2_500, 2_510]).now,
    });

    // This is the property that makes a capture reproducible: the clock moves
    // `fonts`, and nothing else.
    expect(slow.capture.tokens).toEqual(fast.capture.tokens);
    expect(slow.capture.scale).toEqual(fast.capture.scale);
    expect(fast.capture.fonts.length).toBeGreaterThan(0);
    expect(slow.capture.fonts).toEqual([]);
  });

  it('runs the walk and reports withinBudget when there is time left', () => {
    const readStyle = loadArticle();
    const clock = scriptedClock([0, 100, 200, 210, 220, 320, 330]);

    const { report } = okCapture({ readStyle, now: clock.now });

    expect(report.budgetMs).toBe(DEFAULT_BUDGET_MS);
    expect(report.coverage.fontFacesWalked).toBe(true);
    expect(report.withinBudget).toBe(true);
    expect(report.totalMs).toBe(330);
    expect(report.warnings.map((w) => w.code)).not.toContain('budget-exceeded');
  });

  it('honours a caller-supplied budget', () => {
    const readStyle = loadArticle();
    const clock = scriptedClock([0, 10, 20, 30, 40, 50, 60]);

    const { report } = okCapture({ readStyle, now: clock.now, budgetMs: 25 });

    expect(report.budgetMs).toBe(25);
    expect(report.coverage.fontFacesWalked).toBe(false);
    expect(report.withinBudget).toBe(false);
  });

  it('completes every tests/fixtures page inside 2 seconds, with real output to show for it', () => {
    for (const name of FIXTURE_NAMES) {
      Reflect.deleteProperty(document, 'styleSheets');
      loadFixture(name);

      const result = capture({ now: () => performance.now(), readStyle: fixtureReader(name) });

      expect(result.ok, `${name} produced an invalid capture`).toBe(true);
      if (!result.ok) continue;
      // Not just `ok`. An orchestrator that returned zero tokens and zero
      // scale steps satisfied the previous version of this assertion, so the
      // budget criterion was being met by a capture that had done nothing —
      // and with a flat style reader every fixture produced byte-identical
      // output, making this one test run seven times rather than seven tests.
      expect(result.capture.tokens.typography.length, `${name} produced no tokens`).toBeGreaterThan(
        0,
      );
      expect(result.capture.scale.length, `${name} produced no scale`).toBeGreaterThan(0);
      expect(result.report.totalMs, `${name} exceeded the budget`).toBeLessThan(DEFAULT_BUDGET_MS);
      expect(result.report.withinBudget, `${name} exceeded the budget`).toBe(true);
    }
  });

  it('still excludes icon families and resolves webfonts when driven fixture by fixture', () => {
    // The output each fixture is supposed to produce, asserted per fixture, so
    // the loop above is measuring work that actually happened rather than
    // seven runs of the same flat page.
    loadFixture('icon-fonts');
    const icons = okCapture({ readStyle: fixtureReader('icon-fonts') });
    expect(icons.capture.tokens.typography.map((token) => token.family).join(' | ')).not.toMatch(
      /font awesome|material/i,
    );
    expect(icons.report.excludedIconFamilies.length).toBeGreaterThan(0);

    Reflect.deleteProperty(document, 'styleSheets');
    loadFixture('strict-csp');
    const csp = okCapture({
      readStyle: fixtureReader('strict-csp'),
      origin: 'https://example.com',
      documentBaseUrl: 'https://example.com/index.html',
    });
    expect(csp.capture.fonts.map((font) => font.family)).toContain('Typeover Test Sans');
    expect(csp.capture.scale.length).toBeGreaterThanOrEqual(2);
  });
});

// ---------------------------------------------------------------------------
// Degenerate pages
// ---------------------------------------------------------------------------

describe('captureDocument — pages too trivial for P0-1', () => {
  it('reports a page with fewer than three sizes rather than padding or failing', () => {
    document.body.innerHTML = '<p>The only sentence on this page.</p>';

    const { capture: value, report } = okCapture();

    expect(value.scale).toHaveLength(1);
    expect(report.meetsP0Baseline).toBe(false);
    expect(report.warnings.map((w) => w.code)).toContain('fewer-than-three-scale-steps');
    // Still a valid capture: a trivial page is not an error, and no step was
    // invented to reach three.
    expect(parseCapture(value).ok).toBe(true);
    expect(value.tokens.typography.length).toBeGreaterThan(0);
  });

  it('says so when the icon scan was truncated, instead of implying full exclusion', () => {
    // Each empty `<i>` costs two style reads (::before and ::after), so 3,500
    // of them overrun icon-fonts.ts's 6,000-read bound — the same arithmetic
    // that module's own truncation test uses. The exclusion is then
    // best-effort, and the report has to say that rather than let a caller
    // read an empty `excludedIconFamilies` as "this page has no icon fonts".
    document.body.innerHTML = `<p>Body copy.</p><p>More.</p><p>Yet more.</p>${'<i></i>'.repeat(3500)}`;

    const { report } = okCapture();

    expect(report.coverage.iconScanTruncated).toBe(true);
    expect(report.warnings.map((w) => w.code)).toContain('icon-scan-truncated');
  });

  it('produces an empty but valid capture for a page with no rendered text', () => {
    document.body.innerHTML = '<div></div>';

    const { capture: value, report } = okCapture();

    expect(value.tokens.typography).toEqual([]);
    expect(value.scale).toEqual([]);
    expect(value.fonts).toEqual([]);
    expect(report.warnings.map((w) => w.code)).toContain('no-samples');
    expect(report.meetsP0Baseline).toBe(false);
    expect(parseCapture(value).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// M2-6 review round 1 — regressions for every finding
// ---------------------------------------------------------------------------

describe('captureDocument — a malformed @font-face rule is not a verified negative (C1)', () => {
  /** A rule whose `font-family` reads fine but whose `src` yields no usable entry. */
  const UNPARSEABLE_SRC_RULE = {
    'font-family': 'Inter',
    src: 'var(--brand-font-src)',
    'font-weight': '400',
  };

  it('withholds the origin for the family whose only rule was dropped as malformed', () => {
    document.body.innerHTML = '<p>Body copy.</p><p>More body copy.</p><p>Yet more.</p>';
    withStyleSheets([
      readableSheet('https://example.com/site.css', [fontFaceRule(UNPARSEABLE_SRC_RULE)]),
    ]);

    const { capture: value, report } = okCapture({
      readStyle: makeStyleReader([{ selector: 'p', style: { fontFamily: 'Inter, sans-serif' } }]),
      origin: 'https://example.com',
    });

    // Inter IS declared on this page — the walk read the rule and could not
    // parse its `src`. Claiming `origin: 'system'` says "I saw every
    // declaration for this family and there is none", which is false, and the
    // sentence is persisted and reused across every target page.
    expect(value.fonts.map((font) => font.family)).not.toContain('Inter');
    expect(report.unknownOriginFamilies).toContain('Inter');
    expect(report.warnings.map((w) => w.code)).toContain('malformed-font-face-rules');
  });

  it('still trusts the negative for an unrelated family on the same page', () => {
    // The precise fix, not the coarse one: one unparseable rule must not
    // suppress every system verdict page-wide.
    document.body.innerHTML =
      '<p>Body copy.</p><p>More body copy.</p><p>Yet more.</p><h1>A headline</h1>';
    withStyleSheets([
      readableSheet('https://example.com/site.css', [fontFaceRule(UNPARSEABLE_SRC_RULE)]),
    ]);

    const { capture: value, report } = okCapture({
      readStyle: makeStyleReader([
        { selector: 'p', style: { fontFamily: 'Inter, sans-serif' } },
        { selector: 'h1', style: { fontFamily: 'Georgia, serif', fontSize: '40px' } },
      ]),
      origin: 'https://example.com',
    });

    expect(report.unknownOriginFamilies).toEqual(['Inter']);
    expect(value.fonts.map((font) => [font.family, font.origin])).toEqual([['Georgia', 'system']]);
  });
});

describe('captureDocument — the two family normalisers must agree (C2)', () => {
  it('excludes an icon family spelled differently from the one the scan detected', () => {
    // `normalizeFamilyName` lowercases; `normalizeIconFamilyStem` splits
    // camelCase BEFORE lowercasing. So `AcmeGlyphs` stems to `acme glyphs`
    // and `acmeglyphs` stems to `acmeglyphs` — identity-equal families that
    // do not compare equal on the scan's key. The denylist branch already
    // compares with spaces removed; the scan-membership branch did not.
    document.body.innerHTML = `
      <p>Ordinary body copy one.</p>
      <p>Ordinary body copy two.</p>
      <p>Ordinary body copy three.</p>
      <i class="camel">\u{e900}</i><i class="camel">\u{e901}</i><i class="camel">\u{e902}</i>
      <span class="lower">Menu</span>
    `;
    const readStyle = makeStyleReader([
      { selector: 'body', style: { fontFamily: 'Inter, sans-serif' } },
      { selector: '.camel', style: { fontFamily: 'AcmeGlyphs', fontSize: '24px' } },
      { selector: '.lower', style: { fontFamily: 'acmeglyphs', fontSize: '20px' } },
    ]);

    const { capture: value, report } = okCapture({ readStyle });

    expect(value.tokens.typography.map((token) => token.family)).not.toContain('acmeglyphs');
    expect(value.scale.map((step) => step.size)).not.toContain(20);
    // Reported ONCE, under the first-seen spelling: the two spellings are one
    // family under `normalizeFamilyName`, which is what `excludedIconFamilies`
    // deduplicates on. Both were excluded; only one name is worth printing.
    expect(report.excludedIconFamilies).toEqual(['AcmeGlyphs']);
  });
});

describe('captureDocument — transfer reasons (I1)', () => {
  it('gives a local()-only face the terminal reason, not the pending one', () => {
    document.body.innerHTML = '<p>Body copy.</p><p>More body copy.</p><p>Yet more.</p>';
    withStyleSheets([
      readableSheet('https://example.com/site.css', [
        fontFaceRule({ 'font-family': 'Inter', src: 'local("Inter")', 'font-weight': '400' }),
      ]),
    ]);

    const { capture: value } = okCapture({
      readStyle: makeStyleReader([{ selector: 'p', style: { fontFamily: 'Inter, sans-serif' } }]),
      origin: 'https://example.com',
    });
    const inter = value.fonts.find((font) => font.family === 'Inter');

    // Nothing was "recorded but not fetched": there is nothing to fetch, ever.
    expect(inter?.origin).toBe('system');
    expect(inter?.sourceUrl).toBeNull();
    expect(inter?.transfer).toEqual({
      kind: 'family-name-only',
      reason: expect.stringContaining('no bytes to transfer'),
    });
    expect(inter && isTransferPending(inter)).toBe(false);
  });
});

describe('captureDocument — icon families must not travel inside a token stack (I2)', () => {
  it('strips icon entries from the persisted fallback stack', () => {
    document.body.innerHTML = '<p>Body copy.</p><p>More body copy.</p><p>Yet more.</p>';
    const readStyle = makeStyleReader([
      { selector: 'p', style: { fontFamily: 'Inter, "Font Awesome 6 Free", sans-serif' } },
    ]);

    const { capture: value } = okCapture({ readStyle });
    const body = value.tokens.typography.find((token) => token.role === 'body');

    // M4 emits this stack onto the target. On a target that has Font Awesome
    // loaded but not Inter, leaving the icon family in would render body copy
    // from an icon face — design doc §7.3's tofu failure, transplanted by the
    // capture itself.
    expect(body?.stack).toEqual(['Inter', 'sans-serif']);
    expect(JSON.stringify(value.tokens)).not.toMatch(/font awesome/i);
    expect(body?.stack.length).toBeGreaterThan(0);
  });
});

describe('captureDocument — a broken clock (I4)', () => {
  it('does not throw away every font origin because the clock returned NaN', () => {
    loadFixture('self-hosted-webfont');
    const readStyle = makeStyleReader([
      { selector: 'body', style: { fontFamily: 'system-ui, sans-serif' } },
      { selector: '#sample', style: { fontFamily: '"Typeover Test Sans", sans-serif' } },
      { selector: 'h1', style: { fontSize: '32px', fontWeight: '700' } },
    ]);

    const { capture: value, report } = okCapture({
      readStyle,
      now: () => Number.NaN,
      origin: 'https://example.com',
      documentBaseUrl: 'https://example.com/index.html',
    });

    // `NaN < budgetMs` is false, so an unguarded comparison silently skipped
    // the walk and lost all provenance to a clock fault.
    expect(report.coverage.fontFacesWalked).toBe(true);
    expect(value.fonts.map((font) => font.family)).toContain('Typeover Test Sans');
    // NaN survives JSON.stringify as `null`, and M2-7 sends this over an
    // extension message boundary where a number-typed field arriving as null
    // breaks the consumer.
    expect(Number.isFinite(report.totalMs)).toBe(true);
    expect(report.timings.every((timing) => Number.isFinite(timing.ms))).toBe(true);
    expect(JSON.parse(JSON.stringify(report)).totalMs).not.toBeNull();
    expect(report.warnings.map((w) => w.code)).toContain('unusable-clock');
    expect(report.withinBudget).toBe(false);
  });

  it('falls back to the default budget when the caller passes a non-finite one', () => {
    const readStyle = loadArticle();

    const { report } = okCapture({ readStyle, budgetMs: Number.NaN });

    expect(report.budgetMs).toBe(DEFAULT_BUDGET_MS);
  });
});

describe('captureDocument — families that name no real face (minors)', () => {
  it('does not invent a FontDescriptor for a generic CSS keyword', () => {
    document.body.innerHTML = '<p>Body copy.</p><p>More body copy.</p><p>Yet more.</p>';
    const readStyle = makeStyleReader([{ selector: 'p', style: { fontFamily: 'sans-serif' } }]);

    const { capture: value, report } = okCapture({ readStyle });

    expect(value.tokens.typography.map((token) => token.family)).toContain('sans-serif');
    expect(value.fonts).toEqual([]);
    expect(report.unknownOriginFamilies).toEqual([]);
  });

  it('does not invent a FontDescriptor for the sampler’s unknown-family sentinel', () => {
    document.body.innerHTML = '<p>Body copy.</p><p>More body copy.</p><p>Yet more.</p>';
    const readStyle = makeStyleReader([{ selector: 'p', style: { fontFamily: '   ' } }]);

    const { capture: value } = okCapture({ readStyle });

    expect(value.tokens.typography.map((token) => token.family)).toContain('unknown');
    expect(value.fonts).toEqual([]);
  });
});
