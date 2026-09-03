// SPDX-License-Identifier: GPL-3.0-or-later
import { beforeEach, describe, expect, it } from 'vitest';
import { installFakeChrome } from '../test/chrome-mock.js';
import {
  getAppliedCss,
  getFontAsset,
  putAppliedCss,
  putFontAsset,
  removeAppliedCss,
  removeFontAsset,
} from './session.js';

describe('storage/session — font bytes and applied-CSS handles', () => {
  let handles: ReturnType<typeof installFakeChrome>;

  beforeEach(() => {
    handles = installFakeChrome();
  });

  it('writes font assets only to chrome.storage.session, never chrome.storage.local', async () => {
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
    await getAppliedCss(1);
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
    await expect(getAppliedCss(42)).resolves.toEqual(handle);
    await expect(getAppliedCss(43)).resolves.toBeNull();
  });

  it('removes an applied-CSS handle', async () => {
    await putAppliedCss({ tabId: 5, css: 'body{}', appliedAt: 1 });
    await removeAppliedCss(5);
    await expect(getAppliedCss(5)).resolves.toBeNull();
  });

  it('writes applied-CSS handles only to chrome.storage.session', async () => {
    await putAppliedCss({ tabId: 5, css: 'body{}', appliedAt: 1 });
    expect(handles.local.snapshot()).toEqual({});
  });
});
