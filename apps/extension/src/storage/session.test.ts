// SPDX-License-Identifier: GPL-3.0-or-later
import { beforeEach, describe, expect, it } from 'vitest';
import { installFakeChrome } from '../test/chrome-mock.js';
import {
  emptyFontLedger,
  fontAssetCostBytes,
  getFontAsset,
  listFontAssetIds,
  putAppliedCss,
  putFontAsset,
  readAppliedCss,
  readFontLedger,
  readSessionBytesInUse,
  removeAppliedCss,
  removeAppliedCssIfUnchanged,
  removeFontAsset,
  sessionEntryCostBytes,
  writeFontLedger,
} from './session.js';

describe('storage/session — font bytes and applied-CSS handles', () => {
  let handles: ReturnType<typeof installFakeChrome>;

  beforeEach(() => {
    handles = installFakeChrome();
  });

  it('writes font assets only to the session storage area, never the local one', async () => {
    await putFontAsset({ fontId: 'inter-400-normal', format: 'woff2', base64: 'ZmFrZSBieXRlcw==' });

    expect(handles.local.snapshot()).toEqual({});
    const sessionKeys = Object.keys(handles.session.snapshot());
    expect(sessionKeys).toHaveLength(1);
    expect(sessionKeys[0]).toContain('inter-400-normal');
  });

  it('round-trips a font asset', async () => {
    const asset = {
      fontId: 'inter-700-italic',
      format: 'woff2' as const,
      base64: 'Ym9sZCBieXRlcw==',
    };
    await putFontAsset(asset);
    await expect(getFontAsset('inter-700-italic')).resolves.toEqual(asset);
  });

  it('returns null for a font asset that was never stored', async () => {
    await expect(getFontAsset('does-not-exist')).resolves.toBeNull();
  });

  it('returns null (never throws) for a corrupted stored value', async () => {
    // Simulate storage holding something that no longer matches FontAsset's
    // shape — e.g. a stale schema from a prior build.
    await handles.session.set({ 'typeover.session.font.corrupt': { fontId: 'corrupt' } });
    await expect(getFontAsset('corrupt')).resolves.toBeNull();
  });

  it('removes a font asset', async () => {
    await putFontAsset({ fontId: 'to-remove', format: 'ttf', base64: 'YWJj' });
    await removeFontAsset('to-remove');
    await expect(getFontAsset('to-remove')).resolves.toBeNull();
  });

  it('never calls chrome.storage.session.setAccessLevel', async () => {
    await putFontAsset({ fontId: 'x', format: 'otf', base64: 'eA==' });
    await getFontAsset('x');
    await putAppliedCss({ tabId: 1, css: 'body{}', appliedAt: Date.now() });
    await readAppliedCss(1);
    await removeAppliedCss(1);

    expect(handles.session.setAccessLevelCallCount()).toBe(0);
  });

  it('round-trips an applied-CSS handle, keyed by tab id', async () => {
    const handle = {
      tabId: 42,
      css: 'body { font-family: "Inter"; }',
      appliedAt: 1_700_000_000_000,
    };
    await putAppliedCss(handle);
    await expect(readAppliedCss(42)).resolves.toEqual({ state: 'present', handle });
    await expect(readAppliedCss(43)).resolves.toEqual({ state: 'none' });
  });

  it('removes an applied-CSS handle', async () => {
    await putAppliedCss({ tabId: 5, css: 'body{}', appliedAt: 1 });
    await removeAppliedCss(5);
    await expect(readAppliedCss(5)).resolves.toEqual({ state: 'none' });
  });

  it('removes an applied-CSS handle conditionally, and only when it is unchanged', async () => {
    // The compare-and-swap review asked for. `withTabLock` is what makes it
    // impossible to fail in production; this is that invariant as code, and it
    // FAILS CLOSED — a mismatch keeps the record, which is the recoverable
    // direction.
    const handle = { tabId: 7, css: 'body{}', appliedAt: 100 };
    await putAppliedCss(handle);

    // A NEWER apply landed while the caller was awaiting something. Same tab,
    // same CSS (re-applying one capture is byte-identical by design), different
    // `appliedAt` — which is exactly why identity is BOTH fields.
    await putAppliedCss({ tabId: 7, css: 'body{}', appliedAt: 200 });
    await expect(removeAppliedCssIfUnchanged(7, handle)).resolves.toBe(false);
    await expect(readAppliedCss(7)).resolves.toEqual({
      state: 'present',
      handle: { tabId: 7, css: 'body{}', appliedAt: 200 },
    });

    // A changed CSS string with the same timestamp is also a mismatch.
    await expect(
      removeAppliedCssIfUnchanged(7, { tabId: 7, css: 'p{}', appliedAt: 200 }),
    ).resolves.toBe(false);
    expect((await readAppliedCss(7)).state).toBe('present');

    // THE CONTROL: the matching handle IS removed, so every `false` above is a
    // refusal rather than a function that never deletes anything.
    await expect(
      removeAppliedCssIfUnchanged(7, { tabId: 7, css: 'body{}', appliedAt: 200 }),
    ).resolves.toBe(true);
    await expect(readAppliedCss(7)).resolves.toEqual({ state: 'none' });
  });

  it('refuses a conditional removal when the record is absent or unreadable', async () => {
    await expect(
      removeAppliedCssIfUnchanged(11, { tabId: 11, css: 'body{}', appliedAt: 1 }),
    ).resolves.toBe(false);

    // An unreadable record must never be deleted by this path either: dropping
    // it is what would let a later apply stack on a sheet whose string is lost.
    await handles.session.set({
      'typeover.session.appliedCss.12': { tabId: 12, css: 'body{}', appliedAt: 'nope' },
    });
    await expect(
      removeAppliedCssIfUnchanged(12, { tabId: 12, css: 'body{}', appliedAt: 1 }),
    ).resolves.toBe(false);
    expect((await readAppliedCss(12)).state).toBe('unreadable');
  });

  it('reports a corrupted handle as unreadable, NOT as absent', async () => {
    // The distinction this type exists for. Collapsing these two into one
    // `null` made the apply executor skip its removal step and stack a second
    // sheet on a tab whose first sheet it could no longer name — unrevertable,
    // and reported as though no prior apply existed.
    await handles.session.set({
      'typeover.session.appliedCss.9': { tabId: 9, css: 'body{}', appliedAt: 'not-a-number' },
    });
    const read = await readAppliedCss(9);
    expect(read.state).toBe('unreadable');
    // The failing field path survives, which is the whole debugging signal for
    // a schema drift.
    if (read.state !== 'unreadable') throw new Error('expected an unreadable handle');
    expect(read.reason).toContain('appliedAt');

    // THE CONTROL: the same key holding a WELL-FORMED handle reads as present,
    // and an absent key reads as none — so `unreadable` is a real third answer
    // and not what this function says about everything.
    await putAppliedCss({ tabId: 9, css: 'body{}', appliedAt: 1 });
    expect((await readAppliedCss(9)).state).toBe('present');
    expect((await readAppliedCss(10)).state).toBe('none');
  });

  it('writes applied-CSS handles only to chrome.storage.session', async () => {
    await putAppliedCss({ tabId: 5, css: 'body{}', appliedAt: 1 });
    expect(handles.local.snapshot()).toEqual({});
  });
});

describe('storage/session — quota accounting and the broker ledger (M3-4)', () => {
  it('reports the browser as unable to measure the area when the method is absent', async () => {
    // The default mock has no `getBytesInUse`, which is the older-browser
    // case `storage/broker.ts` must not turn into arithmetic on `undefined`.
    installFakeChrome();
    await expect(readSessionBytesInUse()).resolves.toBeNull();
  });

  it('reads the browser figure when the method is present', async () => {
    const handles = installFakeChrome({ getBytesInUse: true });
    await putFontAsset({ fontId: 'measured', format: 'woff2', base64: 'AAAAAAAA' });

    const bytes = await readSessionBytesInUse();
    expect(bytes).toBeGreaterThan(0);
    // Must agree with the accounting the broker budgets against, or the
    // budget and the browser are measuring different things.
    const key = Object.keys(handles.session.snapshot())[0] ?? '';
    expect(bytes).toBe(sessionEntryCostBytes(key, handles.session.snapshot()[key]));
  });

  it('reports null rather than a number when the reading is nonsense or throws', async () => {
    const handles = installFakeChrome({ getBytesInUse: true });
    handles.session.getBytesInUse = async () => Number.NaN;
    await expect(readSessionBytesInUse()).resolves.toBeNull();

    handles.session.getBytesInUse = async () => {
      throw new Error('not supported here');
    };
    await expect(readSessionBytesInUse()).resolves.toBeNull();
  });

  it('counts a font asset as its key plus its JSON, which is how the quota is charged', async () => {
    installFakeChrome();
    const asset = { fontId: 'costed', format: 'woff2' as const, base64: 'QUJDRA==' };
    expect(fontAssetCostBytes(asset)).toBe(
      'typeover.session.font.costed'.length + JSON.stringify(asset).length,
    );
  });

  it('lists the font ids it holds, and only those, without getKeys', async () => {
    installFakeChrome();
    await putFontAsset({ fontId: 'one', format: 'woff2', base64: 'AAAA' });
    await putFontAsset({ fontId: 'two', format: 'ttf', base64: 'BBBB' });
    await putAppliedCss({ tabId: 9, css: 'body{}', appliedAt: 1 });

    await expect(listFontAssetIds()).resolves.toEqual(['one', 'two']);
  });

  it('lists the font ids through getKeys where the browser has it', async () => {
    // The point of the feature detection: `get(null)` materialises every
    // base64 payload in the area just to read key names off the result, and
    // this runs on every capture inside a service worker.
    const handles = installFakeChrome({ getKeys: true });
    await putFontAsset({ fontId: 'one', format: 'woff2', base64: 'AAAA' });
    await putAppliedCss({ tabId: 9, css: 'body{}', appliedAt: 1 });

    let getCalls = 0;
    const get = handles.session.get;
    handles.session.get = async (keys) => {
      getCalls += 1;
      return get(keys);
    };

    await expect(listFontAssetIds()).resolves.toEqual(['one']);
    expect(getCalls).toBe(0);
  });

  it('falls back to reading keys off a full read when getKeys throws', async () => {
    const handles = installFakeChrome({ getKeys: true });
    await putFontAsset({ fontId: 'one', format: 'woff2', base64: 'AAAA' });
    handles.session.getKeys = async () => {
      throw new Error('not supported here');
    };

    await expect(listFontAssetIds()).resolves.toEqual(['one']);
  });

  it('round-trips the ledger', async () => {
    installFakeChrome();
    const ledger = {
      entries: [
        {
          fontId: 'inter-400-normal',
          role: 'body' as const,
          encodedBytes: 1234,
          storedAt: 10,
          lastUsedAt: 20,
          tabIds: [3, 4],
        },
      ],
    };
    await writeFontLedger(ledger);
    await expect(readFontLedger()).resolves.toEqual(ledger);
  });

  it('drops a corrupt ledger row rather than failing the whole ledger open', async () => {
    const handles = installFakeChrome();
    await handles.session.set({
      'typeover.session.fontLedger': {
        entries: [
          { fontId: 'good', role: 'body', encodedBytes: 1, storedAt: 1, lastUsedAt: 1, tabIds: [] },
          {
            fontId: 'bad-role',
            role: 'subheading',
            encodedBytes: 1,
            storedAt: 1,
            lastUsedAt: 1,
            tabIds: [],
          },
          {
            fontId: 'bad-tabs',
            role: 'body',
            encodedBytes: 1,
            storedAt: 1,
            lastUsedAt: 1,
            tabIds: 'all',
          },
        ],
      },
    });

    const ledger = await readFontLedger();
    expect(ledger.entries.map((entry) => entry.fontId)).toEqual(['good']);
  });

  it('returns an empty ledger for a value that is not one at all', async () => {
    const handles = installFakeChrome();
    await handles.session.set({ 'typeover.session.fontLedger': 'not a ledger' });
    await expect(readFontLedger()).resolves.toEqual(emptyFontLedger());
  });

  it('writes the ledger only to the session area', async () => {
    const handles = installFakeChrome();
    await writeFontLedger({
      entries: [
        { fontId: 'x', role: 'display', encodedBytes: 1, storedAt: 1, lastUsedAt: 1, tabIds: [] },
      ],
    });
    expect(Object.keys(handles.session.snapshot())).toContain('typeover.session.fontLedger');
    expect(handles.local.snapshot()).toEqual({});
  });
});
