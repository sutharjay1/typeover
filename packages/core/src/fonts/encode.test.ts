// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for base64 / data: URI encoding (M3-3).
//
// Every correctness assertion here is made against Node's `Buffer` — an
// INDEPENDENT base64 implementation, not the inverse of the one under test. A
// round trip through our own decoder would pass happily for a pair of matching
// bugs (a swapped alphabet, say, or padding emitted at the wrong length); a
// comparison against `Buffer` will not. `Buffer` is a Node global available in
// tests only, which is exactly why the encoder under test cannot use it (see
// encode.ts's "Decision 1").
//
// `Buffer.from(str, 'base64')` is deliberately LENIENT — it skips characters
// outside the alphabet instead of throwing — so decode-only assertions can
// pass over a subtly malformed string. Each case therefore checks both
// directions: the exact encoded string, and the decoded bytes.
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import type { FontFormat } from '../types/capture.js';
import {
  BASE64_BYTES_PER_CHUNK,
  type EncodableFontFormat,
  encodeBase64,
  encodeFontDataUri,
  FONT_MIME_TYPES,
  fontMimeType,
} from './encode.js';

/**
 * Deterministic pseudorandom bytes (mulberry32). Font bytes are compressed and
 * high-entropy, so fixtures full of `0x00` or a repeating ramp would exercise
 * only a fraction of the alphabet and could hide, for instance, a sign-extension
 * bug on bytes >= 0x80. A fixed seed keeps failures reproducible.
 */
function pseudoRandomBytes(length: number, seed = 0x9e3779b9): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed;
  for (let i = 0; i < length; i += 1) {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    out[i] = ((t ^ (t >>> 14)) >>> 0) & 0xff;
  }
  return out;
}

/** The reference encoding, from an implementation we did not write. */
function reference(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function decode(base64: string): Uint8Array {
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

/**
 * Byte-identity assertion.
 *
 * `expect(a).toEqual(b)` on two `Uint8Array`s walks them element by element,
 * which for the 2 MB cases below costs seconds — enough to push those tests
 * against Vitest's 5s default timeout on a loaded machine, turning the
 * acceptance criteria into a flaky test. Small inputs keep `toEqual` for its
 * readable diff; large ones compare with a memcmp and only reconstruct a
 * diff-able slice when they actually differ, so a real failure still names the
 * offending offset instead of just reporting `false`.
 */
function expectSameBytes(actual: Uint8Array, expected: Uint8Array, label = 'bytes'): void {
  if (expected.byteLength <= 4096) {
    expect(actual, label).toEqual(expected);
    return;
  }
  expect(actual.byteLength, `${label} length`).toBe(expected.byteLength);
  if (Buffer.from(actual).equals(Buffer.from(expected))) return;
  const at = actual.findIndex((byte, i) => byte !== expected[i]);
  expect(Array.from(actual.subarray(at, at + 8)), `${label} first differ at offset ${at}`).toEqual(
    Array.from(expected.subarray(at, at + 8)),
  );
}

/** Assert `bytes` encodes to the reference string AND decodes back identically. */
function expectRoundTrip(bytes: Uint8Array): string {
  const encoded = encodeBase64(bytes);
  expect(encoded).toBe(reference(bytes));
  expectSameBytes(decode(encoded), bytes);
  return encoded;
}

// ---------------------------------------------------------------------------
// Round-trip byte identity, including every padding path
// ---------------------------------------------------------------------------

describe('encodeBase64 — round trip and padding', () => {
  // Padding is where base64 implementations break, and which path is taken is
  // decided entirely by length mod 3. All three are exercised explicitly, with
  // the padding shape asserted as well as the bytes: a wrong-but-self-consistent
  // padding scheme would still decode back through `Buffer`'s lenient parser.
  it('encodes an input whose length mod 3 is 0 with no padding', () => {
    const bytes = pseudoRandomBytes(9);
    const encoded = expectRoundTrip(bytes);
    expect(encoded).toHaveLength(12);
    expect(encoded.endsWith('=')).toBe(false);
  });

  it('encodes an input whose length mod 3 is 1 with two padding characters', () => {
    const bytes = pseudoRandomBytes(10);
    const encoded = expectRoundTrip(bytes);
    expect(encoded).toHaveLength(16);
    expect(encoded.endsWith('==')).toBe(true);
  });

  it('encodes an input whose length mod 3 is 2 with one padding character', () => {
    const bytes = pseudoRandomBytes(11);
    const encoded = expectRoundTrip(bytes);
    expect(encoded).toHaveLength(16);
    expect(encoded.endsWith('=')).toBe(true);
    expect(encoded.endsWith('==')).toBe(false);
  });

  it('encodes the empty input as the empty string', () => {
    expect(encodeBase64(new Uint8Array(0))).toBe('');
    expect(encodeFontDataUri(new Uint8Array(0), 'woff2')).toBe('data:font/woff2;base64,');
  });

  it('round-trips every length from 0 to 24, covering each padding path repeatedly', () => {
    for (let length = 0; length <= 24; length += 1) {
      const bytes = pseudoRandomBytes(length, 0x1234 + length);
      expect(encodeBase64(bytes)).toBe(reference(bytes));
      expectSameBytes(decode(encodeBase64(bytes)), bytes, `length ${length}`);
    }
  });

  it('covers all 256 byte values and the full alphabet', () => {
    const bytes = new Uint8Array(256);
    for (let i = 0; i < 256; i += 1) bytes[i] = i;
    const encoded = expectRoundTrip(bytes);
    // 256 bytes touches every 6-bit value, so a missing or transposed alphabet
    // character cannot hide.
    expect(new Set(encoded.replace(/=+$/, '')).size).toBe(64);
  });

  it('encodes only the view, not the whole backing buffer', () => {
    const backing = pseudoRandomBytes(64);
    const view = backing.subarray(7, 20);
    // A `DataView` built without honouring byteOffset would encode from the
    // start of `backing` instead, which this catches.
    expect(encodeBase64(view)).toBe(reference(view));
    expectSameBytes(decode(encodeBase64(view)), view);
  });
});

// ---------------------------------------------------------------------------
// Chunk boundaries
// ---------------------------------------------------------------------------

describe('encodeBase64 — chunking cannot affect the output', () => {
  it('chunks on a whole number of 3-byte groups', () => {
    // Asserted directly because no behavioural test can catch a misaligned
    // chunk in this design — see "Decision 2" in encode.ts for why, and for
    // why the invariant is still worth holding.
    expect(BASE64_BYTES_PER_CHUNK % 3).toBe(0);
    expect(BASE64_BYTES_PER_CHUNK).toBeGreaterThan(0);
  });

  it('matches the reference encoding at every length around one, two and three boundaries', () => {
    const lengths: number[] = [];
    for (const boundary of [1, 2, 3]) {
      const at = BASE64_BYTES_PER_CHUNK * boundary;
      // -2..+2 spans the boundary with every mod-3 remainder on both sides, so
      // an off-by-one in the loop bound, a dropped or duplicated flush, or a
      // trailing group handled inside the loop shows up as a string that
      // differs from `Buffer`'s. (Mutation-checked: deleting the post-loop
      // flush fails this case, and 10 others across the file.)
      lengths.push(at - 2, at - 1, at, at + 1, at + 2);
    }
    for (const length of lengths) {
      const bytes = pseudoRandomBytes(length, 0xabcd ^ length);
      expect(encodeBase64(bytes), `length ${length}`).toBe(reference(bytes));
      expectSameBytes(decode(encodeBase64(bytes)), bytes, `length ${length}`);
    }
  });

  it('produces one continuous stream across a boundary, with padding only at the end', () => {
    const bytes = pseudoRandomBytes(BASE64_BYTES_PER_CHUNK * 2 + 1);
    const encoded = expectRoundTrip(bytes);
    // A per-chunk padding bug — each flush padding itself out — would put `=`
    // in the middle of the stream, which still decodes to *something* through
    // `Buffer`'s lenient parser.
    expect(encoded.indexOf('=')).toBe(encoded.length - 2);
  });
});

// ---------------------------------------------------------------------------
// The 2 MB case — the reason chunking exists
// ---------------------------------------------------------------------------

describe('encodeBase64 — multi-megabyte input', () => {
  // 2 MB is M3-2's per-face cap, i.e. the largest input that can reach this
  // module. The assertions below are written so that neither an exception NOR a
  // silently truncated/empty result can pass. Mutation-checked, both ways:
  // disabling the chunk flush so the whole stream goes through one
  // `String.fromCharCode(...)` fails these two cases with `RangeError: Maximum
  // call stack size exceeded`, and making `encodeBase64` return `''` fails 11
  // cases across this file.
  //
  // Both cases carry an explicit timeout. The encoder itself takes ~14ms for
  // 2 MB; the seconds go on generating the fixture and on `Buffer`'s reference
  // encode, and this repo's suites are routinely run several at a time on one
  // machine. Vitest's 5s default was close enough to that total to make the
  // acceptance criteria flaky under load — an acceptance test that fails for a
  // reason unrelated to the code is worse than no test.
  it('encodes 2 MB without a stack overflow, matching the reference byte for byte', () => {
    const size = 2 * 1024 * 1024;
    const bytes = pseudoRandomBytes(size);

    const encoded = encodeBase64(bytes);

    // 2097152 % 3 === 2, so this also exercises the trailing partial group at
    // full scale: 699050 whole groups + 2 bytes => 699051 * 4 chars, one `=`.
    expect(encoded).toHaveLength(Math.ceil(size / 3) * 4);
    expect(encoded.endsWith('=')).toBe(true);
    expect(encoded.endsWith('==')).toBe(false);
    expect(encoded).toBe(reference(bytes));
    expectSameBytes(decode(encoded), bytes);
  }, 30_000);

  it('wraps 2 MB in a data URI whose payload decodes back to the input', () => {
    const bytes = pseudoRandomBytes(2 * 1024 * 1024, 0x5eed);
    const uri = encodeFontDataUri(bytes, 'woff2');
    const prefix = 'data:font/woff2;base64,';
    expect(uri.startsWith(prefix)).toBe(true);
    expectSameBytes(decode(uri.slice(prefix.length)), bytes);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// MIME types follow the sniffed format
// ---------------------------------------------------------------------------

describe('fontMimeType / encodeFontDataUri — media type per format', () => {
  const cases: ReadonlyArray<readonly [EncodableFontFormat, string]> = [
    ['woff2', 'font/woff2'],
    ['woff', 'font/woff'],
    ['ttf', 'font/ttf'],
    ['otf', 'font/otf'],
    ['ttc', 'font/collection'],
  ];

  for (const [format, mime] of cases) {
    it(`maps ${format} to ${mime} (RFC 8081)`, () => {
      expect(fontMimeType(format)).toBe(mime);
      expect(
        encodeFontDataUri(pseudoRandomBytes(6), format).startsWith(`data:${mime};base64,`),
      ).toBe(true);
    });
  }

  it('covers every FontFormat member', () => {
    // If `FontFormat` gains a member, `FONT_MIME_TYPES` fails to compile — but
    // this table of cases would keep passing while silently not testing it.
    const formats: FontFormat[] = ['woff2', 'woff', 'ttf', 'otf'];
    for (const format of formats) expect(Object.keys(FONT_MIME_TYPES)).toContain(format);
    expect(Object.keys(FONT_MIME_TYPES)).toHaveLength(cases.length);
  });

  it('has no prototype to inherit from and cannot be repointed at another media type', () => {
    // Both halves of the type-level guarantee erase at runtime, and every value
    // in this package that crosses a JS boundary is treated as untrusted, so the
    // table is hardened rather than merely typed. `Reflect` is used instead of a
    // cast to `Record<string, string>` because dot access on an index signature
    // is banned by `noPropertyAccessFromIndexSignature` while bracket access
    // with a literal key is flagged by Biome's `useLiteralKeys` — the same
    // squeeze types/capture.ts solved with its `field()` helper.
    expect(Object.getPrototypeOf(FONT_MIME_TYPES)).toBeNull();
    expect(Object.isFrozen(FONT_MIME_TYPES)).toBe(true);

    // Without `Object.create(null)` this returns `Object.prototype.toString`,
    // and `encodeFontDataUri` emits `data:function Object() { [native code] };…`.
    expect(Reflect.get(FONT_MIME_TYPES, 'toString')).toBeUndefined();
    expect(Reflect.get(FONT_MIME_TYPES, 'constructor')).toBeUndefined();

    // Without `Object.freeze` this succeeds and every font from here on is
    // labelled `text/html`.
    expect(Reflect.set(FONT_MIME_TYPES, 'woff2', 'text/html')).toBe(false);
    expect(fontMimeType('woff2')).toBe('font/woff2');
    expect(encodeFontDataUri(new Uint8Array([1, 2, 3]), 'woff2')).toBe(
      'data:font/woff2;base64,AQID',
    );
  });

  it('does not hardcode woff2 — the same bytes take the media type they are given', () => {
    // The acceptance criterion is that the MIME type follows the SNIFFED
    // format. These are woff2 magic bytes (`wOF2`); handed the format M3-2
    // would sniff for a different container, the URI must say so rather than
    // defaulting.
    const woff2Magic = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00]);
    expect(encodeFontDataUri(woff2Magic, 'woff2')).toContain('data:font/woff2;base64,');
    expect(encodeFontDataUri(woff2Magic, 'otf')).toContain('data:font/otf;base64,');
    expect(encodeFontDataUri(woff2Magic, 'ttc')).toContain('data:font/collection;base64,');
    // Same payload in all three: only the media type differs.
    const payload = encodeBase64(woff2Magic);
    expect(encodeFontDataUri(woff2Magic, 'woff')).toBe(`data:font/woff;base64,${payload}`);
    expect(payload).toBe(reference(woff2Magic));
  });
});
