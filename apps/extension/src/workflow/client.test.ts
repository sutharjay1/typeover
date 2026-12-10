// SPDX-License-Identifier: GPL-3.0-or-later
import { expect, it, vi } from 'vitest';
import { parseTypeoverMessage } from '../messaging/guards.js';
import { installFakeChrome } from '../test/chrome-mock.js';
import { applyTypography, copyTypography, getPopupState, revertTypography } from './client.js';

const preview = {
  currentHost: 'localhost:4173',
  capture: {
    sourceHost: 'reference.test',
    roles: [{ label: 'Body', family: 'Georgia', size: '20px', weight: '400' }],
  },
  applied: true,
  message: 'Preview applied to this tab.',
  severity: 'success',
  fontNotice: 'Using the fonts available on this device.',
};

it('sends all toolbar actions for the active tab and validates the popup state', async () => {
  installFakeChrome();
  const query = vi.fn().mockResolvedValue([{ id: 42 }]);
  const send = vi.fn().mockResolvedValue({ type: 'workflow/response', state: preview });
  Object.assign(chrome, { tabs: { query } });
  Object.assign(chrome.runtime, { sendMessage: send });
  for (const [action, request] of [
    ['state', getPopupState],
    ['copy', copyTypography],
    ['apply', applyTypography],
    ['revert', revertTypography],
  ] as const) {
    expect(await request()).toEqual(preview);
    expect(send).toHaveBeenLastCalledWith({ type: 'workflow/request', action, tabId: 42 });
  }
  expect(query).toHaveBeenCalledWith({ active: true, currentWindow: true });
});

it('checks restricted state with no selected tab and rejects non-workflow replies', async () => {
  installFakeChrome();
  const state = { currentHost: null, capture: null, applied: false };
  const query = vi.fn().mockResolvedValue([]);
  const send = vi
    .fn()
    .mockResolvedValueOnce({ type: 'workflow/response', state })
    .mockResolvedValueOnce({ type: 'capture/request' })
    .mockResolvedValueOnce(null);
  Object.assign(chrome, { tabs: { query } });
  Object.assign(chrome.runtime, { sendMessage: send });
  expect(await getPopupState()).toEqual(state);
  expect(send).toHaveBeenCalledWith({ type: 'workflow/request', action: 'state', tabId: null });
  await expect(getPopupState()).rejects.toThrow('could not reach');
  await expect(getPopupState()).rejects.toThrow('could not reach');
});

it.each([
  { ...preview, applied: 'yes' },
  { ...preview, currentHost: '' },
  { ...preview, severity: 'warning' },
  { ...preview, capture: { sourceHost: 'reference.test', roles: false } },
  { ...preview, capture: { sourceHost: 'reference.test', roles: Array(6).fill({}) } },
])('rejects malformed popup state', (state) => {
  const parsed = parseTypeoverMessage({ type: 'workflow/response', state });
  expect(parsed.ok).toBe(false);
});
