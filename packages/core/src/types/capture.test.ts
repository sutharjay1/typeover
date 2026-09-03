// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for the versioned capture document type (M1-3): parseCapture's
// accept/reject behavior, the `assets` no-content constraint, and the
// exhaustiveness of the TransferOutcome/FontApplyOutcome consumers.
import { describe, expect, it } from 'vitest';
import {
  assertNever,
  type Capture,
  type CaptureParseResult,
  describeFontApplyOutcome,
  describeTransferOutcome,
  type FontApplyOutcome,
  type FontDescriptor,
  parseCapture,
  type TransferOutcome,
  type TypeToken,
} from './capture.js';

function validTypeToken(overrides: Partial<TypeToken> = {}): TypeToken {
  return {
    role: 'body',
    family: 'Inter',
    stack: ['Inter', 'sans-serif'],
    weight: 400,
    size: 16,
    lineHeight: 1.5,
    letterSpacing: 0,
    sampleSelector: 'p',
    ...overrides,
  };
}

function validFontDescriptor(overrides: Partial<FontDescriptor> = {}): FontDescriptor {
  return {
    id: 'inter-400-normal',
    family: 'Inter',
    weight: 400,
    style: 'normal',
    origin: 'google',
    sourceUrl: 'https://fonts.gstatic.com/inter.woff2',
    format: 'woff2',
    isIconFont: false,
    commercial: null,
    transfer: { kind: 'bytes' },
    ...overrides,
  };
}

/**
 * Coerce an arbitrary value to type `T` for a deliberately-malformed test
 * fixture, without writing a literal `any` anywhere a lint rule could catch
 * it (Biome's `noExplicitAny` is `error` project-wide). `T` is inferred from
 * the expected type at each call site (e.g. the property type of the object
 * literal the result is assigned into), so callers read as plain values —
 * `role: bad('title')` — while still producing input `parseCapture` must
 * reject.
 */
function bad<T>(value: unknown): T {
  return value as T;
}

function validCapture(overrides: Partial<Capture> = {}): Capture {
  return {
    version: 1,
    source: { origin: 'https://example.com', title: 'Example', capturedAt: 1_725_000_000_000 },
    tokens: { typography: [validTypeToken()] },
    fonts: [validFontDescriptor()],
    scale: [{ size: 16, lineHeight: 1.5, letterSpacing: 0 }],
    assets: {},
    ...overrides,
  };
}

function expectOk(result: CaptureParseResult): asserts result is { ok: true; value: Capture } {
  if (!result.ok) {
    throw new Error(`expected ok, got error: ${result.error.path}: ${result.error.message}`);
  }
}

function expectErr(
  result: CaptureParseResult,
): asserts result is { ok: false; error: { path: string; message: string } } {
  if (result.ok) {
    throw new Error('expected error, got ok');
  }
}

describe('parseCapture — accepts valid input', () => {
  it('accepts a minimal valid v1 capture', () => {
    const result = parseCapture(validCapture());
    expectOk(result);
    expect(result.value.version).toBe(1);
    expect(result.value.tokens.typography).toHaveLength(1);
    expect(result.value.fonts).toHaveLength(1);
    expect(result.value.assets).toEqual({});
  });

  it('accepts optional v2-reserved tokens.color/tokens.spacing when present as arrays', () => {
    const result = parseCapture(
      validCapture({
        tokens: { typography: [validTypeToken()], color: [], spacing: [] },
      }),
    );
    expectOk(result);
    expect(result.value.tokens.color).toEqual([]);
    expect(result.value.tokens.spacing).toEqual([]);
  });

  it('round-trips every TransferOutcome kind', () => {
    const outcomes: TransferOutcome[] = [
      { kind: 'bytes' },
      { kind: 'google-fonts', url: 'https://fonts.google.com/specimen/Inter' },
      { kind: 'substitute', substituteFamily: 'Roboto', reason: 'nearest metric match' },
      { kind: 'family-name-only', reason: 'source CDN refused CORS' },
    ];
    for (const transfer of outcomes) {
      const result = parseCapture(validCapture({ fonts: [validFontDescriptor({ transfer })] }));
      expectOk(result);
      expect(result.value.fonts[0]?.transfer).toEqual(transfer);
    }
  });

  it('accepts null sourceUrl, null format, and a populated commercial object', () => {
    const result = parseCapture(
      validCapture({
        fonts: [
          validFontDescriptor({
            sourceUrl: null,
            format: null,
            origin: 'system',
            commercial: { foundry: 'Monotype', purchaseUrl: 'https://example.com/buy' },
          }),
        ],
      }),
    );
    expectOk(result);
    expect(result.value.fonts[0]?.sourceUrl).toBeNull();
    expect(result.value.fonts[0]?.commercial).toEqual({
      foundry: 'Monotype',
      purchaseUrl: 'https://example.com/buy',
    });
  });
});

describe('parseCapture — rejects unsupported version', () => {
  it('rejects a version: 2 document rather than silently accepting it', () => {
    const v2Document = { ...validCapture(), version: 2 };
    const result = parseCapture(v2Document);
    expectErr(result);
    expect(result.error.path).toBe('capture.version');
    expect(result.error.message).toContain('version 1 is supported');
  });

  it('rejects a missing version field', () => {
    const withoutVersion: Record<string, unknown> = { ...validCapture() };
    // biome-ignore lint/complexity/useLiteralKeys: bracket notation required by tsconfig noPropertyAccessFromIndexSignature
    delete withoutVersion['version'];
    const result = parseCapture(withoutVersion);
    expectErr(result);
    expect(result.error.path).toBe('capture.version');
  });

  it('rejects version as a string "1" (wrong type, not just wrong value)', () => {
    const result = parseCapture({ ...validCapture(), version: '1' });
    expectErr(result);
    expect(result.error.path).toBe('capture.version');
  });
});

describe('parseCapture — rejects malformed top-level input', () => {
  it.each([null, undefined, 'a string', 42, ['array', 'not', 'object']])(
    'rejects non-object input: %j',
    (input) => {
      const result = parseCapture(input);
      expectErr(result);
    },
  );

  it('rejects a document missing capture.source', () => {
    const doc: Record<string, unknown> = { ...validCapture() };
    // biome-ignore lint/complexity/useLiteralKeys: bracket notation required by tsconfig noPropertyAccessFromIndexSignature
    delete doc['source'];
    const result = parseCapture(doc);
    expectErr(result);
    expect(result.error.path).toBe('capture.source');
  });

  it('rejects a blank source.origin', () => {
    const result = parseCapture(
      validCapture({ source: { origin: '  ', title: 'x', capturedAt: 1 } }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.source.origin');
  });

  it('rejects a non-numeric source.capturedAt', () => {
    const result = parseCapture(
      validCapture({
        source: { origin: 'https://x.com', title: 'x', capturedAt: bad('yesterday') },
      }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.source.capturedAt');
  });

  it('rejects a missing tokens.typography', () => {
    const doc = validCapture();
    const tokens: Record<string, unknown> = { ...doc.tokens };
    // biome-ignore lint/complexity/useLiteralKeys: bracket notation required by tsconfig noPropertyAccessFromIndexSignature
    delete tokens['typography'];
    const result = parseCapture({ ...doc, tokens });
    expectErr(result);
    expect(result.error.path).toBe('capture.tokens.typography');
  });

  it('rejects tokens.color when present but not an array', () => {
    const doc = validCapture();
    const result = parseCapture({
      ...doc,
      tokens: { ...doc.tokens, color: bad('not-an-array') },
    });
    expectErr(result);
    expect(result.error.path).toBe('capture.tokens.color');
  });

  it('rejects fonts that is not an array', () => {
    const result = parseCapture(validCapture({ fonts: bad({}) }));
    expectErr(result);
    expect(result.error.path).toBe('capture.fonts');
  });

  it('rejects scale that is not an array', () => {
    const result = parseCapture(validCapture({ scale: bad('nope') }));
    expectErr(result);
    expect(result.error.path).toBe('capture.scale');
  });
});

describe('parseCapture — rejects malformed TypeToken entries', () => {
  it('rejects an invalid role enum value', () => {
    const result = parseCapture(
      validCapture({ tokens: { typography: [validTypeToken({ role: bad('title') })] } }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.tokens.typography[0].role');
  });

  it('rejects a blank family', () => {
    const result = parseCapture(
      validCapture({ tokens: { typography: [validTypeToken({ family: '' })] } }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.tokens.typography[0].family');
  });

  it('rejects an empty stack array', () => {
    const result = parseCapture(
      validCapture({ tokens: { typography: [validTypeToken({ stack: [] })] } }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.tokens.typography[0].stack');
  });

  it('rejects a non-string stack entry', () => {
    const result = parseCapture(
      validCapture({ tokens: { typography: [validTypeToken({ stack: [bad(123)] })] } }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.tokens.typography[0].stack[0]');
  });

  it('rejects a non-numeric weight', () => {
    const result = parseCapture(
      validCapture({ tokens: { typography: [validTypeToken({ weight: bad('bold') })] } }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.tokens.typography[0].weight');
  });

  it('rejects a blank sampleSelector', () => {
    const result = parseCapture(
      validCapture({ tokens: { typography: [validTypeToken({ sampleSelector: '' })] } }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.tokens.typography[0].sampleSelector');
  });
});

describe('parseCapture — rejects malformed FontDescriptor entries', () => {
  it('rejects an invalid style enum value', () => {
    const result = parseCapture(
      validCapture({ fonts: [validFontDescriptor({ style: bad('oblique') })] }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.fonts[0].style');
  });

  it('rejects an invalid origin enum value', () => {
    const result = parseCapture(
      validCapture({ fonts: [validFontDescriptor({ origin: bad('dropbox') })] }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.fonts[0].origin');
  });

  it('rejects an invalid format enum value (when non-null)', () => {
    const result = parseCapture(
      validCapture({ fonts: [validFontDescriptor({ format: bad('eot') })] }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.fonts[0].format');
  });

  it('rejects a non-boolean isIconFont', () => {
    const result = parseCapture(
      validCapture({ fonts: [validFontDescriptor({ isIconFont: bad('no') })] }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.fonts[0].isIconFont');
  });

  it('rejects a commercial object missing purchaseUrl', () => {
    const result = parseCapture(
      validCapture({
        fonts: [
          validFontDescriptor({
            commercial: bad({ foundry: 'Monotype' }),
          }),
        ],
      }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.fonts[0].commercial.purchaseUrl');
  });

  it('rejects a blank id', () => {
    const result = parseCapture(validCapture({ fonts: [validFontDescriptor({ id: '' })] }));
    expectErr(result);
    expect(result.error.path).toBe('capture.fonts[0].id');
  });

  it('rejects an unknown transfer.kind', () => {
    const result = parseCapture(
      validCapture({
        fonts: [validFontDescriptor({ transfer: bad({ kind: 'telepathy' }) })],
      }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.fonts[0].transfer.kind');
  });

  it('rejects a google-fonts transfer missing url', () => {
    const result = parseCapture(
      validCapture({
        fonts: [validFontDescriptor({ transfer: bad({ kind: 'google-fonts' }) })],
      }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.fonts[0].transfer.url');
  });

  it('rejects a substitute transfer missing reason', () => {
    const result = parseCapture(
      validCapture({
        fonts: [
          validFontDescriptor({
            transfer: bad({ kind: 'substitute', substituteFamily: 'Roboto' }),
          }),
        ],
      }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.fonts[0].transfer.reason');
  });
});

describe('parseCapture — rejects malformed ScaleStep entries', () => {
  it('rejects a non-numeric lineHeight', () => {
    const result = parseCapture(
      validCapture({ scale: [{ size: 16, lineHeight: bad('tall'), letterSpacing: 0 }] }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.scale[0].lineHeight');
  });
});

describe('parseCapture — the `assets` no-content constraint', () => {
  it('accepts an empty assets object', () => {
    const result = parseCapture(validCapture({ assets: {} }));
    expectOk(result);
  });

  it('rejects assets with keys — font bytes must never be baked into a serialised capture', () => {
    const result = parseCapture(
      validCapture({ assets: bad({ 'inter-400-normal': 'AAAA...base64...' }) }),
    );
    expectErr(result);
    expect(result.error.path).toBe('capture.assets');
    expect(result.error.message).toContain('inter-400-normal');
  });

  it('rejects assets that is not an object at all', () => {
    const result = parseCapture(validCapture({ assets: bad([]) }));
    expectErr(result);
    expect(result.error.path).toBe('capture.assets');
  });

  it('rejects a missing assets field', () => {
    const doc: Record<string, unknown> = { ...validCapture() };
    // biome-ignore lint/complexity/useLiteralKeys: bracket notation required by tsconfig noPropertyAccessFromIndexSignature
    delete doc['assets'];
    const result = parseCapture(doc);
    expectErr(result);
    expect(result.error.path).toBe('capture.assets');
  });
});

describe('exhaustiveness — TransferOutcome and FontApplyOutcome', () => {
  it('describeTransferOutcome handles every current variant', () => {
    const outcomes: TransferOutcome[] = [
      { kind: 'bytes' },
      { kind: 'google-fonts', url: 'https://fonts.google.com/specimen/Inter' },
      { kind: 'substitute', substituteFamily: 'Roboto', reason: 'metric match' },
      { kind: 'family-name-only', reason: 'no free source found' },
    ];
    for (const outcome of outcomes) {
      expect(describeTransferOutcome(outcome)).toEqual(expect.any(String));
      expect(describeTransferOutcome(outcome).length).toBeGreaterThan(0);
    }
  });

  it('describeFontApplyOutcome handles every current variant', () => {
    const outcomes: FontApplyOutcome[] = [
      { kind: 'applied' },
      { kind: 'blocked-by-target-csp', effectiveDirective: 'font-src' },
      { kind: 'family-name-only', reason: 'blocked by target CSP' },
    ];
    for (const outcome of outcomes) {
      expect(describeFontApplyOutcome(outcome)).toEqual(expect.any(String));
      expect(describeFontApplyOutcome(outcome).length).toBeGreaterThan(0);
    }
  });

  it('assertNever throws at runtime if ever reached with an unhandled value', () => {
    // Exercises assertNever's own body for coverage. In real, non-adversarial
    // callers this is unreachable — the whole point is that TypeScript
    // refuses to compile a call site that could reach it (see the file-level
    // comment on assertNever, and the M1-3 report's step 3 for the
    // typecheck-fails proof).
    expect(() => assertNever(bad({ kind: 'made-up' }))).toThrow(
      /Unhandled discriminated union member/,
    );
  });
});
