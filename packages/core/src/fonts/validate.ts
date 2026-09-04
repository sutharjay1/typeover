// SPDX-License-Identifier: GPL-3.0-or-later
// Font binary validation and size caps (M3-2) — the gate every fetched font
// byte passes through before anything downstream touches it.
//
// ---------------------------------------------------------------------------
// The hole this closes
// ---------------------------------------------------------------------------
//
// design doc §7.2: "A hostile source page can hand over arbitrary content.
// Without validation, whatever the page serves at a font URL is treated as a
// font."
//
// The capture engine reads `@font-face` `src` URLs straight off a page the
// user visited, and M3-1 fetches them from that page's own context. The page
// controls what those URLs return. Those bytes are then base64'd into a
// `data:` URI (M3-3) and injected into a DIFFERENT page (M4). So the bytes
// are attacker-chosen and they cross an origin boundary. Something has to
// look at them before they make that crossing, and this file is that
// something — architecture doc, "Transfer": the bytes are "validated (checks
// the leading magic number against the allowed set [...] and enforces
// per-face and per-capture size caps) before anything is stored".
//
// ---------------------------------------------------------------------------
// What this file deliberately does NOT do — read before "improving" it
// ---------------------------------------------------------------------------
//
// It does not parse the font's internal table structure: no sfnt table
// directory, no checksum verification, no WOFF header `length` cross-check,
// no decompression. That is a deliberate scope decision, not an oversight.
//
//   - A font parser is a much larger attack surface than the thing it
//     protects. Historically, font table parsers are where the memory-safety
//     bugs live. Writing one in TypeScript to guard bytes we are about to
//     hand to the browser's own (sandboxed, fuzzed, continuously patched)
//     font parser inverts the trust relationship for no gain.
//   - Structural checks buy nothing against the actual adversary. The
//     tempting one is the WOFF/WOFF2 header's `length` field, which by spec
//     equals the file size: checking it catches truncation and corruption,
//     which are accidents, and an attacker who wants a well-formed-looking
//     header simply writes the correct number. It costs real-world false
//     rejections (files with trailing padding) and stops nothing.
//
// What magic-number sniffing actually buys, stated honestly, is narrower than
// "this is a valid font":
//
//   1. It refuses to base64 an HTML error page, a PNG, or a redirect body
//      into a `data:` URI and inject it into another origin. That is the
//      §7.2 hole and it is genuinely closed.
//   2. It tells M3-3 which MIME type to write into the `data:` URI, from the
//      bytes themselves rather than from a `format()` token or a file
//      extension the source page also controls.
//
// It does NOT establish that the bytes are a well-formed font. The browser's
// font loader is the component that decides that, and it will reject
// malformed bytes on its own (surfacing as a `FontApplyOutcome`, M4's
// problem). This is a filter, not a proof.
//
// ---------------------------------------------------------------------------
// Why four bytes is necessary but not sufficient — and what follows from that
// ---------------------------------------------------------------------------
//
// Four of the six signatures are byte patterns no text format begins with
// (`wOF2`, `wOFF`, `OTTO` are mixed-case ASCII quartets; `\x00\x01\x00\x00`
// is a binary version number). Two are not:
//
//   - `true` — the legacy Apple TrueType signature. A JSON response whose
//     entire body is `true` is FOUR BYTES LONG and passes both the length
//     check and the signature check. So does any text file that happens to
//     start with the word "true".
//   - `ttcf` — TrueType Collection. Less likely to head a text file, but
//     nothing rules it out.
//
// Conclusion: sniffing four bytes is necessary (it rejects everything that
// does not even claim to be a font) but not sufficient (it cannot prove the
// claim). Narrowing further would require exactly the structural parsing
// ruled out above, so the residual risk is accepted and bounded elsewhere:
// the bytes are never executed, never parsed by us, and reach only the
// browser's font loader, which fails them closed. A four-byte `true` that
// slips through becomes a font that does not load — a rung-4 apply outcome,
// not a compromise. The caps below bound what a slip-through can cost.
//
// ---------------------------------------------------------------------------
// The caps: what they bound, and what they must NOT be read as bounding
// ---------------------------------------------------------------------------
//
// 2 MiB per face, 8 MiB per capture. These are COST bounds — memory, storage
// quota, base64 encode time — and nothing else. Specifically:
//
//   - Failing a cap does not mean the bytes were invalid. An 8 MiB CJK font
//     is a perfectly good font that this project will not carry. The
//     rejection reason says so, and the caller degrades down SPEC §6.4's
//     fallback chain (rung 2, Google Fonts; rung 3, a metric substitute)
//     rather than reporting a broken font.
//   - A cap must never become an input to a correctness decision — whether a
//     family is a system font, which format it is, what its origin is. Those
//     are all settled before a byte is fetched. The only thing a cap decides
//     is whether these particular bytes travel.
//
// Where 8 MiB comes from: the extension's session storage area, where font
// bytes live (architecture doc, "The storage split"), has a 10 MiB quota.
// 8 MiB leaves headroom for the per-tab applied-CSS strings stored alongside
// the bytes in that same area.
//
// The headroom is NOT sufficient on its own, and this is worth being exact
// about rather than implying a guarantee that does not hold: bytes are stored
// base64-encoded (M3-3), which inflates by 4/3. A capture that lands exactly
// on this cap is 8388608 raw bytes -> ceil(8388608/3)*4 = 11184812 base64
// bytes ~= 10.67 MiB, which is OVER the 10 MiB quota. So this cap is a
// necessary coarse bound that keeps a hostile page from trying to store
// hundreds of megabytes; it is M3-4's quota-aware broker (which knows the
// real remaining quota and evicts least-used faces by role) that must
// guarantee the fit. M3-4 can and should pass a tightened
// `maxCaptureBytes` through `createFontByteBudget` rather than trusting this
// default — which is the whole reason the limits are parameters and not
// hard-coded constants read at the point of comparison.
//
// Both numbers are binary megabytes (1 MiB = 1048576 bytes) because the
// quota they are derived from is.
//
// ---------------------------------------------------------------------------
// Why the per-capture cap makes this stateful, and how that state is held
// ---------------------------------------------------------------------------
//
// "8 MiB per capture" cannot be enforced by a pure per-face function: the
// answer for face N depends on faces 1..N-1. The obvious implementation —
// a module-level running total — would make this module's result depend on
// invisible history, break the moment two captures overlap, and leak between
// tests. packages/core must stay pure and injectable (design doc §3), so:
//
//   `FontByteBudget` is an immutable, BRANDED value the CALLER threads.
//
// Branded so that only `createFontByteBudget` can mint one: the invariants
// that make a cap a cap (finite, non-negative, integral) are checked there,
// and a plain structural type let any caller write an object literal that
// skipped the check. Because every comparison below is `>`, a single NaN
// limit silently disabled both caps while the code went on reporting
// enforcement. `validateFontBytes` re-checks anyway — a budget can be derived
// by spreading, which is how it advances the total and how M3-4 tightens the
// cap from live quota, and a NaN born of that arithmetic is invisible to the
// type system. If the caps cannot be evaluated, nothing is accepted.
//
// `validateFontBytes(bytes, budget)` returns the budget to use for the next
// face, on BOTH the accept and the reject branch. Returning it on both is the
// point: the caller writes `budget = result.budget` once, outside the
// branch, and cannot forget to advance it after an accept or accidentally
// consume quota after a reject. Rejected bytes consume nothing — they are
// never stored, so they cost no quota — which means a hostile page cannot
// exhaust a capture's budget with faces it knows will be refused.
//
// One consequence the caller owns, not this module: because the budget is
// consumed in the order faces are validated, WHICH faces fit depends on that
// order. Validate the body font before the decorative display face, or a
// 1.9 MiB display face can starve the font the page is actually read in.
// This module enforces in the order it is given and does not reorder,
// because it has no idea which face matters — `TypeRole` lives on the tokens,
// not here.
//
// The sharp edge of threading, stated plainly because it is the one way to
// hold this API wrong: the budget must be threaded SEQUENTIALLY. M3-1's
// fetches are async, and
//
//     await Promise.all(faces.map((f) => validateFontBytes(f.bytes, budget)))
//
// hands every face the SAME budget, so every face sees the full 8 MiB
// remaining and the per-capture cap does not exist. Fetch concurrently if you
// like — that part is I/O — but validate the results in a sequential loop
// that reassigns `budget` each iteration. There is no defence against this
// inside the module: an immutable value cannot notice it was reused, and the
// alternative (module state that could notice) is the thing this design
// exists to avoid. The `usedBytes` on the returned budget is the check —
// after a capture, it must equal the sum of the accepted faces' lengths.

import { assertNever, type FontFormat, type TransferOutcome } from '../types/capture.js';

// ---------------------------------------------------------------------------
// Signatures
// ---------------------------------------------------------------------------

/**
 * What the leading magic number says the bytes are.
 *
 * A superset of `FontFormat` by exactly one member: `ttc`. `FontFormat` (the
 * persisted `FontDescriptor.format`) has no TrueType Collection member —
 * capture/faces.ts already maps a declared `format("collection")` to `null`
 * for that reason. Sniffing must not inherit that gap: a `.ttc` is a real
 * thing a page can serve, and M3-3 needs to tell it apart from a plain `.ttf`
 * to write the right MIME type (`font/collection`, not `font/ttf`). So the
 * sniffed signature is its own type and the projection onto `FontFormat` is
 * explicit and lossy — see {@link fontFormatOfSignature}.
 */
export type FontSignature = 'woff2' | 'woff' | 'otf' | 'ttf' | 'ttc';

/** Bytes compared, and how many. All six signatures are exactly this long. */
const SIGNATURE_LENGTH = 4;

/**
 * The six accepted leading magic numbers, as BYTES.
 *
 * Written as byte arrays rather than strings on purpose. `\x00\x01\x00\x00`
 * is a binary version number, not text: comparing it via a decoded string
 * depends on which decoder ran, how it handled a NUL, and whether anything
 * upstream normalised the result — and a signature check that can be
 * perturbed by an encoding choice is a signature check that can be bypassed.
 * Byte comparison has none of those degrees of freedom.
 *
 * `true` and `ttcf` are the two ASCII-legible entries; see the file header
 * for why that is a known and accepted limit of four-byte sniffing.
 */
const SIGNATURES: readonly {
  readonly magic: readonly number[];
  readonly signature: FontSignature;
}[] = [
  // 'wOF2' — WOFF2. The format essentially every modern face arrives in.
  { magic: [0x77, 0x4f, 0x46, 0x32], signature: 'woff2' },
  // 'wOFF' — WOFF 1.0. Still served as a fallback entry by older CSS.
  { magic: [0x77, 0x4f, 0x46, 0x46], signature: 'woff' },
  // 'OTTO' — OpenType with CFF (PostScript) outlines.
  { magic: [0x4f, 0x54, 0x54, 0x4f], signature: 'otf' },
  // 0x00 0x01 0x00 0x00 — sfnt version 1.0: TrueType outlines. NOT ASCII.
  { magic: [0x00, 0x01, 0x00, 0x00], signature: 'ttf' },
  // 'ttcf' — TrueType Collection: several faces in one file.
  { magic: [0x74, 0x74, 0x63, 0x66], signature: 'ttc' },
  // 'true' — legacy Apple TrueType. Still found on older Mac-authored fonts.
  { magic: [0x74, 0x72, 0x75, 0x65], signature: 'ttf' },
];

/**
 * Project a sniffed signature onto the four formats `FontDescriptor.format`
 * can persist. `ttc` has no member and honestly returns null, matching how
 * capture/faces.ts already treats a declared `format("collection")` — a
 * capture must never claim a collection is a `ttf`, because
 * `FontDescriptor.format` is what the UI shows the user and what M3-3 would
 * otherwise derive a wrong MIME type from.
 *
 * Callers that need the real MIME type (M3-3) must switch on
 * {@link FontSignature}, not on this projection.
 */
export function fontFormatOfSignature(signature: FontSignature): FontFormat | null {
  switch (signature) {
    case 'woff2':
      return 'woff2';
    case 'woff':
      return 'woff';
    case 'otf':
      return 'otf';
    case 'ttf':
      return 'ttf';
    case 'ttc':
      return null;
    default:
      return assertNever(signature);
  }
}

// ---------------------------------------------------------------------------
// Caps
// ---------------------------------------------------------------------------

/** 2 MiB. Per-face cap — see the file header for what this does and does not bound. */
export const DEFAULT_MAX_FACE_BYTES = 2 * 1024 * 1024;

/** 8 MiB. Per-capture cap, derived from the 10 MiB session-storage quota — see the file header. */
export const DEFAULT_MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

/**
 * Phantom property. Never exists at runtime — `declare` emits nothing, and no
 * code reads it — so branding costs zero bytes and zero cycles.
 */
declare const FONT_BYTE_BUDGET_BRAND: unique symbol;

/**
 * The running per-capture total, made explicit so it can be threaded rather
 * than hidden. Immutable: {@link validateFontBytes} returns a new one rather
 * than mutating this, so a caller holding a budget can always re-run the same
 * face and get the same answer.
 *
 * BRANDED, and deliberately: the invariants that make the caps mean anything
 * (finite, non-negative, integral) are checked in
 * {@link createFontByteBudget}, and a plain structural type let any caller
 * skip that check by writing an object literal. `{ maxFaceBytes: NaN, ... }`
 * typechecked, and since every cap comparison is `>` — always false against
 * NaN — both caps silently ceased to exist while the code went on reporting
 * enforcement. The brand means only `createFontByteBudget` can mint one, so
 * the constructor's checks cannot be routed around.
 *
 * Branding is necessary but NOT sufficient, which is why
 * {@link validateFontBytes} re-checks as well. A budget can also be DERIVED
 * by spreading (`{ ...budget, maxCaptureBytes: n }`) — the brand rides along,
 * as it must, since that is how `validateFontBytes` advances the total and
 * how M3-4 is told to tighten the cap from live quota. `remainingQuota -
 * alreadyStored` on an undefined quota reading is NaN, and a NaN arriving
 * that way is invisible to the type system. So the brand closes literal
 * forgery and the re-check closes derived nonsense; neither alone closes
 * both.
 */
export type FontByteBudget = {
  /** Largest single face accepted, in bytes. */
  readonly maxFaceBytes: number;
  /** Largest total across every accepted face of one capture, in bytes. */
  readonly maxCaptureBytes: number;
  /** Bytes already accepted for this capture. Only accepted bytes count. */
  readonly usedBytes: number;
  readonly [FONT_BYTE_BUDGET_BRAND]: true;
};

/**
 * Start a capture's budget.
 *
 * The limits are overridable because M3-4's storage broker knows the real
 * remaining quota and this module does not (see the file header): a hard-coded
 * comparison would make the cap a lie the moment a session already holds a
 * previous capture's bytes. Overrides are OUR OWN code's numbers, not
 * attacker input, so a nonsensical one throws rather than being absorbed —
 * a caller that passes `NaN` has a bug, and silently substituting a default
 * would produce a cap that reports enforcement it is not performing. Contrast
 * {@link validateFontBytes}, which never throws: its input is hostile by
 * assumption, so every bad value there is a typed result.
 */
export function createFontByteBudget(
  limits: { maxFaceBytes?: number; maxCaptureBytes?: number } = {},
): FontByteBudget {
  const maxFaceBytes = limits.maxFaceBytes ?? DEFAULT_MAX_FACE_BYTES;
  const maxCaptureBytes = limits.maxCaptureBytes ?? DEFAULT_MAX_CAPTURE_BYTES;
  requireByteCount(maxFaceBytes, 'maxFaceBytes');
  requireByteCount(maxCaptureBytes, 'maxCaptureBytes');
  // The one place a brand is applied. Everything downstream either derives
  // from this value or is refused by the type system.
  return { maxFaceBytes, maxCaptureBytes, usedBytes: 0 } as FontByteBudget;
}

function requireByteCount(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(
      `createFontByteBudget: ${name} must be a non-negative integer, got ${value}`,
    );
  }
}

/**
 * Bytes still available to this capture. Never negative, and never NaN: a
 * budget whose numbers are unusable (see {@link isUsableBudget}) has no
 * meaningful remainder, and reporting 0 fails closed — `Math.max(0, NaN)` is
 * NaN, which would propagate into user-facing copy as "NaN bytes left".
 */
export function remainingCaptureBytes(budget: FontByteBudget): number {
  if (!isUsableBudget(budget)) return 0;
  return Math.max(0, budget.maxCaptureBytes - budget.usedBytes);
}

/**
 * Are this budget's three numbers usable as caps?
 *
 * `Number.isInteger` rejects NaN and both infinities as well as fractions, so
 * this one predicate covers every way a derived budget can stop being
 * comparable. See {@link FontByteBudget}'s brand comment for how such a
 * budget comes to exist despite the constructor.
 */
function isUsableBudget(budget: FontByteBudget): boolean {
  return (
    Number.isInteger(budget.maxFaceBytes) &&
    budget.maxFaceBytes >= 0 &&
    Number.isInteger(budget.maxCaptureBytes) &&
    budget.maxCaptureBytes >= 0 &&
    Number.isInteger(budget.usedBytes) &&
    budget.usedBytes >= 0
  );
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

/**
 * Why a face's bytes were refused. A discriminated union rather than a
 * boolean or a bare string for the same reason `TransferOutcome` is one
 * (types/capture.ts): the caller has to be able to tell the four cases apart
 * to act on them — the two cap cases are worth telling the user about ("this
 * font is too large to carry"), while the two malformed cases are worth
 * telling the user something quite different ("that URL did not return a
 * font"), and P0-6 requires the user be told which actually happened.
 */
export type FontRejection =
  | { kind: 'too-short'; byteLength: number }
  /**
   * The bytes could not be read at all — in practice, a detached
   * `ArrayBuffer`. Distinct from `too-short` even though a detached buffer
   * also reports `byteLength === 0`: "the source page served nothing" and
   * "the buffer was transferred out from under us" are a page's fault and
   * our own respectively, and collapsing them would file our bug under the
   * page's name. Carries no length, because a detached buffer has no
   * trustworthy one.
   */
  | { kind: 'unreadable-bytes' }
  /**
   * The BUDGET, not the bytes, was the problem — its numbers were not usable
   * as caps (see {@link FontByteBudget}). Fails closed: if the caps cannot be
   * evaluated, nothing may be accepted. The three numbers are carried for
   * diagnosis; unlike `leadingBytesHex` they are our own values, not the
   * page's, so echoing them is safe.
   */
  | {
      kind: 'unusable-budget';
      maxFaceBytes: number;
      maxCaptureBytes: number;
      usedBytes: number;
    }
  | {
      kind: 'unrecognised-signature';
      byteLength: number;
      /**
       * The leading bytes, HEX-ENCODED, lower case, space separated.
       *
       * Hex rather than the raw bytes because this string is destined for
       * user-facing copy (P0-6) via {@link describeFontRejection} and a
       * persisted `TransferOutcome.reason`. The bytes are attacker-chosen; a
       * verbatim echo would put four arbitrary bytes — control characters,
       * quotes, a `<` — into a string that later reaches a UI. Hex is
       * inert, diagnosable, and fixed-width.
       */
      leadingBytesHex: string;
    }
  | { kind: 'face-too-large'; byteLength: number; maxFaceBytes: number }
  | {
      kind: 'capture-budget-exhausted';
      byteLength: number;
      remainingBytes: number;
      maxCaptureBytes: number;
    };

/**
 * The result of validating one face.
 *
 * `budget` is present on BOTH branches, and that is deliberate: the caller
 * assigns it unconditionally (`budget = result.budget`) and therefore cannot
 * forget to advance the running total after an accept, nor accidentally
 * advance it after a reject. On the reject branch it is the input budget,
 * unchanged — refused bytes are never stored, so they cost no quota.
 */
export type FontValidation =
  | {
      ok: true;
      /** What the magic number says the bytes are. */
      signature: FontSignature;
      /** {@link fontFormatOfSignature} of `signature`; null for a collection. */
      format: FontFormat | null;
      byteLength: number;
      /** Budget for the NEXT face, with these bytes counted. */
      budget: FontByteBudget;
    }
  | {
      ok: false;
      rejection: FontRejection;
      /** The input budget, unchanged. Refused bytes consume no quota. */
      budget: FontByteBudget;
    };

/** Anything a caller plausibly has after a `fetch(...).arrayBuffer()` or a message hop. */
export type FontBytesInput = Uint8Array | ArrayBuffer;

/**
 * Normalise the input to a byte view without copying.
 *
 * `ArrayBuffer.isView` rather than `input instanceof Uint8Array` because the
 * bytes arrive across an extension message boundary, and a typed array from
 * another realm fails `instanceof` against this realm's constructor while
 * being a perfectly good byte view. A signature check that silently took the
 * wrong branch on a cross-realm value is exactly the class of bug this file
 * exists to prevent.
 *
 * The `byteOffset`/`byteLength` are carried through, so a `subarray()` view
 * into a larger buffer is read from ITS start, not the underlying buffer's.
 * Dropping them would sniff four bytes the caller never pointed at.
 *
 * Returns null rather than throwing when the buffer cannot be viewed. The
 * case that matters is a DETACHED `ArrayBuffer`, and it is not exotic:
 * transferring a buffer is the standard zero-copy way to move bytes across
 * the very message boundary this function's `isView` check exists for, and
 * transferring detaches it on the sending side. A detached buffer then
 * reports `byteLength === 0` — so a length guard downstream never gets a
 * turn — while still throwing from any constructor that tries to view it.
 * Left unhandled, that made `validateFontBytes` throw in flat contradiction
 * of its own contract, and inside an async transfer driver it would surface
 * as an unhandled rejection instead of a fallback rung.
 *
 * `try`/`catch` rather than testing `input.buffer.detached`, which is ES2024
 * and outside this package's `lib` (ES2022 + DOM). The catch also covers any
 * other constructor refusal — a `SharedArrayBuffer` in a context that
 * disallows one, a bounds change under a resizable buffer — without needing
 * to enumerate them, which is the right posture for input assumed hostile.
 */
function asBytes(input: FontBytesInput): Uint8Array | null {
  try {
    if (ArrayBuffer.isView(input)) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    return new Uint8Array(input);
  } catch {
    return null;
  }
}

function toHex(bytes: Uint8Array, count: number): string {
  const out: string[] = [];
  for (let i = 0; i < count && i < bytes.length; i += 1) {
    // `bytes[i]` is `number | undefined` under `noUncheckedIndexedAccess`;
    // the loop bound already guarantees it is in range.
    out.push((bytes[i] ?? 0).toString(16).padStart(2, '0'));
  }
  return out.join(' ');
}

/**
 * Compare the leading bytes against the accepted magic numbers.
 *
 * Exported because it is a genuinely reusable, side-effect-free judgement
 * (M3-3 may want to re-derive a MIME type from bytes it already holds), but
 * note it enforces NO caps. `validateFontBytes` is the gate; this is one
 * half of it. Do not reach for this in the transfer path.
 *
 * Returns null for anything shorter than four bytes without reading past the
 * end — the length check comes first, and the comparison loop is bounded by
 * the signature length, never by the input.
 */
export function sniffFontSignature(input: FontBytesInput): FontSignature | null {
  const bytes = asBytes(input);
  // Unreadable and too-short collapse to the same answer here — this function
  // reports what the bytes ARE, and in neither case are they a font. The
  // distinction is preserved where it is actionable, in `FontRejection`.
  if (bytes === null || bytes.length < SIGNATURE_LENGTH) return null;
  for (const candidate of SIGNATURES) {
    let matched = true;
    for (let i = 0; i < SIGNATURE_LENGTH; i += 1) {
      if (bytes[i] !== candidate.magic[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return candidate.signature;
  }
  return null;
}

/**
 * Validate one face's bytes against the magic-number allowlist and both caps.
 *
 * Never throws — and this is load-bearing, not decorative. The bytes are
 * attacker-controlled by assumption, so every failure is a typed
 * `FontRejection` the caller must handle, not an exception that could cross
 * an extension message boundary and lose its cause. That covers a
 * zero-length body, a four-byte HTML fragment, a buffer detached by a
 * transfer (see {@link asBytes}), and a budget too broken to compare against
 * (see {@link FontByteBudget}).
 *
 * Check order is signature first, then per-face cap, then per-capture cap.
 * Deliberate: "that URL did not return a font at all" is the more useful and
 * more actionable answer than "that non-font was also too big", and it is the
 * cheaper check (four byte comparisons versus nothing, but it decides the
 * more interesting case). The per-face cap precedes the per-capture cap so a
 * single oversized face is reported as oversized rather than as having
 * exhausted a budget it was never eligible for.
 */
export function validateFontBytes(input: FontBytesInput, budget: FontByteBudget): FontValidation {
  // Budget first. If the caps cannot be evaluated, nothing may be accepted —
  // and a budget this broken is our own bug, which the caller needs told
  // before it is told anything about the page's bytes.
  if (!isUsableBudget(budget)) {
    return {
      ok: false,
      rejection: {
        kind: 'unusable-budget',
        maxFaceBytes: budget.maxFaceBytes,
        maxCaptureBytes: budget.maxCaptureBytes,
        usedBytes: budget.usedBytes,
      },
      budget,
    };
  }

  const bytes = asBytes(input);
  if (bytes === null) {
    return { ok: false, rejection: { kind: 'unreadable-bytes' }, budget };
  }
  const byteLength = bytes.length;

  if (byteLength < SIGNATURE_LENGTH) {
    return { ok: false, rejection: { kind: 'too-short', byteLength }, budget };
  }

  const signature = sniffFontSignature(bytes);
  if (signature === null) {
    return {
      ok: false,
      rejection: {
        kind: 'unrecognised-signature',
        byteLength,
        leadingBytesHex: toHex(bytes, SIGNATURE_LENGTH),
      },
      budget,
    };
  }

  if (byteLength > budget.maxFaceBytes) {
    return {
      ok: false,
      rejection: { kind: 'face-too-large', byteLength, maxFaceBytes: budget.maxFaceBytes },
      budget,
    };
  }

  const remaining = remainingCaptureBytes(budget);
  if (byteLength > remaining) {
    // Per-face, not terminal. A later, smaller face can still fit in what is
    // left, so the caller keeps going rather than abandoning the capture —
    // which is also why the budget is threaded instead of a "stop" flag being
    // returned. See the file header on why ordering is the caller's problem.
    return {
      ok: false,
      rejection: {
        kind: 'capture-budget-exhausted',
        byteLength,
        remainingBytes: remaining,
        maxCaptureBytes: budget.maxCaptureBytes,
      },
      budget,
    };
  }

  return {
    ok: true,
    signature,
    format: fontFormatOfSignature(signature),
    byteLength,
    budget: { ...budget, usedBytes: budget.usedBytes + byteLength },
  };
}

// ---------------------------------------------------------------------------
// Degrading to the next fallback rung
// ---------------------------------------------------------------------------

/**
 * Exhaustive-switch consumer over `FontRejection`, same shape and purpose as
 * `describeTransferOutcome` in types/capture.ts: add a rejection variant
 * without adding a `case` here and `pnpm typecheck` fails on `assertNever`.
 *
 * The strings are user-facing (P0-6) and say which of the two very different
 * things happened — "the URL did not serve a font" versus "the font is real
 * but too large to carry" — because the honest answer to "why is my font not
 * here" differs completely between them.
 */
export function describeFontRejection(rejection: FontRejection): string {
  switch (rejection.kind) {
    case 'too-short':
      return `the response was ${rejection.byteLength} bytes, too short to be a font`;
    case 'unreadable-bytes':
      return 'the font data could not be read (it was released before it could be checked)';
    case 'unusable-budget':
      // Deliberately does not blame the font: nothing was learned about it.
      // This is an internal fault and the copy says so, because telling a
      // user their font was too big when we never measured it would be
      // exactly the confident-and-wrong labelling P0-6 forbids.
      return "the extension could not check this font against the capture's size budget";
    case 'unrecognised-signature':
      return `the response did not start with a known font signature (first bytes: ${rejection.leadingBytesHex})`;
    case 'face-too-large':
      return `the font is ${formatBytes(rejection.byteLength, 'up')}, over the ${formatBytes(rejection.maxFaceBytes, 'down')} per-font limit`;
    case 'capture-budget-exhausted':
      return `the font is ${formatBytes(rejection.byteLength, 'up')} and only ${formatBytes(rejection.remainingBytes, 'down')} of this capture's ${formatBytes(rejection.maxCaptureBytes, 'down')} font budget was left`;
    default:
      return assertNever(rejection);
  }
}

/**
 * One decimal place, binary megabytes — the unit the caps are expressed in.
 * Labelled "MB" rather than "MiB" because that is what a user reads; the
 * imprecision is in the label, not the arithmetic.
 *
 * `direction` is the whole point of this signature. Rounding to the nearest
 * 0.1 MB made the message contradict itself at exactly the boundary that
 * occurs most — a face is normally refused for being JUST over a cap, and
 * `round` collapsed both numbers into the same figure:
 *
 *     "the font is 2 MB, over the 2 MB per-font limit"
 *
 * which reads as a bug report about the extension, from a string that is
 * persisted into `TransferOutcome.reason` and shown to the user (P0-6). So
 * the offending size rounds UP and every limit rounds DOWN. That makes the
 * contradiction unrepresentable rather than merely unlikely: if `bytes >
 * limit` then `ceil(bytes*10) > floor(limit*10)` always — supposing them
 * equal to some k gives k >= bytes*10 > limit*10 >= k.
 *
 * The cost is that a face 2.01 MiB over a 2 MiB cap prints as "2.1 MB",
 * overstating by up to 0.1 MB — but always in the true direction (the font
 * really is over), which is the right way to be imprecise here.
 *
 * The unit decision uses the RAW value, before rounding, so a small number
 * stays in bytes and cannot be rounded up into a misleading "0.1 MB".
 */
function formatBytes(bytes: number, direction: 'up' | 'down'): string {
  const mib = bytes / (1024 * 1024);
  if (mib < 0.1) return `${bytes} bytes`;
  const tenths = direction === 'up' ? Math.ceil(mib * 10) : Math.floor(mib * 10);
  return `${tenths / 10} MB`;
}

/**
 * The rung-4 outcome for a rejected face: family name only, with the real
 * reason attached.
 *
 * Narrowly typed on purpose. It returns the `family-name-only` variant
 * specifically, not a general `TransferOutcome`, so no caller can mistake it
 * for "the answer" — it is the LAST rung of SPEC §6.4's chain, and reaching
 * it means every earlier rung was already tried and failed.
 *
 * A rejection here is NOT by itself a rung-4 verdict. Rung 1 (these bytes)
 * failing leaves rung 2 (the same family from Google Fonts, M3-5) and rung 3
 * (a metric substitute, M3-6) untried, and this module cannot evaluate
 * either — whether a family exists on Google Fonts and whether the
 * substitution table has an entry are facts it has no access to and, by the
 * core-boundary rule, no way to acquire. So the transfer driver calls this
 * only once the chain is exhausted. Calling it the moment validation fails
 * would skip two rungs and hand the user a worse result while claiming it was
 * the only one available, which is precisely the dishonest-fallback failure
 * P0-6 exists to prevent.
 */
export type FamilyNameOnlyOutcome = Extract<TransferOutcome, { kind: 'family-name-only' }>;

export function fontRejectionToTransferOutcome(rejection: FontRejection): FamilyNameOnlyOutcome {
  return { kind: 'family-name-only', reason: describeFontRejection(rejection) };
}
