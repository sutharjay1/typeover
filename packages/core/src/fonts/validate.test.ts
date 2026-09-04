// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for font binary validation and size caps (M3-2).
//
// Every describe block below is named "font validation — …" so the plan's
// verification command (`-t "font validation"`) selects the whole file rather
// than a subset of it.
//
// ---------------------------------------------------------------------------
// The control rule these tests follow
// ---------------------------------------------------------------------------
//
// A test that asserts something is REJECTED proves nothing on its own: a
// function that rejects everything (or that was never reached) passes it just
// as happily as a correct one. So every rejection case here is paired with a
// control that is identical except for the one property under test —
// `withWoff2Magic(png)` is the same buffer, the same length, through the same
// call, with only the four leading bytes swapped — and asserts it IS
// accepted. If the control fails, the rejection assertion above it means
// nothing, and the pair fails together.
import { describe, expect, it } from 'vitest';
import { describeTransferOutcome, parseCapture } from '../types/capture.js';
import {
  createFontByteBudget,
  DEFAULT_MAX_CAPTURE_BYTES,
  DEFAULT_MAX_FACE_BYTES,
  describeFontRejection,
  type FontRejection,
  fontFormatOfSignature,
  fontRejectionToTransferOutcome,
  remainingCaptureBytes,
  sniffFontSignature,
  validateFontBytes,
} from './validate.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const WOFF2_MAGIC = [0x77, 0x4f, 0x46, 0x32] as const;

/** The six accepted signatures, with what each should be reported as. */
const VALID_SIGNATURES = [
  { name: 'wOF2 (WOFF2)', magic: [0x77, 0x4f, 0x46, 0x32], signature: 'woff2', format: 'woff2' },
  { name: 'wOFF (WOFF)', magic: [0x77, 0x4f, 0x46, 0x46], signature: 'woff', format: 'woff' },
  { name: 'OTTO (CFF OpenType)', magic: [0x4f, 0x54, 0x54, 0x4f], signature: 'otf', format: 'otf' },
  {
    name: '\\x00\\x01\\x00\\x00 (TrueType sfnt version)',
    magic: [0x00, 0x01, 0x00, 0x00],
    signature: 'ttf',
    format: 'ttf',
  },
  {
    name: 'ttcf (TrueType Collection)',
    magic: [0x74, 0x74, 0x63, 0x66],
    signature: 'ttc',
    // A collection has no `FontFormat` member — see fontFormatOfSignature.
    format: null,
  },
  {
    name: 'true (legacy Apple TrueType)',
    magic: [0x74, 0x72, 0x75, 0x65],
    signature: 'ttf',
    format: 'ttf',
  },
] as const;

/** The three payloads the acceptance criteria name, by their real magic numbers. */
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]; // \x89PNG\r\n\x1a\n
const ZIP = [0x50, 0x4b, 0x03, 0x04]; // PK\x03\x04

/** `<!DOCTYPE html>…` — what a login wall or an error page actually serves. */
const HTML = [...new TextEncoder().encode('<!DOCTYPE html>\n<html><body>nope</body></html>')];

function bytes(leading: readonly number[], totalLength = leading.length): Uint8Array {
  const out = new Uint8Array(Math.max(totalLength, leading.length));
  out.set(leading);
  return out;
}

/**
 * The control transform. Same buffer, same length, same call — only the four
 * leading bytes replaced with a real WOFF2 signature. See this file's header.
 */
function withWoff2Magic(input: Uint8Array): Uint8Array {
  const copy = new Uint8Array(input);
  copy.set(WOFF2_MAGIC);
  return copy;
}

function accept(input: Uint8Array | ArrayBuffer, budget = createFontByteBudget()) {
  const result = validateFontBytes(input, budget);
  if (!result.ok) {
    throw new Error(
      `expected acceptance, got rejection: ${describeFontRejection(result.rejection)}`,
    );
  }
  return result;
}

function reject(input: Uint8Array | ArrayBuffer, budget = createFontByteBudget()): FontRejection {
  const result = validateFontBytes(input, budget);
  if (result.ok) throw new Error(`expected rejection, got acceptance (${result.signature})`);
  return result.rejection;
}

// ---------------------------------------------------------------------------
// Signatures
// ---------------------------------------------------------------------------

describe('font validation — the six accepted signatures', () => {
  for (const entry of VALID_SIGNATURES) {
    it(`accepts ${entry.name}`, () => {
      const result = accept(bytes(entry.magic, 1024));
      expect(result.signature).toBe(entry.signature);
      expect(result.format).toBe(entry.format);
      expect(result.byteLength).toBe(1024);
    });
  }

  it('accepts a signature that is the entire file — exactly four bytes', () => {
    // Also the control for the under-four-bytes cases below: it proves the
    // length check rejects at three, not at "anything small".
    expect(accept(bytes(WOFF2_MAGIC)).signature).toBe('woff2');
  });

  it('reports every FontSignature through fontFormatOfSignature, collection as null', () => {
    expect(fontFormatOfSignature('woff2')).toBe('woff2');
    expect(fontFormatOfSignature('woff')).toBe('woff');
    expect(fontFormatOfSignature('otf')).toBe('otf');
    expect(fontFormatOfSignature('ttf')).toBe('ttf');
    expect(fontFormatOfSignature('ttc')).toBeNull();
  });
});

describe('font validation — non-font payloads are rejected', () => {
  const payloads = [
    { name: 'a PNG', body: PNG },
    { name: 'an HTML page', body: HTML },
    { name: 'a zip', body: ZIP },
  ];

  for (const payload of payloads) {
    it(`rejects ${payload.name}, and accepts the same buffer with a font signature`, () => {
      const hostile = bytes(payload.body, 4096);
      const rejection = reject(hostile);
      expect(rejection.kind).toBe('unrecognised-signature');

      // The control. Identical length, identical harness, four bytes changed.
      // Without this, the assertion above would also pass against a validator
      // that rejected everything.
      const control = accept(withWoff2Magic(hostile));
      expect(control.signature).toBe('woff2');
      expect(control.byteLength).toBe(4096);
    });
  }

  it('reports the offending leading bytes as hex, never as raw bytes', () => {
    const rejection = reject(bytes(PNG, 64));
    if (rejection.kind !== 'unrecognised-signature') throw new Error('wrong rejection kind');
    expect(rejection.leadingBytesHex).toBe('89 50 4e 47');
    // The reason string reaches user-facing copy (P0-6); an attacker-chosen
    // byte must never survive into it verbatim.
    const described = describeFontRejection(rejection);
    expect(described).toContain('89 50 4e 47');
    for (const byte of PNG) {
      if (byte < 0x20 || byte > 0x7e) expect(described).not.toContain(String.fromCharCode(byte));
    }
  });

  it('rejects a plausible near-miss: a four-byte JSON body of `true` is accepted, and that is documented', () => {
    // Not a bug report — a pinned statement of the known limit of four-byte
    // sniffing (see validate.ts's header). `true` is a real font signature
    // and a real JSON document. If a future change narrows this, this test
    // is where the decision surfaces.
    expect(sniffFontSignature(new TextEncoder().encode('true'))).toBe('ttf');
    // Everything else text-shaped still fails.
    expect(sniffFontSignature(new TextEncoder().encode('false'))).toBeNull();
    expect(sniffFontSignature(new TextEncoder().encode('{"a":1}'))).toBeNull();
  });
});

describe('font validation — comparison is byte-wise, not string-wise', () => {
  it('accepts the binary TrueType version number and nothing that merely spells it', () => {
    expect(sniffFontSignature(bytes([0x00, 0x01, 0x00, 0x00], 32))).toBe('ttf');
    // "0100" as ASCII — what a naive string comparison of the version number
    // could be coerced into matching.
    expect(sniffFontSignature(new TextEncoder().encode('0100'))).toBeNull();
    // All-NUL: a truncated or zero-filled buffer must not pass as TrueType.
    expect(sniffFontSignature(bytes([0x00, 0x00, 0x00, 0x00], 32))).toBeNull();
    // Byte-swapped (little-endian read of the same version) must not pass.
    expect(sniffFontSignature(bytes([0x00, 0x00, 0x01, 0x00], 32))).toBeNull();
  });

  it('is case-sensitive — WOFF/wOff are not wOFF', () => {
    expect(sniffFontSignature(new TextEncoder().encode('WOFF'))).toBeNull();
    expect(sniffFontSignature(new TextEncoder().encode('wOff'))).toBeNull();
    expect(sniffFontSignature(new TextEncoder().encode('wOFF'))).toBe('woff');
  });

  it('reads a subarray view from its own start, not the underlying buffer’s', () => {
    const backing = new Uint8Array(64);
    backing.set(PNG, 0);
    backing.set(WOFF2_MAGIC, 8);

    // The view starts at the font signature: accepted, and its length is the
    // view's, not the buffer's.
    const view = backing.subarray(8);
    const result = accept(view);
    expect(result.signature).toBe('woff2');
    expect(result.byteLength).toBe(56);

    // The same backing buffer read from zero is the PNG: rejected. The pair
    // is what proves byteOffset is honoured rather than ignored.
    expect(reject(backing).kind).toBe('unrecognised-signature');
  });

  it('accepts a raw ArrayBuffer as well as a Uint8Array', () => {
    const buffer = new ArrayBuffer(256);
    new Uint8Array(buffer).set(WOFF2_MAGIC);
    expect(accept(buffer).byteLength).toBe(256);
  });
});

describe('font validation — inputs shorter than a signature', () => {
  for (const length of [0, 1, 3]) {
    it(`rejects a ${length}-byte response without reading out of bounds`, () => {
      const rejection = reject(new Uint8Array(length));
      expect(rejection).toEqual({ kind: 'too-short', byteLength: length });
    });
  }

  it('rejects three bytes of a real signature but accepts the fourth', () => {
    // The control for the length check specifically: the same prefix, one
    // byte longer, is accepted — so the rejection above is about length and
    // not about the bytes.
    expect(reject(bytes(WOFF2_MAGIC.slice(0, 3))).kind).toBe('too-short');
    expect(accept(bytes(WOFF2_MAGIC)).signature).toBe('woff2');
  });

  it('sniffs null for a short input rather than throwing', () => {
    expect(sniffFontSignature(new Uint8Array(0))).toBeNull();
    expect(sniffFontSignature(new Uint8Array(3))).toBeNull();
  });
});

describe('font validation — bytes that cannot be read at all', () => {
  /**
   * Transferring an `ArrayBuffer` is the standard zero-copy way to move bytes
   * across an extension message boundary — the very boundary `asBytes` cites
   * to justify `ArrayBuffer.isView` over `instanceof`. Transferring DETACHES
   * the buffer on the sending side, and a detached buffer reports
   * `byteLength === 0` while still throwing from any constructor that tries
   * to view it. So a caller following this module's own stated mental model
   * can hand it a value that made `validateFontBytes` throw, contradicting
   * its "never throws" contract and escaping an async transfer driver as an
   * unhandled rejection instead of degrading to a fallback rung.
   */
  function detach(buffer: ArrayBuffer): void {
    structuredClone(buffer, { transfer: [buffer] });
  }

  it('rejects a view onto a detached buffer instead of throwing', () => {
    const buffer = new ArrayBuffer(1024);
    const view = new Uint8Array(buffer);
    view.set(WOFF2_MAGIC);

    // The control, and it has to run first: the same view over the same
    // bytes is accepted right up until the buffer is detached, so the
    // rejection below is about detachment and nothing else.
    expect(accept(view).signature).toBe('woff2');

    detach(buffer);
    expect(view.byteLength).toBe(0);
    expect(reject(view)).toEqual({ kind: 'unreadable-bytes' });
  });

  it('rejects a detached ArrayBuffer passed directly instead of throwing', () => {
    const buffer = new ArrayBuffer(1024);
    new Uint8Array(buffer).set(WOFF2_MAGIC);
    expect(accept(buffer).signature).toBe('woff2');

    detach(buffer);
    expect(reject(buffer)).toEqual({ kind: 'unreadable-bytes' });
  });

  it('charges the budget nothing for unreadable bytes', () => {
    const buffer = new ArrayBuffer(1024);
    new Uint8Array(buffer).set(WOFF2_MAGIC);
    detach(buffer);

    const budget = createFontByteBudget();
    const result = validateFontBytes(buffer, budget);
    expect(result.ok).toBe(false);
    expect(result.budget).toEqual(budget);
  });

  it('sniffs a detached buffer as null rather than throwing', () => {
    const buffer = new ArrayBuffer(1024);
    new Uint8Array(buffer).set(WOFF2_MAGIC);
    expect(sniffFontSignature(buffer)).toBe('woff2');
    detach(buffer);
    expect(sniffFontSignature(buffer)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Caps
// ---------------------------------------------------------------------------

describe('font validation — the per-face cap', () => {
  it('defaults to 2 MiB and 8 MiB', () => {
    expect(DEFAULT_MAX_FACE_BYTES).toBe(2 * 1024 * 1024);
    expect(DEFAULT_MAX_CAPTURE_BYTES).toBe(8 * 1024 * 1024);
  });

  it('accepts a face of exactly the cap and rejects one byte more', () => {
    const atCap = bytes(WOFF2_MAGIC, DEFAULT_MAX_FACE_BYTES);
    const result = accept(atCap);
    expect(result.byteLength).toBe(DEFAULT_MAX_FACE_BYTES);
    expect(result.budget.usedBytes).toBe(DEFAULT_MAX_FACE_BYTES);

    const overCap = bytes(WOFF2_MAGIC, DEFAULT_MAX_FACE_BYTES + 1);
    expect(reject(overCap)).toEqual({
      kind: 'face-too-large',
      byteLength: DEFAULT_MAX_FACE_BYTES + 1,
      maxFaceBytes: DEFAULT_MAX_FACE_BYTES,
    });
  });

  it('honours a caller-supplied per-face limit', () => {
    const budget = createFontByteBudget({ maxFaceBytes: 8, maxCaptureBytes: 1024 });
    expect(accept(bytes(WOFF2_MAGIC, 8), budget).byteLength).toBe(8);
    expect(reject(bytes(WOFF2_MAGIC, 9), budget).kind).toBe('face-too-large');
  });

  it('reports a non-font that is also oversized as a non-font', () => {
    // Signature first: "that URL did not return a font" is the more
    // actionable answer, and an oversized HTML error page is far more likely
    // than an oversized font.
    const huge = bytes(HTML, DEFAULT_MAX_FACE_BYTES + 1);
    expect(reject(huge).kind).toBe('unrecognised-signature');
    // Control: the same oversized buffer with a font signature is rejected
    // for its size, so the size check is genuinely reachable here.
    expect(reject(withWoff2Magic(huge)).kind).toBe('face-too-large');
  });
});

describe('font validation — the running per-capture cap', () => {
  it('accepts four 2 MiB faces and refuses the next byte, crossing 8 MiB', () => {
    let budget = createFontByteBudget();
    const face = bytes(WOFF2_MAGIC, DEFAULT_MAX_FACE_BYTES);

    for (let i = 0; i < 4; i += 1) {
      const result = validateFontBytes(face, budget);
      expect(result.ok).toBe(true);
      budget = result.budget;
    }
    expect(budget.usedBytes).toBe(DEFAULT_MAX_CAPTURE_BYTES);
    expect(remainingCaptureBytes(budget)).toBe(0);

    const fifth = bytes(WOFF2_MAGIC);
    const rejection = reject(fifth, budget);
    expect(rejection).toEqual({
      kind: 'capture-budget-exhausted',
      byteLength: 4,
      remainingBytes: 0,
      maxCaptureBytes: DEFAULT_MAX_CAPTURE_BYTES,
    });

    // The control: the very same fifth face against a fresh budget is
    // accepted. Without it, the rejection above would also pass if
    // four-byte faces were simply never accepted at all.
    expect(accept(fifth).signature).toBe('woff2');
  });

  it('threads the total across faces and advances it by exactly the byte length', () => {
    let budget = createFontByteBudget({ maxFaceBytes: 100, maxCaptureBytes: 100 });
    for (const size of [10, 20, 30]) {
      const result = validateFontBytes(bytes(WOFF2_MAGIC, size), budget);
      expect(result.ok).toBe(true);
      budget = result.budget;
    }
    expect(budget.usedBytes).toBe(60);
    expect(remainingCaptureBytes(budget)).toBe(40);
  });

  it('lets a smaller later face fit after a larger one was refused', () => {
    // The per-capture rejection is per-face, not terminal — which is why the
    // budget is threaded rather than a "capture is over" flag being returned.
    let budget = createFontByteBudget({ maxFaceBytes: 100, maxCaptureBytes: 10 });

    const first = validateFontBytes(bytes(WOFF2_MAGIC, 6), budget);
    expect(first.ok).toBe(true);
    budget = first.budget;

    const second = validateFontBytes(bytes(WOFF2_MAGIC, 6), budget);
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error('unreachable');
    expect(second.rejection).toEqual({
      kind: 'capture-budget-exhausted',
      byteLength: 6,
      remainingBytes: 4,
      maxCaptureBytes: 10,
    });
    budget = second.budget;

    const third = validateFontBytes(bytes(WOFF2_MAGIC, 4), budget);
    expect(third.ok).toBe(true);
    expect(third.budget.usedBytes).toBe(10);
  });

  it('does not charge the capture budget for refused bytes', () => {
    const budget = createFontByteBudget({ maxFaceBytes: 4, maxCaptureBytes: 1024 });

    // A hostile page cannot burn a capture's quota with faces it knows will
    // be refused: none of these three rejection paths advances usedBytes.
    for (const input of [
      new Uint8Array(2), // too short
      bytes(PNG, 4), // unrecognised signature
      bytes(WOFF2_MAGIC, 64), // over the per-face cap
    ]) {
      const result = validateFontBytes(input, budget);
      expect(result.ok).toBe(false);
      expect(result.budget).toEqual(budget);
      expect(result.budget.usedBytes).toBe(0);
    }
  });

  it('never returns a negative remaining budget', () => {
    // usedBytes can exceed maxCaptureBytes only if a caller DERIVES a budget
    // with a tighter limit part-way through a capture (M3-4 may, as the
    // session quota shrinks under it). Derived by spreading a real budget
    // rather than written as a bare literal: `FontByteBudget` is branded, so
    // a literal no longer typechecks — see the brand's own comment.
    const budget = {
      ...createFontByteBudget({ maxFaceBytes: 100, maxCaptureBytes: 10 }),
      usedBytes: 50,
    };
    expect(remainingCaptureBytes(budget)).toBe(0);
    expect(reject(bytes(WOFF2_MAGIC), budget).kind).toBe('capture-budget-exhausted');
  });

  it('fails closed when a derived budget carries a limit that is not a number', () => {
    // The constructor rejects NaN — but a budget can also be DERIVED by
    // spreading, which is what this module's own header tells M3-4 to do
    // when it tightens the cap from the live quota. `remainingQuota -
    // alreadyStored` on an undefined quota reading is NaN, and every cap
    // comparison is `>`, which is always false against NaN: the caps would
    // quietly cease to exist while the code reported enforcement.
    const overCap = bytes(WOFF2_MAGIC, DEFAULT_MAX_FACE_BYTES + 1);

    // Control: against a sound budget this face is rejected for its size, so
    // the size check is reachable and the assertions below are about the
    // budget rather than about the bytes.
    expect(reject(overCap).kind).toBe('face-too-large');

    for (const broken of [
      { ...createFontByteBudget(), maxFaceBytes: Number.NaN },
      { ...createFontByteBudget(), maxCaptureBytes: Number.NaN },
      { ...createFontByteBudget(), usedBytes: Number.NaN },
      { ...createFontByteBudget(), usedBytes: -1_000_000 },
      { ...createFontByteBudget(), maxCaptureBytes: Number.POSITIVE_INFINITY },
    ]) {
      const result = validateFontBytes(overCap, broken);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error('unreachable');
      expect(result.rejection.kind).toBe('unusable-budget');
    }
  });

  it('rejects a nonsensical limit rather than silently substituting a default', () => {
    // Limits come from our own code, not from the page — a bad one is a bug,
    // and a cap that quietly reverts to a default reports enforcement it is
    // not performing.
    expect(() => createFontByteBudget({ maxFaceBytes: Number.NaN })).toThrow(RangeError);
    expect(() => createFontByteBudget({ maxCaptureBytes: -1 })).toThrow(RangeError);
    expect(() => createFontByteBudget({ maxFaceBytes: 1.5 })).toThrow(RangeError);
    expect(createFontByteBudget()).toEqual({
      maxFaceBytes: DEFAULT_MAX_FACE_BYTES,
      maxCaptureBytes: DEFAULT_MAX_CAPTURE_BYTES,
      usedBytes: 0,
    });
  });
});

// ---------------------------------------------------------------------------
// Degrading to the next fallback rung
// ---------------------------------------------------------------------------

describe('font validation — degrading to the next fallback rung', () => {
  const rejections: FontRejection[] = [
    { kind: 'too-short', byteLength: 2 },
    { kind: 'unrecognised-signature', byteLength: 64, leadingBytesHex: '89 50 4e 47' },
    { kind: 'face-too-large', byteLength: 3_000_000, maxFaceBytes: DEFAULT_MAX_FACE_BYTES },
    {
      kind: 'capture-budget-exhausted',
      byteLength: 1_000_000,
      remainingBytes: 0,
      maxCaptureBytes: DEFAULT_MAX_CAPTURE_BYTES,
    },
    // Appended, not inserted: the indexed assertions below depend on the
    // first four positions.
    { kind: 'unreadable-bytes' },
    {
      kind: 'unusable-budget',
      maxFaceBytes: Number.NaN,
      maxCaptureBytes: DEFAULT_MAX_CAPTURE_BYTES,
      usedBytes: 0,
    },
  ];

  it('turns every rejection kind into a family-name-only outcome carrying the reason', () => {
    for (const rejection of rejections) {
      const outcome = fontRejectionToTransferOutcome(rejection);
      expect(outcome.kind).toBe('family-name-only');
      expect(outcome.reason).toBe(describeFontRejection(rejection));
      // A blank reason would be dropped by parseCapture and would leave the
      // user with "only the font name transferred ()" — P0-6's failure mode.
      expect(outcome.reason.trim().length).toBeGreaterThan(0);
      // The outcome must survive the exhaustive consumer in types/capture.ts.
      expect(describeTransferOutcome(outcome)).toContain(outcome.reason);
    }
  });

  it('describes the two cap cases differently from the two malformed cases', () => {
    const described = rejections.map(describeFontRejection);
    expect(new Set(described).size).toBe(rejections.length);
    expect(described[0]).toContain('too short');
    expect(described[1]).toContain('known font signature');
    expect(described[2]).toContain('per-font limit');
    expect(described[3]).toContain('budget');
    expect(described[4]).toContain('could not be read');
    expect(described[5]).toContain('could not check');
  });

  it('does not blame the font for a fault that is ours', () => {
    // Nothing was learned about the font, so the copy must not claim
    // anything about it — telling a user their font was too big when it was
    // never measured is the confident-and-wrong labelling P0-6 forbids.
    const described = describeFontRejection({
      kind: 'unusable-budget',
      maxFaceBytes: Number.NaN,
      maxCaptureBytes: DEFAULT_MAX_CAPTURE_BYTES,
      usedBytes: 0,
    });
    expect(described).toContain('the extension could not check');
    expect(described).not.toContain('too large');
    expect(described).not.toContain('over the');
    // And no internal NaN leaks into copy a user reads.
    expect(described).not.toContain('NaN');
  });

  it('produces an outcome a Capture can actually persist', () => {
    // The reason string ends up in `FontDescriptor.transfer.reason`, which
    // parseCapture requires to be a non-blank string. Running it through the
    // real validator is what proves it, rather than asserting about the
    // string here and hoping the schema agrees.
    const rejection = reject(bytes(PNG, 512));
    const parsed = parseCapture({
      version: 1,
      source: { origin: 'https://example.com', title: 'Example', capturedAt: 1_756_000_000_000 },
      tokens: { typography: [] },
      fonts: [
        {
          id: 'inter-400-normal',
          family: 'Inter',
          weight: 400,
          style: 'normal',
          origin: 'self-hosted',
          sourceUrl: 'https://example.com/inter.woff2',
          format: null,
          isIconFont: false,
          commercial: null,
          transfer: fontRejectionToTransferOutcome(rejection),
        },
      ],
      scale: [],
      assets: {},
    });
    expect(parsed.ok).toBe(true);
  });

  it('never prints the size and the limit it exceeds as the same figure', () => {
    // The boundary the acceptance criteria actually exercise: a face is
    // normally refused for being JUST over. Rounding both numbers to the
    // nearest 0.1 MB collapsed them, producing "the font is 2 MB, over the
    // 2 MB per-font limit" — which reads as a bug in the extension, from a
    // string that is persisted into `TransferOutcome.reason` and shown to
    // the user under P0-6.
    const faceRejection = reject(bytes(WOFF2_MAGIC, DEFAULT_MAX_FACE_BYTES + 1));
    expect(describeFontRejection(faceRejection)).toBe(
      'the font is 2.1 MB, over the 2 MB per-font limit',
    );

    let budget = createFontByteBudget();
    const first = validateFontBytes(bytes(WOFF2_MAGIC, DEFAULT_MAX_FACE_BYTES), budget);
    if (!first.ok) throw new Error('unreachable');
    budget = first.budget;
    const captureRejection = describeFontRejection({
      kind: 'capture-budget-exhausted',
      byteLength: DEFAULT_MAX_FACE_BYTES + 1,
      remainingBytes: DEFAULT_MAX_FACE_BYTES,
      maxCaptureBytes: budget.maxCaptureBytes,
    });
    expect(captureRejection).toBe(
      "the font is 2.1 MB and only 2 MB of this capture's 8 MB font budget was left",
    );
  });

  it('formats sizes in the unit the caps are stated in', () => {
    expect(
      describeFontRejection({
        kind: 'face-too-large',
        byteLength: 3_145_728,
        maxFaceBytes: 2_097_152,
      }),
    ).toBe('the font is 3 MB, over the 2 MB per-font limit');
    // Small values stay in bytes rather than rounding to a misleading "0 MB".
    expect(
      describeFontRejection({
        kind: 'capture-budget-exhausted',
        byteLength: 4,
        remainingBytes: 0,
        maxCaptureBytes: 8_388_608,
      }),
    ).toContain('the font is 4 bytes and only 0 bytes');
  });
});
