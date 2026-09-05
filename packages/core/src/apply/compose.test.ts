// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for the apply composer (M4-4), SPEC §6.5 / P0-2.
//
// The standing rule on this project: WHEN A TEST ASSERTS SOMETHING IS ABSENT,
// VERIFY IT WOULD HAVE BEEN PRESENT OTHERWISE. Three assertions in this file
// are absence claims and each is paired with a control that fails the same
// assertion when the mechanism is removed:
//
//   - "no `@font-face` for a face with a hostile payload" would pass against a
//     `buildFontFaceRule` that returned `null` for everything, so every
//     rejection test is paired with `A_FACE`, which differs from it in exactly
//     the one field under test and DOES emit.
//   - "the ladder emits no rule for a capture without a heading token" would
//     pass against a ladder that never emits, so the same corpus with a heading
//     token added is asserted to emit five.
//   - "the composed sheet contains no colour/layout property" would pass
//     against an empty sheet, so the composition tests assert a minimum rule
//     count and the exact property set alongside it.
//
// ---------------------------------------------------------------------------
// No cascade claim is made here
// ---------------------------------------------------------------------------
//
// stylesheet.test.ts and selectors.test.ts both document that happy-dom's CSS
// parser does not distinguish (0,0,1) from (0,0,0) and resolves that pair by
// source order. THE LADDER'S WHOLE MECHANISM IS THAT PAIR — an `h3` rule
// beating the `h2, h3, …, h6` role rule on source order within the same
// specificity — so a happy-dom test of it would be measuring the bug, not the
// behaviour. Nothing in this file loads a DOM. The cascade claims are asserted
// in real Chromium, in tests/e2e/apply.spec.ts, and the assertions here are
// about the emitted TEXT and its ORDER, which is what the browser then resolves.

import { describe, expect, it } from 'vitest';
import { FONT_MIME_TYPES } from '../fonts/encode.js';
import type { FontStyle, ScaleStep, TypeRole, TypeToken } from '../types/capture.js';
import {
  type ApplyFontFace,
  buildFontFaceRule,
  buildFontFaceRules,
  buildHeadingLadderRules,
  composeApplyStylesheet,
  FONT_FORMAT_KEYWORDS,
  HEADING_LADDER_LEVELS,
  MAX_FONT_FACE_BASE64_LENGTH,
} from './compose.js';
import { buildApplyRules } from './selectors.js';
import { buildStylesheet } from './stylesheet.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Valid base64 of the four bytes `wOF2` — short, real, and in the alphabet. */
const PAYLOAD = 'd09GMg==';

const A_FACE: ApplyFontFace = {
  family: 'Acme Grotesk',
  weight: 400,
  style: 'normal',
  format: 'woff2',
  base64: PAYLOAD,
};

function face(overrides: Partial<ApplyFontFace>): ApplyFontFace {
  return { ...A_FACE, ...overrides };
}

function token(role: TypeRole, size: number, overrides: Partial<TypeToken> = {}): TypeToken {
  return {
    role,
    family: 'Acme Grotesk',
    stack: ['Acme Grotesk', 'sans-serif'],
    weight: 400,
    size,
    lineHeight: 1.5,
    letterSpacing: 0,
    sampleSelector: role,
    ...overrides,
  };
}

function step(size: number): ScaleStep {
  return { size, lineHeight: 1.4, letterSpacing: 0 };
}

/** Ascending, the order `deriveTypeScale` documents. */
const SCALE: ScaleStep[] = [
  step(12),
  step(14),
  step(16),
  step(20),
  step(24),
  step(30),
  step(38),
  step(48),
  step(64),
];

// ---------------------------------------------------------------------------
// @font-face
// ---------------------------------------------------------------------------

describe('buildFontFaceRule', () => {
  it('emits a complete block for a well-formed face', () => {
    const block = buildFontFaceRule(A_FACE);
    expect(block).toBe(
      '@font-face { font-family: "Acme Grotesk"; ' +
        `src: url("data:font/woff2;base64,${PAYLOAD}") format("woff2"); ` +
        'font-weight: 400; font-style: normal; font-display: swap }',
    );
  });

  it('emits the CSS format() KEYWORD, which is not the file extension', () => {
    // A REGRESSION TEST FOR A REAL, SHIPPED-IN-DRAFT DEFECT. An earlier version
    // emitted `format("<key>")` straight from the format key, which is right
    // for woff2/woff by coincidence and wrong for the other two. Chromium
    // discards the whole SOURCE on an unrecognised hint, so a TTF or OTF
    // transfer produced a block that parsed cleanly and painted nothing —
    // measured in tests/e2e/apply.spec.ts at 0.667em (the Arial fallback)
    // instead of the transferred face's designed 0.500em.
    const expected: Record<string, string> = {
      woff2: 'woff2',
      woff: 'woff',
      ttf: 'truetype',
      otf: 'opentype',
    };
    for (const format of ['woff2', 'woff', 'ttf', 'otf'] as const) {
      const block = buildFontFaceRule(face({ format }));
      // The MIME subtype IS the key; the format keyword is not. Asserting both
      // in one place is what keeps the two vocabularies from being merged again.
      expect(block).toContain(`data:font/${format};base64,`);
      expect(block).toContain(`format("${expected[format]}")`);
    }
    // And the two genuinely differ, so this test cannot pass against a
    // single-table implementation.
    expect(FONT_FORMAT_KEYWORDS.ttf).not.toBe(FONT_MIME_TYPES.ttf.replace('font/', ''));
  });

  it('emits font-display: swap on every face', () => {
    // P0-2, not cosmetics: the default `auto` block period renders text
    // INVISIBLE for ~3s, three times the one-second budget.
    expect(buildFontFaceRule(A_FACE)).toContain('font-display: swap');
  });

  /**
   * The exact shape a `@font-face` block may have. Everything variable is
   * pinned to an alphabet that cannot terminate the construct it sits in: the
   * family is a CSS string of non-quote/non-backslash characters and escape
   * sequences, the payload is base64, the format is a bare word.
   *
   * Asserting the WHOLE block against this — rather than checking for the
   * absence of particular metacharacters — is what makes the escape tests below
   * meaningful. A hostile family that produced any structure at all fails to
   * match, whether or not this test's author thought of that character.
   */
  const BLOCK_SHAPE =
    /^@font-face \{ font-family: "(?:[^"\\\n]|\\[0-9a-f]{1,6} ?)*"; src: url\("data:font\/[a-z0-9]+;base64,[A-Za-z0-9+/]+={0,2}"\) format\("[a-z0-9]+"\); font-weight: \d+; font-style: (?:normal|italic); font-display: swap \}$/;

  it('emits a block of exactly the expected shape', () => {
    expect(buildFontFaceRule(A_FACE)).toMatch(BLOCK_SHAPE);
  });

  it('escapes a hostile family name through M4-1 rather than around it', () => {
    const block = buildFontFaceRule(face({ family: 'a"; } * { color: red } @x{' }));
    expect(block).not.toBeNull();
    // The whole block still matches the shape: every character of the hostile
    // name landed inside the quoted string as an escape sequence, so the block
    // still has exactly the one `{`/`}` pair this file wrote. Note what is NOT
    // asserted — that the text "color" is absent. It is present, as
    // `color\3a  red`, and that is correct: an escaped colon is a literal
    // colon inside a family name, not a declaration.
    expect(block).toMatch(BLOCK_SHAPE);
    expect(block?.match(/\{/g)).toHaveLength(1);
    expect(block?.match(/\}/g)).toHaveLength(1);
  });

  describe('refuses a face it cannot declare exactly, rather than repairing it', () => {
    // Every case differs from A_FACE in exactly one field, and A_FACE is
    // asserted to emit above — so none of these can pass vacuously.
    const cases: [string, ApplyFontFace][] = [
      ['a payload with a quote', face({ base64: 'AA"A' })],
      ['a payload with a paren', face({ base64: 'AA)A' })],
      ['a payload with a backslash', face({ base64: 'AA\\A' })],
      ['a payload with a newline', face({ base64: 'AA\nA' })],
      ['a payload with a semicolon', face({ base64: 'AA;A' })],
      ['a payload with a brace', face({ base64: 'AA}A' })],
      ['a payload with a space', face({ base64: 'AA A' })],
      ['a base64url payload', face({ base64: 'AA-_A' })],
      ['a payload with interior padding', face({ base64: 'AA=A' })],
      ['an empty payload', face({ base64: '' })],
      ['a payload over the cap', face({ base64: 'A'.repeat(MAX_FONT_FACE_BASE64_LENGTH + 1) })],
      ['an unknown format', face({ format: 'svg' as ApplyFontFace['format'] })],
      [
        'a prototype-pollution format key',
        face({ format: 'constructor' as ApplyFontFace['format'] }),
      ],
      ['an empty family', face({ family: '' })],
      ['a blank family', face({ family: '   ' })],
      ['an over-long family', face({ family: 'x'.repeat(129) })],
      ['a generic keyword as the family', face({ family: 'monospace' })],
      ['a vendor system keyword as the family', face({ family: '-apple-system' })],
      ['a non-finite weight', face({ weight: Number.NaN })],
      ['a weight over 1000', face({ weight: 1001 })],
      ['a weight of zero', face({ weight: 0 })],
      ['an unknown style', face({ style: 'oblique' as FontStyle })],
    ];
    for (const [name, input] of cases) {
      it(name, () => {
        expect(buildFontFaceRule(input)).toBeNull();
      });
    }
  });

  it('emits a block for the exact payload length cap', () => {
    // The boundary from the other side, so `> cap` is not passing because the
    // check is `>=`. `A`.repeat(n) is in the alphabet and unpadded.
    const block = buildFontFaceRule(face({ base64: 'A'.repeat(MAX_FONT_FACE_BASE64_LENGTH) }));
    expect(block).not.toBeNull();
  });
});

describe('buildFontFaceRules', () => {
  it('deduplicates by (family, weight, style), first winning', () => {
    const emission = buildFontFaceRules([
      A_FACE,
      face({ base64: 'ZmFrZQ==' }),
      face({ weight: 700 }),
    ]);
    expect(emission.blocks).toHaveLength(2);
    expect(emission.duplicates).toBe(1);
    expect(emission.dropped).toBe(0);
    // FIRST wins: the second face's payload must not appear.
    expect(emission.blocks.join('\n')).toContain(PAYLOAD);
    expect(emission.blocks.join('\n')).not.toContain('ZmFrZQ==');
  });

  it('a dropped face does not shadow a later good face of the same identity', () => {
    // The bug this guards: marking the key as seen BEFORE the gate runs would
    // make a hostile first payload suppress the real one.
    const emission = buildFontFaceRules([face({ base64: 'AA"A' }), A_FACE]);
    expect(emission.dropped).toBe(1);
    expect(emission.duplicates).toBe(0);
    expect(emission.blocks).toHaveLength(1);
    expect(emission.blocks[0]).toContain(PAYLOAD);
  });

  it('counts drops and duplicates separately', () => {
    const emission = buildFontFaceRules([A_FACE, A_FACE, face({ family: '' })]);
    expect(emission).toMatchObject({ dropped: 1, duplicates: 1 });
    expect(emission.blocks).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The heading ladder
// ---------------------------------------------------------------------------

describe('buildHeadingLadderRules', () => {
  const withDisplay = [token('display', 64), token('heading', 28), token('body', 17)];

  it('emits one descending rung per level, h2 through h6, when a display token exists', () => {
    const rules = buildHeadingLadderRules(SCALE, withDisplay);
    expect(rules.map((rule) => rule.selector)).toEqual(['h2', 'h3', 'h4', 'h5', 'h6']);
    const sizes = rules.map((rule) => rule.declarations[0]?.value);
    // Ceiling 64 (display) exclusive, floor 17 (body) exclusive → 48,38,30,24,20.
    expect(sizes).toEqual([48, 38, 30, 24, 20]);
  });

  it('is strictly decreasing, which is the outline the ladder exists to keep', () => {
    const sizes = buildHeadingLadderRules(SCALE, withDisplay).map(
      (rule) => rule.declarations[0]?.value as number,
    );
    for (let index = 1; index < sizes.length; index += 1) {
      expect(sizes[index]).toBeLessThan(sizes[index - 1] as number);
    }
  });

  it('emits only font-size', () => {
    // The `line-height` / `letter-spacing` decision (see the module header):
    // those transfer correctly across levels already, via the heading rule's
    // unitless ratio and em tracking.
    for (const rule of buildHeadingLadderRules(SCALE, withDisplay)) {
      expect(rule.declarations.map((declaration) => declaration.property)).toEqual(['font-size']);
    }
  });

  it('covers h1 as well when the capture has NO display token', () => {
    // The inversion this prevents: M4-2 gives h1-h6 the heading rule when there
    // is no display token, so a ladder starting at h2 would put the capture's
    // largest rung on h2 while h1 kept the target's own size.
    const rules = buildHeadingLadderRules(SCALE, [token('heading', 28), token('body', 17)]);
    expect(rules.map((rule) => rule.selector)).toEqual(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
    // No ceiling now, so the largest rung is in play.
    expect(rules[0]?.declarations[0]?.value).toBe(64);
    expect(rules.at(-1)?.declarations[0]?.value).toBe(20);
  });

  it('drops rungs at or above the display size', () => {
    const rules = buildHeadingLadderRules([step(20), step(48), step(64)], withDisplay);
    expect(rules.map((rule) => rule.declarations[0]?.value)).toEqual([48, 20]);
    // The control: without the display token the same 64 rung IS used.
    const unbounded = buildHeadingLadderRules(
      [step(20), step(48), step(64)],
      [token('heading', 28), token('body', 17)],
    );
    expect(unbounded.map((rule) => rule.declarations[0]?.value)).toEqual([64, 48, 20]);
  });

  it('drops rungs at or below the body size', () => {
    const rules = buildHeadingLadderRules([step(12), step(17), step(20), step(30)], withDisplay);
    expect(rules.map((rule) => rule.declarations[0]?.value)).toEqual([30, 20]);
    // The control: with no body token the same small rungs ARE used.
    const unbounded = buildHeadingLadderRules(
      [step(12), step(17), step(20), step(30)],
      [token('display', 64), token('heading', 28)],
    );
    expect(unbounded.map((rule) => rule.declarations[0]?.value)).toEqual([30, 20, 17, 12]);
  });

  it('sorts a scale that arrived out of order', () => {
    // `parseCapture` does not check ordering, and this array may have been read
    // back from storage or crossed a message boundary.
    const shuffled = [step(20), step(48), step(24), step(30), step(38)];
    const rules = buildHeadingLadderRules(shuffled, withDisplay);
    expect(rules.map((rule) => rule.declarations[0]?.value)).toEqual([48, 38, 30, 24, 20]);
  });

  it('emits nothing at all when the capture has no heading token', () => {
    expect(buildHeadingLadderRules(SCALE, [token('display', 64), token('body', 17)])).toEqual([]);
    // THE CONTROL that makes the assertion above non-vacuous: the same scale
    // and the same other tokens, plus a heading token, emits five rules.
    expect(
      buildHeadingLadderRules(SCALE, [
        token('display', 64),
        token('body', 17),
        token('heading', 28),
      ]),
    ).toHaveLength(5);
  });

  it('emits fewer rules than levels rather than inventing a size', () => {
    const rules = buildHeadingLadderRules([step(30), step(24)], withDisplay);
    expect(rules.map((rule) => rule.selector)).toEqual(['h2', 'h3']);
  });

  it('emits nothing when every rung is filtered out', () => {
    expect(buildHeadingLadderRules([step(12), step(14)], withDisplay)).toEqual([]);
  });

  it('never emits more rules than there are heading levels', () => {
    const many = Array.from({ length: 40 }, (_, index) => step(18 + index));
    expect(buildHeadingLadderRules(many, withDisplay).length).toBeLessThanOrEqual(
      HEADING_LADDER_LEVELS.length,
    );
  });

  it('takes the FIRST token of a duplicated role', () => {
    // "Last wins" would let a duplicate in a capture that crossed a message
    // boundary choose the ceiling. Same argument as `tokensByRole`.
    const rules = buildHeadingLadderRules(SCALE, [
      token('display', 30),
      token('display', 64),
      token('heading', 20),
      token('body', 17),
    ]);
    expect(rules[0]?.declarations[0]?.value).toBe(24);
  });

  it('never assigns two levels the same declared size', () => {
    // REVIEW FINDING (C2). The doc comment claimed the outline "cannot flatten"
    // because `deriveTypeScale` emits strictly increasing steps. But this
    // function deliberately does NOT trust that array's ordering — it re-sorts,
    // on the stated grounds that `scale` may have been read back from storage or
    // crossed a message boundary and `parseCapture` checks only that each size
    // is finite. Trusting the DISTINCTNESS invariant from the same untrusted
    // source while re-checking the ordering one was inconsistent, and a scale of
    // repeated sizes produced exactly the flattened outline the ladder exists to
    // prevent: h2=20, h3=20, h4=20, h5=20, h6=20.
    const flat = [step(20), step(20), step(20), step(20), step(20)];
    const rules = buildHeadingLadderRules(flat, withDisplay);
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({ selector: 'h2' });
    // THE CONTROL: five DISTINCT rungs from the same shape do fill five levels,
    // so this cannot pass against a ladder that stopped emitting.
    expect(
      buildHeadingLadderRules([step(20), step(24), step(30), step(36), step(40)], withDisplay),
    ).toHaveLength(5);
  });

  it('collapses rungs that would emit the identical font-size declaration', () => {
    // Distinctness is judged on the EMITTED value, not on the raw number: two
    // rungs 0.0001px apart are different numbers and the same `font-size: 20px`,
    // which is a flat outline however the array got that way.
    const rules = buildHeadingLadderRules([step(20), step(20.00001), step(30)], withDisplay);
    // Two levels, not three: the near-tie collapsed. FIRST in descending order
    // wins, so the retained rung is 20.00001 — the raw number is what the rule
    // carries, because `buildStyleRule` runs the same serialiser over it
    // downstream.
    expect(rules).toHaveLength(2);
    expect(rules.map((rule) => rule.selector)).toEqual(['h2', 'h3']);
    // The claim that matters is about the EMITTED text: one 30px level and one
    // 20px level, never two of the latter.
    const css = buildStylesheet(rules);
    expect(css).toContain('h2 { font-size: 30px !important }');
    expect(css).toContain('h3 { font-size: 20px !important }');
  });

  it('skips a rung M4-1 would refuse and uses the next usable one instead', () => {
    // Not a bonus: before the distinctness guard, an unusable rung still took a
    // LEVEL (`slice(0, levels.length)` ran before any validation), so
    // `buildStyleRule` dropped it silently, that level went unsized, and a
    // perfectly good smaller rung was never considered. `ladderLevelCount` also
    // over-reported by one.
    //
    // The token set has NO display token on purpose, and the first draft of this
    // test did not — with a display token the ceiling filter drops an oversized
    // rung first, so the case is unreachable and the test passed without the fix.
    // Lifting the ceiling is what makes the serializer the gate under test.
    const noDisplay = [token('heading', 28), token('body', 17)];
    const rules = buildHeadingLadderRules(
      // 9999 is past `serializeFontSize`'s 512px defacement cap.
      [step(9999), step(48), step(36), step(30), step(24), step(20), step(18)],
      noDisplay,
    );
    expect(rules.map((rule) => rule.declarations[0]?.value)).toEqual([48, 36, 30, 24, 20, 18]);
  });

  it('ignores a non-finite rung', () => {
    const rules = buildHeadingLadderRules(
      [step(Number.NaN), step(Number.POSITIVE_INFINITY), step(30), step(24)],
      withDisplay,
    );
    expect(rules.map((rule) => rule.declarations[0]?.value)).toEqual([30, 24]);
  });
});

// ---------------------------------------------------------------------------
// Composition
// ---------------------------------------------------------------------------

const TOKENS = [token('display', 64), token('heading', 28), token('body', 17)];

describe('composeApplyStylesheet', () => {
  it('emits the four sections in order: @font-face, base+roles, ladder, icons', () => {
    const { css } = composeApplyStylesheet({
      tokens: TOKENS,
      scale: SCALE,
      faces: [A_FACE],
      iconRules: [
        {
          selector: '.material-icons',
          declarations: [{ property: 'font-family', value: ['Material Icons'] }],
        },
      ],
    });
    const lines = css.split('\n').filter((line) => line.length > 0);
    expect(lines[0]?.startsWith('@font-face')).toBe(true);
    expect(lines[1]?.startsWith('* {')).toBe(true);
    const ladderStart = lines.findIndex((line) => line.startsWith('h2 {'));
    const roleHeading = lines.findIndex((line) => line.startsWith('h2, h3, h4, h5, h6 {'));
    const icon = lines.findIndex((line) => line.startsWith('.material-icons {'));
    expect(roleHeading).toBeGreaterThan(0);
    // THE ORDER THAT IS LOAD-BEARING: an `h2` ladder rule and the `h2, h3, …`
    // role rule are both (0,0,1) on an <h2>, so the ladder must come LAST to
    // win the source-order tie. Reversing these two lines is a silent no-op in
    // the browser and this is the only place it is caught.
    expect(ladderStart).toBeGreaterThan(roleHeading);
    expect(icon).toBeGreaterThan(ladderStart);
  });

  it('is byte-identical across two calls with the same input', () => {
    // M4-5 byte-compares the persisted string to revert.
    const input = { tokens: TOKENS, scale: SCALE, faces: [A_FACE] };
    expect(composeApplyStylesheet(input).css).toBe(composeApplyStylesheet(input).css);
  });

  it('ends every line with a newline and emits no blank line', () => {
    const { css } = composeApplyStylesheet({ tokens: TOKENS, scale: SCALE, faces: [A_FACE] });
    expect(css.endsWith('\n')).toBe(true);
    expect(css).not.toContain('\n\n');
  });

  it('emits the empty string for a capture with no tokens', () => {
    const composition = composeApplyStylesheet({ tokens: [], scale: SCALE });
    expect(composition.css).toBe('');
    expect(composition.ladderLevelCount).toBe(0);
  });

  it('emits no icon rule when the capture emitted no style rule', () => {
    // Restoration rules repair what M4-2's `*` rule breaks. With no `*` rule
    // nothing is broken, and every rule would set an element's family to the
    // family it already has.
    const iconRules = [
      {
        selector: '.material-icons',
        declarations: [{ property: 'font-family', value: ['Material Icons'] }],
      },
    ];
    const empty = composeApplyStylesheet({ tokens: [], scale: SCALE, iconRules });
    expect(empty.css).toBe('');
    expect(empty.iconRuleCount).toBe(0);
    // THE CONTROL: the identical icon rules against a capture that DOES emit
    // are emitted. Without this the assertion above passes against a composer
    // that never emits an icon rule at all.
    const applied = composeApplyStylesheet({ tokens: TOKENS, scale: SCALE, iconRules });
    expect(applied.iconRuleCount).toBe(1);
    expect(applied.css).toContain('.material-icons {');
  });

  it('emits @font-face even when the capture has no tokens', () => {
    // Not a contradiction with the test above: `faces` is an independent input,
    // and a sheet of only face declarations is inert but well-formed. The point
    // is that the two sections are not gated on each other.
    const composition = composeApplyStylesheet({ tokens: [], scale: [], faces: [A_FACE] });
    expect(composition.fontFaceCount).toBe(1);
    expect(composition.css.startsWith('@font-face')).toBe(true);
  });

  it('carries M4-2 rules through unchanged', () => {
    const composed = composeApplyStylesheet({ tokens: TOKENS, scale: [] });
    // With an empty scale the ladder emits nothing, so the composition is
    // exactly M4-2's stylesheet — which pins that the composer does not quietly
    // rewrite what selectors.ts emitted.
    expect(composed.ladderLevelCount).toBe(0);
    for (const rule of buildApplyRules(TOKENS)) {
      expect(composed.css).toContain(`${rule.selector} {`);
    }
  });

  it('emits only the eight whitelisted properties across the whole sheet', () => {
    const { css } = composeApplyStylesheet({
      tokens: TOKENS,
      scale: SCALE,
      faces: [A_FACE],
      iconRules: [{ selector: '.fa', declarations: [{ property: 'font-weight', value: 900 }] }],
    });
    const properties = new Set<string>();
    let count = 0;
    for (const line of css.split('\n')) {
      if (line.length === 0) continue;
      const body = line.slice(line.indexOf('{') + 1, line.lastIndexOf('}'));
      // Split on `;`, then keep only segments that OPEN with an identifier and a
      // colon. The naive version of this splitter counted
      // `base64,d09GMg==") format("woff2")` as a property, because the `;` in
      // `data:font/woff2;base64,` splits a value that a real CSS parser reads as
      // one quoted string. A test's own splitter being wrong about the output is
      // exactly the kind of green-but-meaningless result this project keeps
      // finding, so the recogniser is anchored rather than permissive.
      for (const declaration of body.split(';')) {
        const property = /^\s*([a-z][a-z0-9-]*)\s*:/.exec(declaration)?.[1];
        if (property !== undefined) {
          properties.add(property);
          count += 1;
        }
      }
    }
    // A minimum count, so this cannot pass against an empty sheet.
    expect(count).toBeGreaterThan(15);
    expect([...properties].sort()).toEqual([
      'font-display',
      'font-family',
      'font-size',
      'font-style',
      'font-weight',
      'letter-spacing',
      'line-height',
      'src',
    ]);
  });

  it('drops an icon rule M4-1 refuses and does not count it as applied', () => {
    const composition = composeApplyStylesheet({
      tokens: TOKENS,
      scale: SCALE,
      iconRules: [
        { selector: '.ok', declarations: [{ property: 'font-family', value: ['Icons'] }] },
        // Unbalanced paren — the defect M4-1's review found, which would
        // otherwise swallow the rest of the sheet.
        { selector: '.bad(', declarations: [{ property: 'font-family', value: ['Icons'] }] },
      ],
    });
    expect(composition.iconRuleCount).toBe(1);
    expect(composition.css).toContain('.ok {');
    expect(composition.css).not.toContain('.bad(');
  });

  describe('rung 2 stylesheets', () => {
    const GOOGLE_CSS =
      '@font-face { font-family: "Inter"; src: url(https://fonts.gstatic.com/s/inter/v1/a.woff2) format("woff2") }';

    it('re-sanitises rather than trusting the sender', () => {
      const composition = composeApplyStylesheet({
        tokens: TOKENS,
        scale: SCALE,
        googleStylesheets: [GOOGLE_CSS],
      });
      expect(composition.googleStylesheetCount).toBe(1);
      expect(composition.css).toContain('fonts.gstatic.com');
    });

    it('refuses a stylesheet naming a non-gstatic host', () => {
      const composition = composeApplyStylesheet({
        tokens: TOKENS,
        scale: SCALE,
        googleStylesheets: [GOOGLE_CSS.replace('fonts.gstatic.com', 'evil.example')],
      });
      expect(composition.googleStylesheetCount).toBe(0);
      expect(composition.droppedGoogleStylesheetCount).toBe(1);
      expect(composition.css).not.toContain('evil.example');
    });

    it('refuses a stylesheet carrying anything but @font-face blocks', () => {
      const composition = composeApplyStylesheet({
        tokens: TOKENS,
        scale: SCALE,
        googleStylesheets: [`${GOOGLE_CSS}\nbody { display: none }`],
      });
      expect(composition.googleStylesheetCount).toBe(0);
      expect(composition.css).not.toContain('display');
    });

    it('carries rung 1 and rung 2 together', () => {
      // The two rungs fail INDEPENDENTLY under CSP (M1-1 / M3-5), so the
      // composer must be able to emit both — there is no single "is the target
      // strict" branch here.
      const composition = composeApplyStylesheet({
        tokens: TOKENS,
        scale: SCALE,
        faces: [A_FACE],
        googleStylesheets: [GOOGLE_CSS],
      });
      expect(composition.fontFaceCount).toBe(1);
      expect(composition.googleStylesheetCount).toBe(1);
      expect(composition.css).toContain('data:font/woff2;base64,');
      expect(composition.css).toContain('fonts.gstatic.com');
    });
  });

  it('reports counts that distinguish an empty section from an unreached one', () => {
    const composition = composeApplyStylesheet({ tokens: TOKENS, scale: SCALE });
    expect(composition).toMatchObject({
      fontFaceCount: 0,
      droppedFaceCount: 0,
      duplicateFaceCount: 0,
      googleStylesheetCount: 0,
      droppedGoogleStylesheetCount: 0,
      ladderLevelCount: 5,
      iconRuleCount: 0,
    });
  });
});
