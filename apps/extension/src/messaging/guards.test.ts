// SPDX-License-Identifier: GPL-3.0-or-later
import type { Capture } from '@typeover/core';
import { describe, expect, it } from 'vitest';
import { installFakeChrome } from '../test/chrome-mock.js';
import { handleInboundMessage, parseTypeoverMessage, registerMessageRouter } from './guards.js';
import type { TypeoverMessage } from './protocol.js';

const validCapture: Capture = {
  version: 1,
  source: { origin: 'https://example.com', title: 'Example', capturedAt: 1_710_000_000_000 },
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
  fonts: [
    {
      id: 'inter-400-normal',
      family: 'Inter',
      weight: 400,
      style: 'normal',
      origin: 'google',
      sourceUrl: 'https://fonts.gstatic.com/inter.woff2',
      format: 'woff2',
      isIconFont: false,
      commercial: null,
      transfer: { kind: 'bytes' },
    },
  ],
  scale: [{ size: 16, lineHeight: 1.5, letterSpacing: 0 }],
  assets: {},
};

/** A complete `ApplyReport`. Every field is required, so a partial one is a parse failure. */
const APPLY_REPORT = {
  cssLength: 512,
  fontFaces: 2,
  droppedFaces: 0,
  ladderLevels: 5,
  iconRules: 1,
  iconElements: 4,
  iconScanTruncated: false,
  replacedPriorApply: false,
};

describe('parseTypeoverMessage — valid messages', () => {
  it.each<[string, unknown, TypeoverMessage]>([
    ['capture/request', { type: 'capture/request' }, { type: 'capture/request' }],
    [
      'capture/response ok:true',
      { type: 'capture/response', ok: true, capture: validCapture },
      { type: 'capture/response', ok: true, capture: validCapture },
    ],
    [
      'capture/response ok:false',
      { type: 'capture/response', ok: false, error: { code: 'internal-error', message: 'boom' } },
      { type: 'capture/response', ok: false, error: { code: 'internal-error', message: 'boom' } },
    ],
    [
      'apply/request',
      { type: 'apply/request', libraryEntryId: 'abc', targetTabId: 7 },
      { type: 'apply/request', libraryEntryId: 'abc', targetTabId: 7 },
    ],
    [
      'apply/response ok:true',
      { type: 'apply/response', ok: true, tabId: 7, report: APPLY_REPORT },
      { type: 'apply/response', ok: true, tabId: 7, report: APPLY_REPORT },
    ],
    ['apply/scan-request', { type: 'apply/scan-request' }, { type: 'apply/scan-request' }],
    [
      'apply/scan-response ok:true',
      {
        type: 'apply/scan-response',
        ok: true,
        rules: [{ selector: '.fa', stack: ['Font Awesome 6 Free'], weight: 900 }],
        iconElements: 4,
        preservedElements: 4,
        truncated: false,
      },
      {
        type: 'apply/scan-response',
        ok: true,
        rules: [{ selector: '.fa', stack: ['Font Awesome 6 Free'], weight: 900 }],
        iconElements: 4,
        preservedElements: 4,
        truncated: false,
      },
    ],
    [
      'apply/scan-response ok:true with a null weight',
      {
        type: 'apply/scan-response',
        ok: true,
        rules: [{ selector: '.material-icons', stack: ['Material Icons'], weight: null }],
        iconElements: 1,
        preservedElements: 1,
        truncated: true,
      },
      {
        type: 'apply/scan-response',
        ok: true,
        rules: [{ selector: '.material-icons', stack: ['Material Icons'], weight: null }],
        iconElements: 1,
        preservedElements: 1,
        truncated: true,
      },
    ],
    [
      'apply/scan-response ok:false',
      {
        type: 'apply/scan-response',
        ok: false,
        error: { code: 'internal-error', message: 'the scan threw' },
      },
      {
        type: 'apply/scan-response',
        ok: false,
        error: { code: 'internal-error', message: 'the scan threw' },
      },
    ],
    [
      'apply/response ok:false',
      {
        type: 'apply/response',
        ok: false,
        error: { code: 'invalid-capture', message: 'nope', path: 'capture.version' },
      },
      {
        type: 'apply/response',
        ok: false,
        error: { code: 'invalid-capture', message: 'nope', path: 'capture.version' },
      },
    ],
    ['revert/request', { type: 'revert/request', tabId: 3 }, { type: 'revert/request', tabId: 3 }],
    [
      'revert/response ok:true',
      { type: 'revert/response', ok: true, tabId: 3 },
      { type: 'revert/response', ok: true, tabId: 3 },
    ],
    [
      'revert/response ok:false',
      { type: 'revert/response', ok: false, error: { code: 'internal-error', message: 'boom' } },
      { type: 'revert/response', ok: false, error: { code: 'internal-error', message: 'boom' } },
    ],
    [
      'error',
      { type: 'error', error: { code: 'unknown-message-type', message: 'huh' } },
      { type: 'error', error: { code: 'unknown-message-type', message: 'huh' } },
    ],
  ])('accepts a well-formed %s message', (_name, input, expected) => {
    const result = parseTypeoverMessage(input);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(expected);
  });
});

describe('parseTypeoverMessage — malformed and hostile input is rejected, never thrown', () => {
  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['a string', 'capture/request'],
    ['a number', 42],
    ['an array', ['capture/request']],
    ['an empty object (no type)', {}],
    ['a non-string type', { type: 123 }],
    ['an unlisted type', { type: 'apply/exfiltrate' }],
    ['apply/request missing targetTabId', { type: 'apply/request', libraryEntryId: 'abc' }],
    [
      'apply/request with wrong field types',
      { type: 'apply/request', libraryEntryId: 42, targetTabId: 'seven' },
    ],
    ['revert/request missing tabId', { type: 'revert/request' }],
    [
      'capture/response with non-boolean ok',
      { type: 'capture/response', ok: 'yes', capture: validCapture },
    ],
    ['capture/response ok:false missing error', { type: 'capture/response', ok: false }],
    [
      'error message with a malformed nested error',
      { type: 'error', error: { code: 'not-a-real-code', message: 'x' } },
    ],
    // A page-controlled payload attempting to smuggle bytes onto `assets`.
    [
      'capture/response with a hostile capture (non-empty assets)',
      {
        type: 'capture/response',
        ok: true,
        capture: { ...validCapture, assets: { 'inter-400-normal': 'ZmFrZSBieXRlcw==' } },
      },
    ],
  ])('rejects %s without throwing', (_name, input) => {
    expect(() => parseTypeoverMessage(input)).not.toThrow();
    const result = parseTypeoverMessage(input);
    expect(result.ok).toBe(false);
  });

  it('reports unknown-message-type for an unlisted type string', () => {
    const result = parseTypeoverMessage({ type: 'apply/exfiltrate' });
    expect(result).toEqual({
      ok: false,
      error: { code: 'unknown-message-type', message: expect.stringContaining('apply/exfiltrate') },
    });
  });

  it("propagates parseCapture's dotted error path, prefixed with the envelope path, tagged invalid-capture", () => {
    const result = parseTypeoverMessage({
      type: 'capture/response',
      ok: true,
      capture: { ...validCapture, version: 2 },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invalid-capture');
      expect(result.error.path).toBe('message.capture.version');
    }
  });

  it('rejects a capture smuggling bytes onto assets, citing the assets path', () => {
    const result = parseTypeoverMessage({
      type: 'capture/response',
      ok: true,
      capture: { ...validCapture, assets: { 'inter-400-normal': 'ZmFrZSBieXRlcw==' } },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invalid-capture');
      expect(result.error.path).toBe('message.capture.assets');
    }
  });
});

describe('handleInboundMessage', () => {
  it('never throws on malformed raw input, and returns a typed error message', async () => {
    const handler = () => {
      throw new Error('should never be called');
    };
    await expect(handleInboundMessage({ type: 'not-a-real-type' }, {}, handler)).resolves.toEqual({
      type: 'error',
      error: { code: 'unknown-message-type', message: expect.any(String) },
    });
  });

  it('never rejects even when the handler throws synchronously', async () => {
    const handler = () => {
      throw new Error('handler exploded');
    };
    const result = await handleInboundMessage({ type: 'capture/request' }, {}, handler);
    expect(result).toEqual({
      type: 'error',
      error: { code: 'internal-error', message: 'handler exploded' },
    });
  });

  it('never rejects even when the handler returns a rejected promise', async () => {
    const handler = async () => {
      throw new Error('async handler exploded');
    };
    const result = await handleInboundMessage({ type: 'revert/request', tabId: 1 }, {}, handler);
    expect(result).toEqual({
      type: 'error',
      error: { code: 'internal-error', message: 'async handler exploded' },
    });
  });

  it('calls the handler with the parsed, typed message for well-formed input', async () => {
    let received: TypeoverMessage | undefined;
    const handler = (message: TypeoverMessage) => {
      received = message;
      return { type: 'revert/response', ok: true, tabId: 1 } as const;
    };
    const result = await handleInboundMessage({ type: 'revert/request', tabId: 1 }, {}, handler);
    expect(received).toEqual({ type: 'revert/request', tabId: 1 });
    expect(result).toEqual({ type: 'revert/response', ok: true, tabId: 1 });
  });
});

describe('registerMessageRouter — the listener validates before touching the payload', () => {
  it('a malformed message reaches sendResponse as a typed error, and the handler is never invoked', async () => {
    const handles = installFakeChrome();
    let handlerCalled = false;
    registerMessageRouter(() => {
      handlerCalled = true;
      throw new Error('handler must not run for malformed input');
    });

    const listener = handles.messageListeners[0];
    expect(listener).toBeDefined();

    const response = await new Promise<unknown>((resolve) => {
      const returnValue = listener?.({ type: 'apply/exfiltrate' }, {}, resolve);
      expect(returnValue).toBe(true); // keeps the message channel open for the async sendResponse
    });

    expect(handlerCalled).toBe(false);
    expect(response).toEqual({
      type: 'error',
      error: { code: 'unknown-message-type', message: expect.any(String) },
    });
  });

  it('a well-formed message reaches the handler, and its response reaches sendResponse', async () => {
    const handles = installFakeChrome();
    registerMessageRouter((message) => {
      expect(message).toEqual({ type: 'revert/request', tabId: 9 });
      return { type: 'revert/response', ok: true, tabId: 9 };
    });

    const listener = handles.messageListeners[0];
    const response = await new Promise<unknown>((resolve) => {
      listener?.({ type: 'revert/request', tabId: 9 }, {}, resolve);
    });

    expect(response).toEqual({ type: 'revert/response', ok: true, tabId: 9 });
  });
});

describe('parseTypeoverMessage — font/store (M3-4)', () => {
  it('accepts a well-formed store request', () => {
    const result = parseTypeoverMessage({
      type: 'font/store-request',
      faces: [{ fontId: 'inter-400-normal', role: 'body', base64: 'd09GMg==' }],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      type: 'font/store-request',
      faces: [{ fontId: 'inter-400-normal', role: 'body', base64: 'd09GMg==' }],
    });
  });

  it('rejects a face whose role is not one the engine knows', () => {
    const result = parseTypeoverMessage({
      type: 'font/store-request',
      faces: [{ fontId: 'x', role: 'subheading', base64: 'd09GMg==' }],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('invalid-message');
    expect(result.error.path).toBe('message.faces[0].role');
  });

  it('rejects faces that are not an array at all', () => {
    const result = parseTypeoverMessage({ type: 'font/store-request', faces: 'all of them' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.path).toBe('message.faces');
  });

  it('accepts a report whose notice is null, which is what "nothing to tell you" looks like', () => {
    const result = parseTypeoverMessage({
      type: 'font/store-response',
      ok: true,
      report: { stored: ['a'], skipped: [], evicted: [], notice: null },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      type: 'font/store-response',
      ok: true,
      report: { stored: ['a'], skipped: [], evicted: [], notice: null },
    });
  });

  it('accepts a report carrying skips and evictions', () => {
    const result = parseTypeoverMessage({
      type: 'font/store-response',
      ok: true,
      report: {
        stored: [],
        skipped: [{ fontId: 'big', kind: 'quota-exhausted', reason: 'no room' }],
        evicted: ['old'],
        notice: 'one font could not be copied',
      },
    });

    expect(result.ok).toBe(true);
  });

  it('accepts the malformed-payload skip kind', () => {
    const result = parseTypeoverMessage({
      type: 'font/store-response',
      ok: true,
      report: {
        stored: [],
        skipped: [
          { fontId: 'a', kind: 'malformed-payload', reason: 'the font data did not arrive intact' },
        ],
        evicted: [],
        notice: '1 font could not be copied.',
      },
    });

    expect(result.ok).toBe(true);
  });

  it('rejects a skip whose kind is not one the broker produces', () => {
    const result = parseTypeoverMessage({
      type: 'font/store-response',
      ok: true,
      report: {
        stored: [],
        skipped: [{ fontId: 'big', kind: 'because-i-said-so', reason: 'no room' }],
        evicted: [],
        notice: null,
      },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.path).toBe('message.report.skipped[0].kind');
  });

  it('carries a failed store response through as a typed error', () => {
    const result = parseTypeoverMessage({
      type: 'font/store-response',
      ok: false,
      error: { code: 'internal-error', message: 'the broker fell over' },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      type: 'font/store-response',
      ok: false,
      error: { code: 'internal-error', message: 'the broker fell over' },
    });
  });
});

describe('parseTypeoverMessage — font/google (M3-5)', () => {
  it('accepts a well-formed request', () => {
    const result = parseTypeoverMessage({
      type: 'font/google-request',
      family: 'Inter',
      weight: 700,
      style: 'italic',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toEqual({
      type: 'font/google-request',
      family: 'Inter',
      weight: 700,
      style: 'italic',
    });
  });

  it('rejects a style outside @typeover/core’s own set', () => {
    // Validated against core's `FONT_STYLES`, not a copy. A style this build
    // did not know would otherwise reach the URL builder and silently produce
    // an upright face for an oblique request.
    const result = parseTypeoverMessage({
      type: 'font/google-request',
      family: 'Inter',
      weight: 400,
      style: 'oblique',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('invalid-message');
    expect(result.error.path).toBe('message.style');

    // THE CONTROL: the same message with a style core does know is accepted,
    // so the rejection is the VALUE and not the field being checked at all.
    expect(
      parseTypeoverMessage({
        type: 'font/google-request',
        family: 'Inter',
        weight: 400,
        style: 'normal',
      }).ok,
    ).toBe(true);
  });

  it('rejects a blank family and a non-numeric weight', () => {
    for (const [payload, path] of [
      [
        { type: 'font/google-request', family: '   ', weight: 400, style: 'normal' },
        'message.family',
      ],
      [
        { type: 'font/google-request', family: 'Inter', weight: 'bold', style: 'normal' },
        'message.weight',
      ],
    ] as const) {
      const result = parseTypeoverMessage(payload);
      expect(result.ok, path).toBe(false);
      if (result.ok) continue;
      expect(result.error.path, path).toBe(path);
    }
  });

  it('does NOT validate catalogue membership — that is one layer’s decision, not two', () => {
    // A family rung 2 cannot serve is a well-formed MESSAGE. Rejecting it here
    // too would give one input two different verdicts depending on which layer
    // noticed first — the same call `parseFontFetchRequest` makes about URLs.
    const result = parseTypeoverMessage({
      type: 'font/google-request',
      family: 'Nonexistent Grotesk Kowalski',
      weight: 400,
      style: 'normal',
    });
    expect(result.ok).toBe(true);
  });

  it('accepts a well-formed response and rejects an unknown failure kind', () => {
    const ok = parseTypeoverMessage({
      type: 'font/google-response',
      ok: true,
      stylesheet: {
        url: 'https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,400&display=swap',
        css: '@font-face { src: url(https://fonts.gstatic.com/s/x.woff2); }',
        faceCount: 1,
      },
    });
    expect(ok.ok).toBe(true);

    const bad = parseTypeoverMessage({
      type: 'font/google-response',
      ok: false,
      failure: { kind: 'no-such-kind', message: 'x', decidedLocally: true },
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.error.path).toBe('message.failure.kind');

    // THE CONTROL: a kind the loader really emits is accepted.
    expect(
      parseTypeoverMessage({
        type: 'font/google-response',
        ok: false,
        failure: { kind: 'not-in-catalogue', message: 'x', decidedLocally: true },
      }).ok,
    ).toBe(true);
  });

  it('requires decidedLocally, because a caller asserts on it', () => {
    // It is not diagnostics: it is how a caller (and tests/e2e/google-fallback
    // .spec.ts) learns whether a verdict cost egress, which is the property
    // SPEC §8.3 constrains. A missing field defaulting to anything would make
    // that claim unfalsifiable.
    const result = parseTypeoverMessage({
      type: 'font/google-response',
      ok: false,
      failure: { kind: 'not-in-catalogue', message: 'x' },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.path).toBe('message.failure.decidedLocally');
  });
});
