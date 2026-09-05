// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for the selector strategy (M4-2), SPEC §6.5.
//
// The standing rule on this project, from the M2-7 review and restated at the
// top of stylesheet.test.ts: WHEN A TEST ASSERTS SOMETHING IS ABSENT, VERIFY
// IT WOULD HAVE BEEN PRESENT OTHERWISE. This file's two headline assertions
// are both absence claims and both are the easy kind to make vacuous:
//
//   - "no emitted declaration touches colour, layout or spacing" passes
//     trivially against a `buildApplyRules` that returns `[]`. So the
//     property extractor is proved to SEE `color`/`margin`/`display` on a
//     hand-written stylesheet (`the extractor is not blind`), and the emitted
//     property set is asserted to be exactly the five expected names over a
//     corpus with a minimum declaration count — not merely "a subset".
//   - "the heading rule omits font-size" passes trivially against an empty
//     heading rule. So the same test asserts the four properties it DOES
//     carry, and a control asserts every other role rule carries font-size.
//
// ---------------------------------------------------------------------------
// What is checked without a parser, and why
// ---------------------------------------------------------------------------
//
// stylesheet.test.ts establishes at length that happy-dom's CSS parser is not
// trustworthy and that its declaration parser can blow up catastrophically.
// Everything structural here is therefore checked against the emitted TEXT
// with a small splitter this file owns ({@link parseEmittedRules}), which is
// exact for M4-1's output alphabet: a value that passed
// `SAFE_DECLARATION_VALUE` contains no `{`, `}`, `;` or `:`, so splitting on
// those characters cannot be confused by a value.
//
// Two places do use happy-dom deliberately, for two different engines:
//
//   - `querySelectorAll` — the SELECTOR MATCHING engine, not the CSS parser.
//     "Role rules apply to the intended elements" is a matching claim, and it
//     is cross-checked against an independent computation (tag enumeration
//     via `getElementsByTagName`) rather than against itself.
//   - `getComputedStyle` — for the inline-style and restoration-rule tests.
//     happy-dom is faithful for SOME cascade pairs and not others, and an
//     earlier version of this note got the inventory wrong in both directions
//     (it listed a pair no test turns on, and omitted one that a test does).
//     Given this project's nine vacuous tests, that inventory has to be
//     exact, so here it is — every pair below is turned on by a named test in
//     this file, and each was measured in BOTH engines (happy-dom 20.13.2 and
//     Chromium 151.0.7922.34 through a real `scripting.insertCSS` call with
//     this module's own output), 2026-09-05:
//
//       competing declarations                     hd     Chromium  test
//       ----------------------------------------------------------------
//       `*`!imp  vs  style="ff: X"                 ours   ours      inline
//       `*`!imp  vs  style="ff: X !important"      page   page      inline
//       `*`!imp  vs  #id { ff: X }                 ours   ours      specificity
//       `*`!imp  vs  .icon { ff: X }               ours   ours      M4-3
//       `*`!imp  vs  .icon { ff: X !important }    .icon  .icon     M4-3
//       `*`!imp  vs  h1 { ff: X !important }       SPLIT  h1        role/base
//
//     THE LAST ROW IS A REAL DIVERGENCE and it is pinned as its own test
//     below (`happy-dom cascade fidelity`). happy-dom does not distinguish a
//     type selector (0,0,1) from the universal selector (0,0,0): it resolves
//     that pair by SOURCE ORDER, so `h1` wins only when it is written after
//     `*`. It does implement class and id specificity correctly, which is why
//     the two M4-3 rows agree. Chromium gives `h1` in both orders (measured).
//     So `role rules beat the base rule as emitted` verifies the sheet as
//     shipped and NOT the specificity claim its name might suggest; the
//     specificity claim rests on the Chromium measurement recorded in
//     selectors.ts's header.
//
//     A SECOND DIVERGENCE, found by mutation testing rather than by reading:
//     happy-dom prefers an INHERITED `!important` value over the element's
//     own declaration, where Chromium and the spec always let a declaration
//     on the element win (inheritance is not a cascade competition). Also
//     pinned below. It is the reason the M4-3 test nests its icon inside an
//     `<h1>` — flat against `<body>`, the inherited family and the base
//     rule's family are the same string, and that bug let a mutant which
//     stripped `!important` from the base rule survive.
//
//     Two further limits, stated rather than assumed. A `<style>` tag is not
//     `insertCSS`, and the difference is real — the injected sheet sorts
//     before the page's own author sheets, so a page rule wins every tie, and
//     no test here can observe that. And happy-dom's font-SIZE cascade is not
//     usable at all for the `em` re-anchoring documented in selectors.ts
//     (measured: it reports 17px for both an `em`-sized and an absolutely
//     sized heading, where Chromium reports 34px and 28px). Both belong to
//     M4-4's e2e, against a real browser.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { TypeRole, TypeToken } from '../types/capture.js';
import {
  BASE_PROPERTIES,
  BASE_SELECTOR,
  BASE_TOKEN_PREFERENCE,
  buildApplyRules,
  buildApplyStylesheet,
  HEADING_SELECTOR_WITH_H1,
  MONO_PRESERVATION_FAMILY,
  ROLE_EMISSION_ORDER,
  ROLE_PROPERTIES,
  ROLE_SELECTORS,
} from './selectors.js';
import { buildStyleRule, buildStylesheet, isSafeSelector } from './stylesheet.js';

// ---------------------------------------------------------------------------
// Fixtures and token builders
// ---------------------------------------------------------------------------

function token(role: TypeRole, overrides: Partial<TypeToken> = {}): TypeToken {
  return {
    role,
    family: `${role} Face`,
    stack: [`${role} Face`, 'sans-serif'],
    weight: 500,
    size: 24,
    lineHeight: 1.35,
    letterSpacing: -0.012,
    sampleSelector: `.source-${role}`,
    ...overrides,
  };
}

/** One token per role — the shape `deriveTypeRoles` produces on a rich page. */
const ALL_ROLE_TOKENS: readonly TypeToken[] = [
  token('display', { family: 'Display Face', stack: ['Display Face', 'serif'], size: 64 }),
  token('heading', { family: 'Heading Face', stack: ['Heading Face', 'serif'], size: 28 }),
  token('body', { family: 'Body Face', stack: ['Body Face', 'sans-serif'], size: 17 }),
  token('mono', { family: 'Mono Face', stack: ['Mono Face', 'monospace'], size: 14 }),
  token('ui', { family: 'Ui Face', stack: ['Ui Face', 'sans-serif'], size: 13 }),
];

// ---------------------------------------------------------------------------
// Parser-free CSS structure
// ---------------------------------------------------------------------------

type EmittedRule = {
  selector: string;
  /** Declaration text exactly as emitted, `!important` included. */
  declarations: string[];
  properties: string[];
};

/**
 * Split M4-1's output into rules and property names WITHOUT a CSS parser.
 *
 * Exact for this output alphabet and only for it: `buildStyleRule` writes one
 * rule per line as `SELECTOR { prop: value; prop: value }`, and every value
 * has passed `SAFE_DECLARATION_VALUE`, which admits no `{`, `}`, `;` or `:`.
 * So none of the split characters can occur inside a value, and the split is
 * unambiguous. Proved to be non-blind by `the extractor is not blind` below —
 * without that control, every absence assertion in this file could be
 * satisfied by a function that returns nothing.
 */
function parseEmittedRules(css: string): EmittedRule[] {
  if (css.length === 0) return [];
  return css
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      const match = /^(.*?) \{ (.*) \}$/.exec(line);
      if (match === null) throw new Error(`not an emitted rule: ${line}`);
      const [, selector = '', body = ''] = match;
      const declarations = body.split('; ');
      return {
        selector,
        declarations,
        properties: declarations.map((declaration) => {
          const colon = declaration.indexOf(':');
          if (colon < 0) throw new Error(`not a declaration: ${declaration}`);
          return declaration.slice(0, colon).trim();
        }),
      };
    });
}

/** Every property name emitted anywhere in `css`, deduplicated and sorted. */
function emittedProperties(css: string): string[] {
  const seen = new Set<string>();
  for (const rule of parseEmittedRules(css)) {
    for (const property of rule.properties) seen.add(property);
  }
  return [...seen].sort();
}

/**
 * Whether a selector is `*` or a comma-separated list of bare tag names.
 *
 * This is the mechanical form of the specificity-budget claim in selectors.ts:
 * `*` is (0,0,0) and a bare tag name is (0,0,1), and nothing that raises
 * specificity — a class, an id, an attribute selector, a pseudo-class, a
 * combinator — can be spelled without a character this rejects.
 */
function isUniversalOrBareTagList(selector: string): boolean {
  return selector
    .split(',')
    .map((part) => part.trim())
    .every((part) => part === '*' || /^[a-z][a-z0-9]*$/.test(part));
}

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function parseHtml(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html');
}

/**
 * Parse a repository fixture page with its EXTERNAL SUBRESOURCE references
 * removed.
 *
 * happy-dom's `DOMParser` starts fetching a `<link rel="stylesheet">` as soon
 * as the document exists, and tests/fixtures/google-fonts/index.html points at
 * the live `fonts.googleapis.com` on purpose. That fixture's own header
 * forbids exactly this: "no test may navigate to this page and let that
 * request hit the real network and decide the outcome." Left in, this suite
 * made a real TLS request per run and printed an abort stack at teardown.
 *
 * Stripping `<link>` and `<script>` is safe for what is asserted here — no
 * role selector names either tag, and the `*` count is compared against the
 * SAME parsed document — and it keeps the unit suite hermetic.
 */
function parseFixtureHtml(html: string): Document {
  const offline = html.replace(/<link\b[^>]*>/gi, '').replace(/<script\b[\s\S]*?<\/script>/gi, '');
  return parseHtml(offline);
}

function tagsOf(selector: string): string[] {
  return selector
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '*');
}

/**
 * Elements matched by `selector`, computed WITHOUT the selector engine — by
 * enumerating each named tag. The independent second opinion that keeps the
 * matching assertions from being `querySelectorAll` agreeing with itself.
 */
function elementsByTagEnumeration(doc: Document, selector: string): Set<Element> {
  const out = new Set<Element>();
  for (const tag of tagsOf(selector)) {
    for (const element of Array.from(doc.getElementsByTagName(tag))) out.add(element);
  }
  return out;
}

/**
 * Absolute path to `tests/fixtures/`, found by walking up from the working
 * directory. `import.meta.url` is not a `file:` URL under this package's
 * happy-dom environment (measured: `fileURLToPath` throws "The URL must be of
 * scheme file"), and hard-coding a relative depth breaks the moment the suite
 * is run from the workspace root rather than the package.
 */
function findFixtureRoot(): string {
  let directory = process.cwd();
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = resolve(directory, 'tests/fixtures');
    if (existsSync(candidate)) return `${candidate}/`;
    directory = resolve(directory, '..');
  }
  throw new Error(`tests/fixtures not found above ${process.cwd()}`);
}

/** A document containing at least one element of every tag any role names. */
const REPRESENTATIVE_HTML = `<!doctype html><html><body>
  <h1>hero</h1>
  <h2>two</h2><h3>three</h3><h4>four</h4><h5>five</h5><h6>six</h6>
  <div class="title">a div styled as a headline</div>
  <p>prose <strong>bold</strong> <em>em</em> <a href="#">link</a></p>
  <ul><li>item</li></ul>
  <dl><dt>term</dt><dd>definition</dd></dl>
  <blockquote>quoted</blockquote>
  <figure><img alt="" src="#" /><figcaption>caption</figcaption></figure>
  <pre><code>code()</code></pre>
  <p><kbd>Ctrl</kbd> <samp>output</samp> <tt>teletype</tt> <var>x</var></p>
  <form>
    <label for="i">Label</label>
    <input id="i" value="v" />
    <select><option>o</option></select>
    <textarea>t</textarea>
    <button type="button">Go</button>
  </form>
  <i class="fa"></i>
  <table><tr><td>cell</td><th>head</th></tr></table>
</body></html>`;

// ---------------------------------------------------------------------------

describe('selectors', () => {
  describe('the harness itself', () => {
    it('the extractor is not blind — it reports colour, layout and spacing when they are there', () => {
      // Hand-written, NOT produced by this module: the point is to show that
      // if `buildApplyRules` ever emitted one of these, the assertions below
      // would fail rather than quietly pass.
      const hostile = 'p { color: red; margin: 0; display: flex; background-color: blue }\n';
      expect(emittedProperties(hostile)).toEqual([
        'background-color',
        'color',
        'display',
        'margin',
      ]);
    });

    it('the tag-list checker rejects everything that would raise specificity', () => {
      expect(isUniversalOrBareTagList('*')).toBe(true);
      expect(isUniversalOrBareTagList('h2, h3, h4, h5, h6')).toBe(true);
      for (const raised of [
        '.icon',
        '#hero',
        'h1.title',
        'h1:hover',
        'h1 h2',
        'h1 > h2',
        '*::before',
        '*:not(.icon)',
      ]) {
        expect(isUniversalOrBareTagList(raised)).toBe(false);
      }
      // …and accepts the one that should pass, so the loop above is not
      // rejecting everything indiscriminately.
      expect(isUniversalOrBareTagList('input')).toBe(true);
    });

    it('tag enumeration and the selector engine are genuinely two different routes', () => {
      const doc = parseHtml(REPRESENTATIVE_HTML);
      // If `getElementsByTagName` were broken the matching tests would be
      // vacuous, so pin that it finds the elements at all.
      expect(doc.getElementsByTagName('h2').length).toBe(1);
      expect(elementsByTagEnumeration(doc, 'h2, h3').size).toBe(2);
    });
  });

  describe('emitted selector grammar and the specificity budget', () => {
    const rules = buildApplyRules(ALL_ROLE_TOKENS);

    it('emits a base rule and one rule per role, base first', () => {
      // Anti-vacuity for every assertion in this describe block.
      expect(rules.length).toBe(1 + ROLE_EMISSION_ORDER.length);
      expect(rules[0]?.selector).toBe(BASE_SELECTOR);
      expect(BASE_SELECTOR).toBe('*');
    });

    it('emits rules in a fixed order — base first, then ROLE_EMISSION_ORDER', () => {
      // Pinned because M4-5 byte-compares the persisted stylesheet, and
      // because "base first" is the ordering half of the specificity
      // argument in selectors.ts's header.
      expect(ROLE_EMISSION_ORDER).toEqual(['display', 'heading', 'body', 'mono', 'ui']);
      expect(rules.map((rule) => rule.selector)).toEqual([
        BASE_SELECTOR,
        ...ROLE_EMISSION_ORDER.map((role) => ROLE_SELECTORS[role]),
      ]);
    });

    it('every emitted selector passes M4-1 isSafeSelector', () => {
      for (const rule of rules) expect(isSafeSelector(rule.selector)).toBe(true);
      expect(isSafeSelector(HEADING_SELECTOR_WITH_H1)).toBe(true);
      // Control: the check discriminates. This is the payload
      // `isSafeSelector`'s doc comment exists for.
      expect(isSafeSelector('x { } * { background: url(1) } .y')).toBe(false);
      expect(isSafeSelector('a:has(')).toBe(false);
    });

    it('every emitted selector is `*` or bare tag names — leaving (0,1,0) free for M4-3', () => {
      for (const rule of rules) {
        expect([rule.selector, isUniversalOrBareTagList(rule.selector)]).toEqual([
          rule.selector,
          true,
        ]);
      }
      expect(isUniversalOrBareTagList(HEADING_SELECTOR_WITH_H1)).toBe(true);
      for (const selector of Object.values(ROLE_SELECTORS)) {
        expect(isUniversalOrBareTagList(selector)).toBe(true);
      }
    });

    it('role selectors are mutually disjoint, so no two rules ever compete', () => {
      const seen = new Map<string, TypeRole>();
      for (const role of ROLE_EMISSION_ORDER) {
        for (const tag of tagsOf(ROLE_SELECTORS[role])) {
          expect([tag, seen.get(tag)]).toEqual([tag, undefined]);
          seen.set(tag, role);
        }
      }
      // The no-display variant must stay disjoint too — it adds `h1`, which
      // is `display`'s tag, so this only holds because the two are never
      // emitted together (asserted separately below).
      expect(tagsOf(HEADING_SELECTOR_WITH_H1)).toContain('h1');
      expect(seen.get('h1')).toBe('display');
      // Anti-vacuity: the loop actually saw a useful number of tags.
      expect(seen.size).toBeGreaterThanOrEqual(18);
    });
  });

  describe('the emitted property set is a subset of the M4-1 whitelist', () => {
    const css = buildApplyStylesheet(ALL_ROLE_TOKENS);

    it('emits exactly the five TypeToken properties and nothing else', () => {
      // Not `toContain`/`every` — an exact set, so a sixth property is a
      // failure and an empty output is also a failure.
      expect(emittedProperties(css)).toEqual([
        'font-family',
        'font-size',
        'font-weight',
        'letter-spacing',
        'line-height',
      ]);
    });

    it('emits a substantial number of declarations, so the set above is not from an empty sheet', () => {
      const rules = parseEmittedRules(css);
      expect(rules.length).toBe(6);
      const declarationCount = rules.reduce((sum, rule) => sum + rule.declarations.length, 0);
      // 1 base + 5 + 4 + 5 + 5 + 5 = 25.
      expect(declarationCount).toBe(25);
    });

    it('never emits a colour, layout or spacing property', () => {
      // Self-guard, inside the assertion rather than beside it: an absence
      // claim over an empty stylesheet is worthless, so this test refuses to
      // run against one.
      const inspected = parseEmittedRules(css);
      expect(inspected.length).toBe(6);
      expect(inspected.reduce((sum, rule) => sum + rule.declarations.length, 0)).toBe(25);

      const forbidden = [
        'color',
        'background',
        'background-color',
        'margin',
        'margin-top',
        'padding',
        'display',
        'position',
        'width',
        'height',
        'gap',
        'border',
        'text-align',
        'float',
      ];
      const emitted = new Set(emittedProperties(css));
      for (const property of forbidden)
        expect([property, emitted.has(property)]).toEqual([property, false]);
      // Second, independent route to the same claim: a text search anchored
      // at a declaration boundary (`{ ` or `; `), which would also catch a
      // property smuggled in by a value rather than by
      // {@link parseEmittedRules}. Anchored rather than a bare substring
      // because `line-height:` contains `height:` — the unanchored version
      // failed here, which is itself evidence the search has teeth.
      for (const property of forbidden) {
        expect([property, new RegExp(`[{;] ${property}:`).test(css)]).toEqual([property, false]);
      }
      // Control: the anchored search finds them in a stylesheet that has them.
      expect(/[{;] margin:/.test('p { color: red; margin: 0 }')).toBe(true);
      expect(/[{;] height:/.test('p { line-height: 1.5 }')).toBe(false);
    });

    it('M4-1 would drop a forbidden property even if this module asked for one', () => {
      // Defence in depth, and the control that makes the assertions above
      // meaningful in the other direction: it is not that colour is
      // unrepresentable, it is that it is refused.
      expect(
        buildStyleRule({ selector: 'p', declarations: [{ property: 'color', value: 'red' }] }),
      ).toBeNull();
      expect(
        buildStyleRule({
          selector: 'p',
          declarations: [
            { property: 'color', value: 'red' },
            { property: 'font-size', value: 17 },
          ],
        }),
      ).toBe('p { font-size: 17px !important }');
    });
  });

  describe('role rules apply to the intended elements', () => {
    it('matches exactly the intended elements on a representative document', () => {
      const doc = parseHtml(REPRESENTATIVE_HTML);
      const expectations: ReadonlyArray<[string, readonly string[]]> = [
        [ROLE_SELECTORS.display, ['H1']],
        [ROLE_SELECTORS.heading, ['H2', 'H3', 'H4', 'H5', 'H6']],
        [ROLE_SELECTORS.body, ['BODY', 'P', 'P', 'LI', 'DD', 'BLOCKQUOTE', 'FIGCAPTION']],
        [ROLE_SELECTORS.mono, ['PRE', 'CODE', 'KBD', 'SAMP', 'TT']],
        [ROLE_SELECTORS.ui, ['LABEL', 'INPUT', 'SELECT', 'TEXTAREA', 'BUTTON']],
      ];
      for (const [selector, expectedTags] of expectations) {
        const matched = Array.from(doc.querySelectorAll(selector));
        expect([selector, matched.map((element) => element.tagName).sort()]).toEqual([
          selector,
          [...expectedTags].sort(),
        ]);
        // Independent second opinion: the same set by tag enumeration.
        expect(new Set(matched)).toEqual(elementsByTagEnumeration(doc, selector));
      }
    });

    it('the base rule reaches every element, including form controls the UA styles', () => {
      const doc = parseHtml(REPRESENTATIVE_HTML);
      const all = Array.from(doc.querySelectorAll(BASE_SELECTOR));
      const every = Array.from(doc.getElementsByTagName('*'));
      expect(all.length).toBe(every.length);
      expect(all.length).toBeGreaterThan(25);
      for (const tag of ['input', 'button', 'select', 'textarea', 'html', 'body']) {
        expect([tag, all.includes(doc.getElementsByTagName(tag)[0] as Element)]).toEqual([
          tag,
          true,
        ]);
      }
    });

    it('no element on the representative document is matched by two role rules', () => {
      const doc = parseHtml(REPRESENTATIVE_HTML);
      const owner = new Map<Element, TypeRole>();
      for (const role of ROLE_EMISSION_ORDER) {
        for (const element of Array.from(doc.querySelectorAll(ROLE_SELECTORS[role]))) {
          expect([element.tagName, owner.get(element)]).toEqual([element.tagName, undefined]);
          owner.set(element, role);
        }
      }
      expect(owner.size).toBeGreaterThanOrEqual(20);
    });

    it('documents the known miss: a <div> styled as a headline gets no role rule', () => {
      // Not an aspiration — this is defect (1) in selectors.ts's header,
      // pinned so that a future change which fixes it has to say so here.
      const doc = parseHtml(REPRESENTATIVE_HTML);
      const divTitle = doc.querySelector('div');
      expect(divTitle).not.toBeNull();
      for (const role of ROLE_EMISSION_ORDER) {
        expect([
          role,
          Array.from(doc.querySelectorAll(ROLE_SELECTORS[role])).includes(divTitle as Element),
        ]).toEqual([role, false]);
      }
      // …and it is still reached by the base rule, which is what makes the
      // miss quiet rather than broken.
      expect(Array.from(doc.querySelectorAll(BASE_SELECTOR))).toContain(divTitle);
    });

    it('agrees with tag enumeration on every repository fixture page', () => {
      const fixtureRoot = findFixtureRoot();
      const pages: Array<[string, string]> = [];
      for (const entry of readdirSync(fixtureRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        for (const file of readdirSync(`${fixtureRoot}${entry.name}`)) {
          if (!file.endsWith('.html')) continue;
          pages.push([
            `${entry.name}/${file}`,
            readFileSync(`${fixtureRoot}${entry.name}/${file}`, 'utf8'),
          ]);
        }
      }
      // Anti-vacuity: the loop below proves nothing if the corpus is empty,
      // and the `<link>` assertion inside it proves nothing unless at least
      // one fixture actually ships a `<link>` to strip.
      expect(pages.length).toBeGreaterThanOrEqual(9);
      expect(pages.some(([, html]) => /<link\b/i.test(html))).toBe(true);

      let h1Total = 0;
      let pTotal = 0;
      for (const [name, html] of pages) {
        const doc = parseFixtureHtml(html);
        // The stripping above must actually be happening: google-fonts/
        // carries a live `<link>` and this suite must never fetch it.
        expect([name, doc.getElementsByTagName('link').length]).toEqual([name, 0]);
        h1Total += doc.getElementsByTagName('h1').length;
        pTotal += doc.getElementsByTagName('p').length;
        for (const role of ROLE_EMISSION_ORDER) {
          const selector = ROLE_SELECTORS[role];
          expect([name, role, new Set(Array.from(doc.querySelectorAll(selector)))]).toEqual([
            name,
            role,
            elementsByTagEnumeration(doc, selector),
          ]);
        }
        expect([name, doc.querySelectorAll(BASE_SELECTOR).length]).toEqual([
          name,
          doc.getElementsByTagName('*').length,
        ]);
      }
      // The fixtures are minimal pages; these are the two tags they all use,
      // and without them the per-fixture assertions above would be comparing
      // two empty sets.
      expect(h1Total).toBeGreaterThanOrEqual(9);
      expect(pTotal).toBeGreaterThanOrEqual(9);
    });
  });

  describe('author styles are overridden on a page using inline styles', () => {
    beforeEach(() => {
      document.head.innerHTML = '';
      document.body.innerHTML = '';
    });

    /** Read the resolved family of `#probe` with `css` installed as a sheet. */
    function resolveFamilyWith(css: string, inlineStyle: string, pageRule = ''): string {
      document.head.innerHTML = `<style>${pageRule}${css}</style>`;
      document.body.innerHTML = `<p id="probe" style="${inlineStyle}">text</p>`;
      const probe = document.getElementById('probe');
      if (probe === null) throw new Error('probe missing');
      return getComputedStyle(probe).fontFamily;
    }

    const importantCss = buildApplyStylesheet(ALL_ROLE_TOKENS);
    const normalCss = buildStylesheet(
      buildApplyRules(ALL_ROLE_TOKENS).map((rule) => ({ ...rule, important: false })),
    );

    it('every emitted declaration carries !important', () => {
      const rules = parseEmittedRules(importantCss);
      expect(rules.length).toBe(6);
      for (const rule of rules) {
        for (const declaration of rule.declarations) {
          expect([rule.selector, declaration.endsWith(' !important')]).toEqual([
            rule.selector,
            true,
          ]);
        }
      }
      // Control: the same check on the same rules built without `!important`
      // fails, so the assertion above is discriminating and not just true of
      // any string this module can produce.
      const withoutImportant = parseEmittedRules(normalCss);
      expect(withoutImportant.length).toBe(6);
      expect(
        withoutImportant.every((rule) =>
          rule.declarations.every((declaration) => declaration.endsWith(' !important')),
        ),
      ).toBe(false);
      expect(normalCss).not.toContain('!important');
    });

    it('beats a page inline style attribute', () => {
      expect(resolveFamilyWith(importantCss, 'font-family: PageInline')).toContain('Body Face');
      // Control: with the identical rules and identical selectors, minus
      // `!important`, the inline style wins — so the pass above is caused by
      // the importance and not by, say, source order or a happy-dom quirk.
      expect(resolveFamilyWith(normalCss, 'font-family: PageInline')).toBe('PageInline');
    });

    it('beats a page rule of far higher specificity', () => {
      const pageRule = '#probe { font-family: PageIdRule } ';
      expect(resolveFamilyWith(importantCss, '', pageRule)).toContain('Body Face');
      expect(resolveFamilyWith(normalCss, '', pageRule)).toBe('PageIdRule');
    });

    it('does NOT beat an inline !important — the limit, pinned rather than hidden', () => {
      // Recorded because a future reader must not infer a guarantee this
      // module cannot hold. Matches the Chromium insertCSS measurement in
      // selectors.ts's header (row 5).
      expect(resolveFamilyWith(importantCss, 'font-family: PageInline !important')).toBe(
        'PageInline',
      );
    });

    /**
     * The M4-3 hand-off, encoded so the header's guidance cannot drift back.
     *
     * The page is Material-Icons-shaped on purpose: Material Icons and
     * Material Symbols declare the family ON THE ELEMENT
     * (`.material-icons { font-family: "Material Icons" }`), not on
     * `::before`, so they sit squarely inside the window the base `*` rule
     * clobbers. `icon-fonts.ts` recognises them by name, so M4-3 can repair
     * them — and this is the test that says how.
     *
     * An earlier version of selectors.ts told M4-3 that a restoration rule
     * "does NOT need `!important` to beat these rules". The first two
     * assertions below are exactly that claim, and they fail against it:
     * `!important` and normal declarations are separate cascade bands and
     * specificity is compared only WITHIN a band, so a normal (0,1,0) rule
     * loses to a `*` rule at (0,0,0)-`!important`.
     *
     * happy-dom is faithful for this particular set: measured against real
     * Chromium 151.0.7922.34 through `scripting.insertCSS` with this module's
     * actual output, all four rows below agree. See the header's fidelity
     * note for the pairs where it does NOT.
     */
    function iconFamilyWith(restoration: string): string {
      const sheet = buildApplyStylesheet(ALL_ROLE_TOKENS.filter((token) => token.role !== 'mono'));
      document.head.innerHTML = `<style>.material-icons { font-family: "Material Icons" }${sheet}${restoration}</style>`;
      // The icon sits INSIDE an <h1>, which is not decoration. Mutation
      // testing caught the flat version: with the icon as a direct child of
      // <body>, the base rule's family and the inherited family are the same
      // string ("Body Face" — the base rule borrows the body token), so
      // "resolved to Body Face" could not distinguish "the base `*` rule
      // matched the span" from "the span inherited it". happy-dom made that
      // worse by resolving the inherited `!important` value from `body` over
      // the span's OWN `.material-icons` declaration (a real happy-dom bug —
      // inheritance is not a cascade competition — pinned in the fidelity
      // block below), which let a mutant that stripped `!important` from the
      // base rule survive. Nesting inside <h1> makes the inherited value
      // "Display Face" instead, so the two causes have different answers.
      document.body.innerHTML =
        '<h1 id="hero">hero <span id="icon" class="material-icons">home</span></h1>';
      return getComputedStyle(document.getElementById('icon') as Element).fontFamily;
    }

    it('an M4-3 restoration rule must be !important — a normal one loses at any specificity', () => {
      // Baseline: the base rule clobbers the icon family. Without this the
      // rest of the test could not tell "repaired" from "never broken".
      expect(iconFamilyWith('')).toContain('Body Face');
      // …and it is the base rule that did it, not inheritance from the <h1>.
      expect(iconFamilyWith('')).not.toContain('Display Face');
      expect(getComputedStyle(document.getElementById('hero') as Element).fontFamily).toContain(
        'Display Face',
      );
      // The claim the header used to make. It is false.
      expect(iconFamilyWith('.material-icons { font-family: "Material Icons" }')).toContain(
        'Body Face',
      );
      // The truth: same selector, same specificity, `!important` added.
      expect(
        iconFamilyWith('.material-icons { font-family: "Material Icons" !important }'),
      ).toContain('Material Icons');
    });

    it('adding a *:not() rule excludes nothing while the base rule still matches', () => {
      // The other half of the same correction: `*:not(.material-icons)` does
      // not MATCH an icon element, so appending it leaves `*` as the only
      // matching rule. Excluding an element from the base rule is a REWRITE
      // of BASE_SELECTOR (an M4-4 change), not a layer M4-3 can add.
      expect(
        iconFamilyWith('*:not(.material-icons) { font-family: "Body Face" !important }'),
      ).toContain('Body Face');
      expect(
        iconFamilyWith('*:not(.material-icons) { font-family: "Body Face" !important }'),
      ).not.toContain('Material Icons');
    });

    it('role rules beat the base rule AS EMITTED', () => {
      // Deliberately named "as emitted", not "on specificity". In happy-dom
      // this passes because `h1` is emitted after `*` — it does not
      // distinguish (0,0,1) from (0,0,0) and falls back to source order (see
      // the fidelity pin below). Chromium resolves the same pair on
      // specificity, in either order (measured, selectors.ts header). What
      // this test therefore proves is that the sheet THIS MODULE SHIPS
      // resolves correctly, which is the shippable claim.
      document.head.innerHTML = `<style>${importantCss}</style>`;
      document.body.innerHTML = '<h1 id="h">hero</h1><p id="p">prose</p>';
      const heroFamily = getComputedStyle(document.getElementById('h') as Element).fontFamily;
      const proseFamily = getComputedStyle(document.getElementById('p') as Element).fontFamily;
      expect(heroFamily).toContain('Display Face');
      expect(proseFamily).toContain('Body Face');
      // Anti-vacuity: the base rule's family is a third, distinct value, so
      // "the role rule won" is a real observation.
      expect(heroFamily).not.toContain('Body Face');
      // And the emission order this depends on is itself pinned, so a change
      // that moved the base rule last would fail here AND in the ordering
      // test rather than silently inverting the sheet.
      expect(importantCss.indexOf('h1 {')).toBeGreaterThan(importantCss.indexOf('* {'));
    });
  });

  describe('happy-dom cascade fidelity', () => {
    // The same tactic stylesheet.test.ts uses for the CSS parser: pin the
    // engine's behaviour where this file relies on it, so a happy-dom upgrade
    // that changes any of it fails HERE and forces the analysis in the header
    // to be redone rather than silently invalidated.
    beforeEach(() => {
      document.head.innerHTML = '';
      document.body.innerHTML = '';
    });

    function winner(css: string, html: string, id: string): string {
      document.head.innerHTML = `<style>${css}</style>`;
      document.body.innerHTML = html;
      return getComputedStyle(document.getElementById(id) as Element).fontFamily;
    }

    it('resolves type-vs-universal by source order, where Chromium uses specificity', () => {
      const span = '<h1 id="t">x</h1>';
      expect(
        winner('* { font-family: Base !important } h1 { font-family: Role !important }', span, 't'),
      ).toBe('Role');
      // THE DIVERGENCE. Chromium answers `Role` here too (measured).
      expect(
        winner('h1 { font-family: Role !important } * { font-family: Base !important }', span, 't'),
      ).toBe('Base');
    });

    it('resolves class and id specificity correctly, in either order', () => {
      const icon = '<span id="t" class="icon">x</span>';
      expect(
        winner('.icon { font-family: C !important } * { font-family: Base !important }', icon, 't'),
      ).toBe('C');
      expect(
        winner('* { font-family: Base !important } .icon { font-family: C !important }', icon, 't'),
      ).toBe('C');
      expect(
        winner('#t { font-family: I !important } * { font-family: Base !important }', icon, 't'),
      ).toBe('I');
    });

    it("prefers an inherited !important value over an element's own declaration — a BUG", () => {
      // Chromium (and the spec) resolve this the other way: inheritance is
      // not a cascade competition, so a declaration on the element always
      // beats an inherited value however important. happy-dom gets it wrong,
      // which is why the M4-3 test above nests its icon inside an <h1> whose
      // inherited family differs from the base rule's.
      document.head.innerHTML =
        '<style>.icon { font-family: Own } body { font-family: Inherited !important }</style>';
      document.body.innerHTML = '<span id="t" class="icon">x</span>';
      expect(getComputedStyle(document.getElementById('t') as Element).fontFamily).toBe(
        'Inherited',
      );
    });

    it('respects the importance band over specificity', () => {
      const icon = '<span id="t" class="icon">x</span>';
      // A more specific NORMAL declaration loses to a less specific important
      // one. This is the fact the M4-3 hand-off turns on, and it agrees with
      // Chromium (measured).
      expect(winner('* { font-family: Base !important } .icon { font-family: C }', icon, 't')).toBe(
        'Base',
      );
      expect(winner('* { font-family: Base !important } #t { font-family: I }', icon, 't')).toBe(
        'Base',
      );
    });
  });

  describe('the base rule', () => {
    it('carries font-family and nothing else', () => {
      const [base] = parseEmittedRules(buildApplyStylesheet(ALL_ROLE_TOKENS));
      expect(base?.selector).toBe('*');
      expect(base?.properties).toEqual(['font-family']);
      expect(BASE_PROPERTIES).toEqual(['font-family']);
      // Anti-vacuity: the token the base rule was built from has a weight, a
      // size, a line-height and a letter-spacing that all differ from any
      // default, so their absence above is a choice and not an accident of
      // the fixture.
      const bodyToken = ALL_ROLE_TOKENS.find((candidate) => candidate.role === 'body');
      expect(bodyToken).toMatchObject({ weight: 500, size: 17, lineHeight: 1.35 });
      const bodyRule = parseEmittedRules(buildApplyStylesheet(ALL_ROLE_TOKENS)).find(
        (rule) => rule.selector === ROLE_SELECTORS.body,
      );
      expect(bodyRule?.properties).toEqual([
        'font-family',
        'font-weight',
        'font-size',
        'line-height',
        'letter-spacing',
      ]);
    });

    it('borrows the body family, and falls back in a documented order', () => {
      expect(BASE_TOKEN_PREFERENCE).toEqual(['body', 'heading', 'display', 'ui', 'mono']);
      const familyOfBase = (tokens: readonly TypeToken[]): string | undefined =>
        parseEmittedRules(buildApplyStylesheet(tokens))[0]?.declarations[0];

      expect(familyOfBase(ALL_ROLE_TOKENS)).toContain('Body Face');
      expect(familyOfBase(ALL_ROLE_TOKENS.filter((t) => t.role !== 'body'))).toContain(
        'Heading Face',
      );
      expect(
        familyOfBase(ALL_ROLE_TOKENS.filter((t) => t.role !== 'body' && t.role !== 'heading')),
      ).toContain('Display Face');
      expect(familyOfBase([token('ui', { stack: ['Only Ui'] })])).toContain('Only Ui');
      expect(familyOfBase([token('mono', { stack: ['Only Mono'] })])).toContain('Only Mono');
    });

    it('emits nothing at all for an empty token list', () => {
      expect(buildApplyRules([])).toEqual([]);
      expect(buildApplyStylesheet([])).toBe('');
      // Control: one token is enough to produce a sheet, so the emptiness
      // above is caused by the absent tokens.
      expect(buildApplyStylesheet([token('body')]).length).toBeGreaterThan(0);
    });
  });

  describe('the heading rule', () => {
    it('omits font-size, and carries the four size-relative properties instead', () => {
      const rules = parseEmittedRules(buildApplyStylesheet(ALL_ROLE_TOKENS));
      const heading = rules.find((rule) => rule.selector === ROLE_SELECTORS.heading);
      expect(heading?.properties).toEqual([
        'font-family',
        'font-weight',
        'line-height',
        'letter-spacing',
      ]);
      // Control: every other role rule DOES carry font-size, so the omission
      // is specific to `heading` rather than a property that never appears.
      for (const role of ROLE_EMISSION_ORDER) {
        if (role === 'heading') continue;
        const rule = rules.find((candidate) => candidate.selector === ROLE_SELECTORS[role]);
        expect([role, rule?.properties.includes('font-size')]).toEqual([role, true]);
      }
      expect(ROLE_PROPERTIES.heading).not.toContain('font-size');
    });

    it('claims h1 only when the capture has no display tier', () => {
      const withDisplay = parseEmittedRules(buildApplyStylesheet(ALL_ROLE_TOKENS)).map(
        (rule) => rule.selector,
      );
      expect(withDisplay).toContain(ROLE_SELECTORS.heading);
      expect(withDisplay).not.toContain(HEADING_SELECTOR_WITH_H1);
      expect(withDisplay).toContain(ROLE_SELECTORS.display);

      const withoutDisplay = parseEmittedRules(
        buildApplyStylesheet(ALL_ROLE_TOKENS.filter((t) => t.role !== 'display')),
      ).map((rule) => rule.selector);
      expect(withoutDisplay).toContain(HEADING_SELECTOR_WITH_H1);
      expect(withoutDisplay).not.toContain(ROLE_SELECTORS.display);

      // And it really does reach the h1 in that configuration.
      const doc = parseHtml(REPRESENTATIVE_HTML);
      expect(Array.from(doc.querySelectorAll(HEADING_SELECTOR_WITH_H1)).length).toBe(6);
      expect(Array.from(doc.querySelectorAll(ROLE_SELECTORS.heading)).length).toBe(5);
    });
  });

  describe('monospace preservation', () => {
    const monoSelector = ROLE_SELECTORS.mono;

    it('falls back to the CSS generic when the capture has no mono token', () => {
      const css = buildApplyStylesheet(ALL_ROLE_TOKENS.filter((t) => t.role !== 'mono'));
      const rule = parseEmittedRules(css).find((candidate) => candidate.selector === monoSelector);
      expect(rule?.declarations).toEqual([`font-family: ${MONO_PRESERVATION_FAMILY} !important`]);
      // Emitted as a BARE identifier: `font-family: "monospace"` names a font
      // literally called "monospace" and silently resolves to nothing.
      expect(css).toContain('font-family: monospace !important');
      expect(css).not.toContain('"monospace"');
    });

    it('uses the captured mono family when there is one — the control for the fallback', () => {
      const css = buildApplyStylesheet(ALL_ROLE_TOKENS);
      const rule = parseEmittedRules(css).find((candidate) => candidate.selector === monoSelector);
      expect(rule?.properties).toEqual([
        'font-family',
        'font-weight',
        'font-size',
        'line-height',
        'letter-spacing',
      ]);
      expect(rule?.declarations[0]).toBe('font-family: "Mono Face", monospace !important');
      expect(css).not.toContain('font-family: monospace !important');
    });

    it('is not emitted when there is no base rule to repair', () => {
      expect(buildApplyStylesheet([])).toBe('');
    });
  });

  describe('determinism', () => {
    it('is a pure function of the SET of roles, not of token order', () => {
      const forward = buildApplyStylesheet(ALL_ROLE_TOKENS);
      const reversed = buildApplyStylesheet([...ALL_ROLE_TOKENS].reverse());
      expect(reversed).toBe(forward);
      expect(buildApplyStylesheet(ALL_ROLE_TOKENS)).toBe(forward);
      // Anti-vacuity: the string is substantial, so byte-equality is a real
      // claim about a real stylesheet.
      expect(forward.length).toBeGreaterThan(400);
    });

    it('takes the first token of a duplicated role', () => {
      const css = buildApplyStylesheet([
        token('body', { stack: ['First Body'] }),
        token('body', { stack: ['Second Body'] }),
      ]);
      expect(css).toContain('"First Body"');
      expect(css).not.toContain('Second Body');
    });

    it('ignores a role this module does not know', () => {
      const alien = { ...token('body'), role: 'toString' as unknown as TypeRole };
      expect(buildApplyRules([alien])).toEqual([]);
      // Control: the same token with a real role produces rules, so the
      // emptiness is the unknown role and not the token shape.
      expect(buildApplyRules([token('body')]).length).toBeGreaterThan(0);
    });
  });
});
