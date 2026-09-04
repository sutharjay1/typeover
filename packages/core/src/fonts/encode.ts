// SPDX-License-Identifier: GPL-3.0-or-later
// Base64 encoding to a font `data:` URI (M3-3): turns the bytes M3-1 fetched
// and M3-2 validated into a string that can go straight into an injected
// `@font-face { src: url(...) format(...) }`.
//
// Why a `data:` URI rather than the original font URL: the URL the source page
// used is very often cross-origin to the TARGET page, and the target has no
// CORS grant for it — fonts are CORS-restricted regardless of `crossorigin`
// attributes. Inlining the bytes makes the font a same-origin resource of the
// target document, so the target's CORS policy stops being the obstacle.
//
// What this does NOT buy: the M1-1 spike (docs/spikes/2026-09-font-src-csp.md)
// established that a target whose CSP restricts `font-src` — including any page
// with a bare `default-src` and no explicit `font-src`, which is common — blocks
// `data:` font sources too. A URI produced here is therefore NOT guaranteed to
// render; whether it does is a property of the (capture, target-origin) pair,
// discovered at apply time and modelled by `FontApplyOutcome`, never by this
// module. Detection and the degradation path are M4-7's job. Nothing here
// should be read as a promise that the font loads.
//
// Core-boundary rule (design doc §3): no globals. That rule is what shapes the
// two decisions below, so they are documented rather than left to be
// rediscovered in review.
//
// ---------------------------------------------------------------------------
// Decision 1 — base64 is hand-written here rather than delegated to `btoa`
// ---------------------------------------------------------------------------
//
// `btoa` is an ambient global. packages/core may not reach for globals, so the
// alternative to writing base64 out is to INJECT an encoder — `encode(bytes,
// format, btoa)` — which costs:
//
//   - a parameter on every call site, propagated up through M3's transfer
//     path, for a function that is otherwise pure and total;
//   - a `Buffer`-vs-`btoa` split between Node (tests, any future headless
//     use) and the browser, i.e. two different code paths in production and
//     test for something that must be byte-exact in both;
//   - a second conversion anyway. `btoa` takes a STRING of code units 0-255,
//     not bytes, so its caller still has to turn `Uint8Array` into a binary
//     string first — and doing that with `String.fromCharCode(...bytes)` is
//     precisely the stack overflow this task exists to avoid. Injecting
//     `btoa` does not remove the chunking below; it only adds a parameter on
//     top of it.
//
// Against that, base64 is ~25 lines, fully deterministic, has a fixed
// specification (RFC 4648 §4) that will not change, and is directly testable
// against an independent implementation (the tests compare every case to
// Node's `Buffer`). Zero runtime dependencies rules out a library either way.
// So: written out here.
//
// The third option, considered and REJECTED FOR NOW rather than overlooked:
// `Uint8Array.prototype.toBase64()` (TC39 "Uint8Array to/from base64", Stage 3
// as of 2026-09). It dodges every objection above — a method on a value we
// already hold, so not a global reach; no binary-string step, so no chunking;
// zero-dep; and it is in Chrome 140+ and Firefox 133+, which covers this
// extension's own targets. The blocker is the TEST runtime: this repo pins Node
// 22.22 (package.json engines), where `'toBase64' in Uint8Array.prototype` is
// false. Adopting it today would fork production and test — the exact objection
// raised against `btoa` above — so it waits. When the Node baseline moves past
// the version that ships it, this module can become a one-line delegation plus
// the MIME table below, and the chunking here becomes dead weight worth
// deleting. Re-check at the next Node bump.
//
// ---------------------------------------------------------------------------
// Decision 2 — the chunk size, what it bounds, and what it must never affect
// ---------------------------------------------------------------------------
//
// The naive `String.fromCharCode(...codes)` over a whole 2 MB font spreads
// ~2.8 million values into one call's argument list. Argument lists live on the
// stack: V8 throws `RangeError: Maximum call stack size exceeded` somewhere in
// the low hundreds of thousands of elements (lower under an already-deep
// stack, which is exactly where a content script runs), and JavaScriptCore has
// historically failed near 65,536. Both are far below what a real font needs.
//
// So the output is assembled a chunk at a time, and `GROUPS_PER_CHUNK` is the
// bound: it caps the argument count of any single `String.fromCharCode` call
// at `GROUPS_PER_CHUNK * 4` = 4096. That is ~16x under the most conservative
// engine limit above (65,536) and ~50x under V8's, with the margin deliberately
// generous because the failure mode is a thrown `RangeError` on a large font in
// production, not a slow path. Larger chunks would mean fewer, bigger calls
// (marginally faster, closer to the cliff); smaller chunks mean more, smaller
// calls (marginally slower, further from it). 1024 groups is the middle of a
// range where neither cost matters: at 2 MB it is ~683 calls and ~683
// intermediate strings, both trivial.
//
// What the bound affects: how many `String.fromCharCode` calls and intermediate
// strings are made. That is ALL it affects. It cannot affect the output for any
// input length, and that is a property of the SHAPE of the loop below rather
// than of the value of the constant:
//
//   - the loop reads whole 3-byte groups (`i += 3`, bounded by
//     `wholeGroupBytes`) and appends 4 characters per group to one continuous
//     character stream. A flush merely cuts that stream into pieces which
//     `join('')` puts back together, so WHERE it is cut is immaterial —
//     including a cut mid-group, which this shape cannot produce anyway.
//   - padding is produced in exactly one place, after the loop, from
//     `total % 3` alone. It cannot be influenced by the number of flushes.
//
// The bug this shape avoids belongs to the design NOT taken: slicing the INPUT
// into chunks and base64-encoding each slice independently. There, a chunk size
// that is not a multiple of 3 makes every chunk pad itself out and restart the
// 3-byte grouping at the wrong offset — corrupting everything after the first
// boundary. `BASE64_BYTES_PER_CHUNK` is nonetheless DERIVED as
// `GROUPS_PER_CHUNK * 3` rather than written as a byte literal, so that the
// exported number is honestly "input bytes consumed per flush" and so that a
// later refactor toward input-slicing inherits an aligned constant instead of
// an arbitrary one.
//
// Be precise about what the tests can and cannot prove here (see encode.test.ts):
// they demonstrate that removing the chunking makes the 2 MB case throw
// `RangeError`, and that dropping the trailing flush or mis-deriving padding
// breaks the boundary and round-trip cases. No test can catch "chunk size not a
// multiple of 3", because with this loop shape no such chunk size changes the
// output — the invariant is asserted directly instead. (Confirmed in review by
// running every length 0-5000, plus 300 KB, at `GROUPS_PER_CHUNK` of 1, 2, 7,
// 13, 1024 and 4999: identical output in all six.)

import type { FontFormat } from '../types/capture.js';

// ---------------------------------------------------------------------------
// MIME types
// ---------------------------------------------------------------------------

/**
 * The format set this module can emit a MIME type for.
 *
 * This is `FontFormat` (types/capture.ts, the persisted union) WIDENED by
 * `'ttc'`, and the widening is deliberate rather than an oversight in either
 * direction:
 *
 * M3-2's sniffer accepts six magic numbers — `wOF2`, `wOFF`, `OTTO`,
 * `\x00\x01\x00\x00`, `ttcf`, `true` — which is five distinct formats, because
 * `\x00\x01\x00\x00` and `true` are both TrueType. `FontFormat` has four
 * members and no `'ttc'`, so a validated TrueType Collection has a sniffed
 * format that the persisted type cannot name. Silently narrowing it (mapping
 * `ttcf` onto `'ttf'`, or refusing to encode it) would either mislabel the
 * bytes — `font/ttf` on a collection is simply the wrong media type, RFC 8081
 * §4.4.4 gives collections their own `font/collection` — or drop a font M3-2
 * explicitly accepted, and either choice would be invisible at the type level.
 *
 * So the gap is made explicit here instead. `FontFormat` is assignable to this
 * type, so every existing caller is unaffected; a caller holding a sniffed
 * `'ttc'` has somewhere to put it. The real fix is to add `'ttc'` to
 * `FontFormat` (and to `FONT_FORMATS`/`parseCapture`) so `FontDescriptor` can
 * record what was captured — that is a change to the shared capture document
 * shape, owned by types/capture.ts and touching M3-2's validator, which is why
 * this task does not make it unilaterally. See the M3-3 report.
 *
 * M3-2's in-flight draft (fonts/validate.ts) independently reached the same
 * conclusion and declares the identical five-member superset as
 * `FontSignature`, projecting `'ttc'` to `null` when it has to produce a
 * persistable `FontFormat`. The two unions are structurally identical, so a
 * sniffed `FontSignature` can be passed to `encodeFontDataUri` with no
 * adapter. They are NOT imported from one another on purpose while both tasks
 * are unlanded — this module would otherwise fail to typecheck if M3-2's file
 * lands later or under a different name. Collapsing them to one name is a
 * one-line follow-up once both are in.
 */
export type EncodableFontFormat = FontFormat | 'ttc';

/**
 * Media type per detected format — RFC 8081, which registered the `font/*`
 * top-level type. These supersede the older `application/font-woff`,
 * `application/x-font-ttf` and friends still found in copy-pasted
 * `@font-face` rules.
 *
 * Typed as a total `Record` over the union rather than a lookup with a
 * default: adding a member to `FontFormat` (say, a future `'ttc'` per the note
 * above) then fails to compile HERE — the `satisfies` below is what enforces
 * it — instead of silently taking a default branch and shipping the wrong
 * media type. The MIME type must follow the sniffed format — never a hardcoded
 * `font/woff2`, and never the URL's file extension, which is
 * author-controlled, frequently absent on CDN and Google Fonts URLs, and
 * trivially wrong (`.woff` serving woff2 bytes).
 *
 * The runtime is hardened to match that claim rather than relying on the type
 * alone, because both halves of the type-level guarantee are erasure-only:
 *
 *   - `Object.create(null)` — a plain object literal inherits
 *     `Object.prototype`, so `fontMimeType('toString')` returns a FUNCTION and
 *     `encodeFontDataUri(bytes, 'constructor')` builds
 *     `data:function Object() { [native code] };base64,…`. Unreachable through
 *     the type system today, but "unreachable through types" is precisely what
 *     stops being true at a JS boundary — extension message payloads, a
 *     persisted `FontDescriptor.format` read back from storage — which is
 *     where every other value in this package is treated as untrusted (see
 *     `parseCapture`). With a null prototype an unknown key is `undefined`,
 *     not an inherited builtin.
 *   - `Object.freeze` — `Readonly<…>` is compile-time only; one cast and a
 *     caller can repoint `woff2` at `text/html` for the life of the process.
 */
export const FONT_MIME_TYPES: Readonly<Record<EncodableFontFormat, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<EncodableFontFormat, string>, {
    woff2: 'font/woff2',
    woff: 'font/woff',
    ttf: 'font/ttf',
    otf: 'font/otf',
    ttc: 'font/collection',
  } satisfies Record<EncodableFontFormat, string>),
);

/** The RFC 8081 media type for a sniffed font format. */
export function fontMimeType(format: EncodableFontFormat): string {
  return FONT_MIME_TYPES[format];
}

// ---------------------------------------------------------------------------
// base64 (RFC 4648 §4)
// ---------------------------------------------------------------------------

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Whole 3-byte input groups converted per `String.fromCharCode` call. The
 * tunable knob counts GROUPS, not bytes — see "Decision 2" in the file header
 * for why, and for what this bound does and does not affect.
 */
const GROUPS_PER_CHUNK = 1024;

/**
 * Input bytes per chunk (3072). Derived, never written as a literal. Exported
 * so encode.test.ts can probe lengths either side of a real boundary rather
 * than a guessed one, and assert the alignment invariant.
 */
export const BASE64_BYTES_PER_CHUNK = GROUPS_PER_CHUNK * 3;

/** Output characters per chunk (4096) — the bounded argument count. */
const CHARS_PER_CHUNK = GROUPS_PER_CHUNK * 4;

/**
 * Standard base64 (RFC 4648 §4, `+`/`/`, `=`-padded) over raw bytes.
 *
 * Not base64url: a `data:` URI's base64 payload is standard alphabet, and
 * swapping it would produce a URI browsers decode to different bytes.
 *
 * Bytes are read through a `DataView` rather than `bytes[i]`. Under the
 * workspace's `noUncheckedIndexedAccess`, `bytes[i]` is `number | undefined`,
 * and the two usual ways out are both worse here: a non-null assertion is
 * lint-banned, and `bytes[i] ?? 0` would substitute a zero byte for an
 * out-of-range read — turning an off-by-one into silently corrupted font bytes
 * instead of a loud failure. `getUint8` is typed `number` and range-checks
 * itself, so a mistake in the loop bounds throws rather than encodes garbage.
 */
export function encodeBase64(bytes: Uint8Array): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const total = bytes.byteLength;
  // Where the trailing partial group (0, 1 or 2 bytes) begins. The chunked
  // loop covers only whole groups; padding is decided once, below, from what
  // is left over — so the number of flushes cannot influence it.
  const wholeGroupBytes = total - (total % 3);

  const chunks: string[] = [];
  let codes: number[] = [];

  for (let i = 0; i < wholeGroupBytes; i += 3) {
    const group = (view.getUint8(i) << 16) | (view.getUint8(i + 1) << 8) | view.getUint8(i + 2);
    codes.push(
      BASE64_ALPHABET.charCodeAt((group >>> 18) & 0x3f),
      BASE64_ALPHABET.charCodeAt((group >>> 12) & 0x3f),
      BASE64_ALPHABET.charCodeAt((group >>> 6) & 0x3f),
      BASE64_ALPHABET.charCodeAt(group & 0x3f),
    );
    if (codes.length === CHARS_PER_CHUNK) {
      chunks.push(String.fromCharCode(...codes));
      // A fresh array rather than `codes.length = 0`: the spread above is
      // synchronous and done with the array by now, but reusing it would make
      // that a load-bearing assumption for anyone editing this loop later.
      codes = [];
    }
  }

  // Trailing 1 or 2 bytes. `padding` is the ONLY place `=` is produced, and it
  // depends on `total % 3` alone — not on chunk count, chunk size, or where the
  // last flush happened.
  let padding = '';
  const remainder = total - wholeGroupBytes;
  if (remainder === 1) {
    const b0 = view.getUint8(wholeGroupBytes);
    codes.push(BASE64_ALPHABET.charCodeAt(b0 >>> 2), BASE64_ALPHABET.charCodeAt((b0 << 4) & 0x3f));
    padding = '==';
  } else if (remainder === 2) {
    const b0 = view.getUint8(wholeGroupBytes);
    const b1 = view.getUint8(wholeGroupBytes + 1);
    codes.push(
      BASE64_ALPHABET.charCodeAt(b0 >>> 2),
      BASE64_ALPHABET.charCodeAt(((b0 << 4) | (b1 >>> 4)) & 0x3f),
      BASE64_ALPHABET.charCodeAt((b1 << 2) & 0x3f),
    );
    padding = '=';
  }

  if (codes.length > 0) chunks.push(String.fromCharCode(...codes));

  return chunks.join('') + padding;
}

// ---------------------------------------------------------------------------
// data: URI
// ---------------------------------------------------------------------------

/**
 * Build `data:<mime>;base64,<payload>` for a font's validated bytes.
 *
 * `format` is taken as an argument rather than re-sniffed from `bytes`: M3-2
 * has already read the magic number to decide whether these bytes are a font
 * at all, and a second, independent sniff here could disagree with the one
 * that gated acceptance. One sniffer, one answer.
 *
 * Takes a `Uint8Array`; a caller holding a `fetch` response's `ArrayBuffer`
 * wraps it (`new Uint8Array(buf)`) — free, no copy. Views into a larger buffer
 * are honoured (only `byteOffset`..`byteLength` is encoded).
 *
 * The result is a same-origin font source for whatever document it is injected
 * into. It is not a guarantee the font renders there — see the CSP note in the
 * file header.
 */
export function encodeFontDataUri(bytes: Uint8Array, format: EncodableFontFormat): string {
  return `data:${fontMimeType(format)};base64,${encodeBase64(bytes)}`;
}
