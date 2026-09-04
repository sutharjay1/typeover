// SPDX-License-Identifier: GPL-3.0-or-later
// Capture *metadata* in `chrome.storage.local`, capped at 20 entries with
// least-recently-used eviction — the other half of the P0-5 storage split
// (see `storage/session.ts` for the font-bytes half).
//
// This module stores whole `Capture` values, not a separately-invented
// "metadata" shape, and that is deliberately what keeps "never bytes" true
// by construction rather than by discipline: `Capture.assets` (see
// `@typeover/core`'s `types/capture.ts`) is typed `Record<string, never>`,
// so a value with actual font-byte content can never satisfy the `Capture`
// type in the first place. Font bytes live only in `storage/session.ts`,
// addressed by `FontDescriptor.id`.
//
// Every read from `chrome.storage.local` re-validates through
// `@typeover/core`'s `parseCapture` before trusting the result — per the
// M1-3 report's guidance, storage is a place a stale-schema or corrupted
// value can surface even though this process wrote it. A corrupt entry is
// dropped rather than failing the whole library open.
import { type Capture, parseCapture } from '@typeover/core';
import {
  FieldError,
  fail,
  field,
  requireFiniteNumber,
  requireNonBlankString,
  requireObject,
} from '../shared/validate.js';

/** The library never holds more than this many captures; the oldest-unused one is evicted. */
export const MAX_LIBRARY_ENTRIES = 20;

const LIBRARY_KEY = 'typeover.library';

export type LibraryEntry = {
  id: string;
  capture: Capture;
  savedAt: number;
  lastAccessedAt: number;
};

/** A capture summarised for a library listing UI — no font data, just what a picker needs. */
export type LibrarySummary = {
  id: string;
  origin: string;
  title: string;
  capturedAt: number;
  savedAt: number;
  lastAccessedAt: number;
};

type LibraryState = {
  /** Ids, most-recently-used first. Always kept in sync with `entries` and capped at `MAX_LIBRARY_ENTRIES`. */
  order: string[];
  entries: Record<string, LibraryEntry>;
};

function emptyState(): LibraryState {
  return { order: [], entries: {} };
}

function parseLibraryEntry(value: unknown, path: string): LibraryEntry {
  const obj = requireObject(value, path);
  const id = requireNonBlankString(field(obj, 'id'), `${path}.id`);
  const result = parseCapture(field(obj, 'capture'));
  if (!result.ok) {
    // `result.error.path` already starts with `capture` (parseCapture's own
    // root), so this is `${path}.capture...`, not `${path}.capture.capture...`.
    fail(`${path}.${result.error.path}`, result.error.message);
  }
  const savedAt = requireFiniteNumber(field(obj, 'savedAt'), `${path}.savedAt`);
  const lastAccessedAt = requireFiniteNumber(
    field(obj, 'lastAccessedAt'),
    `${path}.lastAccessedAt`,
  );
  return { id, capture: result.value, savedAt, lastAccessedAt };
}

function parseLibraryState(value: unknown): LibraryState {
  let root: Record<string, unknown>;
  try {
    root = requireObject(value, 'library');
  } catch {
    return emptyState();
  }
  const orderRaw = field(root, 'order');
  if (!Array.isArray(orderRaw)) return emptyState();
  let entriesRoot: Record<string, unknown>;
  try {
    entriesRoot = requireObject(field(root, 'entries'), 'library.entries');
  } catch {
    return emptyState();
  }

  const order: string[] = [];
  const entries: Record<string, LibraryEntry> = {};
  for (const idRaw of orderRaw) {
    if (typeof idRaw !== 'string') continue;
    try {
      entries[idRaw] = parseLibraryEntry(field(entriesRoot, idRaw), `library.entries[${idRaw}]`);
      order.push(idRaw);
    } catch (err) {
      if (!(err instanceof FieldError)) throw err;
      // Corrupt or stale-schema entry — drop it rather than failing the
      // whole library open (self-healing; see file header).
    }
  }
  return { order, entries };
}

async function readState(): Promise<LibraryState> {
  const result = await chrome.storage.local.get(LIBRARY_KEY);
  const raw = result[LIBRARY_KEY];
  if (raw === undefined) return emptyState();
  return parseLibraryState(raw);
}

async function writeState(state: LibraryState): Promise<void> {
  await chrome.storage.local.set({ [LIBRARY_KEY]: state });
}

function generateId(): string {
  return crypto.randomUUID();
}

/**
 * Save `capture` as a new library entry, evicting the least-recently-used
 * entry first if the library is already at `MAX_LIBRARY_ENTRIES`. Returns
 * the new entry's id.
 */
export async function saveCapture(capture: Capture): Promise<string> {
  const state = await readState();
  const id = generateId();
  const now = Date.now();
  state.entries[id] = { id, capture, savedAt: now, lastAccessedAt: now };
  state.order.unshift(id);
  while (state.order.length > MAX_LIBRARY_ENTRIES) {
    const evictedId = state.order.pop();
    if (evictedId !== undefined) {
      // TODO(M4): must call removeFontAsset (storage/session.ts) for each of
      // this evicted entry's fonts[].id before dropping it here. Right now
      // eviction only touches chrome.storage.local (this entry's metadata) —
      // the corresponding FontAsset rows this entry referenced are orphaned
      // in chrome.storage.session and never cleaned up. Not a privacy leak
      // (bytes never reach disk — session storage is memory-backed and
      // cleared on browser restart), but it leaks against the 10MB session
      // quota until then. Deliberately not fixed here: library.ts and
      // session.ts are independent by design (M1-5), and this task's guard
      // enforces that library.ts must not import from session.ts at all —
      // wiring the two together is M2/M4's job, once capture+assets are
      // actually connected. See the M1-4/M1-5 report's "Concerns for M2" #2.
      //
      // M3-4 update, corrected after review. The call M4 needs now exists —
      // `releaseFontAssets` in `storage/broker.ts`. An earlier version of this
      // comment said the guard already stopped this file from making that call
      // "because the broker re-exports those primitives". BOTH HALVES WERE
      // FALSE: the broker re-exports nothing, and the guard's rule 2 was a
      // single-file text check that named `session.ts` alone, so a plain
      // relative import of `releaseFontAssets` from the broker beside this
      // file passed with `pnpm guard:storage` exiting 0 — while it also
      // exports
      // `readFontAsset`, which returns a `FontAsset` whose `base64` field IS
      // the font bytes. That comment disarmed the only control that was
      // actually watching, which is human review.
      //
      // Rule 2 has since been widened to deny this file EVERY import from
      // `apps/extension/src/storage/`, so the hole is closed mechanically as
      // well as described honestly. The call therefore still cannot be made
      // from here, and belongs in the background worker, which owns both
      // modules. What remains uncovered is a bridge module placed OUTSIDE that
      // directory — see the guard's residual limit L1.
      //
      // Until M4 wires it, the orphaning is unchanged but its cost is bounded
      // rather than permanent: the broker reconciles assets no ledger row
      // claims on every capture, and evicts by role under quota pressure, so
      // orphans no longer hold the session quota until the browser closes.
      delete state.entries[evictedId];
    }
  }
  await writeState(state);
  return id;
}

/**
 * Read a capture back out by id, marking it as most-recently-used so it
 * survives future evictions longer than untouched entries. Returns `null`
 * (never throws) if the id is unknown or its stored entry no longer
 * validates as a `Capture`.
 */
export async function getCapture(id: string): Promise<Capture | null> {
  const state = await readState();
  const entry = state.entries[id];
  if (entry === undefined) return null;

  entry.lastAccessedAt = Date.now();
  state.order = [id, ...state.order.filter((existing) => existing !== id)];
  await writeState(state);
  return entry.capture;
}

export async function removeCapture(id: string): Promise<void> {
  const state = await readState();
  if (state.entries[id] === undefined) return;
  delete state.entries[id];
  state.order = state.order.filter((existing) => existing !== id);
  await writeState(state);
}

/** List the library, most-recently-used first, without touching recency. */
export async function listLibrary(): Promise<LibrarySummary[]> {
  const state = await readState();
  const summaries: LibrarySummary[] = [];
  for (const id of state.order) {
    const entry = state.entries[id];
    if (entry === undefined) continue;
    summaries.push({
      id: entry.id,
      origin: entry.capture.source.origin,
      title: entry.capture.source.title,
      capturedAt: entry.capture.source.capturedAt,
      savedAt: entry.savedAt,
      lastAccessedAt: entry.lastAccessedAt,
    });
  }
  return summaries;
}
