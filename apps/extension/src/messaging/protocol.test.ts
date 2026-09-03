// SPDX-License-Identifier: GPL-3.0-or-later
import { beforeEach, describe, expect, it } from 'vitest';
import { installFakeChrome } from '../test/chrome-mock.js';
import { assertNeverMessage, sendTypeoverMessage } from './protocol.js';

describe('sendTypeoverMessage', () => {
  let handles: ReturnType<typeof installFakeChrome>;

  beforeEach(() => {
    handles = installFakeChrome();
  });

  it('sends { type, ...payload } through chrome.runtime.sendMessage and resolves with the response', async () => {
    handles.messageListeners.push((message, _sender, sendResponse) => {
      const request = message as { type: string; targetTabId: number };
      expect(request).toEqual({
        type: 'apply/request',
        libraryEntryId: 'abc',
        targetTabId: 7,
      });
      sendResponse({ type: 'apply/response', ok: true, tabId: request.targetTabId });
      return true;
    });

    const response = await sendTypeoverMessage('apply/request', {
      libraryEntryId: 'abc',
      targetTabId: 7,
    });

    expect(response).toEqual({ type: 'apply/response', ok: true, tabId: 7 });
  });

  it('round-trips a capture/request with no payload fields', async () => {
    handles.messageListeners.push((message, _sender, sendResponse) => {
      expect(message).toEqual({ type: 'capture/request' });
      sendResponse({
        type: 'capture/response',
        ok: false,
        error: { code: 'internal-error', message: 'no active tab' },
      });
      return true;
    });

    const response = await sendTypeoverMessage('capture/request', {});
    expect(response).toEqual({
      type: 'capture/response',
      ok: false,
      error: { code: 'internal-error', message: 'no active tab' },
    });
  });

  it('round-trips a revert/request', async () => {
    handles.messageListeners.push((message, _sender, sendResponse) => {
      expect(message).toEqual({ type: 'revert/request', tabId: 3 });
      sendResponse({ type: 'revert/response', ok: true, tabId: 3 });
      return true;
    });

    const response = await sendTypeoverMessage('revert/request', { tabId: 3 });
    expect(response).toEqual({ type: 'revert/response', ok: true, tabId: 3 });
  });
});

describe('assertNeverMessage', () => {
  it('throws — it exists purely to make an unhandled union member a compile error', () => {
    // @ts-expect-error — deliberately calling with a non-`never` value to exercise the runtime body.
    expect(() => assertNeverMessage({ type: 'not-a-real-message' })).toThrow(
      /Unhandled message type/,
    );
  });
});
