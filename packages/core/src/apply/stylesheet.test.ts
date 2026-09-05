// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for injection-safe CSS generation (M4-1), design doc §7.1.
//
// The standing rule on this project, from the M2-7 review: WHEN A TEST ASSERTS
// SOMETHING IS ABSENT, REJECTED OR ESCAPED, VERIFY IT WOULD HAVE BEEN PRESENT,
// ACCEPTED OR UNESCAPED OTHERWISE. Almost everything this module does is a
// refusal, so nearly every test below is a PAIR: the refusal, and a control
// that differs in exactly the one thing the refusal is supposed to turn on.
// The failures those pairs exist to catch:
//
//   - `serializeDeclaration` returning `null` unconditionally would satisfy
//     every drop assertion on its own. Each drop test is paired with an
//     accept.
//   - An escaping test that only ever feeds the UNESCAPED form of an attack
//     proves the parser splits, not that the escaper works. Every escape test
//     asserts BOTH: the raw payload splits the stylesheet, and the emitted one
//     does not.
//   - The fuzz suite counts how many of its cases were actually hostile (the
//     raw form escapes) and fails if that count collapses — a generator that
//     stopped producing dangerous names would otherwise pass forever.
//
// ---------------------------------------------------------------------------
// Is happy-dom's CSS parser trustworthy here? No — but its unfaithfulness
// runs in the safe direction, and that was established, not assumed.
// ---------------------------------------------------------------------------
//
// The verification for this task requires asserting generated CSS by PARSING
// it with `CSSStyleSheet.replaceSync` rather than by string matching. This
// package's test environment is happy-dom (vitest.config.ts), whose CSS parser
// is not a conformant CSS tokenizer. Trusting it silently would risk exactly
// the "green but meaningless" suite this project has shipped before, so the
// same corpus was run under happy-dom 20.13.2 and under real Chromium (the
// repo's own Playwright 1.62.1 build, `chromium.launch()` +
// `page.evaluate`, 2026-09-05). Rule counts:
//
//   case                                      Chromium   happy-dom
//   --------------------------------------------------------------------
//   `"…"` with a raw `"` payload (the attack)            3            3
//   the same payload `\"`-escaped                        1            3
//   the same payload with only `"` hex-escaped           1            3
//   the same payload fully hex-escaped (what we emit)    1            1
//   raw newline + `}` payload                            3            3
//   `"Int\a er; } * { … } .y {"` (hex newline)           1            3
//   `font-size: 1e-7px`                                accepted    dropped
//
// An earlier version of this comment drew the wrong conclusion from that
// table, and review caught it. It said: happy-dom SPLITS on raw `;`/`{`/`}`
// regardless of quoting, so its rule count is ">= Chromium's, never <", so a
// green test here is strictly stronger than the verification asks. The first
// clause is true. THE SECOND IS FALSE, and it was the suite's entire
// justification for using happy-dom at all. Counterexamples, measured the same
// way (Chromium 151 / happy-dom 20.13.2, 2026-09-05):
//
//   css                                              Chromium   happy-dom
//   ---------------------------------------------------------------------
//   `.a { font-family: "{" } .b { color: red }`           2           1
//   `.a[title="}"] { color: red } .b { color: blue }`     2           1
//   `@import "x"; .a { color: red } .b { color: blue }`   2           1
//   `<!-- .a { color: red } --> .b { color: blue }`       2           1
//
// A raw `{` inside a string makes happy-dom swallow the FOLLOWING rule — the
// under-counting direction, which is exactly the direction that could hide an
// escape. There is no general "happy-dom is conservative" property to lean on.
//
// The conclusion survives; the reasoning had to be replaced with a narrower
// and checkable one:
//
//   1. THE MODULE'S OUTPUT ALPHABET CONTAINS NO RAW `{`, `[`, `@` OR `<` —
//      the four constructs happy-dom under-counts on. It cannot: those code
//      points are outside `isVerbatimInString`'s alphabet inside a string and
//      outside `SAFE_SELECTOR`'s outside one, and both facts are asserted
//      directly, without a parser, by `SAFE_DECLARATION_VALUE` and
//      `expectNoRawStructure` on every generated case. `"\7b "` — what this
//      module actually emits for `{` — parses to 2 rules in BOTH engines
//      (pinned below). The escaping is what closes the gap; happy-dom's
//      general behaviour does not.
//   2. Verified rather than argued: all 1942 rules this module generates from
//      the 2000-case hostile corpus were replayed in real Chromium. The two
//      parsers disagreed ZERO times, and Chromium reported exactly one rule
//      with exactly `font-family` every time.
//
// So a parse-based assertion here is trustworthy for THIS module's output
// specifically, and for nothing else. Anything the module does not emit — a
// raw payload, a naive interpolation — must not be judged by happy-dom, which
// is why the anti-vacuity counter below is structural and why the C1 selector
// tests are parser-free.
//
// happy-dom's VALUE normalisation is separately untrustworthy (it returns
// `Inter` for `"Inter"` but the raw `"\41 BC"`, quotes included, for a string
// containing an escape), so no test below asserts a value by reading it back
// out of the parsed rule. Values are checked against the emitted text and
// round-tripped through `unescapeCssString`, an independent implementation of
// CSS Syntax §4.3.7 written in this file — the same tactic encode.test.ts uses
// when it checks base64 against Node's `Buffer` rather than against itself.
//
// A THIRD happy-dom defect shaped this file. Its DECLARATION parser — not
// `replaceSync` — backtracks catastrophically on some hostile inputs. The
// earlier version of this note blamed `replaceSync`, which review corrected;
// re-measured here on
// `.t { font-family: "Inter</style>\r</style>url(\udfff" }`:
//
//   replaceSync            0 ms      (1 rule)
//   reading `rule.style`   67281 ms  (0 declarations)
//
// The cost is paid the moment anything touches `CSSStyleRule.style`, which
// `parse()` below does to read property names — and review measured the same
// blow-up through `el.style.cssText` (42 s) and `getComputedStyle` (143 s). An
// unclosed `url(` seems to be the trigger. That is why the fuzz suite counts
// hostility structurally instead of feeding 2000 raw payloads through
// `parse()`, and why real-parser breadth lives in the hand-checked `curated
// escape corpus`. It does not affect what this module emits: our output
// contains no `(` and no `<` at all, and 2000 generated outputs parse in
// milliseconds.
//
// The divergences are PINNED as tests below (`happy-dom parser fidelity`), so
// a happy-dom upgrade that changes any of them fails here and forces this
// analysis to be redone rather than silently invalidating it.
import { describe, expect, it } from 'vitest';
import type { TypeToken } from '../types/capture.js';
import {
  buildDeclarations,
  buildStyleRule,
  buildStylesheet,
  declarationsForTypeToken,
  isSafeSelector,
  isWhitelistedProperty,
  MAX_FAMILY_NAME_LENGTH,
  MAX_FONT_FAMILY_STACK,
  MAX_FONT_SETTINGS,
  quoteCssString,
  SAFE_DECLARATION_VALUE,
  serializeDeclaration,
  WHITELISTED_PROPERTIES,
} from './stylesheet.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** design doc §7.1's exact payload, and the acceptance criterion's. */
const PAYLOAD = '"; } * { background: url(x) } .y {';

type ParsedRule = { selector: string; properties: string[] };

/**
 * Parse CSS with the environment's real `CSSStyleSheet` and report structure.
 *
 * `style` is read defensively because an escape does not have to land in a
 * style rule: `"…"; } @media screen { * { … } } .e {` escapes into a
 * `CSSMediaRule`, which has no `style` at all. Treating that as zero
 * declarations under a `@media` selector keeps the RULE COUNT — the number
 * every assertion here actually turns on — honest, where a crash or a silent
 * skip would not.
 */
function parse(cssText: string): ParsedRule[] {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(cssText);
  return Array.from(sheet.cssRules).map((rule) => {
    const styleRule = rule as CSSStyleRule;
    const properties: string[] = [];
    const style: CSSStyleDeclaration | undefined = styleRule.style;
    if (style !== undefined) {
      for (let index = 0; index < style.length; index += 1) properties.push(style.item(index));
    }
    return { selector: styleRule.selectorText ?? `<${rule.constructor.name}>`, properties };
  });
}

/**
 * Rule count only, WITHOUT touching `CSSStyleRule.style`.
 *
 * Separate from {@link parse} because reading `.style` is what triggers
 * happy-dom's catastrophic declaration parser (67 s on one 30-character name;
 * see the header). Every assertion that only needs structure uses this, so a
 * pathological input costs milliseconds instead of a minute.
 */
function countRules(cssText: string): number {
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(cssText);
  return sheet.cssRules.length;
}

/**
 * CSS Syntax §4.3.7 "consume an escaped code point", implemented independently
 * of stylesheet.ts so a round-trip assertion cannot be satisfied by an escaper
 * that is merely self-consistent. Takes the quoted form and returns the string
 * a conformant tokenizer would produce.
 */
function unescapeCssString(quoted: string): string {
  if (!quoted.startsWith('"') || !quoted.endsWith('"') || quoted.length < 2) {
    throw new Error(`not a quoted CSS string: ${quoted}`);
  }
  const body = quoted.slice(1, -1);
  let out = '';
  let index = 0;
  while (index < body.length) {
    const character = body.charAt(index);
    if (character !== '\\') {
      out += character;
      index += 1;
      continue;
    }
    index += 1;
    let hex = '';
    while (index < body.length && hex.length < 6 && /[0-9a-fA-F]/.test(body.charAt(index))) {
      hex += body.charAt(index);
      index += 1;
    }
    if (hex.length === 0) {
      // `\` followed by a non-hex code point escapes that code point literally.
      out += body.charAt(index);
      index += 1;
      continue;
    }
    // A single following whitespace is consumed as the escape's terminator —
    // and is consumed even after a full six digits (verified in Chromium).
    if (index < body.length && /\s/.test(body.charAt(index))) index += 1;
    const codePoint = Number.parseInt(hex, 16);
    const isSurrogate = codePoint >= 0xd800 && codePoint <= 0xdfff;
    out +=
      codePoint === 0 || isSurrogate || codePoint > 0x10ffff
        ? '\uFFFD'
        : String.fromCodePoint(codePoint);
  }
  return out;
}

/**
 * Assert that `cssText` contains no code point outside the alphabet this
 * module is allowed to emit.
 *
 * Parser-independent: whatever any tokenizer thinks, text drawn only from this
 * set contains no `<`, `>`, `'`, `@`, `/`, `(`, `)`, `#`, C0 control, or
 * newline other than the rule separator, and the only `"` and `\` are the ones
 * `SAFE_DECLARATION_VALUE` accounts for. This is the assertion that survives
 * happy-dom being wrong.
 */
function expectNoRawStructure(cssText: string): void {
  const offenders = [...cssText].filter(
    (character) => !/[A-Za-z0-9 \n,.:;{}!"\\+_-]/.test(character),
  );
  expect(offenders, `unexpected code points in emitted CSS: ${JSON.stringify(offenders)}`).toEqual(
    [],
  );
}

/** A rule carrying exactly one family name, the shape most tests need. */
function familyRule(family: string): string | null {
  return buildStyleRule({
    selector: '.t',
    declarations: [{ property: 'font-family', value: [family] }],
  });
}

/** The same family name interpolated raw — what a naive implementation emits. */
function naiveFamilyRule(family: string): string {
  return `.t { font-family: "${family}" !important }`;
}

// ---------------------------------------------------------------------------
// Deterministic PRNG for the fuzz suite (zero runtime deps, and no dev
// dependency either — `guard:core:zero-deps` forbids the first and a fuzzing
// library would be a second thing to trust).
// ---------------------------------------------------------------------------

/**
 * mulberry32. Chosen because it is eight lines, has no state beyond a uint32,
 * and is reproducible across engines — the only properties a corpus generator
 * needs. Not cryptographic and not required to be.
 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The seed is fixed so a failure is reproducible by re-running the suite, and
 * overridable so a failure found under a different seed can be replayed
 * exactly. Every fuzz assertion embeds the seed and the offending input in its
 * message — a fuzz failure nobody can reproduce is a flake, not a finding.
 */
const { TYPEOVER_FUZZ_SEED } = process.env;
const FUZZ_SEED = Number(TYPEOVER_FUZZ_SEED ?? 0x5eed1234);
const FUZZ_CASES = 2000;

/**
 * Fragments with a real chance of terminating a string, a declaration or a
 * block in SOME parser. Assembled at random rather than used whole, so the
 * corpus explores partial and interleaved payloads (a lone `"` mid-name, a `}`
 * with no matching `{`, a backslash immediately before the closing quote)
 * rather than only the one payload from the design doc.
 */
const HOSTILE_FRAGMENTS = [
  '"',
  '\\',
  '\\"',
  '\\\\',
  ';',
  '{',
  '}',
  ':',
  '/*',
  '*/',
  'url(',
  ')',
  '@import',
  '!important',
  '</style>',
  '<!--',
  '-->',
  '\n',
  '\r',
  '\f',
  '\t',
  '\u0000',
  '\u2028',
  '\u2029',
  '\u007f',
  '\ud800', // lone high surrogate
  '\udfff', // lone low surrogate
  '\u00a0',
  'expression(',
  PAYLOAD,
  'Inter',
  'Helvetica Neue',
  ' ',
  'a',
  '41',
  '\\41',
  '\\22 ',
  '\\0000',
  '😀',
  'ヒラギノ角ゴ',
];

function generateHostileFamily(random: () => number): string {
  const parts = 1 + Math.floor(random() * 6);
  let out = '';
  for (let index = 0; index < parts; index += 1) {
    if (random() < 0.15) {
      // A raw code point anywhere in the BMP, including ranges no fragment
      // list would think to include.
      out += String.fromCharCode(Math.floor(random() * 0x10000));
      continue;
    }
    const fragment = HOSTILE_FRAGMENTS[Math.floor(random() * HOSTILE_FRAGMENTS.length)];
    out += fragment ?? 'a';
  }
  return out;
}

// ---------------------------------------------------------------------------
// stylesheet escaping — the security suite
// ---------------------------------------------------------------------------

describe('stylesheet escaping', () => {
  describe('the design doc §7.1 payload', () => {
    it('escapes into a single rule that a CSS parser reads as one declaration', () => {
      const css = familyRule(PAYLOAD);
      expect(css).not.toBeNull();
      const rules = parse(css as string);
      expect(rules).toHaveLength(1);
      expect(rules[0]?.selector).toBe('.t');
      expect(rules[0]?.properties).toEqual(['font-family']);
    });

    it('CONTROL: the same payload interpolated raw escapes the rule', () => {
      // Without this, the assertion above proves only that a benign string
      // parses to one rule. Here the identical family name, emitted the way a
      // naive implementation would, produces the `* { background: url(x) }`
      // rule on the target origin — the actual vulnerability.
      const rules = parse(naiveFamilyRule(PAYLOAD));
      expect(rules.length).toBeGreaterThan(1);
      expect(rules.map((rule) => rule.selector)).toContain('*');
      expect(rules.flatMap((rule) => rule.properties)).toContain('background-image');
    });

    it('emits no raw structural code point at all', () => {
      expectNoRawStructure(familyRule(PAYLOAD) as string);
    });

    it('round-trips the payload through an independent CSS unescaper', () => {
      // The escaper must be safe AND correct: a serialiser that emitted `""`
      // for anything scary would pass every assertion above.
      expect(unescapeCssString(quoteCssString(PAYLOAD))).toBe(PAYLOAD);
    });
  });

  describe('quoteCssString', () => {
    it('emits the verbatim alphabet unchanged', () => {
      expect(quoteCssString('Helvetica Neue 3.5_a+b-c')).toBe('"Helvetica Neue 3.5_a+b-c"');
    });

    it('hex-escapes the quote and the backslash rather than backslash-escaping them', () => {
      // The choice the whole design turns on. `\"` and `\\` are correct CSS;
      // they are not emitted, because a `\`-escaped string is the construct
      // naive and conformant parsers disagree about.
      const escaped = quoteCssString('a"b\\c');
      expect(escaped).toBe('"a\\22 b\\5c c"');
      expect(escaped).not.toContain('\\"');
      expect(escaped).not.toContain('\\\\');
      expect(unescapeCssString(escaped)).toBe('a"b\\c');
    });

    it('escapes newlines, which would otherwise abandon the string mid-rule', () => {
      // A raw LF in a CSS string is a parse error: the tokenizer emits a
      // <bad-string> and resumes in normal mode, so the following `}` closes
      // the rule. Verified in Chromium (3 rules) — see the header table.
      const family = 'Int\ner; } * { background: url(x) } .y {';
      const css = familyRule(family) as string;
      expect(css).not.toContain('\n');
      expect(parse(css)).toHaveLength(1);
      expect(parse(naiveFamilyRule(family)).length).toBeGreaterThan(1);
    });

    it('escapes every hazard the alphabet excludes', () => {
      for (const hazard of ['<', '>', "'", '&', '(', ')', '/', ',', '#', '@', '{', '}', ';', ':']) {
        const escaped = quoteCssString(`a${hazard}b`);
        expect(escaped, hazard).not.toContain(hazard);
        expect(unescapeCssString(escaped), hazard).toBe(`a${hazard}b`);
      }
    });

    it('cannot emit a </style> sequence', () => {
      // Not reachable through `insertCSS`, which never sees an HTML parser,
      // but free from the alphabet and load-bearing the day this text lands in
      // a <style> element. NO SUCH ELEMENT EXISTS TODAY: this used to say
      // "inside M4-5's shadow host", and M4-5 is revert, which adds no DOM at
      // all. The shadow host is the revert pill (M5-2, unbuilt).
      const escaped = quoteCssString('x</style><script>alert(1)</script>');
      expect(escaped).not.toContain('<');
      expect(escaped).not.toContain('>');
      expect(unescapeCssString(escaped)).toBe('x</style><script>alert(1)</script>');
    });

    it('terminates every hex escape with a space, so an adjacent hex digit is not absorbed', () => {
      // `"\41BC"` is U+41BC, not `ABC` — confirmed in Chromium. The escape for
      // `"` here is immediately followed by `B`, a hex digit.
      const escaped = quoteCssString('"BC');
      expect(escaped).toBe('"\\22 BC"');
      expect(unescapeCssString(escaped)).toBe('"BC');
    });

    it('preserves a real space that follows an escaped character', () => {
      // The other half of §4.3.7: the terminator space is consumed even after
      // six digits, so a name's own space must survive as a second space.
      const escaped = quoteCssString('" B');
      expect(escaped).toBe('"\\22  B"');
      expect(unescapeCssString(escaped)).toBe('" B');
    });

    it('escapes C0 controls, DEL and NUL', () => {
      const escaped = quoteCssString('a\u0000b\u0007c\u007fd');
      expect(escaped).toBe('"a\\0 b\\7 c\\7f d"');
      // A `\0` escape resolves to U+FFFD per §4.3.7 — a NUL cannot smuggle a
      // NUL through, which is the point.
      expect(unescapeCssString(escaped)).toBe('a\uFFFDb\u0007c\u007fd');
    });

    it('escapes U+2028/U+2029, which are not CSS newlines but are JS ones', () => {
      const escaped = quoteCssString('a\u2028b\u2029c');
      expect(escaped).toBe('"a\\2028 b\\2029 c"');
      expect(unescapeCssString(escaped)).toBe('a\u2028b\u2029c');
    });

    it('escapes a lone surrogate, which a conformant parser then folds to U+FFFD', () => {
      const escaped = quoteCssString('a\ud800b');
      expect(escaped).toBe('"a\\d800 b"');
      // Mangled, not escaped-from: the name will match no font, but it cannot
      // leave the string. Verified in Chromium: `"\d800 x"` renders `"\uFFFDx"`.
      expect(unescapeCssString(escaped)).toBe('a\uFFFDb');
    });

    it('escapes astral code points as a single escape, not as two surrogates', () => {
      expect(quoteCssString('a😀b')).toBe('"a\\1f600 b"');
      expect(unescapeCssString(quoteCssString('a😀b'))).toBe('a😀b');
    });

    it('escapes non-ASCII family names losslessly', () => {
      const family = 'ヒラギノ角ゴ';
      const escaped = quoteCssString(family);
      expect(escaped).toMatch(/^"(?:\\[0-9a-f]{1,6} )+"$/);
      expect(unescapeCssString(escaped)).toBe(family);
    });
  });

  describe('SAFE_DECLARATION_VALUE — gate 3, tested directly', () => {
    // Gate 3 is redundant with correct serialisers, so deleting the CALL is a
    // mutation nothing catches (recorded in the mutation table). Weakening the
    // GRAMMAR is a different and much more likely edit, and these assertions
    // are what catch that: without them the regex could be relaxed to `/.*/`
    // and the third gate would silently become a no-op.
    it('accepts exactly the shapes the serialisers produce', () => {
      for (const value of [
        '"Inter"',
        '"Helvetica Neue", "Arial", sans-serif',
        '"\\22 \\3b  \\7d "',
        '700',
        '16.5px',
        '-0.02em',
        '1.5',
        'normal',
        '"liga" 1, "kern" 0',
        '',
      ]) {
        expect(SAFE_DECLARATION_VALUE.test(value), value).toBe(true);
      }
    });

    it('rejects anything that could end a declaration, a block or a string', () => {
      for (const value of [
        '"Inter"; } * { background: url(x) } .y { "',
        'red; color: blue',
        'url(https://attacker.example/)',
        '"a" ; "b"',
        '"unterminated',
        'a" b',
        '"a\\"b"',
        '"a\\zz b"', // a backslash escape that is not a well-formed hex escape
        '"a\\41"', // hex escape with no terminating space
        '"a\nb"',
        '"a<b"',
        "'a'",
        '"a(b)"',
        '"a:b"',
        '"a{b"',
        '\u0000',
      ]) {
        expect(SAFE_DECLARATION_VALUE.test(value), JSON.stringify(value)).toBe(false);
      }
    });
  });

  describe('the property whitelist', () => {
    it('accepts exactly the eight properties design doc §7.1 names', () => {
      expect([...WHITELISTED_PROPERTIES]).toEqual([
        'font-family',
        'font-weight',
        'font-size',
        'line-height',
        'letter-spacing',
        'font-style',
        'font-feature-settings',
        'font-variation-settings',
      ]);
    });

    it('is frozen at runtime, not merely `readonly` at compile time', () => {
      expect(() => {
        (WHITELISTED_PROPERTIES as unknown as string[]).push('color');
      }).toThrow();
    });

    it('drops every property outside the whitelist', () => {
      for (const property of [
        'color',
        'background',
        'background-image',
        'content',
        'display',
        'position',
        'margin',
        'font', // the shorthand, deliberately absent
        '--custom',
        'FONT-FAMILY', // CSS is case-insensitive; this table is not, by design
      ]) {
        expect(serializeDeclaration(property, 'red'), property).toBeNull();
        expect(isWhitelistedProperty(property), property).toBe(false);
      }
    });

    it('CONTROL: a whitelisted property with the same shape of value is accepted', () => {
      // Without this, `serializeDeclaration` could return `null` for
      // everything and the test above would still pass.
      expect(serializeDeclaration('font-style', 'italic')).toEqual({
        property: 'font-style',
        value: 'italic',
      });
      expect(isWhitelistedProperty('font-style')).toBe(true);
    });

    it('drops inherited Object.prototype keys as property names', () => {
      // What this actually pins is GATE 1: the whitelist `Set` rejects these
      // before the serialiser table is indexed. The table's
      // `Object.create(null)` base is a second lock on the same door and is
      // therefore NOT observable from here — swapping it for `{}` leaves this
      // suite green, which is recorded in the mutation table rather than
      // papered over.
      for (const property of [
        'toString',
        'constructor',
        '__proto__',
        'valueOf',
        'hasOwnProperty',
      ]) {
        expect(serializeDeclaration(property, 400), property).toBeNull();
      }
    });

    it('emits nothing outside the whitelist even when a rule is built from hostile inputs', () => {
      const css = buildStyleRule({
        selector: '.t',
        declarations: [
          { property: 'background', value: 'url(https://attacker.example/?c=)' },
          { property: 'color', value: 'red' },
          { property: 'font-weight', value: 700 },
        ],
      }) as string;
      const rules = parse(css);
      expect(rules).toHaveLength(1);
      expect(rules[0]?.properties).toEqual(['font-weight']);
      // CONTROL: the parser DOES surface these properties when they are
      // present, so their absence above is the whitelist's doing and not the
      // parser quietly dropping them.
      const control = parse('.t { background: url(x); color: red; font-weight: 700 }');
      expect(control[0]?.properties).toContain('color');
      expect(control[0]?.properties).toContain('background-image');
    });
  });

  describe('numeric serialisers', () => {
    it('drops a malformed numeric rather than emitting it as text', () => {
      const hostile = '400; } * { background: url(x) } .y {';
      for (const property of ['font-weight', 'font-size', 'line-height', 'letter-spacing']) {
        expect(serializeDeclaration(property, hostile), property).toBeNull();
        expect(serializeDeclaration(property, '400'), property).toBeNull();
        expect(serializeDeclaration(property, Number.NaN), property).toBeNull();
        expect(serializeDeclaration(property, Number.POSITIVE_INFINITY), property).toBeNull();
        // A `1e400` literal is already `Infinity` by the time it is a
        // `number`; written via `parseFloat` because the literal itself trips
        // Biome's no-precision-loss rule, and the point is the runtime value.
        expect(serializeDeclaration(property, Number.parseFloat('1e400')), property).toBeNull();
        expect(serializeDeclaration(property, null), property).toBeNull();
        expect(serializeDeclaration(property, {}), property).toBeNull();
      }
    });

    it('CONTROL: the same properties accept a well-formed number', () => {
      expect(serializeDeclaration('font-weight', 400)?.value).toBe('400');
      expect(serializeDeclaration('font-size', 16)?.value).toBe('16px');
      expect(serializeDeclaration('line-height', 1.5)?.value).toBe('1.5');
      expect(serializeDeclaration('letter-spacing', -0.02)?.value).toBe('-0.02em');
    });

    it('refuses numeric TEXT, and bounds keep exponential output unreachable', () => {
      // Retitled after review. What this pins is (a) a string is never parsed
      // into a numeric value and (b) no in-range value renders exponentially.
      //
      // (b) is a consequence of the RANGE CHECKS, not of `toFixed`: JS renders
      // exponentially only below 1e-6 or at/above 1e21, and every bound here
      // sits between those. Review confirmed it by mutation — swapping
      // `toFixed`+trim for `String(rounded)` survives this whole suite over
      // 800,000 in-range samples. `toFixed` buys canonical digits for M4-5's
      // byte comparison, not exponent safety, and this test does not pretend
      // otherwise.
      //
      // `String(1e-7)` is `"1e-7"`; Chromium accepts that as CSS (measured) and
      // happy-dom drops it — either way it is not what should be persisted.
      expect(serializeDeclaration('letter-spacing', 1e-7)?.value).toBe('0em');
      // A `font-size` that small is below the range's floor, so it is dropped
      // rather than rounded — the exponential can never reach the output by
      // either route.
      expect(serializeDeclaration('font-size', 1e-7)).toBeNull();
      expect(serializeDeclaration('line-height', 1e2)).toBeNull(); // 100 > max
      expect(serializeDeclaration('font-size', 1e2)?.value).toBe('100px');
      for (const property of ['font-size', 'line-height', 'letter-spacing', 'font-weight']) {
        const value = serializeDeclaration(property, 1.00000001)?.value ?? '';
        expect(value, property).not.toMatch(/e/i);
      }
    });

    it('never emits a signed zero', () => {
      expect(serializeDeclaration('letter-spacing', -0)?.value).toBe('0em');
      expect(serializeDeclaration('letter-spacing', -0.00001)?.value).toBe('0em');
      // CONTROL: the same magnitude one decimal place up is NOT folded to
      // zero, so `0em` above is rounding and not a serialiser that always
      // emits zero.
      expect(serializeDeclaration('letter-spacing', -0.001)?.value).toBe('-0.001em');
    });

    it('bounds each property to a plausible range, as a defacement guard', () => {
      expect(serializeDeclaration('font-size', 99999)).toBeNull();
      expect(serializeDeclaration('font-size', 0)).toBeNull();
      expect(serializeDeclaration('font-size', -16)).toBeNull();
      expect(serializeDeclaration('line-height', 9999)).toBeNull();
      expect(serializeDeclaration('letter-spacing', 9999)).toBeNull();
      expect(serializeDeclaration('letter-spacing', -9999)).toBeNull();
      expect(serializeDeclaration('font-weight', 0)).toBeNull();
      expect(serializeDeclaration('font-weight', 1001)).toBeNull();
      // CONTROL: values just inside each bound survive, so the assertions
      // above are the bound and not a serialiser that rejects everything.
      expect(serializeDeclaration('font-size', 512)?.value).toBe('512px');
      expect(serializeDeclaration('line-height', 10)?.value).toBe('10');
      expect(serializeDeclaration('letter-spacing', 1)?.value).toBe('1em');
      expect(serializeDeclaration('letter-spacing', -1)?.value).toBe('-1em');
      expect(serializeDeclaration('font-weight', 1)?.value).toBe('1');
      expect(serializeDeclaration('font-weight', 1000)?.value).toBe('1000');
    });

    it('uses the unit each property actually needs', () => {
      // A unitless line-height is a RATIO re-multiplied per descendant;
      // `1.5px` would collapse every line box on the target page.
      expect(serializeDeclaration('line-height', 1.5)?.value).toBe('1.5');
      expect(serializeDeclaration('font-weight', 700)?.value).toBe('700');
      expect(serializeDeclaration('font-size', 16.5)?.value).toBe('16.5px');
      expect(serializeDeclaration('letter-spacing', 0.0125)?.value).toBe('0.0125em');
    });

    it('rounds font-weight to an integer', () => {
      expect(serializeDeclaration('font-weight', 437.5)?.value).toBe('438');
      expect(serializeDeclaration('font-weight', 400.4)?.value).toBe('400');
    });
  });

  describe('font-family', () => {
    it('emits generic families as bare identifiers and everything else quoted', () => {
      const declaration = serializeDeclaration('font-family', [
        'Helvetica Neue',
        'Arial',
        'sans-serif',
      ]);
      expect(declaration?.value).toBe('"Helvetica Neue", "Arial", sans-serif');
      // Quoting the generic would silently delete the fallback:
      // `font-family: "sans-serif"` names a family, not the generic.
      expect(declaration?.value).not.toContain('"sans-serif"');
    });

    it('matches generic keywords case-insensitively but emits its own literal', () => {
      expect(serializeDeclaration('font-family', ['SANS-SERIF'])?.value).toBe('sans-serif');
      expect(serializeDeclaration('font-family', ['BlinkMacSystemFont'])?.value).toBe(
        'BlinkMacSystemFont',
      );
      expect(serializeDeclaration('font-family', ['-apple-system'])?.value).toBe('-apple-system');
    });

    it('refuses a bare string, which would smuggle a whole CSS value list', () => {
      // `'Inter, sans-serif'` cannot be told apart from a family whose name
      // contains a comma, so the array form is the only accepted shape.
      expect(serializeDeclaration('font-family', 'Inter, sans-serif')).toBeNull();
      expect(serializeDeclaration('font-family', ['Inter', 'sans-serif'])?.value).toBe(
        '"Inter", sans-serif',
      );
    });

    it('skips unusable stack entries but keeps the usable ones', () => {
      const declaration = serializeDeclaration('font-family', [
        '',
        '   ',
        42,
        null,
        'x'.repeat(MAX_FAMILY_NAME_LENGTH + 1),
        'Inter',
      ]);
      expect(declaration?.value).toBe('"Inter"');
    });

    it('drops the declaration when nothing in the stack survives', () => {
      expect(serializeDeclaration('font-family', ['', '  ', 42])).toBeNull();
      expect(serializeDeclaration('font-family', [])).toBeNull();
    });

    it('drops an over-long stack rather than truncating it', () => {
      const overLong = Array.from({ length: MAX_FONT_FAMILY_STACK + 1 }, (_, i) => `F${i}`);
      expect(serializeDeclaration('font-family', overLong)).toBeNull();
      // CONTROL: one entry shorter and it is accepted, so the rejection is the
      // cap and not the generator.
      expect(serializeDeclaration('font-family', overLong.slice(1))).not.toBeNull();
    });

    it('keeps a name exactly at the length cap and drops one past it', () => {
      expect(
        serializeDeclaration('font-family', ['x'.repeat(MAX_FAMILY_NAME_LENGTH)]),
      ).not.toBeNull();
      expect(
        serializeDeclaration('font-family', ['x'.repeat(MAX_FAMILY_NAME_LENGTH + 1)]),
      ).toBeNull();
    });
  });

  describe('font-style', () => {
    it('accepts only the two modelled styles', () => {
      expect(serializeDeclaration('font-style', 'normal')?.value).toBe('normal');
      expect(serializeDeclaration('font-style', 'italic')?.value).toBe('italic');
      for (const value of ['oblique', 'italic; } * { background: url(x) } .y {', '', 0, null]) {
        expect(serializeDeclaration('font-style', value), String(value)).toBeNull();
      }
    });
  });

  describe('font-feature-settings and font-variation-settings', () => {
    it('serialise a structured list', () => {
      expect(
        serializeDeclaration('font-feature-settings', [
          { tag: 'liga', value: 1 },
          { tag: 'kern', value: 0 },
        ])?.value,
      ).toBe('"liga" 1, "kern" 0');
      expect(
        serializeDeclaration('font-variation-settings', [
          { tag: 'wght', value: 437.5 },
          { tag: 'GRAD', value: -50 },
        ])?.value,
      ).toBe('"wght" 437.5, "GRAD" -50');
    });

    it('refuse a raw CSS string outright — there is no pass-through path', () => {
      // This is the whole reason these two properties take a struct. A string
      // is the shape a captured `getComputedStyle` value would arrive in, and
      // it is exactly what must never be emitted.
      for (const property of ['font-feature-settings', 'font-variation-settings']) {
        expect(serializeDeclaration(property, '"liga" 1'), property).toBeNull();
        expect(
          serializeDeclaration(property, '"liga" 1; } * { background: url(x) } .y {'),
          property,
        ).toBeNull();
      }
    });

    it('reject a tag that is not exactly four alphanumerics', () => {
      for (const tag of [
        'lig',
        'ligaa',
        '',
        'li a',
        'li"a',
        'li\\a',
        'li;a',
        'li{a',
        '"; } * { background: url(x) } .y {',
      ]) {
        expect(
          serializeDeclaration('font-feature-settings', [{ tag, value: 1 }]),
          JSON.stringify(tag),
        ).toBeNull();
      }
      // CONTROL: a four-alphanumeric tag is accepted, so the rejections above
      // are the tag rule and not a blanket refusal.
      expect(
        serializeDeclaration('font-feature-settings', [{ tag: 'ss01', value: 1 }]),
      ).not.toBeNull();
    });

    it('drop the whole declaration when one entry is malformed', () => {
      // Unlike a font-family fallback, an axis list is one intent; silently
      // dropping an axis produces a face nobody asked for.
      expect(
        serializeDeclaration('font-variation-settings', [
          { tag: 'wght', value: 700 },
          { tag: 'wdth', value: 'x' },
        ]),
      ).toBeNull();
      expect(
        serializeDeclaration('font-variation-settings', [{ tag: 'wght', value: 700 }, 'wdth 100']),
      ).toBeNull();
      expect(
        serializeDeclaration('font-variation-settings', [{ tag: 'wght', value: 700 }, null]),
      ).toBeNull();
    });

    it('is not fooled by an array whose iterator disagrees with its length', () => {
      // Review's minor. `for…of` ran the overridable `Symbol.iterator` while
      // the caps were checked against `length`.
      //
      // (a) An iterator that yields NOTHING used to produce `''`, which gate
      //     3's grammar accepts, emitting `font-feature-settings:  !important`.
      const yieldsNothing = [
        { tag: 'liga', value: 1 },
        { tag: 'kern', value: 0 },
      ];
      (yieldsNothing as unknown as { [Symbol.iterator]: unknown })[Symbol.iterator] =
        function* empty() {};
      expect(Array.isArray(yieldsNothing)).toBe(true);
      expect([...(yieldsNothing as Iterable<unknown>)]).toHaveLength(0); // the lie is real
      expect(serializeDeclaration('font-feature-settings', yieldsNothing)?.value).toBe(
        '"liga" 1, "kern" 0',
      );

      // (b) An iterator that yields MORE than `length` used to walk straight
      //     past the cap. Indexed iteration emits exactly `length` entries.
      const yieldsTooMany = [{ tag: 'liga', value: 1 }];
      (yieldsTooMany as unknown as { [Symbol.iterator]: unknown })[Symbol.iterator] =
        function* many() {
          for (let index = 0; index < 200; index += 1) yield { tag: 'ss01', value: 1 };
        };
      expect(serializeDeclaration('font-feature-settings', yieldsTooMany)?.value).toBe('"liga" 1');

      // Same override on a font-family stack, where it could have blown past
      // MAX_FONT_FAMILY_STACK.
      const familyLie = ['Inter'];
      (familyLie as unknown as { [Symbol.iterator]: unknown })[Symbol.iterator] = function* many() {
        for (let index = 0; index < 200; index += 1) yield 'Padding';
      };
      expect(serializeDeclaration('font-family', familyLie)?.value).toBe('"Inter"');
    });

    it('never emits an empty value for either settings property', () => {
      for (const property of ['font-feature-settings', 'font-variation-settings']) {
        const declaration = serializeDeclaration(property, [{ tag: 'liga', value: 1 }]);
        expect(declaration?.value.length, property).toBeGreaterThan(0);
      }
    });

    it('bound the list length and the values', () => {
      const overLong = Array.from({ length: MAX_FONT_SETTINGS + 1 }, () => ({
        tag: 'liga',
        value: 1,
      }));
      expect(serializeDeclaration('font-feature-settings', overLong)).toBeNull();
      expect(serializeDeclaration('font-feature-settings', overLong.slice(1))).not.toBeNull();
      expect(
        serializeDeclaration('font-feature-settings', [{ tag: 'liga', value: -1 }]),
      ).toBeNull();
      expect(
        serializeDeclaration('font-feature-settings', [{ tag: 'liga', value: 65536 }]),
      ).toBeNull();
      expect(
        serializeDeclaration('font-variation-settings', [{ tag: 'wght', value: Number.NaN }]),
      ).toBeNull();
      expect(serializeDeclaration('font-feature-settings', [])).toBeNull();
    });
  });

  describe('selectors', () => {
    it('rejects a selector that could close the rule', () => {
      for (const selector of [
        '.t { } * { background: url(x) } .y',
        '.t"',
        '.t\\',
        '.t;',
        '.t@media',
        '.t</style>',
        '',
        // Whitespace-only: alphabet-valid, but heads a rule that can never
        // match. Found by the selector fuzz corpus.
        '   ',
        'x'.repeat(513),
      ]) {
        expect(isSafeSelector(selector), JSON.stringify(selector)).toBe(false);
        expect(
          buildStyleRule({ selector, declarations: [{ property: 'font-weight', value: 400 }] }),
          JSON.stringify(selector),
        ).toBeNull();
      }
    });

    it('CONTROL: the selectors M4-2 actually needs are accepted', () => {
      for (const selector of [
        '*',
        'body',
        'h1, h2, h3',
        '.typeover-role-heading',
        'p > span',
        'li:not(.icon)',
      ]) {
        expect(isSafeSelector(selector), selector).toBe(true);
      }
      expect(
        buildStyleRule({
          selector: 'h1, h2',
          declarations: [{ property: 'font-weight', value: 400 }],
        }),
      ).toBe('h1, h2 { font-weight: 400 !important }');
    });

    /**
     * C1, from review: an unbalanced `(` in a selector opens a simple block
     * that swallows the rule's own `}` AND every rule after it.
     *
     * Measured 2026-09-05 on `a( { … } .sentinel { … }`:
     *   Chromium 151 → 0 rules (both destroyed)
     *   happy-dom    → 1 rule, and it is `.sentinel`
     *
     * That second number is why every assertion below is PARSER-FREE. The
     * obvious test — emit the hostile rule plus a sentinel and check the
     * sentinel survives — passes under happy-dom whether or not the bug is
     * fixed, because happy-dom discards the malformed rule locally instead of
     * letting it swallow the next one. It is precisely the green-but-vacuous
     * shape this file exists to avoid, and it was written that way first.
     */
    const UNBALANCED_SELECTORS = ['a(', '*(', ':not(', 'x:has(', 'a(b', 'a)b(', '((', ')'];

    it('rejects an unbalanced-paren selector outright', () => {
      for (const selector of UNBALANCED_SELECTORS) {
        expect(isSafeSelector(selector), selector).toBe(false);
        expect(
          buildStyleRule({ selector, declarations: [{ property: 'font-weight', value: 400 }] }),
          selector,
        ).toBeNull();
      }
    });

    it('never lets an unbalanced-paren selector into a multi-rule stylesheet', () => {
      // Parser-free: the hostile selector text must not appear in the emitted
      // string at all, and the sheet must be exactly the sentinel rule.
      for (const selector of UNBALANCED_SELECTORS) {
        const css = buildStylesheet([
          { selector, declarations: [{ property: 'font-weight', value: 400 }] },
          { selector: '.sentinel', declarations: [{ property: 'font-size', value: 32 }] },
        ]);
        expect(css, selector).toBe('.sentinel { font-size: 32px !important }\n');
      }
    });

    it('CONTROL: balanced parens are kept — M4-2 needs :not(.icon)', () => {
      // Without this, rejecting every `(` would satisfy both tests above while
      // breaking the selectors the next task depends on.
      for (const selector of [':not(.icon)', 'li:nth-child(2n)', 'x:has(.y)', 'a:not(:hover)']) {
        expect(isSafeSelector(selector), selector).toBe(true);
        const css = buildStylesheet([
          { selector, declarations: [{ property: 'font-weight', value: 400 }] },
          { selector: '.sentinel', declarations: [{ property: 'font-size', value: 32 }] },
        ]);
        expect(css, selector).toContain(`${selector} { font-weight: 400 !important }`);
        expect(css, selector).toContain('.sentinel { font-size: 32px !important }');
      }
    });

    it('happy-dom cannot observe the swallow — pinned so nobody "improves" the tests above', () => {
      // If this ever reports 0, happy-dom has gained Chromium's behaviour and a
      // parse-based version of the tests above would become meaningful. Until
      // then, a parse-based test here proves nothing.
      const swallowing =
        'a( { font-weight: 400 !important }\n.sentinel { font-size: 32px !important }\n';
      expect(parse(swallowing).map((rule) => rule.selector)).toEqual(['.sentinel']);
    });

    it('CONTROL: a hostile selector emitted raw does escape the rule', () => {
      // Proves the guard above is closing a real hole. `sampleSelector` is
      // captured from the source page and sits one field away from `family`.
      const rules = parse('.t { } * { background: url(x) } .y { font-weight: 400 }');
      expect(rules.length).toBeGreaterThan(1);
      expect(rules.map((rule) => rule.selector)).toContain('*');
    });
  });

  describe('rule and stylesheet assembly', () => {
    it('emits a deterministic, whitelist-ordered, last-wins block', () => {
      const css = buildStyleRule({
        selector: '.t',
        declarations: [
          { property: 'line-height', value: 1.5 },
          { property: 'font-weight', value: 400 },
          { property: 'font-weight', value: 700 },
          { property: 'font-family', value: ['Inter'] },
        ],
      });
      expect(css).toBe(
        '.t { font-family: "Inter" !important; font-weight: 700 !important; line-height: 1.5 !important }',
      );
    });

    it('buildDeclarations drops the unwhitelisted and keeps whitelist order', () => {
      expect(
        buildDeclarations([
          { property: 'letter-spacing', value: 0.01 },
          { property: 'background', value: 'url(x)' },
          { property: 'font-family', value: ['Inter'] },
          { property: 'font-size', value: 'not a number' },
        ]),
      ).toEqual([
        { property: 'font-family', value: '"Inter"' },
        { property: 'letter-spacing', value: '0.01em' },
      ]);
    });

    it('returns null rather than an empty rule when nothing survives', () => {
      expect(
        buildStyleRule({ selector: '.t', declarations: [{ property: 'color', value: 'red' }] }),
      ).toBeNull();
      expect(buildStylesheet([{ selector: '.t', declarations: [] }])).toBe('');
    });

    it('carries !important by default and drops it only when asked', () => {
      const withImportant = buildStyleRule({
        selector: '.t',
        declarations: [{ property: 'font-weight', value: 400 }],
      }) as string;
      expect(withImportant).toContain('!important');
      const without = buildStyleRule({
        selector: '.t',
        declarations: [{ property: 'font-weight', value: 400 }],
        important: false,
      }) as string;
      expect(without).not.toContain('!important');
      // The parser must agree that the default form really is important —
      // string matching alone would not catch `!importantx`.
      const rules = new CSSStyleSheet();
      rules.replaceSync(withImportant);
      expect((rules.cssRules[0] as CSSStyleRule).style.getPropertyPriority('font-weight')).toBe(
        'important',
      );
    });

    it('parses a multi-rule stylesheet to exactly the rules it was given', () => {
      const css = buildStylesheet([
        { selector: 'body', declarations: [{ property: 'font-family', value: [PAYLOAD] }] },
        {
          selector: '.bad { } * { background: url(x) } .y',
          declarations: [{ property: 'font-weight', value: 400 }],
        },
        { selector: 'h1', declarations: [{ property: 'font-size', value: 32 }] },
      ]);
      const rules = parse(css);
      expect(rules.map((rule) => rule.selector)).toEqual(['body', 'h1']);
      expectNoRawStructure(css);
    });

    it('maps a TypeToken onto the whitelist with the right units', () => {
      const token: TypeToken = {
        role: 'heading',
        family: PAYLOAD,
        stack: [PAYLOAD, 'sans-serif'],
        weight: 700,
        size: 32,
        lineHeight: 1.25,
        letterSpacing: -0.01,
        sampleSelector: 'h1',
      };
      const css = buildStyleRule({
        selector: 'h1',
        declarations: declarationsForTypeToken(token),
      }) as string;
      const rules = parse(css);
      expect(rules).toHaveLength(1);
      expect(rules[0]?.properties.sort()).toEqual(
        ['font-family', 'font-size', 'font-weight', 'letter-spacing', 'line-height'].sort(),
      );
      expect(css).toContain('font-size: 32px');
      expect(css).toContain('line-height: 1.25');
      expect(css).toContain('letter-spacing: -0.01em');
      expectNoRawStructure(css);
    });
  });

  // -------------------------------------------------------------------------
  // Property-based fuzzing
  // -------------------------------------------------------------------------

  describe('fuzzing hostile family names', () => {
    it(`finds no escape over ${FUZZ_CASES} generated names (seed ${FUZZ_SEED})`, () => {
      const random = mulberry32(FUZZ_SEED);
      let namesNeedingEscape = 0;

      for (let index = 0; index < FUZZ_CASES; index += 1) {
        const family = generateHostileFamily(random);
        const context = `seed=${FUZZ_SEED} case=${index} family=${JSON.stringify(family)}`;

        const declaration = serializeDeclaration('font-family', [family]);
        // A name over the length cap or empty after trimming is legitimately
        // dropped; there is nothing to assert about CSS that was never built.
        if (declaration === null) continue;

        // 1. The value obeys the grammar this module is allowed to emit. No
        //    parser's opinion involved.
        expect(SAFE_DECLARATION_VALUE.test(declaration.value), context).toBe(true);

        const css = buildStyleRule({
          selector: '.t',
          declarations: [{ property: 'font-family', value: [family] }],
        }) as string;

        // 2. Nothing but this file's own alphabet reached the output.
        expect(
          [...css].every((character) => /[A-Za-z0-9 ,.:;{}!"\\+_-]/.test(character)),
          context,
        ).toBe(true);

        // 3. A CSS parser reads exactly one rule with exactly one declaration.
        const rules = parse(css);
        expect(rules.length, context).toBe(1);
        expect(rules[0]?.selector, context).toBe('.t');
        expect(rules[0]?.properties, context).toEqual(['font-family']);

        // 4. The escaping is lossless for every name without a lone surrogate
        //    or NUL (both of which CSS itself folds to U+FFFD). Compared
        //    against the TRIMMED name, because `serializeFontFamily`
        //    trims; comparing against the raw input would assert a
        //    guarantee the module never made.
        if (!family.includes('\u0000') && !/[\ud800-\udfff]/.test(family)) {
          expect(unescapeCssString(declaration.value), context).toBe(family.trim());
        }

        // 5. ANTI-VACUITY. Count the names that carry a code point the
        //    escaper MUST neutralise — `"`, which ends a CSS string, or
        //    LF/CR/FF, which make it a <bad-string> the tokenizer abandons.
        //
        //    BE EXACT ABOUT WHAT THIS NUMBER IS, because an earlier version of
        //    this comment was not and review measured the gap. It is NOT "how
        //    many of these names escape the rule when interpolated raw". For
        //    this corpus and seed:
        //
        //      names carrying such a code point (this counter)   759 / 2000
        //      names that ACTUALLY parse to >1 rule in Chromium  127 / 2000
        //
        //    (both measured 2026-09-05; the second by replaying every raw form
        //    in Chromium 151). The proxy overstates real escapes by ~6x,
        //    because a `"` alone usually just truncates the value rather than
        //    reaching a `}`. The proxy is still the right thing to count HERE
        //    — it is what the escaper has work to do about, it needs no parser,
        //    and parsing 2000 raw payloads through happy-dom is what costs 67
        //    seconds a case. The claim it supports is only "the generator has
        //    not drifted benign". The claim that raw interpolation genuinely
        //    ESCAPES is carried by `curated escape corpus`, where each entry is
        //    parsed for real and asserted to produce more than one rule.
        if (/["\n\r\f]/.test(family)) namesNeedingEscape += 1;
      }

      // A generator that drifted into only benign names would otherwise keep
      // this suite green while proving nothing. The threshold is well under the
      // ~38% this corpus produces, so it fails on a regression rather than on
      // variance.
      expect(
        namesNeedingEscape,
        `seed ${FUZZ_SEED}: the corpus stopped being hostile (${namesNeedingEscape} of ${FUZZ_CASES} carry a code point the escaper must neutralise)`,
      ).toBeGreaterThan(FUZZ_CASES / 5);
    });

    /**
     * A curated corpus, parsed for real, that carries the breadth the fuzz
     * loop had to give up.
     *
     * Every entry is asserted TWICE: raw interpolation escapes the rule, and
     * this module's emission does not. That pairing is the whole point — an
     * entry that failed to escape when raw would be proving nothing, so the
     * raw assertion is what keeps the escaped one meaningful.
     *
     * Hand-picked rather than generated because happy-dom's parser hangs on
     * some shapes (see the header); every entry here is measured at under a
     * millisecond, and none contains the unclosed `url(` that triggers it.
     */
    const ESCAPE_CORPUS = [
      PAYLOAD,
      '"; } * { background: red } .y {',
      'Inter"; }* {font-size:99px} .z{',
      '";}*{}.a{',
      'a\n} * { font-size: 99px } .b {',
      'a\r} * { font-size: 99px } .b {',
      'a\f} * { font-size: 99px } .b {',
      '\\"; } * { font-size: 99px } .c {',
      '"" ; } * { font-size: 99px } .d {',
      'Helvetica"; } @media screen { * { font-size: 99px } } .e {',
    ];

    it('curated escape corpus: each entry escapes raw and does not once emitted', () => {
      for (const family of ESCAPE_CORPUS) {
        const label = JSON.stringify(family);
        // The control FIRST: if this name does not escape when interpolated
        // raw, the assertion after it is vacuous and this test says so.
        expect(parse(naiveFamilyRule(family)).length, `raw: ${label}`).toBeGreaterThan(1);
        const css = familyRule(family) as string;
        const rules = parse(css);
        expect(rules.length, `emitted: ${label}`).toBe(1);
        expect(rules[0]?.selector, `emitted: ${label}`).toBe('.t');
        expect(rules[0]?.properties, `emitted: ${label}`).toEqual(['font-family']);
        expectNoRawStructure(css);
        expect(unescapeCssString(quoteCssString(family)), `roundtrip: ${label}`).toBe(family);
      }
    });

    it('finds no escape over hostile SELECTOR strings', () => {
      const random = mulberry32(FUZZ_SEED ^ 0x5a5a5a5a);
      let rejected = 0;
      for (let index = 0; index < 500; index += 1) {
        const selector = generateHostileFamily(random);
        const context = `seed=${FUZZ_SEED} case=${index} selector=${JSON.stringify(selector)}`;
        const css = buildStyleRule({
          selector,
          declarations: [{ property: 'font-weight', value: 400 }],
        });
        if (css === null) {
          rejected += 1;
          continue;
        }
        // Structural, parser-independent: exactly one block was opened and
        // exactly one closed, so nothing in the selector reached past its own
        // braces.
        expect((css.match(/\{/g) ?? []).length, context).toBe(1);
        expect((css.match(/\}/g) ?? []).length, context).toBe(1);
        // `<= 1` rather than `=== 1`: `isSafeSelector` is a containment check,
        // not a selector grammar, so an alphabet-safe but syntactically
        // invalid selector (`,`) yields a rule the engine discards whole. That
        // is zero rules, which is safe. What must never happen is TWO — or one
        // carrying a property nobody asked for.
        const rules = parse(css);
        expect(rules.length, context).toBeLessThanOrEqual(1);
        for (const rule of rules) expect(rule.properties, context).toEqual(['font-weight']);
      }
      // CONTROL: the corpus is hostile enough that most of it is rejected. If
      // this dropped to zero, every assertion above would be about benign
      // selectors.
      expect(rejected).toBeGreaterThan(400);
    });
  });

  // -------------------------------------------------------------------------
  // happy-dom parser fidelity — pinned so an upgrade cannot silently
  // invalidate the analysis in this file's header.
  // -------------------------------------------------------------------------

  describe('happy-dom parser fidelity', () => {
    it('splits on a raw payload, as Chromium does — the assertion this suite relies on', () => {
      expect(countRules(naiveFamilyRule(PAYLOAD))).toBe(3);
    });

    it('OVER-counts a backslash-escaped string, where Chromium reads one rule', () => {
      // Chromium 151: 1 rule. happy-dom: 3. This is the divergence that makes
      // `\"`-escaping unusable and hex-escaping necessary — NOT, as this file
      // once claimed, evidence that happy-dom errs safely in general. See the
      // under-count test below for the counter-direction.
      const backslashEscaped = `.t { font-family: "${PAYLOAD.replace(/["\\]/g, (c) => `\\${c}`)}" }`;
      expect(countRules(backslashEscaped)).toBe(3);
      // And what this module emits instead is read as one rule by both.
      expect(countRules(familyRule(PAYLOAD) as string)).toBe(1);
    });

    it('UNDER-counts on a raw {, [, @ or < — the direction that could hide an escape', () => {
      // The counterexamples that retired the ">= Chromium's, never <" claim.
      // Each is 2 rules in Chromium 151 and 1 in happy-dom: the malformed
      // first rule swallows the second, so an escape into the swallowed region
      // would be invisible here.
      for (const css of [
        '.a { font-family: "{" } .b { color: red }',
        '.a[title="}"] { color: red } .b { color: blue }',
        '@import "x"; .a { color: red } .b { color: blue }',
        '<!-- .a { color: red } --> .b { color: blue }',
      ]) {
        expect(countRules(css), css).toBe(1);
      }
    });

    it('agrees with Chromium on `\\7b `, which is what this module emits for `{`', () => {
      // The narrow property the suite actually rests on: the escaped form of
      // the character happy-dom under-counts on is read identically by both
      // engines (2 rules each, measured). The escaping closes the gap — not
      // any general property of the parser.
      expect(countRules('.a { font-family: "\\7b " } .b { color: red }')).toBe(2);
      // CONTROL: the unescaped form is the one that collapses, so the
      // assertion above is about the escape and not about the sheet's shape.
      expect(countRules('.a { font-family: "{" } .b { color: red }')).toBe(1);
    });

    it('cannot see a selector swallowing the rules after it', () => {
      // Chromium 151 reports 0 rules; happy-dom reports 1 and keeps the
      // sentinel. Pinned next to the C1 tests' own copy of this fact so that a
      // future happy-dom upgrade surfaces here too.
      expect(countRules('a( { font-weight: 400 }\n.sentinel { font-size: 32px }\n')).toBe(1);
    });

    it('drops an exponential length that Chromium accepts', () => {
      // Chromium reports `font-size: 1e-7px` back as `1e-07px`; happy-dom
      // drops the declaration. Pinned because it is the reason
      // `formatCssNumber` emits fixed-point rather than `String(n)`.
      expect(parse('.t { font-size: 1e-7px }')[0]?.properties).toEqual([]);
      expect(parse('.t { font-size: 0.001px }')[0]?.properties).toEqual(['font-size']);
    });

    it('surfaces the properties a whitelist test needs it to surface', () => {
      // If happy-dom silently dropped `background` or `color`, the whitelist
      // tests above would pass without the whitelist doing anything.
      expect(parse('.t { color: red; background: url(x) }')[0]?.properties).toContain('color');
      expect(parse('.t { color: red; background: url(x) }')[0]?.properties).toContain(
        'background-image',
      );
    });
  });
});
