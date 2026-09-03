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
import type { FontFormat } from '@typeover/core';
import {
  field,
  requireEnum,
  requireFiniteNumber,
  requireNonBlankString,
  requireObject,
} from '../shared/validate.js';

const FONT_ASSET_KEY_PREFIX = 'typeover.session.font.';
const APPLIED_CSS_KEY_PREFIX = 'typeover.session.appliedCss.';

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

export async function getAppliedCss(tabId: number): Promise<AppliedCssHandle | null> {
  const key = appliedCssKey(tabId);
  const result = await chrome.storage.session.get(key);
  const raw = result[key];
  if (raw === undefined) return null;
  try {
    return parseAppliedCssHandle(raw, `session.appliedCss[${tabId}]`);
  } catch {
    return null;
  }
}

export async function removeAppliedCss(tabId: number): Promise<void> {
  await chrome.storage.session.remove(appliedCssKey(tabId));
}
