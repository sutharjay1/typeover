// SPDX-License-Identifier: GPL-3.0-or-later
import type { Capture } from '@typeover/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { installFakeChrome } from '../test/chrome-mock.js';
import {
  getCapture,
  listLibrary,
  MAX_LIBRARY_ENTRIES,
  removeCapture,
  saveCapture,
} from './library.js';

function makeCapture(origin: string): Capture {
  return {
    version: 1,
    source: { origin, title: origin, capturedAt: Date.now() },
    tokens: {
      typography: [
        {
          role: 'body',
          family: 'Inter',
          stack: ['Inter', 'sans-serif'],
          weight: 400,
          size: 16,
          lineHeight: 1.5,
          letterSpacing: 0,
          sampleSelector: 'p',
        },
      ],
    },
    fonts: [],
    scale: [{ size: 16, lineHeight: 1.5, letterSpacing: 0 }],
    assets: {},
  };
}

describe('storage/library — capture metadata, capped at 20 with LRU eviction', () => {
  let handles: ReturnType<typeof installFakeChrome>;

  beforeEach(() => {
    handles = installFakeChrome();
  });

  it('writes only to chrome.storage.local, never chrome.storage.session', async () => {
    await saveCapture(makeCapture('https://a.example'));
    expect(handles.session.snapshot()).toEqual({});
    expect(Object.keys(handles.local.snapshot())).toHaveLength(1);
  });

  it('round-trips a saved capture by id', async () => {
    const capture = makeCapture('https://roundtrip.example');
    const id = await saveCapture(capture);
    await expect(getCapture(id)).resolves.toEqual(capture);
  });

  it('returns null for an unknown id', async () => {
    await expect(getCapture('does-not-exist')).resolves.toBeNull();
  });

  it('lists entries most-recently-saved first', async () => {
    const first = await saveCapture(makeCapture('https://first.example'));
    const second = await saveCapture(makeCapture('https://second.example'));

    const summaries = await listLibrary();
    expect(summaries.map((entry) => entry.id)).toEqual([second, first]);
  });

  it('caps the library at MAX_LIBRARY_ENTRIES, evicting the least-recently-used entry', async () => {
    expect(MAX_LIBRARY_ENTRIES).toBe(20);

    const ids: string[] = [];
    for (let i = 0; i < MAX_LIBRARY_ENTRIES; i++) {
      ids.push(await saveCapture(makeCapture(`https://site-${i}.example`)));
    }
    expect(await listLibrary()).toHaveLength(MAX_LIBRARY_ENTRIES);

    // One more save pushes the library over the cap.
    const overflowId = await saveCapture(makeCapture('https://overflow.example'));

    const summaries = await listLibrary();
    expect(summaries).toHaveLength(MAX_LIBRARY_ENTRIES);
    // The very first entry saved (never touched again) is the least
    // recently used, and is the one evicted.
    const firstId = ids[0];
    expect(firstId).toBeDefined();
    if (firstId !== undefined) {
      await expect(getCapture(firstId)).resolves.toBeNull();
    }
    expect(summaries.some((entry) => entry.id === overflowId)).toBe(true);
    // Every other original entry (all but the evicted first one) survives.
    for (const id of ids.slice(1)) {
      expect(summaries.some((entry) => entry.id === id)).toBe(true);
    }
  });

  it('getCapture marks an entry as recently used, protecting it from eviction', async () => {
    const ids: string[] = [];
    for (let i = 0; i < MAX_LIBRARY_ENTRIES; i++) {
      ids.push(await saveCapture(makeCapture(`https://site-${i}.example`)));
    }

    // Touch the very first (otherwise-oldest) entry so it becomes the most
    // recently used instead of the least.
    const oldestId = ids[0];
    expect(oldestId).toBeDefined();
    if (oldestId !== undefined) {
      await getCapture(oldestId);
    }

    // The next save should now evict the *second* entry instead, since the
    // first was just touched.
    await saveCapture(makeCapture('https://overflow.example'));

    if (oldestId !== undefined) {
      await expect(getCapture(oldestId)).resolves.not.toBeNull();
    }
    const secondId = ids[1];
    expect(secondId).toBeDefined();
    if (secondId !== undefined) {
      await expect(getCapture(secondId)).resolves.toBeNull();
    }
  });

  it('removeCapture deletes an entry outright', async () => {
    const id = await saveCapture(makeCapture('https://removable.example'));
    await removeCapture(id);
    await expect(getCapture(id)).resolves.toBeNull();
    expect(await listLibrary()).toHaveLength(0);
  });

  it('removeCapture on an unknown id is a no-op', async () => {
    await saveCapture(makeCapture('https://kept.example'));
    await removeCapture('does-not-exist');
    expect(await listLibrary()).toHaveLength(1);
  });

  it('re-validates a stored capture through parseCapture on read, dropping a corrupted entry', async () => {
    const id = await saveCapture(makeCapture('https://valid.example'));
    const key = 'typeover.library';
    const raw = handles.local.snapshot()[key] as {
      order: string[];
      entries: Record<
        string,
        { id: string; capture: unknown; savedAt: number; lastAccessedAt: number }
      >;
    };
    // Corrupt the stored capture directly, bypassing this module's own
    // writers — simulating a stale schema from a prior build reaching
    // chrome.storage.local.
    const entry = raw.entries[id];
    expect(entry).toBeDefined();
    if (entry !== undefined) {
      entry.capture = { ...(entry.capture as Capture), version: 2 };
    }
    await handles.local.set({ [key]: raw });

    await expect(getCapture(id)).resolves.toBeNull();
    expect(await listLibrary()).toHaveLength(0);
  });

  it('never stores font bytes — only a validated Capture, whose assets field is structurally empty', async () => {
    const id = await saveCapture(makeCapture('https://no-bytes.example'));
    const stored = await getCapture(id);
    expect(stored?.assets).toEqual({});
  });
});
