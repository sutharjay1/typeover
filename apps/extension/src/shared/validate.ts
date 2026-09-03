// SPDX-License-Identifier: GPL-3.0-or-later
// Small, dependency-free validation primitives shared by this app's own
// runtime boundaries (`messaging/guards.ts`, `storage/session.ts`,
// `storage/library.ts`) — every one of them reads back a value this process
// did not just produce (a `chrome.runtime` message, or a `chrome.storage`
// read) and must not assume it still matches its TypeScript type.
//
// Deliberately mirrors `@typeover/core`'s `types/capture.ts` validator
// style (a `FieldError`-throwing set of `requireX` helpers, caught at one
// boundary function) rather than depending on it — `packages/core` and this
// app are separate packages, and duplicating ~40 lines of primitives here
// is simpler than introducing a shared package for it at this stage.
export class FieldError extends Error {
  readonly path: string;

  constructor(path: string, message: string) {
    super(message);
    this.path = path;
  }
}

export function fail(path: string, message: string): never {
  throw new FieldError(path, message);
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) fail(path, 'must be an object');
  return value;
}

/**
 * Read a property off an object typed with an index signature.
 * `noPropertyAccessFromIndexSignature` (tsconfig) requires bracket notation
 * for this; funnelling every such read through one helper (rather than a
 * bracket access at every call site) keeps that satisfied without scattering
 * lint-ignore comments — see capture.ts's identical helper for the fuller
 * rationale.
 */
export function field(obj: Record<string, unknown>, key: string): unknown {
  return obj[key];
}

export function requireNonBlankString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(path, 'must be a non-empty string');
  }
  return value;
}

export function requireFiniteNumber(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    fail(path, 'must be a finite number');
  }
  return value;
}

export function requireBoolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, 'must be a boolean');
  return value;
}

export function requireEnum<T extends string>(
  value: unknown,
  allowed: ReadonlySet<T>,
  path: string,
): T {
  if (typeof value !== 'string' || !allowed.has(value as T)) {
    fail(path, `must be one of ${[...allowed].join(', ')}`);
  }
  return value as T;
}
