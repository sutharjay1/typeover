// SPDX-License-Identifier: GPL-3.0-or-later
// Font bytes and applied-CSS handles — the two things design doc §7.2/§7.4
// require to live in the session storage area, never the local one (see
// `storage/library.ts` for what belongs there instead):
//
//   - font bytes (P0-5 / design doc §7.2): "Leave `storage.session` at its
//     default `TRUSTED_CONTEXTS` access level so content scripts cannot read
//     the bytes back out; this is the default and the design depends on it
//     not being changed."
//   - the applied-CSS handle (design doc §7.4): MV3 service workers are
//     evicted after ~30s idle, so the exact CSS string `insertCSS` used
//     (required byte-for-byte by `removeCSS` to revert) is persisted here,
//     keyed by tab id, rather than held only in worker memory.
//
// THIS MODULE MUST NEVER CALL `chrome.storage.session.setAccessLevel`. Doing
// so would move session storage's access level away from its default
// `TRUSTED_CONTEXTS`, which is the entire mechanism behind "content scripts
// cannot read font bytes back out" (design doc §8's threat table). There is
// no legitimate reason for this module — or any other — to call it.
// Mechanically enforced by `pnpm guard:storage` (scripts/guard-storage.mjs),
// not just by this comment; see that script's own header for what it scans.
import { type FontFormat, TYPE_ROLES, type TypeRole } from '@typeover/core';
import {
  FieldError,
  fail,
  field,
  requireEnum,
  requireFiniteNumber,
  requireNonBlankString,
  requireObject,
} from '../shared/validate.js';

const FONT_ASSET_KEY_PREFIX = 'typeover.session.font.';
const APPLIED_CSS_KEY_PREFIX = 'typeover.session.appliedCss.';
const PREVIEW_KEY_PREFIX = 'typeover.session.preview.';

const FONT_FORMATS: ReadonlySet<FontFormat> = new Set(['woff2', 'woff', 'ttf', 'otf']);

/**
 * A capture's font bytes, base64-encoded (design doc §6: transferred to a
 * target page as a `data:` URI). `fontId` matches a `FontDescriptor.id` from
 * the `Capture` this asset belongs to — `storage/library.ts` holds that
 * `Capture`, in the local storage area, and never the bytes themselves.
 */
export type FontAsset = {
  fontId: string;
  format: FontFormat;
  base64: string;
};

/** The exact CSS string a prior apply injected into `tabId`, for exact revert (design doc §7.4). */
export type AppliedCssHandle = {
  tabId: number;
  css: string;
  appliedAt: number;
};

function fontAssetKey(fontId: string): string {
  return `${FONT_ASSET_KEY_PREFIX}${fontId}`;
}

function appliedCssKey(tabId: number): string {
  return `${APPLIED_CSS_KEY_PREFIX}${tabId}`;
}

function parseFontAsset(value: unknown, path: string): FontAsset {
  const obj = requireObject(value, path);
  return {
    fontId: requireNonBlankString(field(obj, 'fontId'), `${path}.fontId`),
    format: requireEnum(field(obj, 'format'), FONT_FORMATS, `${path}.format`),
    base64: requireNonBlankString(field(obj, 'base64'), `${path}.base64`),
  };
}

function parseAppliedCssHandle(value: unknown, path: string): AppliedCssHandle {
  const obj = requireObject(value, path);
  return {
    tabId: requireFiniteNumber(field(obj, 'tabId'), `${path}.tabId`),
    css: requireNonBlankString(field(obj, 'css'), `${path}.css`),
    appliedAt: requireFiniteNumber(field(obj, 'appliedAt'), `${path}.appliedAt`),
  };
}

/** Store `asset`'s bytes. Only ever writes to `chrome.storage.session`. */
export async function putFontAsset(asset: FontAsset): Promise<void> {
  await chrome.storage.session.set({ [fontAssetKey(asset.fontId)]: asset });
}

/**
 * Read a font asset back out, re-validating its shape — this process wrote
 * it, but a stale schema from a prior build is still possible. Returns
 * `null` (never throws) for anything missing or malformed.
 */
export async function getFontAsset(fontId: string): Promise<FontAsset | null> {
  const key = fontAssetKey(fontId);
  const result = await chrome.storage.session.get(key);
  const raw = result[key];
  if (raw === undefined) return null;
  try {
    return parseFontAsset(raw, `session.font[${fontId}]`);
  } catch {
    return null;
  }
}

export async function removeFontAsset(fontId: string): Promise<void> {
  await chrome.storage.session.remove(fontAssetKey(fontId));
}

/** Store the exact CSS string applied to `handle.tabId`. */
export async function putAppliedCss(handle: AppliedCssHandle): Promise<void> {
  await chrome.storage.session.set({ [appliedCssKey(handle.tabId)]: handle });
}

/**
 * The three genuinely different answers to "what has been applied to this tab?".
 *
 * A TRI-STATE, and not the `AppliedCssHandle | null` this used to be. That
 * signature collapsed "nothing has been applied here" and "something was applied
 * here and I cannot read the record of it" into the same `null`, and M4-4's
 * apply executor — the only caller — could not tell them apart. Review proved
 * what that cost: a corrupted handle made apply skip its removal step and inject
 * a SECOND sheet on top of one whose string it no longer had. The page then
 * needed two removals and only one string was persisted, so revert (P0-3) could
 * not restore it, and the response reported `replacedPriorApply: false` while a
 * prior apply plainly existed.
 *
 * `unreadable` is not a hypothetical. It is what EVERY live handle becomes the
 * moment {@link AppliedCssHandle}'s shape changes, all at once, in a session
 * that is mid-flight across the update.
 */
export type AppliedCssRead =
  | { state: 'none' }
  | { state: 'present'; handle: AppliedCssHandle }
  | { state: 'unreadable'; reason: string };

/**
 * Read the handle for `tabId`, distinguishing absence from corruption.
 *
 * Never throws — the parse failure becomes a `state`, matching how every other
 * read in this file turns a fault into a value. What the CALLER does with
 * `unreadable` is its decision, and the apply executor's is to refuse: see
 * `apply/execute.ts`.
 */
export async function readAppliedCss(tabId: number): Promise<AppliedCssRead> {
  return readAppliedCssAtKey(appliedCssKey(tabId), `session.appliedCss[${tabId}]`);
}

async function readAppliedCssAtKey(key: string, path: string): Promise<AppliedCssRead> {
  const result = await chrome.storage.session.get(key);
  const raw = result[key];
  if (raw === undefined) return { state: 'none' };
  try {
    return { state: 'present', handle: parseAppliedCssHandle(raw, path) };
  } catch (error) {
    // THE PATH IS PREPENDED, not assumed to be in the message. `FieldError`
    // carries `path` as a separate property and its `message` is only the
    // predicate ("must be a finite number"), so an earlier version of this
    // reported a reason that named no field at all — losing exactly the signal
    // this branch exists to carry, which is WHICH field of a changed schema
    // stopped parsing. Caught by `storage/session.test.ts`; the executor's own
    // unit test did not catch it, because its harness fabricates the reason
    // string rather than producing one.
    if (error instanceof FieldError) {
      return { state: 'unreadable', reason: `${error.path} ${error.message}` };
    }
    return {
      state: 'unreadable',
      reason: error instanceof Error ? error.message : 'the stored handle did not parse',
    };
  }
}

export async function removeAppliedCss(tabId: number): Promise<void> {
  await chrome.storage.session.remove(appliedCssKey(tabId));
}

/**
 * Delete the record for `tabId` ONLY IF it is still the one the caller read.
 * Returns whether it was deleted.
 *
 * WHY THIS IS NOT MERELY {@link removeAppliedCss}. Every writer of this record
 * is a read-then-write with an await in between, and this area has no
 * compare-and-swap. Review found two live instances of the resulting TOCTOU
 * (`apply/tab-lock.ts` has the reproduction): a revert whose `removeCSS` is out
 * at the renderer, and a cleanup whose `executeScript` is — measured at up to
 * 3000ms against a busy one — can each come back and delete a record that a
 * NEWER apply wrote in the meantime, stranding that apply's live sheet with no
 * string that can remove it.
 *
 * BE HONEST ABOUT WHAT THIS IS: it is not atomic. It is a read and a delete,
 * with the same gap in miniature. What makes it correct is `withTabLock`, which
 * serialises the three writers so nothing can change the record between this
 * function's read and its delete. This check is the invariant that lock
 * establishes, written down as code rather than as a comment — it FAILS CLOSED
 * (a mismatch keeps the record, which is always the recoverable direction), it
 * costs one keyed read, and it still holds if a future caller forgets the lock
 * or if an extension page writes this area directly, which this repo's own e2e
 * tests do.
 *
 * IDENTITY IS `css` AND `appliedAt` TOGETHER. `css` alone is not enough —
 * re-applying the same capture produces a byte-identical string, which is the
 * whole point of M4-4's idempotency — and `appliedAt` alone can collide inside
 * one millisecond.
 */
export async function removeAppliedCssIfUnchanged(
  tabId: number,
  expected: AppliedCssHandle,
): Promise<boolean> {
  return removeAppliedCssAtKeyIfUnchanged(
    appliedCssKey(tabId),
    `session.appliedCss[${tabId}]`,
    expected,
  );
}

async function removeAppliedCssAtKeyIfUnchanged(
  key: string,
  path: string,
  expected: AppliedCssHandle,
): Promise<boolean> {
  const current = await readAppliedCssAtKey(key, path);
  if (current.state !== 'present') return false;
  if (current.handle.css !== expected.css || current.handle.appliedAt !== expected.appliedAt) {
    return false;
  }
  await chrome.storage.session.remove(key);
  return true;
}

/** A cached document keeps its own exact stylesheet, even while another page is active. */
export function documentPreviewStorage(tabId: number, documentId: string) {
  const key = `${PREVIEW_KEY_PREFIX}${tabId}.${documentId}`;
  const path = `session.preview[${tabId}][${documentId}]`;
  const noticeKey = `${key}.notice`;
  return {
    get: () => readAppliedCssAtKey(key, path),
    put: (handle: AppliedCssHandle) => chrome.storage.session.set({ [key]: handle }),
    remove: () => chrome.storage.session.remove(key),
    removeIfUnchanged: (_tabId: number, handle: AppliedCssHandle) =>
      removeAppliedCssAtKeyIfUnchanged(key, path, handle),
    readNotice: async () => (await chrome.storage.session.get(noticeKey))[noticeKey] as unknown,
    writeNotice: (appliedAt: number, message: string) =>
      chrome.storage.session.set({ [noticeKey]: { appliedAt, message } }),
    removeNotice: () => chrome.storage.session.remove(noticeKey),
  };
}

export async function removeTabDocumentPreviews(tabId: number): Promise<void> {
  const prefix = `${PREVIEW_KEY_PREFIX}${tabId}.`;
  const keys = (await readSessionKeys()).filter((key) => key.startsWith(prefix));
  if (keys.length > 0) await chrome.storage.session.remove(keys);
}

// ---------------------------------------------------------------------------
// Quota accounting (M3-4)
// ---------------------------------------------------------------------------

/**
 * The session area's documented quota: 10 MB, binary (10 * 1024 * 1024).
 *
 * Exported because it is an input to a decision the broker makes
 * (`storage/broker.ts`), not a fact only this file needs, and because a
 * number this load-bearing should be named once. It is Chrome's published
 * figure and is NOT read back from the browser: `QUOTA_BYTES` is not exposed
 * on this area, so there is nothing to read.
 */
export const SESSION_QUOTA_BYTES = 10 * 1024 * 1024;

/**
 * What one stored entry costs against the quota: the key's length plus the
 * length of its value's JSON serialisation. That is Chrome's documented
 * accounting, and it is why bytes are held base64-encoded rather than as a
 * `Uint8Array` — this API serialises through JSON, a typed array does not
 * round-trip through it at all, and a number array costs several times what
 * base64 does.
 *
 * `String.length` counts UTF-16 code units rather than UTF-8 bytes. Keys and
 * base64 are ASCII, where the two agree exactly; the only non-ASCII text that
 * can reach this function is an applied-CSS string, and there it
 * under-counts. `SESSION_QUOTA_RESERVE_BYTES` (broker.ts) is what covers that
 * gap, and the broker never treats this figure as the last word — it re-reads
 * the browser's own `getBytesInUse` between captures.
 *
 * Returns `Number.POSITIVE_INFINITY` for a value that cannot be serialised at
 * all, which is a cost no budget can accommodate — the fail-closed answer.
 */
export function sessionEntryCostBytes(key: string, value: unknown): number {
  let serialised: string | undefined;
  try {
    serialised = JSON.stringify(value);
  } catch {
    return Number.POSITIVE_INFINITY;
  }
  if (serialised === undefined) return Number.POSITIVE_INFINITY;
  return key.length + serialised.length;
}

/** What storing `asset` costs against the quota, key included. */
export function fontAssetCostBytes(asset: FontAsset): number {
  return sessionEntryCostBytes(fontAssetKey(asset.fontId), asset);
}

/**
 * The browser's own figure for how much of the session area is in use, or
 * `null` when it cannot be obtained.
 *
 * `getBytesInUse` is NOT guaranteed to exist on this area — it landed on the
 * session area later than the area itself, and this extension supports the
 * browsers it supports rather than the ones its type definitions describe. So
 * the method is feature-detected rather than called, and a throw or a
 * nonsense return (negative, fractional, NaN, a non-number from a shimmed
 * environment) is reported as `null` — "unknown" — rather than as a number
 * the caller would do arithmetic with. A quota reading that silently became
 * `undefined` and then `NaN` is exactly how an unbounded budget is minted;
 * see `broker.ts` for the fallback that takes over when this returns `null`.
 */
export async function readSessionBytesInUse(): Promise<number | null> {
  const area = chrome.storage.session as unknown as {
    getBytesInUse?: (keys?: string | string[] | null) => Promise<number>;
  };
  if (typeof area.getBytesInUse !== 'function') return null;
  try {
    const bytes = await area.getBytesInUse(null);
    if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null;
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Every `fontId` this area currently holds an asset for, read by key prefix.
 *
 * The prefix is private to this module, so enumeration has to live here too.
 * `broker.ts` uses this to find assets its ledger has no row for — an asset
 * nothing knows about still costs quota, and there is no other way to notice
 * one.
 */
export async function listFontAssetIds(): Promise<string[]> {
  return idsFromKeys(await readSessionKeys());
}

function idsFromKeys(keys: string[]): string[] {
  const ids: string[] = [];
  for (const key of keys) {
    if (key.startsWith(FONT_ASSET_KEY_PREFIX)) ids.push(key.slice(FONT_ASSET_KEY_PREFIX.length));
  }
  return ids;
}

/**
 * The area's key names.
 *
 * `getKeys()` where it exists, feature-detected exactly as
 * {@link readSessionBytesInUse} detects `getBytesInUse` and for the same
 * reason. This is not a micro-optimisation: the fallback, `get(null)`,
 * materialises every value in the area — up to about 7 MiB of base64 font
 * payloads — in the worker's memory purely to read the key names off the
 * result, and it runs on EVERY capture, in a service worker whose eviction
 * pressure this project already designs around. Where `getKeys` is
 * available nothing but the names is transferred.
 */
async function readSessionKeys(): Promise<string[]> {
  const area = chrome.storage.session as unknown as { getKeys?: () => Promise<string[]> };
  if (typeof area.getKeys === 'function') {
    try {
      const keys = await area.getKeys();
      if (Array.isArray(keys)) return keys.filter((key) => typeof key === 'string');
    } catch {
      // Fall through to the portable form below.
    }
  }
  return Object.keys(await chrome.storage.session.get(null));
}

// ---------------------------------------------------------------------------
// The broker's ledger (M3-4)
// ---------------------------------------------------------------------------

const FONT_LEDGER_KEY = 'typeover.session.fontLedger';

/**
 * What the broker knows about one stored face beyond its bytes.
 *
 * This exists because `FontAsset` deliberately does not carry it. The bytes
 * are addressed by `FontDescriptor.id` and nothing else, and the three things
 * eviction needs — which typographic role a face serves, when it was last
 * used, and which tabs still reference it — are policy, not payload. Keeping
 * them in a separate row also means a ledger that is lost or corrupted
 * degrades into "evict nothing intelligently" rather than into "cannot read
 * the bytes".
 */
export type FontAssetLedgerEntry = {
  fontId: string;
  /** The role this face serves. Drives eviction order — see `broker.ts`. */
  role: TypeRole;
  /** Quota cost of the asset row this describes, from {@link fontAssetCostBytes}. */
  encodedBytes: number;
  storedAt: number;
  lastUsedAt: number;
  /**
   * Tabs holding a reference. An entry stored with at least one reference is
   * released when its last one goes away (`tabs.onRemoved`); an entry stored
   * with none is held for the session and released only by quota pressure or
   * by the browser closing.
   */
  tabIds: number[];
};

/** Every face the broker believes it is holding, in no particular order. */
export type FontAssetLedger = {
  entries: FontAssetLedgerEntry[];
};

export function emptyFontLedger(): FontAssetLedger {
  return { entries: [] };
}

function parseLedgerEntry(value: unknown, path: string): FontAssetLedgerEntry {
  const obj = requireObject(value, path);
  const tabIdsRaw = field(obj, 'tabIds');
  if (!Array.isArray(tabIdsRaw)) fail(`${path}.tabIds`, 'must be an array');
  const tabIds: number[] = [];
  for (const [index, tabId] of tabIdsRaw.entries()) {
    tabIds.push(requireFiniteNumber(tabId, `${path}.tabIds[${index}]`));
  }
  return {
    fontId: requireNonBlankString(field(obj, 'fontId'), `${path}.fontId`),
    role: requireEnum(field(obj, 'role'), TYPE_ROLES, `${path}.role`),
    encodedBytes: requireFiniteNumber(field(obj, 'encodedBytes'), `${path}.encodedBytes`),
    storedAt: requireFiniteNumber(field(obj, 'storedAt'), `${path}.storedAt`),
    lastUsedAt: requireFiniteNumber(field(obj, 'lastUsedAt'), `${path}.lastUsedAt`),
    tabIds,
  };
}

/**
 * Read the ledger, re-validating every row and DROPPING the ones that no
 * longer parse rather than failing the whole thing open — the same
 * self-healing choice `storage/library.ts` makes, for the same reason: a
 * stale schema from a previous build must not make the broker unusable. A
 * dropped row leaves its asset orphaned, which the broker's own
 * reconciliation then collects.
 */
export async function readFontLedger(): Promise<FontAssetLedger> {
  const result = await chrome.storage.session.get(FONT_LEDGER_KEY);
  const raw = result[FONT_LEDGER_KEY];
  if (raw === undefined) return emptyFontLedger();

  let root: Record<string, unknown>;
  try {
    root = requireObject(raw, 'session.fontLedger');
  } catch {
    return emptyFontLedger();
  }
  const entriesRaw = field(root, 'entries');
  if (!Array.isArray(entriesRaw)) return emptyFontLedger();

  const entries: FontAssetLedgerEntry[] = [];
  for (const [index, entryRaw] of entriesRaw.entries()) {
    try {
      entries.push(parseLedgerEntry(entryRaw, `session.fontLedger.entries[${index}]`));
    } catch {
      // Corrupt or stale row — drop it. See this function's doc comment.
    }
  }
  return { entries };
}

export async function writeFontLedger(ledger: FontAssetLedger): Promise<void> {
  await chrome.storage.session.set({ [FONT_LEDGER_KEY]: ledger });
}

/** What the ledger itself costs against the quota. It is stored in the same area it accounts for. */
export function fontLedgerCostBytes(ledger: FontAssetLedger): number {
  return sessionEntryCostBytes(FONT_LEDGER_KEY, ledger);
}
