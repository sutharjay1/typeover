// SPDX-License-Identifier: GPL-3.0-or-later
import type { Capture, FontDescriptor } from '@typeover/core';
import { describe, expect, it, vi } from 'vitest';
import { handleInboundMessage } from '../messaging/guards.js';
import { installFakeChrome } from '../test/chrome-mock.js';
import {
  createWorkflowMessageHandler,
  registerWorkflowCleanup,
  supportedUrl,
} from './background.js';
import { prepareCapture } from './fonts.js';
import type { WorkflowAction } from './state.js';

const SOURCE = 'https://reference.test';
const POPUP = 'chrome-extension://typeover/popup.html';
const ORIGIN_FONT: FontDescriptor = {
  id: 'fixture-body',
  family: 'Fixture Face',
  weight: 400,
  style: 'normal',
  origin: 'self-hosted',
  sourceUrl: `${SOURCE}/font.woff2`,
  format: 'woff2',
  isIconFont: false,
  commercial: null,
  transfer: { kind: 'family-name-only', reason: 'Not fetched' },
};

function testCapture(font: FontDescriptor): Capture {
  return {
    version: 1,
    source: { origin: SOURCE, title: 'Reference', capturedAt: 1712345678000 },
    tokens: {
      typography: [
        {
          role: 'body',
          family: font.family,
          stack: [font.family, 'sans-serif'],
          weight: 400,
          size: 20,
          lineHeight: 1.45,
          letterSpacing: 0,
          sampleSelector: 'p',
        },
      ],
    },
    fonts: [font],
    scale: [{ size: 20, lineHeight: 1.45, letterSpacing: 0 }],
    assets: {},
  };
}

function setup() {
  const storage = installFakeChrome();
  const tabs = new Map([
    [1, { id: 1, url: SOURCE, active: true }],
    [2, { id: 2, url: 'http://localhost:4173/apply-target/', active: true }],
  ]);
  const documentTokens = new Map([
    [1, 'reference-document'],
    [2, 'original-document'],
  ]);
  const onTabRemoved = vi.fn();
  const insertCSS = vi.fn().mockResolvedValue(undefined);
  const removeCSS = vi.fn().mockResolvedValue(undefined);
  const executeScript = vi.fn().mockResolvedValue([]);
  const sendMessage = vi.fn().mockImplementation((_id, message: { type: string }) => {
    if (message.type === 'capture/request') {
      return { type: 'capture/response', ok: true, capture: testCapture(ORIGIN_FONT) };
    }
    if (message.type === 'apply/scan-request') {
      return {
        type: 'apply/scan-response',
        ok: true,
        rules: [],
        iconElements: 0,
        preservedElements: 0,
        truncated: false,
      };
    }
    throw new Error('Unexpected tab message');
  });
  Object.assign(chrome.runtime, {
    id: 'typeover',
    getURL: () => POPUP,
  });
  Object.assign(chrome, {
    scripting: {
      executeScript: (request: { func?: () => unknown; target: { tabId: number } }) =>
        request.func?.name === 'previewDocumentToken'
          ? Promise.resolve([{ result: documentTokens.get(request.target.tabId) }])
          : executeScript(request),
      insertCSS,
      removeCSS,
    },
    tabs: {
      get: (id: number) => tabs.get(id),
      sendMessage,
      onRemoved: { addListener: onTabRemoved },
    },
  });
  const next = vi.fn();
  const handler = createWorkflowMessageHandler(next);

  return {
    ...storage,
    insertCSS,
    removeCSS,
    executeScript,
    sendMessage,
    tabs,
    documentTokens,
    closeTab(tabId: number) {
      tabs.delete(tabId);
      onTabRemoved.mock.calls[0]?.[0](tabId);
    },
    async click(action: WorkflowAction, tabId: number | null) {
      const reply = await handleInboundMessage(
        { type: 'workflow/request', tabId, action },
        { id: 'typeover', url: POPUP },
        handler,
      );
      expect(reply.type).toBe('workflow/response');
      if (reply.type !== 'workflow/response') throw new Error('Unexpected workflow response');
      return reply.state;
    },
    handler,
  };
}

describe('the toolbar workflow', () => {
  it('keeps separate previews when Back restores a cached document', async () => {
    const { click, tabs, documentTokens, closeTab, session, insertCSS, removeCSS } = setup();
    const original = tabs.get(2);
    if (!original) throw new Error('Missing destination');
    registerWorkflowCleanup();

    await click('copy', 1);
    expect(await click('apply', 2)).toMatchObject({ applied: true });
    const first = insertCSS.mock.calls[0]?.[0];

    documentTokens.set(2, 'next-document');
    tabs.set(2, { ...original, url: `${original.url}different/` });
    expect(await click('state', 2)).toMatchObject({ applied: false });
    expect(await click('apply', 2)).toMatchObject({ applied: true });
    expect(removeCSS).not.toHaveBeenCalled();

    documentTokens.set(2, 'original-document');
    tabs.set(2, original);
    expect(await click('state', 2)).toMatchObject({ applied: true });
    expect(await click('revert', 2)).toMatchObject({ applied: false });
    expect(removeCSS).toHaveBeenCalledExactlyOnceWith(first);

    documentTokens.set(2, 'next-document');
    expect(await click('state', 2)).toMatchObject({ applied: true });
    closeTab(2);
    await click('state', 1);
    expect(Object.keys(session.snapshot())).toEqual(['typeover.workflow.capture']);
  });

  it('copies across tabs, preserves the destination family for an unverified web font, and reverts the same CSS', async () => {
    const { click, tabs, session, local, sendMessage, executeScript, insertCSS, removeCSS } =
      setup();

    expect(await click('state', 1)).toMatchObject({ capture: null, applied: false });
    expect(await click('copy', 1)).toMatchObject({
      capture: { sourceHost: 'reference.test' },
      severity: 'success',
    });
    tabs.delete(1);
    expect(await click('apply', 2)).toMatchObject({
      applied: true,
      fontNotice: 'Fallback for Fixture Face',
    });
    const css = insertCSS.mock.calls[0]?.[0];
    expect(css?.css).toContain('font-size: 20px');
    expect(css?.css).not.toContain('font-family');
    expect(sendMessage.mock.calls.map(([, request]) => request.type)).toEqual([
      'capture/request',
      'apply/scan-request',
    ]);
    expect(executeScript.mock.calls[0]?.[0].files).toEqual(['/capture-content.js']);

    expect(await click('state', 2)).toMatchObject({
      applied: true,
      fontNotice: 'Fallback for Fixture Face',
    });
    expect(await click('revert', 2)).toMatchObject({ applied: false, severity: 'success' });
    expect(removeCSS).toHaveBeenCalledWith(css);
    expect(local.snapshot()).toEqual({});
    expect(await session.get('typeover.workflow.capture')).toHaveProperty(
      'typeover.workflow.capture',
    );
  });

  it('refuses popup commands from a content script or a malformed tab ID', async () => {
    const { handler, executeScript } = setup();
    const copy = { type: 'workflow/request', action: 'copy', tabId: 1 };
    expect(
      await handleInboundMessage(copy, { id: 'typeover', url: SOURCE }, handler),
    ).toMatchObject({ type: 'error' });
    expect(
      await handleInboundMessage({ ...copy, tabId: 0.5 }, { id: 'typeover', url: POPUP }, handler),
    ).toMatchObject({ type: 'error' });
    expect(executeScript).not.toHaveBeenCalled();
  });

  it.each([
    'about:blank',
    'chrome://extensions',
    'file:///tmp/a.html',
    'https://chromewebstore.google.com/detail/test',
    'https://chrome.google.com/webstore',
    'https://addons.mozilla.org/en-US/firefox/',
    'https://example.org/a.PDF?download=1',
    'not-a-url',
    undefined,
  ])('does not offer injection on %s', (url) => {
    expect(supportedUrl(url)).toBeNull();
  });

  it('supports a local development port and ordinary HTTPS pages', () => {
    expect(supportedUrl('http://localhost:5173/docs')?.host).toBe('localhost:5173');
    expect(supportedUrl('https://example.org')?.host).toBe('example.org');
  });
});

describe('capture-time font decisions', () => {
  it('uses the canonical free substitute while keeping the source family name in the summary', async () => {
    const fetchStylesheet = vi.fn().mockResolvedValue({
      url: 'https://fonts.googleapis.com/css2?family=Arimo',
      css: '@font-face {font-family: Arimo;}',
      faceCount: 1,
    });
    const prepared = await prepareCapture(
      testCapture({ ...ORIGIN_FONT, family: 'Arial' }),
      fetchStylesheet,
    );
    expect(fetchStylesheet).toHaveBeenCalledWith(
      { family: 'Arimo', weight: 400, style: 'normal' },
      undefined,
    );
    expect(prepared.capture.tokens.typography[0]).toMatchObject({
      family: 'Arial',
      stack: ['Arimo', 'Arial', 'sans-serif'],
    });
    expect(prepared.faces[0]).toMatchObject({ substitute: true, fallback: false });
  });

  it.each([
    ['Inter', 'Inter', false],
    ['Arial', 'Arimo', true],
  ])(
    'uses an approved provider face for %s when the source stylesheet is opaque',
    async (family, expected, substitute) => {
      const capture = testCapture({ ...ORIGIN_FONT, family });
      const fetchStylesheet = vi.fn().mockResolvedValue({
        url: `https://fonts.googleapis.com/css2?family=${expected}`,
        css: `@font-face {font-family: ${expected};}`,
        faceCount: 1,
        originalBase64: 'd09GMgAAAAA=',
      });
      const store = vi.fn();
      const prepared = await prepareCapture({ ...capture, fonts: [] }, fetchStylesheet, store);

      expect(fetchStylesheet).toHaveBeenCalledWith(
        { family: expected, weight: 400, style: 'normal' },
        undefined,
      );
      expect(store).not.toHaveBeenCalled();
      expect(prepared.faces[0]).toMatchObject({
        face: { family: expected },
        substitute,
        fallback: false,
      });
      expect(prepared.faces[0]?.fromCatalogue).toBe(substitute ? undefined : true);
    },
  );

  it('puts verified original bytes in the broker and keeps them out of capture metadata', async () => {
    const originalUrl = 'https://fonts.gstatic.com/s/inter/v1/font.woff2';
    const originalBase64 = 'd09GMgAAAAA=';
    const fetchStylesheet = vi.fn().mockResolvedValue({
      url: 'https://fonts.googleapis.com/css2?family=Inter',
      css: '@font-face {font-family: Inter;}',
      faceCount: 1,
      originalBase64,
    });
    const store = vi.fn().mockResolvedValue(true);
    const prepared = await prepareCapture(
      testCapture({ ...ORIGIN_FONT, family: 'Inter', origin: 'google', sourceUrl: originalUrl }),
      fetchStylesheet,
      store,
    );
    expect(fetchStylesheet).toHaveBeenCalledWith(
      { family: 'Inter', weight: 400, style: 'normal' },
      originalUrl,
    );
    expect(store).toHaveBeenCalledWith(expect.any(String), 'body', originalBase64);
    expect(prepared.capture.fonts.at(-1)?.transfer.kind).toBe('bytes');
    expect(prepared.stylesheets).toEqual([]);
    expect(JSON.stringify(prepared)).not.toContain(originalBase64);
  });
});

const CAPTURE_KEY = 'typeover.workflow.capture';
const completeScan = {
  type: 'apply/scan-response',
  ok: true,
  rules: [],
  iconElements: 0,
  preservedElements: 0,
  truncated: false,
};

function knownInter() {
  const capture = testCapture({ ...ORIGIN_FONT, family: 'Inter', origin: 'google' });
  const face = { family: 'Inter', weight: 400, style: 'normal' };
  const sheet =
    "@font-face { font-family: 'Inter'; src: url(https://fonts.gstatic.com/s/inter/v2/test.woff2) format('woff2'); }";
  return {
    capture,
    stylesheets: [sheet],
    faces: [{ role: 'body', sourceFamily: 'Inter', face, substitute: false, fallback: false }],
  };
}

describe('apply guards and retries', () => {
  it('covers a missing capture and a closed or inactive destination', async () => {
    const { click, tabs, executeScript } = setup();
    expect(await click('apply', 2)).toMatchObject({ message: expect.stringContaining('Copy') });
    const target = tabs.get(2);
    if (!target) throw new Error('Missing fixture tab');
    tabs.set(2, { ...target, active: false });
    expect(await click('state', 2)).toMatchObject({ applied: false, currentHost: null });
    tabs.delete(2);
    await expect(click('apply', 2)).resolves.toMatchObject({ currentHost: null });
    expect(executeScript).not.toHaveBeenCalled();
  });

  it('refuses a destination that navigates while the icon scan is in progress', async () => {
    const { click, tabs, insertCSS, sendMessage } = setup();
    await click('copy', 1);
    sendMessage.mockImplementationOnce(() => {
      tabs.set(2, { id: 2, url: 'http://localhost:4173/other', active: true });
      return completeScan;
    });
    expect(await click('apply', 2)).toMatchObject({ severity: 'error', applied: false });
    expect(insertCSS).not.toHaveBeenCalled();
  });

  it('refuses a destination that reloads at the same URL during an icon scan', async () => {
    const { click, documentTokens, insertCSS, sendMessage } = setup();
    await click('copy', 1);
    sendMessage.mockImplementationOnce(() => {
      documentTokens.set(2, 'reloaded-document');
      return completeScan;
    });

    expect(await click('apply', 2)).toMatchObject({ severity: 'error', applied: false });
    expect(insertCSS).not.toHaveBeenCalled();
  });

  it('keeps the previous capture when Copy loses access to a new page', async () => {
    const { click, executeScript } = setup();
    await click('copy', 1);
    executeScript.mockRejectedValueOnce(new Error('Lost access'));
    expect(await click('copy', 1)).toMatchObject({
      severity: 'error',
      capture: { sourceHost: 'reference.test' },
    });
  });

  it('does not overwrite the previous capture with a different document response', async () => {
    const { click, sendMessage } = setup();
    await click('copy', 1);
    const capture = testCapture(ORIGIN_FONT);
    sendMessage.mockResolvedValueOnce({
      type: 'capture/response',
      ok: true,
      capture: { ...capture, source: { ...capture.source, origin: 'https://other.test' } },
    });
    expect(await click('copy', 1)).toMatchObject({
      severity: 'info',
      capture: { sourceHost: 'reference.test' },
    });
  });

  it('checks a changed target after injection before reading the page', async () => {
    const { click, executeScript, sendMessage, tabs } = setup();
    executeScript.mockImplementationOnce(async () => {
      tabs.set(1, { active: false, id: 1, url: SOURCE });
      return [];
    });
    expect(await click('copy', 1)).toMatchObject({ severity: 'error', capture: null });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it.each([
    { ...completeScan, truncated: true },
    { ...completeScan, iconElements: 2, preservedElements: 1 },
  ])('skips a preview if icon preservation cannot cover the page', async (scan) => {
    const { click, sendMessage, insertCSS } = setup();
    await click('copy', 1);
    sendMessage.mockResolvedValueOnce(scan);
    expect(await click('apply', 2)).toMatchObject({
      severity: 'error',
      applied: false,
      message: expect.stringContaining('icons'),
    });
    expect(insertCSS).not.toHaveBeenCalled();
  });

  it('retries without the imported family when the target blocks the stylesheet', async () => {
    const { click, session, executeScript, insertCSS, removeCSS } = setup();
    await session.set({ [CAPTURE_KEY]: knownInter() });
    executeScript.mockResolvedValueOnce([]).mockResolvedValueOnce([{ result: [false] }]);
    expect(await click('apply', 2)).toMatchObject({
      applied: true,
      fontNotice: 'Fallback for Inter',
    });
    expect(insertCSS).toHaveBeenCalledTimes(2);
    expect(removeCSS).toHaveBeenCalledWith(insertCSS.mock.calls[0]?.[0]);
    expect(insertCSS.mock.calls[1]?.[0].css).not.toContain('font-family: "Inter" !important');
    expect(insertCSS.mock.calls[1]?.[0].css).toContain('font-size: 20px');
    await click('revert', 2);
    expect(removeCSS).toHaveBeenLastCalledWith(insertCSS.mock.calls[1]?.[0]);
  });

  it.each([false, true])(
    'reports a verified canonical font or substitute, substitute=%s',
    async (substitute) => {
      const { click, session, executeScript, insertCSS } = setup();
      const prepared = knownInter();
      const faces = prepared.faces.map((plan) => ({
        ...plan,
        substitute,
        sourceFamily: substitute ? 'Original Face' : plan.sourceFamily,
      }));
      await session.set({ [CAPTURE_KEY]: { ...prepared, faces } });
      executeScript.mockResolvedValueOnce([]).mockResolvedValueOnce([{ result: [true] }]);
      expect(await click('apply', 2)).toMatchObject({
        applied: true,
        fontNotice: substitute ? 'Substitute: Inter for Original Face' : 'Loaded Inter',
      });
      expect(insertCSS).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps a failed Revert actionable so it can be retried', async () => {
    const { click, removeCSS } = setup();
    await click('copy', 1);
    await click('apply', 2);
    removeCSS.mockRejectedValueOnce(new Error('Transient'));
    expect(await click('revert', 2)).toMatchObject({ applied: true, severity: 'error' });
    expect(await click('revert', 2)).toMatchObject({ applied: false, severity: 'success' });
  });

  it.each([
    { capture: {} },
    { stylesheets: 'old-css' },
    { stylesheets: Array(9).fill('') },
    { stylesheets: [null] },
    { faces: null },
    { faces: Array(6).fill(null) },
    { faces: [null] },
    { faces: [{ role: 400 }] },
    { faces: [{ role: 'body', sourceFamily: 'Inter', substitute: 'no' }] },
    { faces: [{ role: 'body', sourceFamily: 'Inter', substitute: false, fallback: 0 }] },
    {
      faces: [{ role: 'body', sourceFamily: 'Inter', substitute: false, fallback: false, face: 1 }],
    },
    {
      faces: [
        {
          role: 'body',
          sourceFamily: 'Inter',
          substitute: false,
          fallback: false,
          face: { family: 'Inter' },
        },
      ],
    },
    {
      faces: [
        {
          role: 'body',
          sourceFamily: 'Inter',
          substitute: false,
          fallback: false,
          face: { family: 'Inter', weight: 400, style: 'oblique' },
        },
      ],
    },
  ])('drops a malformed session capture instead of applying it', async (values) => {
    const { click, session, insertCSS } = setup();
    await session.set({ [CAPTURE_KEY]: { ...knownInter(), ...values } });
    expect(await click('apply', 2)).toMatchObject({ capture: null, applied: false });
    expect(insertCSS).not.toHaveBeenCalled();
  });
});

it.each([
  ['Opaque Web Font', true],
  ['system-ui', false],
])(
  'separates unknown named fonts from CSS generics when origin cannot be read',
  async (family, fallback) => {
    const capture = testCapture({ ...ORIGIN_FONT, family });
    const fetchStylesheet = vi.fn();
    const prepared = await prepareCapture({ ...capture, fonts: [] }, fetchStylesheet);
    expect(prepared.faces[0]).toMatchObject({ face: null, fallback });
    expect(fetchStylesheet).not.toHaveBeenCalled();
  },
);
