// SPDX-License-Identifier: GPL-3.0-or-later
// M3-4. Two kinds of test live here and they are not interchangeable.
//
// Most tests drive the broker through an INJECTED context, because the
// interesting cases — a quota reading that fails, a session already 9 MB
// full, a face evicted to make room — are states a real storage area cannot
// be put into cheaply or deterministically.
//
// Two tests deliberately do NOT inject, and run against the fake `chrome`
// global instead (`installFakeChrome`). Those are the P0-5 tests: an injected
// asset store proves the broker calls the functions it was handed, which is
// exactly what a broker writing to the wrong area would also do. Only the
// real path proves WHICH area the bytes land in — and it asserts both halves
// on the same run, because "nothing persistent was written" passes trivially
// against a broker that stored nothing at all.
import { DEFAULT_MAX_CAPTURE_BYTES, encodeBase64, type TypeRole } from '@typeover/core';
import { beforeEach, describe, expect, it } from 'vitest';
import { installFakeChrome } from '../test/chrome-mock.js';
import {
  type BrokerContext,
  createFontStoreMessageHandler,
  describeStoreResult,
  type FontStoreCandidate,
  rawBytesThatFit,
  readFontAsset,
  registerFontAssetTabCleanup,
  releaseFontAssets,
  releaseTab,
  rolePriority,
  SESSION_QUOTA_RESERVE_BYTES,
  storeCaptureFonts,
  touchFontAssets,
  UNKNOWN_USAGE_RESERVE_BYTES,
} from './broker.js';
import {
  emptyFontLedger,
  type FontAsset,
  type FontAssetLedger,
  fontAssetCostBytes,
  fontLedgerCostBytes,
  SESSION_QUOTA_BYTES,
} from './session.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const WOFF2_SIGNATURE = [0x77, 0x4f, 0x46, 0x32];
const TTC_SIGNATURE = [0x74, 0x74, 0x63, 0x66];

/** `byteLength` bytes that sniff as a real woff2. */
function woff2(byteLength: number): Uint8Array {
  const bytes = new Uint8Array(byteLength);
  bytes.set(WOFF2_SIGNATURE, 0);
  // Non-zero filler so an encoding bug that drops the tail is visible.
  for (let i = WOFF2_SIGNATURE.length; i < byteLength; i++) bytes[i] = (i * 7) % 251;
  return bytes;
}

function face(fontId: string, role: TypeRole, byteLength: number): FontStoreCandidate {
  return { fontId, role, bytes: woff2(byteLength) };
}

type Harness = {
  context: BrokerContext;
  assets: Map<string, FontAsset>;
  ledger: () => FontAssetLedger;
  /** Bytes occupied by things the broker did not write (applied-CSS handles, say). */
  setForeignBytes: (bytes: number) => void;
  /** Choose `foreignBytes` so the broker computes exactly `bytes` of room. */
  setAvailable: (bytes: number) => void;
  /** Make the browser's quota reading unavailable, as an older browser would. */
  setQuotaUnreadable: (unreadable: boolean) => void;
  seed: (entry: {
    fontId: string;
    role: TypeRole;
    byteLength: number;
    lastUsedAt: number;
    /**
     * Defaults to `lastUsedAt`, which is what a face that was stored and never
     * read again looks like. Pass it SEPARATELY whenever a test is about
     * recency: `bumpUsage` advances `lastUsedAt` and never `storedAt`, so the
     * two diverging is the entire point of the LRU rule, and a fixture that
     * ties them together lets the `storedAt` tie-break carry an assertion the
     * test believes it is making about `lastUsedAt`.
     */
    storedAt?: number;
    tabIds?: number[];
  }) => void;
  now: { value: number };
};

function createHarness(): Harness {
  const assets = new Map<string, FontAsset>();
  let ledger: FontAssetLedger = emptyFontLedger();
  let foreignBytes = 0;
  let quotaUnreadable = false;
  const now = { value: 1_700_000_000_000 };

  const accountedBytes = (): number => {
    let total = fontLedgerCostBytes(ledger);
    for (const asset of assets.values()) total += fontAssetCostBytes(asset);
    return total;
  };

  const context: BrokerContext = {
    now: () => now.value,
    assets: {
      put: async (asset) => {
        assets.set(asset.fontId, asset);
      },
      get: async (fontId) => assets.get(fontId) ?? null,
      remove: async (fontId) => {
        assets.delete(fontId);
      },
      listIds: async () => [...assets.keys()],
    },
    ledger: {
      read: async () => structuredClone(ledger),
      write: async (next) => {
        ledger = structuredClone(next);
      },
    },
    quota: {
      bytesInUse: async () => (quotaUnreadable ? null : foreignBytes + accountedBytes()),
    },
  };

  return {
    context,
    assets,
    ledger: () => ledger,
    now,
    setForeignBytes: (bytes) => {
      foreignBytes = bytes;
    },
    setAvailable: (bytes) => {
      foreignBytes = SESSION_QUOTA_BYTES - SESSION_QUOTA_RESERVE_BYTES - bytes - accountedBytes();
    },
    setQuotaUnreadable: (unreadable) => {
      quotaUnreadable = unreadable;
    },
    seed: ({ fontId, role, byteLength, lastUsedAt, storedAt = lastUsedAt, tabIds = [] }) => {
      const asset: FontAsset = {
        fontId,
        format: 'woff2',
        base64: encodeBase64(woff2(byteLength)),
      };
      assets.set(fontId, asset);
      ledger = {
        entries: [
          ...ledger.entries,
          {
            fontId,
            role,
            encodedBytes: fontAssetCostBytes(asset),
            storedAt,
            lastUsedAt,
            tabIds,
          },
        ],
      };
    },
  };
}

/** What one face of `byteLength` raw bytes will cost against the quota. */
function costOf(fontId: string, byteLength: number): number {
  return fontAssetCostBytes({ fontId, format: 'woff2', base64: encodeBase64(woff2(byteLength)) });
}

// ---------------------------------------------------------------------------
// P0-5: which area the bytes land in
// ---------------------------------------------------------------------------

describe('storage/broker — P0-5, session storage only', () => {
  let handles: ReturnType<typeof installFakeChrome>;

  beforeEach(() => {
    handles = installFakeChrome({ getBytesInUse: true });
  });

  it('puts font bytes in the session area and nothing at all in the persistent one', async () => {
    const bytes = woff2(2048);
    const result = await storeCaptureFonts({
      faces: [{ fontId: 'inter-400-normal', role: 'body', bytes }],
      holderTabId: null,
    });

    // The positive half FIRST, so the negative half below cannot pass
    // vacuously: this is the exact base64 of the exact bytes handed in.
    expect(result.stored.map((entry) => entry.fontId)).toEqual(['inter-400-normal']);
    const session = handles.session.snapshot();
    expect(session['typeover.session.font.inter-400-normal']).toEqual({
      fontId: 'inter-400-normal',
      format: 'woff2',
      base64: encodeBase64(bytes),
    });

    // ...and the negative half, which is only meaningful because of the above.
    expect(handles.local.snapshot()).toEqual({});
  });

  it('never changes the session area access level while storing, reading or releasing', async () => {
    await storeCaptureFonts({
      faces: [face('body-face', 'body', 1024)],
      holderTabId: 3,
    });
    await readFontAsset('body-face');
    await touchFontAssets(['body-face'], 3);
    await releaseTab(3);

    expect(handles.session.setAccessLevelCallCount()).toBe(0);
    expect(handles.local.setAccessLevelCallCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The sequential-budget invariant
// ---------------------------------------------------------------------------

describe('storage/broker — sequential budget threading', () => {
  it('ends with usedBytes equal to the sum of the stored faces', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);

    const result = await storeCaptureFonts(
      {
        faces: [face('a', 'body', 4096), face('b', 'heading', 8192), face('c', 'display', 2048)],
        holderTabId: null,
      },
      harness.context,
    );

    expect(result.stored).toHaveLength(3);
    const sum = result.stored.reduce((total, entry) => total + entry.byteLength, 0);
    expect(result.budget.usedBytes).toBe(sum);
    expect(sum).toBe(4096 + 8192 + 2048);
  });

  it('spends the per-capture budget face by face rather than handing each face the whole of it', async () => {
    const harness = createHarness();
    // Room for roughly two 512 KiB faces and no more. Were the budget shared
    // rather than threaded, all four would validate against the full total.
    harness.setAvailable(rawToEncodedRoom(512 * 1024) * 2 + 4096);

    const result = await storeCaptureFonts(
      {
        faces: [
          face('one', 'body', 512 * 1024),
          face('two', 'heading', 512 * 1024),
          face('three', 'ui', 512 * 1024),
          face('four', 'mono', 512 * 1024),
        ],
        holderTabId: null,
      },
      harness.context,
    );

    expect(result.stored.map((entry) => entry.fontId)).toEqual(['one', 'two']);
    expect(result.skipped.map((skip) => skip.fontId)).toEqual(['three', 'four']);
    expect(result.budget.usedBytes).toBe(2 * 512 * 1024);
    expect(harness.assets.size).toBe(2);
  });

  it('does not charge the budget for a face that validated but could not be stored', async () => {
    // The one path where validation says yes and storage still says no: the
    // per-capture cap counts everything evictable as available, but eviction
    // then refuses to drop a body face for a display face.
    const harness = createHarness();
    harness.seed({ fontId: 'old-body', role: 'body', byteLength: 300 * 1024, lastUsedAt: 1 });
    harness.setAvailable(0);

    const result = await storeCaptureFonts(
      { faces: [face('new-display', 'display', 200 * 1024)], holderTabId: null },
      harness.context,
    );

    expect(result.stored).toEqual([]);
    expect(result.skipped[0]?.kind).toBe('quota-exhausted');
    expect(result.budget.usedBytes).toBe(0);
  });
});

/** The encoded room a raw face of `rawBytes` needs, envelope included and rounded up generously. */
function rawToEncodedRoom(rawBytes: number): number {
  return Math.ceil(rawBytes / 3) * 4 + 128;
}

// ---------------------------------------------------------------------------
// Quota
// ---------------------------------------------------------------------------

describe('storage/broker — quota', () => {
  it('caps the capture well below the documented 8 MiB, because base64 does not fit the quota', async () => {
    const harness = createHarness();
    harness.setForeignBytes(0);

    const result = await storeCaptureFonts(
      { faces: [face('only', 'body', 1024)], holderTabId: null },
      harness.context,
    );

    // The arithmetic the design doc used to get wrong, asserted directly: a
    // capture landing on the documented 8 MiB cap does not fit the quota it
    // was supposedly derived from.
    expect(Math.ceil(DEFAULT_MAX_CAPTURE_BYTES / 3) * 4).toBeGreaterThan(SESSION_QUOTA_BYTES);

    // So on a completely empty session the honest cap is ~7.1 MiB of raw
    // bytes, not 8 MiB — and it can never exceed what the bare quota fits.
    expect(result.budget.maxCaptureBytes).toBeLessThan(DEFAULT_MAX_CAPTURE_BYTES);
    expect(result.budget.maxCaptureBytes).toBeLessThanOrEqual(
      rawBytesThatFit(SESSION_QUOTA_BYTES - SESSION_QUOTA_RESERVE_BYTES),
    );
    expect(result.budget.maxCaptureBytes).toBeGreaterThan(7 * 1024 * 1024);
  });

  it('degrades gracefully with an explanation instead of throwing when there is no room', async () => {
    const harness = createHarness();
    harness.setAvailable(0);

    const result = await storeCaptureFonts(
      { faces: [face('body-face', 'body', 4096)], holderTabId: null },
      harness.context,
    );

    expect(result.stored).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    const [skip] = result.skipped;
    expect(skip?.kind).toBe('quota-exhausted');
    expect(result.notice).not.toBeNull();
    expect(result.notice).toContain('font storage is full');
    // Nothing half-written.
    expect(harness.assets.size).toBe(0);
    expect(harness.ledger().entries).toEqual([]);
  });

  it('produces a bounded, integral budget when the quota reading is unavailable', async () => {
    const harness = createHarness();
    harness.setQuotaUnreadable(true);

    const result = await storeCaptureFonts(
      { faces: [face('body-face', 'body', 4096)], holderTabId: null },
      harness.context,
    );

    // The failure this guards against is `quota - undefined` -> NaN, which
    // makes every `>` comparison false and silently removes both caps.
    expect(Number.isInteger(result.budget.maxCaptureBytes)).toBe(true);
    expect(result.budget.maxCaptureBytes).toBeGreaterThan(0);
    // Strictly more conservative than a readable quota would have been.
    expect(result.budget.maxCaptureBytes).toBeLessThan(
      rawBytesThatFit(
        SESSION_QUOTA_BYTES - SESSION_QUOTA_RESERVE_BYTES - UNKNOWN_USAGE_RESERVE_BYTES,
      ) + 1,
    );
    expect(result.stored).toHaveLength(1);
  });

  it('never mints an unbounded budget when the quota reading is absent AND the session is already full', async () => {
    const harness = createHarness();
    harness.setQuotaUnreadable(true);
    harness.seed({ fontId: 'old', role: 'display', byteLength: 6 * 1024 * 1024, lastUsedAt: 1 });

    const result = await storeCaptureFonts(
      { faces: [face('new-body', 'body', 4 * 1024 * 1024)], holderTabId: null },
      harness.context,
    );

    expect(Number.isFinite(result.budget.maxCaptureBytes)).toBe(true);
    expect(result.budget.usedBytes).toBe(
      result.stored.reduce((total, entry) => total + entry.byteLength, 0),
    );
  });
});

// ---------------------------------------------------------------------------
// Ordering and eviction
// ---------------------------------------------------------------------------

describe('storage/broker — role ordering', () => {
  it('ranks body above display in both directions', () => {
    expect(rolePriority('body')).toBeLessThan(rolePriority('display'));
    expect(rolePriority('heading')).toBeLessThan(rolePriority('display'));
  });

  it('offers the body face to validation before the display face, so display starves first', async () => {
    const harness = createHarness();
    harness.setAvailable(costOf('display-face', 400 * 1024) + 1024);

    // Offered display-first, exactly the order that starves the body font if
    // the broker stores in the order it was given.
    const result = await storeCaptureFonts(
      {
        faces: [face('display-face', 'display', 400 * 1024), face('body-face', 'body', 400 * 1024)],
        holderTabId: null,
      },
      harness.context,
    );

    expect(result.stored.map((entry) => entry.fontId)).toEqual(['body-face']);
    expect(result.skipped.map((skip) => skip.fontId)).toEqual(['display-face']);
  });

  it('evicts a previously stored display face rather than a body face to make room', async () => {
    const harness = createHarness();
    harness.seed({
      fontId: 'old-display',
      role: 'display',
      byteLength: 300 * 1024,
      lastUsedAt: 50,
    });
    // Deliberately the LEAST recently used of the two, so a plain LRU with no
    // role awareness would drop this one and fail the assertion below.
    harness.seed({ fontId: 'old-body', role: 'body', byteLength: 300 * 1024, lastUsedAt: 1 });
    harness.setAvailable(0);

    const result = await storeCaptureFonts(
      { faces: [face('new-body', 'body', 200 * 1024)], holderTabId: null },
      harness.context,
    );

    expect(result.stored.map((entry) => entry.fontId)).toEqual(['new-body']);
    expect(result.evicted.map((entry) => entry.fontId)).toEqual(['old-display']);
    expect(harness.assets.has('old-body')).toBe(true);
    expect(harness.assets.has('old-display')).toBe(false);
    expect(result.notice).toContain('dropped to make room');
  });

  it('drops the least recently used of two faces in the same role', async () => {
    const harness = createHarness();
    // `storedAt` deliberately points the OTHER WAY from `lastUsedAt`: `stale`
    // is the older row but the more recently used one. With the fixture tying
    // the two together (as it used to), deleting the `lastUsedAt` comparison
    // left this test green, because the `storedAt` tie-break underneath
    // happened to order them identically. This is the shape `bumpUsage`
    // actually produces — it advances `lastUsedAt` and never `storedAt`.
    harness.seed({
      fontId: 'stale',
      role: 'display',
      byteLength: 300 * 1024,
      storedAt: 1,
      lastUsedAt: 5000,
    });
    harness.seed({
      fontId: 'fresh',
      role: 'display',
      byteLength: 300 * 1024,
      storedAt: 100,
      lastUsedAt: 100,
    });
    harness.setAvailable(0);

    const result = await storeCaptureFonts(
      { faces: [face('new-display', 'display', 200 * 1024)], holderTabId: null },
      harness.context,
    );

    // `fresh` is the least recently used, so it goes — even though `stale`
    // was stored first.
    expect(result.stored.map((entry) => entry.fontId)).toEqual(['new-display']);
    expect(result.evicted.map((entry) => entry.fontId)).toEqual(['fresh']);
    expect(harness.assets.has('stale')).toBe(true);
  });

  it('never evicts a face more important than the one being stored', async () => {
    const harness = createHarness();
    harness.seed({ fontId: 'old-body', role: 'body', byteLength: 300 * 1024, lastUsedAt: 1 });
    harness.setAvailable(0);

    const result = await storeCaptureFonts(
      { faces: [face('new-display', 'display', 200 * 1024)], holderTabId: null },
      harness.context,
    );

    expect(result.stored).toEqual([]);
    expect(result.evicted).toEqual([]);
    expect(harness.assets.has('old-body')).toBe(true);
    expect(result.skipped[0]?.kind).toBe('quota-exhausted');
  });

  it('drops nothing when dropping everything droppable still would not be enough', async () => {
    const harness = createHarness();
    // The body face inflates the budget's optimistic ceiling (it counts every
    // stored face as evictable) without being evictable for a display face.
    harness.seed({ fontId: 'old-body', role: 'body', byteLength: 300 * 1024, lastUsedAt: 1 });
    harness.seed({ fontId: 'old-display', role: 'display', byteLength: 100 * 1024, lastUsedAt: 1 });
    harness.setAvailable(0);

    const result = await storeCaptureFonts(
      { faces: [face('new-display', 'display', 350 * 1024)], holderTabId: null },
      harness.context,
    );

    expect(result.stored).toEqual([]);
    expect(result.skipped[0]?.kind).toBe('quota-exhausted');
    // The face was skipped either way; evicting first would have cost the user
    // a stored font for nothing.
    expect(result.evicted).toEqual([]);
    expect(harness.assets.has('old-display')).toBe(true);
    expect(harness.assets.has('old-body')).toBe(true);
  });

  it('does not cannibalise faces it stored earlier in the same capture', async () => {
    // Both incoming faces share a role, so the second one's eviction filter
    // does NOT reject the first on priority — `protectedIds` is the only
    // thing standing between them. The earlier version of this test used a
    // body face then a display face, where the role filter alone excluded the
    // candidate, so deleting `protectedIds.add` left the whole suite green:
    // the test asserted a guarantee it never exercised.
    //
    // The seeded body face is load-bearing too. It inflates the per-capture
    // budget (which counts every stored face as evictable) enough for the
    // second display face to reach the storage step at all, while being
    // itself unevictable for a display face.
    const harness = createHarness();
    harness.seed({
      fontId: 'old-body',
      role: 'body',
      byteLength: 300 * 1024,
      storedAt: 1,
      lastUsedAt: 1,
    });
    harness.setAvailable(costOf('display-a', 300 * 1024) + 1024);

    const result = await storeCaptureFonts(
      {
        faces: [face('display-a', 'display', 300 * 1024), face('display-b', 'display', 300 * 1024)],
        holderTabId: null,
      },
      harness.context,
    );

    expect(result.stored.map((entry) => entry.fontId)).toEqual(['display-a']);
    expect(result.evicted).toEqual([]);
    expect(harness.assets.has('display-a')).toBe(true);
    expect(harness.assets.has('old-body')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Rejections
// ---------------------------------------------------------------------------

describe('storage/broker — refusing bytes', () => {
  it('reports a non-font body as a typed rejection with a user-facing reason', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);

    const result = await storeCaptureFonts(
      {
        faces: [
          {
            fontId: 'not-a-font',
            role: 'body',
            bytes: new TextEncoder().encode('<!DOCTYPE html>'),
          },
        ],
        holderTabId: null,
      },
      harness.context,
    );

    expect(result.stored).toEqual([]);
    const [skip] = result.skipped;
    expect(skip?.kind).toBe('rejected');
    expect(skip?.reason).toContain('known font signature');
    expect(result.notice).toContain('could not be copied');
    expect(harness.assets.size).toBe(0);
  });

  it('refuses a font collection, which validates but has no single storable format', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    const bytes = new Uint8Array(1024);
    bytes.set(TTC_SIGNATURE, 0);

    const result = await storeCaptureFonts(
      { faces: [{ fontId: 'collection', role: 'body', bytes }], holderTabId: null },
      harness.context,
    );

    expect(result.stored).toEqual([]);
    expect(result.skipped[0]?.kind).toBe('unsupported-format');
  });

  it('charges a repeated font id to the budget once', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);

    const result = await storeCaptureFonts(
      { faces: [face('same', 'body', 4096), face('same', 'heading', 4096)], holderTabId: null },
      harness.context,
    );

    expect(result.stored).toHaveLength(1);
    expect(result.skipped[0]?.kind).toBe('duplicate');
    expect(result.budget.usedBytes).toBe(4096);
  });

  it('counts only the faces the quota sentence is about, and agrees in number', async () => {
    const harness = createHarness();
    harness.setAvailable(costOf('body-face', 300 * 1024) + 1024);

    const result = await storeCaptureFonts(
      {
        faces: [
          face('body-face', 'body', 300 * 1024),
          face('display-face', 'display', 300 * 1024),
          face('body-face', 'body', 4096),
          { fontId: 'junk', role: 'ui', bytes: new TextEncoder().encode('<!DOCTYPE html>') },
        ],
        holderTabId: null,
      },
      harness.context,
    );

    // One kept, one out of room. The duplicate and the non-font get their own
    // sentence rather than being folded into the quota sentence's denominator
    // — which is what "1 of 4" used to claim a full session was responsible
    // for.
    expect(result.notice).toContain('1 of 2 was kept');
    expect(result.notice).toContain('1 font (display) could not be copied because');
    expect(result.notice).toContain('2 fonts could not be copied:');
  });

  it('says nothing when there is nothing to say', () => {
    expect(describeStoreResult([], [], [])).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Tab lifetime
// ---------------------------------------------------------------------------

describe('storage/broker — a storage area that refuses the write', () => {
  /** A context whose asset writes fail the way a full session area does. */
  function harnessWithFailingPut(): Harness {
    const harness = createHarness();
    harness.context.assets.put = async () => {
      // The exact message `chrome.storage.session.set` rejects with.
      throw new Error('QUOTA_BYTES quota exceeded');
    };
    return harness;
  }

  it('reports a refused write as a quota skip instead of rejecting', async () => {
    const harness = harnessWithFailingPut();
    harness.setAvailable(SESSION_QUOTA_BYTES);

    const result = await storeCaptureFonts(
      { faces: [face('body-face', 'body', 4096)], holderTabId: null },
      harness.context,
    );

    // Before this was handled, the promise rejected and `handleInboundMessage`
    // turned it into a protocol `internal-error` — no user-visible quota
    // explanation at all, which is the criterion this module exists to meet.
    expect(result.stored).toEqual([]);
    expect(result.skipped[0]?.kind).toBe('quota-exhausted');
    expect(result.notice).toContain('font storage is full');
    expect(result.budget.usedBytes).toBe(0);
    expect(harness.ledger().entries).toEqual([]);
  });

  it('keeps going after a refused write, so a smaller later face still lands', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    let refuseNext = true;
    const put = harness.context.assets.put;
    harness.context.assets.put = async (asset) => {
      if (refuseNext) {
        refuseNext = false;
        throw new Error('QUOTA_BYTES quota exceeded');
      }
      await put(asset);
    };

    const result = await storeCaptureFonts(
      { faces: [face('first', 'body', 8192), face('second', 'heading', 4096)], holderTabId: null },
      harness.context,
    );

    expect(result.stored.map((entry) => entry.fontId)).toEqual(['second']);
    expect(result.skipped.map((skip) => skip.fontId)).toEqual(['first']);
    // Only the face that actually landed is charged.
    expect(result.budget.usedBytes).toBe(4096);
  });

  it('rolls the capture back rather than orphaning bytes when the ledger write fails', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    harness.context.ledger.write = async () => {
      throw new Error('QUOTA_BYTES quota exceeded');
    };

    const result = await storeCaptureFonts(
      { faces: [face('a', 'body', 4096), face('b', 'heading', 4096)], holderTabId: null },
      harness.context,
    );

    expect(result.stored).toEqual([]);
    expect(result.skipped.map((skip) => skip.kind)).toEqual(['quota-exhausted', 'quota-exhausted']);
    expect(result.notice).toContain('font storage is full');
    // The whole point: bytes no ledger row knows about would hold quota
    // invisibly until the next capture reconciled them away.
    expect(harness.assets.size).toBe(0);
  });

  it('lets a broken dependency surface rather than dressing it up as a full session', async () => {
    // The deliberate non-catch. A ledger READ that throws is our own bug, and
    // reporting it as "the session is full" would be the same
    // confident-and-wrong labelling P0-6 forbids one layer down.
    const harness = createHarness();
    harness.context.ledger.read = async () => {
      throw new Error('the ledger read failed');
    };

    await expect(
      storeCaptureFonts({ faces: [face('a', 'body', 4096)], holderTabId: null }, harness.context),
    ).rejects.toThrow('the ledger read failed');
  });
});

describe('storage/broker — tabs.onRemoved cleanup', () => {
  it('drops a tab-held face when its last tab closes', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    await storeCaptureFonts(
      { faces: [face('held', 'body', 4096)], holderTabId: 11 },
      harness.context,
    );
    expect(harness.assets.has('held')).toBe(true);

    const listeners: ((tabId: number) => void)[] = [];
    registerFontAssetTabCleanup(
      { onRemoved: { addListener: (listener) => listeners.push(listener) } },
      harness.context,
    );
    listeners[0]?.(11);
    // The listener cannot be awaited, so drain the broker's own queue.
    await releaseTab(-1, harness.context);

    expect(harness.assets.has('held')).toBe(false);
    expect(harness.ledger().entries).toEqual([]);
  });

  it('keeps a face while another tab still references it', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    await storeCaptureFonts(
      { faces: [face('shared', 'body', 4096)], holderTabId: 11 },
      harness.context,
    );
    await touchFontAssets(['shared'], 12, harness.context);

    expect(await releaseTab(11, harness.context)).toEqual([]);
    expect(harness.assets.has('shared')).toBe(true);
    expect(await releaseTab(12, harness.context)).toEqual(['shared']);
    expect(harness.assets.has('shared')).toBe(false);
  });

  it('leaves a session-held face alone when an unrelated tab closes', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    await storeCaptureFonts(
      { faces: [face('unowned', 'body', 4096)], holderTabId: null },
      harness.context,
    );

    expect(await releaseTab(11, harness.context)).toEqual([]);
    expect(harness.assets.has('unowned')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------

describe('storage/broker — housekeeping', () => {
  it('collects an asset no ledger row claims', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    harness.assets.set('orphan', { fontId: 'orphan', format: 'woff2', base64: 'AAAA' });

    await storeCaptureFonts(
      { faces: [face('kept', 'body', 4096)], holderTabId: null },
      harness.context,
    );

    expect(harness.assets.has('orphan')).toBe(false);
    expect(harness.assets.has('kept')).toBe(true);
  });

  it('marks a face as recently used when its bytes are read', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    await storeCaptureFonts(
      { faces: [face('read-me', 'body', 4096)], holderTabId: null },
      harness.context,
    );
    const before = harness.ledger().entries[0]?.lastUsedAt ?? 0;

    harness.now.value += 60_000;
    const asset = await readFontAsset('read-me', harness.context);

    expect(asset?.fontId).toBe('read-me');
    expect(harness.ledger().entries[0]?.lastUsedAt).toBe(before + 60_000);
  });

  it('releases named faces outright, the hook library eviction needs', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    await storeCaptureFonts(
      { faces: [face('gone', 'body', 4096), face('stays', 'heading', 4096)], holderTabId: null },
      harness.context,
    );

    // Only what it was actually holding is reported. M4 calls this with a
    // whole capture's font ids, most of which were never carried as bytes.
    expect(await releaseFontAssets(['gone', 'never-stored'], harness.context)).toEqual(['gone']);
    expect(harness.assets.has('gone')).toBe(false);
    expect(harness.assets.has('stays')).toBe(true);
    expect(harness.ledger().entries.map((entry) => entry.fontId)).toEqual(['stays']);
  });

  it('does not let one failed operation poison the ones queued behind it', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    let failNext = true;
    const read = harness.context.ledger.read;
    harness.context.ledger.read = async () => {
      if (failNext) {
        failNext = false;
        throw new Error('the ledger read failed');
      }
      return read();
    };

    await expect(
      storeCaptureFonts(
        { faces: [face('doomed', 'body', 1024)], holderTabId: null },
        harness.context,
      ),
    ).rejects.toThrow('the ledger read failed');

    const result = await storeCaptureFonts(
      { faces: [face('after', 'body', 1024)], holderTabId: null },
      harness.context,
    );
    expect(result.stored.map((entry) => entry.fontId)).toEqual(['after']);
  });

  it('does not lose ledger rows when two captures overlap', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);

    await Promise.all([
      storeCaptureFonts(
        { faces: [face('first', 'body', 4096)], holderTabId: null },
        harness.context,
      ),
      storeCaptureFonts(
        { faces: [face('second', 'heading', 4096)], holderTabId: null },
        harness.context,
      ),
    ]);

    expect(
      harness
        .ledger()
        .entries.map((entry) => entry.fontId)
        .sort(),
    ).toEqual(['first', 'second']);
    expect([...harness.assets.keys()].sort()).toEqual(['first', 'second']);
  });
});

// ---------------------------------------------------------------------------
// The message endpoint
// ---------------------------------------------------------------------------

function senderFromTab(tabId: number | null): chrome.runtime.MessageSender {
  return (tabId === null ? {} : { tab: { id: tabId } }) as unknown as chrome.runtime.MessageSender;
}

describe('storage/broker — the font/store-request handler', () => {
  it('decodes base64 from the wire and stores the exact bytes', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    const bytes = woff2(2048);
    const handler = createFontStoreMessageHandler(harness.context);

    const response = await handler(
      {
        type: 'font/store-request',
        faces: [{ fontId: 'wire', role: 'body', base64: encodeBase64(bytes) }],
      },
      senderFromTab(null),
    );

    expect(response.type).toBe('font/store-response');
    if (response.type !== 'font/store-response' || !response.ok) throw new Error('expected ok');
    expect(response.report.stored).toEqual(['wire']);
    expect(response.report.notice).toBeNull();
    expect(harness.assets.get('wire')?.base64).toBe(encodeBase64(bytes));
  });

  it('takes the holding tab from the sender, never from the payload', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    const handler = createFontStoreMessageHandler(harness.context);

    await handler(
      {
        type: 'font/store-request',
        faces: [{ fontId: 'owned', role: 'body', base64: encodeBase64(woff2(1024)) }],
      },
      senderFromTab(42),
    );

    expect(harness.ledger().entries[0]?.tabIds).toEqual([42]);
  });

  it('reports a payload that is not base64 rather than throwing', async () => {
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    const handler = createFontStoreMessageHandler(harness.context);

    const response = await handler(
      {
        type: 'font/store-request',
        faces: [{ fontId: 'damaged', role: 'body', base64: 'not base64 !!!' }],
      },
      senderFromTab(null),
    );

    if (response.type !== 'font/store-response' || !response.ok) throw new Error('expected ok');
    expect(response.report.stored).toEqual([]);
    expect(response.report.skipped).toEqual([
      {
        fontId: 'damaged',
        kind: 'malformed-payload',
        reason: 'the font data did not arrive intact',
      },
    ]);
    expect(response.report.notice).toContain('did not arrive intact');
    expect(harness.assets.size).toBe(0);
  });

  it('still produces a notice when every face in the request was damaged', async () => {
    // The regression this pins: the damaged faces used to be appended to a
    // notice the broker had already composed, so a request with NO decodable
    // faces produced `notice: null` — the broker had nothing to say and there
    // was nothing to append to.
    const harness = createHarness();
    harness.setAvailable(SESSION_QUOTA_BYTES);
    const handler = createFontStoreMessageHandler(harness.context);

    const response = await handler(
      {
        type: 'font/store-request',
        faces: [
          { fontId: 'a', role: 'body', base64: '!!!' },
          { fontId: 'b', role: 'display', base64: '???' },
        ],
      },
      senderFromTab(null),
    );

    if (response.type !== 'font/store-response' || !response.ok) throw new Error('expected ok');
    expect(response.report.stored).toEqual([]);
    expect(response.report.skipped.map((skip) => skip.kind)).toEqual([
      'malformed-payload',
      'malformed-payload',
    ]);
    expect(response.report.notice).toContain('2 fonts could not be copied');
  });

  it('routes only its own message type', async () => {
    const harness = createHarness();
    const handler = createFontStoreMessageHandler(harness.context);

    const response = await handler({ type: 'capture/request' }, senderFromTab(null));
    expect(response).toEqual({
      type: 'error',
      error: {
        code: 'unknown-message-type',
        message: 'the storage broker routes font/store-request only; it was sent capture/request',
      },
    });
  });
});
