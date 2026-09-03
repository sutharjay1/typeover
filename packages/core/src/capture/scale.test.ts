// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for type scale derivation (M2-3). Like roles.test.ts, this operates
// on plain `TypeSample[]` — no DOM needed, since scale.ts is a pure data
// transform.
import { describe, expect, it } from 'vitest';
import type { TypeSample } from './sample.js';
import { analyzeScaleRatio, deriveTypeScale } from './scale.js';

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

function repeat(count: number, overrides: Partial<TypeSample> = {}): TypeSample[] {
  return Array.from({ length: count }, (_, i) => sample({ selector: `s-${i}`, ...overrides }));
}

describe('deriveTypeScale — degenerate input', () => {
  it('returns an empty scale for an empty sample list', () => {
    expect(deriveTypeScale([])).toEqual([]);
  });

  it('does not fabricate steps for a page with fewer than 3 distinct sizes', () => {
    const samples = [...repeat(5, { fontSize: 16 }), ...repeat(2, { fontSize: 24 })];
    const scale = deriveTypeScale(samples);
    expect(scale).toHaveLength(2);
    expect(scale.map((s) => s.size)).toEqual([16, 24]);
  });

  it('returns exactly one step when every sample shares one size', () => {
    const scale = deriveTypeScale(repeat(10, { fontSize: 16 }));
    expect(scale).toHaveLength(1);
    expect(scale[0]?.size).toBe(16);
  });
});

describe('deriveTypeScale — a normal page yields at least three ordered steps', () => {
  it('sorts distinct sizes ascending, one step per size', () => {
    const samples = [
      ...repeat(1, { fontSize: 48, lineHeight: 1.1, letterSpacing: -0.01 }),
      ...repeat(4, { fontSize: 28, lineHeight: 1.25, letterSpacing: 0 }),
      ...repeat(30, { fontSize: 16, lineHeight: 1.5, letterSpacing: 0 }),
      ...repeat(10, { fontSize: 13, lineHeight: 1.4, letterSpacing: 0.01 }),
    ];
    const scale = deriveTypeScale(samples);
    expect(scale.map((s) => s.size)).toEqual([13, 16, 28, 48]);
    expect(scale.length).toBeGreaterThanOrEqual(3);
  });
});

describe('deriveTypeScale — near-identical sizes collapse within tolerance', () => {
  it('collapses 40 one-off values around 16px into a single step', () => {
    // Simulates sub-pixel layout noise around one nominal 16px body size.
    const jitter = [15.9, 15.95, 16, 16.02, 16.05, 15.92, 16.08, 15.88, 16.1, 15.97];
    const samples: TypeSample[] = [];
    for (let i = 0; i < 40; i++) {
      const size = jitter[i % jitter.length];
      samples.push(sample({ selector: `p-${i}`, fontSize: size ?? 16 }));
    }
    const scale = deriveTypeScale(samples);
    expect(scale).toHaveLength(1);
  });

  it('does not collapse a genuinely distinct 14px step into a 16px step', () => {
    const samples = [...repeat(20, { fontSize: 16 }), ...repeat(20, { fontSize: 14 })];
    const scale = deriveTypeScale(samples);
    expect(scale.map((s) => s.size)).toEqual([14, 16]);
  });

  it("collapses 15.98 and 16 (the brief's own boundary example) into one step", () => {
    const samples = [sample({ fontSize: 15.98 }), sample({ fontSize: 16 })];
    const scale = deriveTypeScale(samples);
    expect(scale).toHaveLength(1);
  });
});

describe('deriveTypeScale — line-height and letter-spacing per step', () => {
  it('uses the median line-height/letter-spacing across samples that collapse into a step', () => {
    const samples = [
      sample({ fontSize: 16, lineHeight: 1.4, letterSpacing: 0 }),
      sample({ fontSize: 16, lineHeight: 1.5, letterSpacing: 0.01 }),
      sample({ fontSize: 16.02, lineHeight: 1.6, letterSpacing: 0.02 }),
    ];
    const scale = deriveTypeScale(samples);
    expect(scale).toHaveLength(1);
    expect(scale[0]?.lineHeight).toBe(1.5);
    expect(scale[0]?.letterSpacing).toBe(0.01);
  });

  it('passes through the normal-keyword line-height approximation (1.2) from M2-1 unchanged', () => {
    // M2-1 already normalises `line-height: normal` to 1.2 before this module
    // ever sees it — this test guards against scale.ts re-deriving/altering it.
    const scale = deriveTypeScale(repeat(5, { fontSize: 16, lineHeight: 1.2 }));
    expect(scale[0]?.lineHeight).toBe(1.2);
  });
});

describe('analyzeScaleRatio', () => {
  it('reports no ratio for fewer than two steps', () => {
    expect(analyzeScaleRatio([])).toEqual({
      consistent: false,
      ratios: [],
      reason: expect.any(String),
    });
    expect(analyzeScaleRatio([{ size: 16, lineHeight: 1.5, letterSpacing: 0 }])).toEqual({
      consistent: false,
      ratios: [],
      reason: expect.any(String),
    });
  });

  it('reports a consistent ratio for a genuinely geometric scale', () => {
    // 12 * 1.25 = 15, 15 * 1.25 = 18.75, 18.75 * 1.25 = 23.4375
    const scale = deriveTypeScale([
      ...repeat(1, { fontSize: 12 }),
      ...repeat(1, { fontSize: 15 }),
      ...repeat(1, { fontSize: 18.75 }),
      ...repeat(1, { fontSize: 23.4375 }),
    ]);
    const analysis = analyzeScaleRatio(scale);
    expect(analysis.consistent).toBe(true);
    if (analysis.consistent) {
      expect(analysis.ratio).toBeCloseTo(1.25, 2);
    }
  });

  it('honestly reports no consistent ratio for a hand-tuned, non-geometric scale', () => {
    // 14 -> 16 (1.143), 16 -> 24 (1.5), 24 -> 48 (2.0) — no single ratio fits.
    const scale = deriveTypeScale([
      ...repeat(1, { fontSize: 14 }),
      ...repeat(1, { fontSize: 16 }),
      ...repeat(1, { fontSize: 24 }),
      ...repeat(1, { fontSize: 48 }),
    ]);
    const analysis = analyzeScaleRatio(scale);
    expect(analysis.consistent).toBe(false);
    if (!analysis.consistent) {
      expect(analysis.ratios.length).toBe(3);
      expect(analysis.reason).toMatch(/not geometric/);
    }
  });
});
