// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for role clustering (M2-2). Unlike sample.test.ts, this module takes
// plain `TypeSample[]` — no DOM/happy-dom needed at all, since roles.ts is a
// pure data transform. `sample()` below builds one `TypeSample` with sane
// defaults, overridable per test.
import { describe, expect, it } from 'vitest';
import { deriveTypeRoles } from './roles.js';
import {
  type ComputedTextStyle,
  type ElementRect,
  sampleDocument,
  type TypeSample,
} from './sample.js';

function sample(overrides: Partial<TypeSample> = {}): TypeSample {
  return {
    tagName: 'p',
    selector: 'p',
    fontFamilyStack: ['Inter', 'sans-serif'],
    fontFamily: 'Inter',
    fontWeight: 400,
    fontSize: 16,
    lineHeight: 1.5,
    letterSpacing: 0,
    fontStyle: 'normal',
    occurrences: 1,
    ...overrides,
  };
}

/** `count` copies of the same sample shape, with distinct selectors so a
 * test can tell them apart if needed. */
function repeat(count: number, overrides: Partial<TypeSample> = {}): TypeSample[] {
  return Array.from({ length: count }, (_, i) =>
    sample({ selector: `${overrides.tagName ?? 'p'}-${i}`, ...overrides }),
  );
}

function rolesOf(tokens: ReturnType<typeof deriveTypeRoles>): string[] {
  return tokens.map((t) => t.role).sort();
}

describe('deriveTypeRoles — degenerate input', () => {
  it('returns no tokens for an empty sample list', () => {
    expect(deriveTypeRoles([])).toEqual([]);
  });

  it('fabricates nothing for a single sample: only body has evidence', () => {
    const tokens = deriveTypeRoles([sample()]);
    expect(rolesOf(tokens)).toEqual(['body']);
  });
});

describe('deriveTypeRoles — body selection (most-repeated, not largest)', () => {
  it('picks the most-repeated style as body even when a rarer style is bigger', () => {
    const samples = [
      ...repeat(20, { tagName: 'p', fontSize: 16, fontWeight: 400 }),
      sample({ tagName: 'div', selector: 'div.hero', fontSize: 48, fontWeight: 700 }),
    ];
    const tokens = deriveTypeRoles(samples);
    const body = tokens.find((t) => t.role === 'body');
    expect(body?.size).toBe(16);
    expect(body?.family).toBe('Inter');
  });
});

describe('deriveTypeRoles — the styled-<div>-as-heading acceptance case', () => {
  it('classifies a <div> with heading-scale type as heading, not body', () => {
    const samples = [
      ...repeat(10, { tagName: 'p', fontSize: 16, fontWeight: 400 }),
      sample({ tagName: 'div', selector: 'div.hero-title', fontSize: 32, fontWeight: 700 }),
    ];
    const tokens = deriveTypeRoles(samples);
    const heading = tokens.find((t) => t.role === 'heading');
    expect(heading).toBeDefined();
    expect(heading?.size).toBe(32);
    expect(heading?.sampleSelector).toBe('div.hero-title');
    // Not classified as body:
    const body = tokens.find((t) => t.role === 'body');
    expect(body?.size).toBe(16);
    // And, per the brief's explicit acceptance criterion, a single heading-scale
    // outlier is 'heading', never 'display' — there's no second data point to
    // prove a distinct, larger "hero" tier exists above it.
    expect(tokens.find((t) => t.role === 'display')).toBeUndefined();
  });

  it('does not classify a small ratio difference (noise) as a heading', () => {
    const samples = [
      ...repeat(10, { tagName: 'p', fontSize: 16, fontWeight: 400 }),
      // 17/16 = 1.0625, well under the 1.15 heading-scale threshold.
      sample({ tagName: 'div', selector: 'div.slightly-bigger', fontSize: 17, fontWeight: 400 }),
    ];
    const tokens = deriveTypeRoles(samples);
    expect(tokens.find((t) => t.role === 'heading')).toBeUndefined();
  });
});

describe('deriveTypeRoles — display vs. heading (the "jump" heuristic)', () => {
  it('promotes the largest cluster to display only when a second, smaller heading tier exists', () => {
    const samples = [
      ...repeat(20, { tagName: 'p', fontSize: 16, fontWeight: 400 }),
      ...repeat(5, { tagName: 'h2', fontSize: 24, fontWeight: 700 }),
      sample({ tagName: 'h1', selector: 'h1.hero', fontSize: 64, fontWeight: 800 }),
    ];
    const tokens = deriveTypeRoles(samples);
    const display = tokens.find((t) => t.role === 'display');
    const heading = tokens.find((t) => t.role === 'heading');
    expect(display?.size).toBe(64);
    expect(heading?.size).toBe(24);
  });

  it('does not fabricate a display role when heading-scale sizes are close together', () => {
    // 16 body; 20 and 22 are both heading-scale (>=1.15x body) but 22/20 = 1.1,
    // well under the 1.3 display-jump ratio — no evidence of a separate tier.
    const samples = [
      ...repeat(20, { tagName: 'p', fontSize: 16, fontWeight: 400 }),
      ...repeat(3, { tagName: 'h3', fontSize: 20, fontWeight: 700 }),
      ...repeat(2, { tagName: 'h2', fontSize: 22, fontWeight: 700 }),
    ];
    const tokens = deriveTypeRoles(samples);
    expect(tokens.find((t) => t.role === 'display')).toBeUndefined();
    expect(tokens.find((t) => t.role === 'heading')).toBeDefined();
  });

  it('emits no display role for a page with no display type at all', () => {
    const samples = repeat(10, { tagName: 'p', fontSize: 16, fontWeight: 400 });
    const tokens = deriveTypeRoles(samples);
    expect(tokens.find((t) => t.role === 'display')).toBeUndefined();
    expect(tokens.find((t) => t.role === 'heading')).toBeUndefined();
    expect(rolesOf(tokens)).toEqual(['body']);
  });
});

describe('deriveTypeRoles — monospace classification (family, not tag)', () => {
  it('classifies a <code> tag with the generic "monospace" fallback as mono', () => {
    const samples = [
      ...repeat(10, { tagName: 'p', fontSize: 16 }),
      sample({
        tagName: 'code',
        selector: 'code',
        fontFamily: 'Menlo',
        fontFamilyStack: ['Menlo', 'monospace'],
        fontSize: 14,
      }),
    ];
    const tokens = deriveTypeRoles(samples);
    const mono = tokens.find((t) => t.role === 'mono');
    expect(mono?.family).toBe('Menlo');
  });

  it('classifies a <div> in a monospace family as mono regardless of tag', () => {
    const samples = [
      ...repeat(10, { tagName: 'p', fontSize: 16 }),
      sample({
        tagName: 'div',
        selector: 'div.code-preview',
        fontFamily: 'JetBrains Mono',
        fontFamilyStack: ['JetBrains Mono', 'monospace'],
        fontSize: 14,
      }),
    ];
    const tokens = deriveTypeRoles(samples);
    const mono = tokens.find((t) => t.role === 'mono');
    expect(mono).toBeDefined();
    expect(mono?.family).toBe('JetBrains Mono');
    expect(mono?.sampleSelector).toBe('div.code-preview');
  });

  it('recognises a known monospace family with no "mono" substring in its name', () => {
    const samples = [
      sample({
        tagName: 'pre',
        selector: 'pre',
        fontFamily: 'Consolas',
        fontFamilyStack: ['Consolas', 'monospace'],
        fontSize: 14,
      }),
    ];
    const tokens = deriveTypeRoles(samples);
    expect(tokens.find((t) => t.role === 'mono')).toBeDefined();
  });

  it('emits no mono role when nothing on the page is monospace', () => {
    const tokens = deriveTypeRoles(repeat(5, { tagName: 'p', fontSize: 16 }));
    expect(tokens.find((t) => t.role === 'mono')).toBeUndefined();
  });
});

describe('deriveTypeRoles — ui classification (tag-informed, not appearance-only)', () => {
  it('classifies a cluster made mostly of button/input elements as ui', () => {
    const samples = [
      ...repeat(15, { tagName: 'p', fontSize: 16, fontFamily: 'Georgia' }),
      ...repeat(6, {
        tagName: 'button',
        fontFamily: 'Inter',
        fontFamilyStack: ['Inter', 'sans-serif'],
        fontWeight: 600,
        fontSize: 14,
      }),
      sample({
        tagName: 'input',
        selector: 'input.search',
        fontFamily: 'Inter',
        fontFamilyStack: ['Inter', 'sans-serif'],
        fontWeight: 600,
        fontSize: 14,
      }),
    ];
    const tokens = deriveTypeRoles(samples);
    const ui = tokens.find((t) => t.role === 'ui');
    expect(ui).toBeDefined();
    expect(ui?.family).toBe('Inter');
    expect(ui?.weight).toBe(600);
  });

  it('does not classify a stray <label> sharing the body style as ui', () => {
    const samples = [
      ...repeat(15, { tagName: 'p', fontSize: 16, fontFamily: 'Georgia' }),
      sample({ tagName: 'label', selector: 'label.one-off', fontFamily: 'Georgia', fontSize: 16 }),
    ];
    const tokens = deriveTypeRoles(samples);
    // The label is a small minority of its (family, weight, size) cluster —
    // the cluster is majority <p>, so it stays classified as body, not ui.
    expect(tokens.find((t) => t.role === 'ui')).toBeUndefined();
  });

  it('emits no ui role when the page has no button/input/label/select/textarea', () => {
    const tokens = deriveTypeRoles(repeat(5, { tagName: 'p', fontSize: 16 }));
    expect(tokens.find((t) => t.role === 'ui')).toBeUndefined();
  });
});

describe('deriveTypeRoles — near-identical sizes collapse before clustering', () => {
  it('treats 15.9/16/16.02px body copy as one body cluster, not three', () => {
    const samples = [
      ...repeat(10, { tagName: 'p', fontSize: 16 }),
      ...repeat(10, { tagName: 'p', fontSize: 15.9 }),
      ...repeat(10, { tagName: 'p', fontSize: 16.02 }),
    ];
    const tokens = deriveTypeRoles(samples);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.role).toBe('body');
  });

  it('keeps a genuinely distinct size (14px vs 16px) as a separate cluster', () => {
    const samples = [...repeat(20, { fontSize: 16 }), ...repeat(20, { fontSize: 14 })];
    const tokens = deriveTypeRoles(samples);
    // Both clusters are non-UI, non-mono text; whichever has more samples wins
    // 'body' and the other — 14/16 = 0.875, so 14 is NOT heading-scale relative
    // to a 16px body, and 16/14 = 1.14, just under the 1.15 heading threshold —
    // so only one role (body) has evidence either way. This test's point is
    // narrower: the two distinct sizes must not have been silently merged.
    expect(rolesOf(tokens)).toEqual(['body']);
    const body = tokens.find((t) => t.role === 'body');
    expect(body?.size === 16 || body?.size === 14).toBe(true);
  });
});

describe('deriveTypeRoles — representative token construction', () => {
  it('anchors the emitted stack/selector to a real sample near the cluster median', () => {
    const samples = [
      sample({ selector: 'p.a', fontSize: 15.9, lineHeight: 1.4, letterSpacing: 0 }),
      sample({ selector: 'p.b', fontSize: 16.0, lineHeight: 1.5, letterSpacing: 0.01 }),
      sample({ selector: 'p.c', fontSize: 16.1, lineHeight: 1.6, letterSpacing: 0.02 }),
    ];
    const tokens = deriveTypeRoles(samples);
    expect(tokens).toHaveLength(1);
    const body = tokens[0];
    // Median size is 16.0 -> the anchor sample is p.b (fontSize exactly 16.0).
    expect(body?.sampleSelector).toBe('p.b');
    expect(body?.stack).toEqual(['Inter', 'sans-serif']);
    // lineHeight/letterSpacing are the medians across the cluster.
    expect(body?.lineHeight).toBe(1.5);
    expect(body?.letterSpacing).toBe(0.01);
  });
});

describe('deriveTypeRoles — fontStyle has no effect on clustering', () => {
  it('folds an italic sample into the same cluster as its upright counterpart', () => {
    const samples = [
      ...repeat(9, { tagName: 'p', fontSize: 16, fontStyle: 'normal' }),
      sample({ tagName: 'em', selector: 'em', fontSize: 16, fontStyle: 'italic' }),
    ];
    const tokens = deriveTypeRoles(samples);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]?.role).toBe('body');
  });
});

describe('deriveTypeRoles — a normal page produces all five roles when evidence exists', () => {
  it('produces display, heading, body, mono, and ui tokens together', () => {
    const samples = [
      sample({
        tagName: 'h1',
        selector: 'h1',
        fontFamily: 'Georgia',
        fontFamilyStack: ['Georgia', 'serif'],
        fontSize: 56,
        fontWeight: 800,
      }),
      ...repeat(4, {
        tagName: 'h2',
        fontFamily: 'Georgia',
        fontFamilyStack: ['Georgia', 'serif'],
        fontSize: 28,
        fontWeight: 700,
      }),
      ...repeat(30, {
        tagName: 'p',
        fontFamily: 'Georgia',
        fontFamilyStack: ['Georgia', 'serif'],
        fontSize: 16,
        fontWeight: 400,
      }),
      ...repeat(8, {
        tagName: 'button',
        fontFamily: 'Inter',
        fontFamilyStack: ['Inter', 'sans-serif'],
        fontSize: 14,
        fontWeight: 600,
      }),
      ...repeat(3, {
        tagName: 'code',
        fontFamily: 'Menlo',
        fontFamilyStack: ['Menlo', 'monospace'],
        fontSize: 14,
        fontWeight: 400,
      }),
    ];
    const tokens = deriveTypeRoles(samples);
    expect(rolesOf(tokens)).toEqual(['body', 'display', 'heading', 'mono', 'ui']);
  });
});

// ---------------------------------------------------------------------------
// Fix round 2 — the SIGNATURE_REPEAT_QUOTA / occurrences flip case.
//
// `SIGNATURE_REPEAT_QUOTA` in sample.ts caps how many samples of ANY heavily-
// repeated style get KEPT, at 5 — including body copy itself, which is
// almost always the most heavily repeated style on a real page. A repeated
// *secondary* cluster (a footer's `<a>`s, a nav's `<li>`s) that also exceeds
// the quota gets capped to the same 5, and — because `<a>` is deliberately
// NOT in `UI_TAGS` — competes on equal footing with the capped body cluster.
// Pre-fix, `pickLargestByCount` compared `cluster.samples.length` (5 vs 5:
// a tie), broken by "whichever cluster sample.ts's clustering built first" —
// document-order/size-order dependent, unrelated to which style is actually
// body text. This end-to-end test (real `sampleDocument` output fed straight
// into `deriveTypeRoles`, exactly the M2-1→M2-2 pipeline) reproduces that
// exact flip and asserts it no longer happens.
describe('deriveTypeRoles — body survives sample.ts quota capping (fix round 2 flip case)', () => {
  const VISIBLE_STYLE: ComputedTextStyle = {
    display: 'block',
    visibility: 'visible',
    opacity: '1',
    overflow: 'visible',
    fontFamily: 'Inter, sans-serif',
    fontWeight: '400',
    fontSize: '16px',
    lineHeight: '1.5',
    letterSpacing: 'normal',
    fontStyle: 'normal',
  };
  const VISIBLE_RECT: ElementRect = {
    top: 0,
    left: 0,
    right: 200,
    bottom: 40,
    width: 200,
    height: 40,
  };

  function buildFixture() {
    // 200 <p> sharing one style — the real body copy, a large flood that
    // SIGNATURE_REPEAT_QUOTA will cap to 5 kept samples.
    const body = Array.from(
      { length: 200 },
      (_, i) => `<p class="body-${i}">Body copy paragraph number ${i}.</p>`,
    ).join('');
    // 8 <a> sharing a DIFFERENT, smaller/distinct style — a footer nav link
    // cluster. 8 also exceeds the quota (5), so it too gets capped to 5 kept
    // samples: exactly the "5 vs 5" collision the round-2 review flagged.
    // Not UI-tagged (UI_TAGS excludes <a> deliberately), so it competes as
    // plain body-ish text, not as `ui`.
    const footer = Array.from(
      { length: 8 },
      (_, i) => `<a class="footer-${i}" href="#">Footer link ${i}</a>`,
    ).join('');
    document.body.innerHTML = body + footer;

    const getComputedStyle = (element: Element): ComputedTextStyle => {
      const tag = element.tagName.toLowerCase();
      if (tag === 'p') return { ...VISIBLE_STYLE, fontFamily: 'Georgia, serif', fontSize: '16px' };
      if (tag === 'a')
        return { ...VISIBLE_STYLE, fontFamily: 'Arial, sans-serif', fontSize: '13px' };
      return VISIBLE_STYLE;
    };
    const getBoundingRect = (_element: Element): ElementRect => VISIBLE_RECT;
    return { getComputedStyle, getBoundingRect };
  }

  it('sampleDocument caps both clusters to the same kept-sample count (the setup for the bug)', () => {
    const { getComputedStyle, getBoundingRect } = buildFixture();
    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);

    const bodyKept = samples.filter((s) => s.tagName === 'p');
    const footerKept = samples.filter((s) => s.tagName === 'a');
    // Both capped to the SIGNATURE_REPEAT_QUOTA (5), despite 200 vs 8 real
    // elements — confirming the premise: without occurrence data, these two
    // clusters are indistinguishable by `.length`.
    expect(bodyKept).toHaveLength(5);
    expect(footerKept).toHaveLength(5);
    // But the true volume survives via `occurrences`.
    expect(bodyKept.reduce((sum, s) => sum + s.occurrences, 0)).toBe(200);
    expect(footerKept.reduce((sum, s) => sum + s.occurrences, 0)).toBe(8);
  });

  it('deriveTypeRoles picks the true body style (200 real elements), not the capped-to-the-same-size footer cluster (8)', () => {
    const { getComputedStyle, getBoundingRect } = buildFixture();
    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);

    const tokens = deriveTypeRoles(samples);
    const body = tokens.find((t) => t.role === 'body');

    expect(body).toBeDefined();
    expect(body?.family).toBe('Georgia');
    expect(body?.size).toBe(16);
  });
});
