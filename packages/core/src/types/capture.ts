// SPDX-License-Identifier: GPL-3.0-or-later
// The versioned capture document — SPEC §6.7 / design doc §5, made concrete.
//
// A `Capture` is produced once (from a source page) and is expected to be
// stored (extension local storage for metadata, extension session storage
// for font bytes — see design doc §6) and re-applied to many different target pages
// over its lifetime. That reuse-across-targets property is central to two
// design decisions below: why `assets` can never carry content, and why the
// CSP-blocked apply outcome (M1-1 spike) is modelled as a type that is
// deliberately NOT part of `Capture`. See the "Design note" at the bottom of
// this file for the full reasoning.
//
// Zero runtime dependencies (guard:core:zero-deps) and no `chrome.*`/
// `browser.*` references (guard:core:no-extension-apis) — this file is pure,
// browser-agnostic types plus a hand-written validator.

/** The set of typographic roles a capture buckets sampled elements into. */
export type TypeRole = 'display' | 'heading' | 'body' | 'mono' | 'ui';

/**
 * The runtime set behind {@link TypeRole}, exported so a consumer outside
 * this package can validate a role it received over a message boundary
 * against the SAME set `parseCapture` uses. A second hand-written copy in the
 * extension would typecheck forever while silently disagreeing with this one
 * the first time a role is added.
 */
export const TYPE_ROLES: ReadonlySet<TypeRole> = new Set([
  'display',
  'heading',
  'body',
  'mono',
  'ui',
]);

/** One role's resolved typographic properties, as rendered on the source page. */
export type TypeToken = {
  role: TypeRole;
  family: string;
  /** The full declared font-family fallback stack, at least the resolved family itself. */
  stack: string[];
  weight: number;
  /** px */
  size: number;
  /** unitless ratio */
  lineHeight: number;
  /** em */
  letterSpacing: number;
  sampleSelector: string;
};

/** Where a font's bytes/definition came from, as resolved on the source page. */
export type FontOrigin = 'self-hosted' | 'google' | 'adobe' | 'cdn' | 'system';

const FONT_ORIGINS: ReadonlySet<FontOrigin> = new Set([
  'self-hosted',
  'google',
  'adobe',
  'cdn',
  'system',
]);

export type FontFormat = 'woff2' | 'woff' | 'ttf' | 'otf';

const FONT_FORMATS: ReadonlySet<FontFormat> = new Set(['woff2', 'woff', 'ttf', 'otf']);

export type FontStyle = 'normal' | 'italic';

/**
 * The runtime set behind {@link FontStyle}, exported for the same reason
 * {@link TYPE_ROLES} is: a consumer outside this package (M3-5's
 * `font/google-request` guard, which validates a style arriving over a
 * message boundary) must check against the SAME set `parseCapture` uses. A
 * second hand-written copy in the extension would typecheck forever while
 * silently disagreeing with this one the first time a style is added.
 */
export const FONT_STYLES: ReadonlySet<FontStyle> = new Set(['normal', 'italic']);

/**
 * Outcome of resolving a font's bytes/source at CAPTURE time, on the SOURCE
 * page — SPEC §6.4's fallback chain, rungs 1-4. This is a property of the
 * capture itself: it does not depend on which target page the capture is
 * later applied to, so it is safe (and correct) to persist as part of
 * `FontDescriptor`/`Capture`.
 *
 * Mirrors SPEC §6.4's fallback chain. Rungs 3 and 4 must be surfaced to the
 * user (P0-6 — honest fallback labelling). This is a discriminated union
 * rather than an optional flag specifically so a silent substitution is a
 * compile error, not a code-review question: see `assertNever` below and
 * `describeTransferOutcome` for the exhaustive-switch pattern every consumer
 * must follow.
 *
 * IMPORTANT — this union does NOT include the M1-1 CSP-blocked case. See
 * `FontApplyOutcome` and the "Design note" at the bottom of this file for
 * why that's a deliberate, separate type.
 */
export type TransferOutcome =
  | { kind: 'bytes' }
  | { kind: 'google-fonts'; url: string }
  | { kind: 'substitute'; substituteFamily: string; reason: string }
  | { kind: 'family-name-only'; reason: string };

/**
 * Outcome of *applying* a font's `@font-face` to one specific target origin.
 *
 * Per the M1-1 spike (docs/spikes/2026-09-font-src-csp.md), the same `data:`
 * bytes that resolved fine at capture time (`TransferOutcome: { kind:
 * 'bytes' }`) can still fail to *load* on a given target, because that
 * target's `font-src` CSP — very often via a bare `default-src` fallback
 * with no explicit `font-src` at all, confirmed on github.com and
 * stripe.com — blocks `data:` font sources. This is:
 *
 *   - a property of the (capture, target-origin) PAIR, not of the capture
 *     alone — the spike's own recommended detector only learns it by
 *     attempting `insertCSS` on that specific tab and observing
 *     `document.fonts` / `FontFace.status` / `securitypolicyviolation`
 *     (there is no way to know it in advance without the CSP header, and
 *     reading that header would need permissions SPEC §6.6 deliberately
 *     avoids requesting — see the spike's "Recommended approach"), and
 *   - deterministic and recurring for that origin once observed — the
 *     spike's own guidance suggests caching the negative result per-origin
 *     for the session, which is apply-time, session-scoped cache state, not
 *     part of a serialised `Capture`.
 *
 * `blocked-by-target-csp` and `family-name-only` are kept as separate
 * variants (rather than collapsing into one `family-name-only` with a
 * generic `reason: string`, as the CSP-blocked case might otherwise be
 * tempted to do) because they need different user-facing copy and different
 * product behaviour (P0-6): "this font has no free web-safe source" is a
 * property of the SOURCE and is roughly permanent; "this font's bytes exist
 * but this particular site's security policy blocks them" is a property of
 * the TARGET, is specific to that origin, and a user might reasonably ask
 * "why does it work on site A but not site B" — a question the `reason`
 * string alone can't answer without inspecting it.
 */
export type FontApplyOutcome =
  | { kind: 'applied' }
  | { kind: 'blocked-by-target-csp'; effectiveDirective: string }
  | { kind: 'family-name-only'; reason: string };

/** A font resolved during capture, plus how (and whether) its bytes transferred. */
export type FontDescriptor = {
  /** Stable hash of family + weight + style. */
  id: string;
  family: string;
  weight: number;
  style: FontStyle;
  origin: FontOrigin;
  sourceUrl: string | null;
  format: FontFormat | null;
  isIconFont: boolean;
  commercial: { foundry: string; purchaseUrl: string } | null;
  transfer: TransferOutcome;
};

/** One rung of the derived type scale. */
export type ScaleStep = {
  size: number;
  lineHeight: number;
  letterSpacing: number;
};

/**
 * The versioned capture document. `version: 1` is required and validated by
 * `parseCapture` — a `version: 2` (or any non-`1`) document is rejected
 * rather than silently accepted, so that a real v2 (colour/spacing tokens,
 * SPEC §6.7) is an additive migration, not a silent type coercion.
 */
export type Capture = {
  version: 1;
  source: { origin: string; title: string; capturedAt: number };
  tokens: {
    typography: TypeToken[];
    /**
     * v2 — reserved for colour tokens (SPEC §6.7). Deliberately left
     * untyped beyond "an array" here: no `ColorToken` shape has been
     * designed yet, and inventing one now to satisfy the type system would
     * be exactly the over-engineering M1-3's brief warns against. Never
     * populated by v1 capture logic.
     */
    color?: unknown[];
    /** v2 — reserved for spacing tokens (SPEC §6.7). See `color` above. */
    spacing?: unknown[];
  };
  fonts: FontDescriptor[];
  scale: ScaleStep[];
  /**
   * Session-only. Keys are `FontDescriptor.id`. Typed as `Record<string,
   * never>` so that a value with actual font-byte content can never satisfy
   * this type — the only object literal assignable to `Record<string,
   * never>` is one with no properties, or properties whose value type is
   * itself `never` (i.e., unreachable). Font bytes live in
   * extension session storage (design doc §6.4), addressed by
   * `FontDescriptor.id`; they never enter a serialised `Capture`.
   */
  assets: Record<string, never>;
};

// ---------------------------------------------------------------------------
// Exhaustiveness helper
// ---------------------------------------------------------------------------

/**
 * Call in the `default` branch of a switch over a discriminated union.
 * If every variant is handled, `x` is typed `never` at that point and this
 * compiles. If a variant is later added to the union without updating the
 * switch, `x` is no longer assignable to `never` at the call site and
 * `pnpm typecheck` fails — turning a missed fallback case into a compile
 * error rather than a runtime surprise (P0-6).
 */
export function assertNever(x: never): never {
  throw new Error(`Unhandled discriminated union member: ${JSON.stringify(x)}`);
}

/**
 * Exhaustive-switch consumer over `TransferOutcome`, used both as a real
 * (if minimal) piece of user-facing copy and as the "consumer that would
 * break" referenced in the M1-3 brief: temporarily add a `TransferOutcome`
 * variant without adding a matching `case` here, and `pnpm typecheck` fails
 * on the `assertNever(outcome)` call below.
 */
export function describeTransferOutcome(outcome: TransferOutcome): string {
  switch (outcome.kind) {
    case 'bytes':
      return 'Original font bytes transferred.';
    case 'google-fonts':
      return `Loaded from Google Fonts (${outcome.url}).`;
    case 'substitute':
      return `Substituted with the closest free match, ${outcome.substituteFamily} (${outcome.reason}).`;
    case 'family-name-only':
      return `Only the font name transferred (${outcome.reason}); the target page's own fallback will render.`;
    default:
      return assertNever(outcome);
  }
}

/** Exhaustive-switch consumer over `FontApplyOutcome`. Same shape/purpose as `describeTransferOutcome`. */
export function describeFontApplyOutcome(outcome: FontApplyOutcome): string {
  switch (outcome.kind) {
    case 'applied':
      return 'Font applied successfully.';
    case 'blocked-by-target-csp':
      return `Blocked by this site's Content-Security-Policy (${outcome.effectiveDirective}); showing the font name only.`;
    case 'family-name-only':
      return `Only the font name applied (${outcome.reason}).`;
    default:
      return assertNever(outcome);
  }
}

// ---------------------------------------------------------------------------
// parseCapture — a hand-written, dependency-free validator
// ---------------------------------------------------------------------------

/** A parse failure, with a JS-property-access-style path to where it occurred. */
export type CaptureParseError = { path: string; message: string };

export type CaptureParseResult =
  | { ok: true; value: Capture }
  | { ok: false; error: CaptureParseError };

/**
 * Thrown internally by the field validators below and caught at the
 * `parseCapture` boundary, so each validator can `throw` for control flow
 * (readable, early-return-free) while the exported API stays exception-free
 * — callers get a typed result, never a thrown error. This class never
 * escapes `parseCapture`.
 */
class FieldError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(message);
    this.path = path;
  }
}

function fail(path: string, message: string): never {
  throw new FieldError(path, message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) fail(path, 'must be an object');
  return value;
}

/**
 * Read a property off an object typed with an index signature.
 *
 * `noPropertyAccessFromIndexSignature` (tsconfig, see the file header)
 * requires bracket notation (`field(obj, 'key')`) for this. Biome's
 * `useLiteralKeys` lint rule recommends the opposite — dot notation — for
 * any bracket access whose key is a string literal. Funnelling every such
 * read through this one helper, where the key is always a `string`
 * parameter rather than a literal at the call site, satisfies both: the one
 * bracket access below is unavoidable and not a literal-key access Biome's
 * rule would flag, so neither rule needs to be disabled or worked around
 * with per-line ignores at every call site.
 */
function field(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

function requireArray(value: unknown, path: string): unknown[] {
  if (!Array.isArray(value)) fail(path, 'must be an array');
  return value;
}

function requireNonBlankString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(path, 'must be a non-empty string');
  }
  return value;
}

function requireFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(path, 'must be a finite number');
  }
  return value;
}

function requireBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, 'must be a boolean');
  return value;
}

function requireEnum<T extends string>(value: unknown, allowed: ReadonlySet<T>, path: string): T {
  if (typeof value !== 'string' || !allowed.has(value as T)) {
    fail(path, `must be one of ${[...allowed].join(', ')}`);
  }
  return value as T;
}

function parseTypeToken(value: unknown, path: string): TypeToken {
  const obj = requireObject(value, path);
  const role = requireEnum(field(obj, 'role'), TYPE_ROLES, `${path}.role`);
  const family = requireNonBlankString(field(obj, 'family'), `${path}.family`);
  const stackArr = requireArray(field(obj, 'stack'), `${path}.stack`);
  if (stackArr.length === 0) fail(`${path}.stack`, 'must contain at least one entry');
  const stack = stackArr.map((entry, index) =>
    requireNonBlankString(entry, `${path}.stack[${index}]`),
  );
  const weight = requireFiniteNumber(field(obj, 'weight'), `${path}.weight`);
  const size = requireFiniteNumber(field(obj, 'size'), `${path}.size`);
  const lineHeight = requireFiniteNumber(field(obj, 'lineHeight'), `${path}.lineHeight`);
  const letterSpacing = requireFiniteNumber(field(obj, 'letterSpacing'), `${path}.letterSpacing`);
  const sampleSelector = requireNonBlankString(
    field(obj, 'sampleSelector'),
    `${path}.sampleSelector`,
  );
  return { role, family, stack, weight, size, lineHeight, letterSpacing, sampleSelector };
}

function parseTransferOutcome(value: unknown, path: string): TransferOutcome {
  const obj = requireObject(value, path);
  const kind = field(obj, 'kind');
  switch (kind) {
    case 'bytes':
      return { kind: 'bytes' };
    case 'google-fonts':
      return { kind: 'google-fonts', url: requireNonBlankString(field(obj, 'url'), `${path}.url`) };
    case 'substitute':
      return {
        kind: 'substitute',
        substituteFamily: requireNonBlankString(
          field(obj, 'substituteFamily'),
          `${path}.substituteFamily`,
        ),
        reason: requireNonBlankString(field(obj, 'reason'), `${path}.reason`),
      };
    case 'family-name-only':
      return {
        kind: 'family-name-only',
        reason: requireNonBlankString(field(obj, 'reason'), `${path}.reason`),
      };
    default:
      return fail(
        `${path}.kind`,
        "must be one of 'bytes', 'google-fonts', 'substitute', 'family-name-only'",
      );
  }
}

function parseFontDescriptor(value: unknown, path: string): FontDescriptor {
  const obj = requireObject(value, path);
  const id = requireNonBlankString(field(obj, 'id'), `${path}.id`);
  const family = requireNonBlankString(field(obj, 'family'), `${path}.family`);
  const weight = requireFiniteNumber(field(obj, 'weight'), `${path}.weight`);
  const style = requireEnum(field(obj, 'style'), FONT_STYLES, `${path}.style`);
  const origin = requireEnum(field(obj, 'origin'), FONT_ORIGINS, `${path}.origin`);

  const sourceUrlRaw = field(obj, 'sourceUrl');
  const sourceUrl =
    sourceUrlRaw === null ? null : requireNonBlankString(sourceUrlRaw, `${path}.sourceUrl`);

  const formatRaw = field(obj, 'format');
  const format = formatRaw === null ? null : requireEnum(formatRaw, FONT_FORMATS, `${path}.format`);

  const isIconFont = requireBoolean(field(obj, 'isIconFont'), `${path}.isIconFont`);

  const commercialRaw = field(obj, 'commercial');
  const commercial =
    commercialRaw === null
      ? null
      : (() => {
          const commercialObj = requireObject(commercialRaw, `${path}.commercial`);
          return {
            foundry: requireNonBlankString(
              field(commercialObj, 'foundry'),
              `${path}.commercial.foundry`,
            ),
            purchaseUrl: requireNonBlankString(
              field(commercialObj, 'purchaseUrl'),
              `${path}.commercial.purchaseUrl`,
            ),
          };
        })();

  const transfer = parseTransferOutcome(field(obj, 'transfer'), `${path}.transfer`);

  return { id, family, weight, style, origin, sourceUrl, format, isIconFont, commercial, transfer };
}

function parseScaleStep(value: unknown, path: string): ScaleStep {
  const obj = requireObject(value, path);
  return {
    size: requireFiniteNumber(field(obj, 'size'), `${path}.size`),
    lineHeight: requireFiniteNumber(field(obj, 'lineHeight'), `${path}.lineHeight`),
    letterSpacing: requireFiniteNumber(field(obj, 'letterSpacing'), `${path}.letterSpacing`),
  };
}

function parseAssets(value: unknown, path: string): Record<string, never> {
  const obj = requireObject(value, path);
  const keys = Object.keys(obj);
  if (keys.length > 0) {
    fail(
      path,
      `must be empty — session-only font bytes never enter a serialised capture (found: ${keys.join(', ')})`,
    );
  }
  return obj as Record<string, never>;
}

/**
 * Parse and validate an unknown value as a v1 `Capture`.
 *
 * Deliberately returns a discriminated result rather than throwing: callers
 * — starting with M1-4's message-boundary deserialisation — receive
 * untrusted extension-storage/`postMessage` payloads on a hot path where a
 * thrown exception would need to be wrapped in try/catch at every call site
 * anyway. A result type makes the failure part of the return type instead,
 * so a caller can't forget to handle it (or accidentally let an exception
 * cross an extension message boundary, where the causing error tends to get
 * lost).
 */
export function parseCapture(input: unknown): CaptureParseResult {
  try {
    const root = requireObject(input, 'capture');

    const version = field(root, 'version');
    if (version !== 1) {
      fail(
        'capture.version',
        `unsupported capture version ${JSON.stringify(version)} — only version 1 is supported`,
      );
    }

    const sourceObj = requireObject(field(root, 'source'), 'capture.source');
    const source = {
      origin: requireNonBlankString(field(sourceObj, 'origin'), 'capture.source.origin'),
      title: requireNonBlankString(field(sourceObj, 'title'), 'capture.source.title'),
      capturedAt: requireFiniteNumber(field(sourceObj, 'capturedAt'), 'capture.source.capturedAt'),
    };

    const tokensObj = requireObject(field(root, 'tokens'), 'capture.tokens');
    const typographyArr = requireArray(field(tokensObj, 'typography'), 'capture.tokens.typography');
    const typography = typographyArr.map((entry, index) =>
      parseTypeToken(entry, `capture.tokens.typography[${index}]`),
    );

    const tokens: Capture['tokens'] = { typography };
    if ('color' in tokensObj && field(tokensObj, 'color') !== undefined) {
      tokens.color = requireArray(field(tokensObj, 'color'), 'capture.tokens.color');
    }
    if ('spacing' in tokensObj && field(tokensObj, 'spacing') !== undefined) {
      tokens.spacing = requireArray(field(tokensObj, 'spacing'), 'capture.tokens.spacing');
    }

    const fontsArr = requireArray(field(root, 'fonts'), 'capture.fonts');
    const fonts = fontsArr.map((entry, index) =>
      parseFontDescriptor(entry, `capture.fonts[${index}]`),
    );

    const scaleArr = requireArray(field(root, 'scale'), 'capture.scale');
    const scale = scaleArr.map((entry, index) => parseScaleStep(entry, `capture.scale[${index}]`));

    const assets = parseAssets(field(root, 'assets'), 'capture.assets');

    const value: Capture = { version: 1, source, tokens, fonts, scale, assets };
    return { ok: true, value };
  } catch (err) {
    if (err instanceof FieldError) {
      return { ok: false, error: { path: err.path, message: err.message } };
    }
    // Defensive: a hand-written validator should never throw anything else,
    // but a caller must still get a typed result, not an exception, if it
    // somehow does.
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { path: 'capture', message } };
  }
}

// ---------------------------------------------------------------------------
// Design note: why the M1-1 CSP-blocked outcome is NOT on Capture
// ---------------------------------------------------------------------------
//
// design doc §5's `TransferOutcome` lives on `FontDescriptor`, which is part
// of the persisted `Capture`. It would be tempting to add a fifth variant to
// that same union for the M1-1 finding ("target's font-src CSP blocked the
// data: font") and call it done. This file deliberately does NOT do that.
//
// A `Capture` is captured once from a source page and reused across many
// target pages over its lifetime (design doc §6: "Capture is
// self-contained" — Apply never needs to touch the source again). Whether a
// given font's bytes survive a *particular* target's CSP is a fact about
// that (capture, target-origin) pair, discovered only by attempting the
// injection on that tab (see `FontApplyOutcome`'s doc comment above for the
// full mechanism, straight from docs/spikes/2026-09-font-src-csp.md). If
// that fact were written into `FontDescriptor.transfer` and persisted, the
// very first blocked target would permanently poison the stored capture:
// every *other* target — including ones with a permissive CSP — would then
// incorrectly read as blocked too, even though nothing about the source
// changed.
//
// So this file keeps two separate types:
//   - `TransferOutcome` (on `FontDescriptor`, persisted): what happened
//     resolving this font's bytes at capture time — a fact about the
//     SOURCE, stable for the life of the capture.
//   - `FontApplyOutcome` (NOT on `FontDescriptor`/`Capture`, never
//     persisted): what happened trying to render those bytes on ONE target
//     origin — a fact discovered fresh at apply time, per M4's future
//     apply flow, and reasonable to cache per-origin for the session (per
//     the spike's own recommendation) but not baked into the capture
//     itself.
//
// Recommendation for design doc §5: this finding should be folded back into
// the design doc as an amendment — see the M1-3 report for the concrete
// proposed wording — rather than left as a divergence only visible here.
