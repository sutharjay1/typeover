// SPDX-License-Identifier: GPL-3.0-or-later
// Unit tests for M3-1's `font/fetch-request` adapter.
import { describe, expect, it, vi } from 'vitest';
import { createCaptureMessageHandler } from '../capture/execute.js';
import { handleInboundMessage, parseTypeoverMessage } from '../messaging/guards.js';
import type { TypeoverMessage } from '../messaging/protocol.js';
import type { FontFetchContext } from './fetch.js';
import { createFontFetchMessageHandler, runFontFetch } from './message.js';

const URL_UNDER_TEST = 'https://cdn.example.com/fonts/inter.woff2';
const WOFF2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00]);

const SENDER = {} as chrome.runtime.MessageSender;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

function contextServing(bytes: Uint8Array, url = URL_UNDER_TEST): FontFetchContext {
  return {
    fetch: () =>
      Promise.resolve({
        status: 200,
        statusText: 'OK',
        ok: true,
        type: 'basic',
        url,
        redirected: false,
        arrayBuffer: () => Promise.resolve(toArrayBuffer(bytes)),
      } as unknown as Response),
  };
}

const refusingContext: FontFetchContext = {
  fetch: () => Promise.reject(new TypeError('Failed to fetch')),
};

describe('runFontFetch', () => {
  it('reports the byte length, the final URL and the leading magic number', async () => {
    const response = await runFontFetch(URL_UNDER_TEST, contextServing(WOFF2));

    expect(response).toEqual({
      type: 'font/fetch-response',
      ok: true,
      report: {
        byteLength: 8,
        finalUrl: URL_UNDER_TEST,
        redirected: false,
        // `wOF2`, hex-encoded — the same inert form `FontRejection` uses for
        // attacker-chosen bytes, and the thing that makes an e2e assertion
        // about real content possible without putting the font on the wire.
        leadingBytesHex: '77 4f 46 32',
      },
    });
  });

  it('reports fewer than four leading bytes when that is all there was', async () => {
    const response = await runFontFetch(
      URL_UNDER_TEST,
      contextServing(new Uint8Array([0x00, 0x01])),
    );

    expect(response).toEqual({
      type: 'font/fetch-response',
      ok: true,
      report: {
        byteLength: 2,
        finalUrl: URL_UNDER_TEST,
        redirected: false,
        leadingBytesHex: '00 01',
      },
    });
  });

  it('carries a refusal on its own ok:false branch, not as a protocol error', async () => {
    const response = await runFontFetch(URL_UNDER_TEST, refusingContext);

    // A CDN refusing us is a request the handler understood perfectly. Calling
    // it a `{ type: 'error' }` would tell the caller the extension is broken
    // when the honest answer is "rung 1 is unavailable, try rung 2".
    expect(response.type).toBe('font/fetch-response');
    expect(response.ok).toBe(false);
    if (response.ok) return;
    expect(response.failure.kind).toBe('network-or-cors');
    expect(response.failure.message.length).toBeGreaterThan(0);
  });

  it('never puts the bytes on the wire', async () => {
    const response = await runFontFetch(URL_UNDER_TEST, contextServing(WOFF2));

    // `chrome.runtime` messaging is JSON, so an ArrayBuffer would arrive as
    // `{}` and a Uint8Array as an object of index keys — a silent, byte-shaped
    // corruption. Base64 (encode.ts, M3-3) is the envelope, and it is not this
    // task's. A round trip through JSON is the honest test of that claim.
    const roundTripped = JSON.parse(JSON.stringify(response)) as typeof response;
    expect(roundTripped).toEqual(response);
    expect(JSON.stringify(response)).not.toContain('bytes');
  });
});

describe('createFontFetchMessageHandler', () => {
  it('answers a font/fetch-request', async () => {
    const handler = createFontFetchMessageHandler(contextServing(WOFF2), () => ({
      type: 'error',
      error: { code: 'internal-error', message: 'unreachable' },
    }));

    const response = await handler({ type: 'font/fetch-request', url: URL_UNDER_TEST }, SENDER);

    expect(response.type).toBe('font/fetch-response');
  });

  it('delegates every other type to the handler it wraps', async () => {
    const seen: TypeoverMessage[] = [];
    const next = vi.fn((message: TypeoverMessage): TypeoverMessage => {
      seen.push(message);
      return { type: 'error', error: { code: 'unknown-message-type', message: 'delegated' } };
    });
    const handler = createFontFetchMessageHandler(contextServing(WOFF2), next);

    await handler({ type: 'revert/request', tabId: 3 }, SENDER);

    expect(next).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([{ type: 'revert/request', tabId: 3 }]);
  });

  it('composes onto the capture handler without swallowing capture/request', async () => {
    // The composition `entrypoints/content.ts` actually installs. The failure
    // it guards against is the wrapper claiming messages it does not own, which
    // would silently disable capture.
    const capture = createCaptureMessageHandler(() => {
      throw new Error('engine unavailable in this test');
    });
    const handler = createFontFetchMessageHandler(contextServing(WOFF2), capture);

    const captureResponse = await handler({ type: 'capture/request' }, SENDER);
    expect(captureResponse.type).toBe('capture/response');

    const unknown = await handler({ type: 'revert/request', tabId: 1 }, SENDER);
    expect(unknown).toEqual({
      type: 'error',
      error: { code: 'unknown-message-type', message: expect.stringContaining('revert/request') },
    });
  });

  it('reports its own bug as internal-error, never as a fact about the font', async () => {
    // `fetchFontBytes` is contracted never to throw (a `fetch` that throws
    // synchronously comes back as an ordinary `network-or-cors` failure, which
    // a separate test pins), so the handler's last-resort catch is only
    // reachable by making it break its contract — here, a body object whose
    // `byteLength` throws when read, which is what an exotic or revoked buffer
    // looks like from the outside. The specific route matters less than the
    // branch: whatever the bug, it must not be reported as a fact about the
    // font. Blaming the font for our own fault is exactly the
    // confident-and-wrong labelling P0-6 forbids.
    const notABuffer = {
      get byteLength(): number {
        throw new TypeError('the buffer is not readable');
      },
    } as unknown as ArrayBuffer;
    const exploding: FontFetchContext = {
      fetch: () =>
        Promise.resolve({
          status: 200,
          statusText: 'OK',
          ok: true,
          type: 'basic',
          url: URL_UNDER_TEST,
          redirected: false,
          arrayBuffer: () => Promise.resolve(notABuffer),
        } as unknown as Response),
    };
    const handler = createFontFetchMessageHandler(exploding, () => {
      throw new Error('unreachable');
    });

    const response = await handler({ type: 'font/fetch-request', url: URL_UNDER_TEST }, SENDER);

    expect(response.type).toBe('font/fetch-response');
    if (response.type !== 'font/fetch-response' || response.ok) throw new Error('expected failure');
    expect(response.failure.kind).toBe('internal-error');
    expect(response.failure.message).toContain('the extension');
  });
});

describe('the wire form survives the guards', () => {
  it.each([
    ['a success', contextServing(WOFF2)],
    ['a refusal', refusingContext],
  ])('%s parses back as a well-formed font/fetch-response', async (_name, context) => {
    const response = await runFontFetch(URL_UNDER_TEST, context);

    // The receiving end runs everything through `parseTypeoverMessage`. A
    // response this project produced that its own guard rejects would turn a
    // reportable outcome into an unreportable one — the worst possible failure
    // on an error path, and the reason `execute.ts` guards its own blank
    // strings.
    const parsed = parseTypeoverMessage(JSON.parse(JSON.stringify(response)));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toEqual(response);
  });

  it('a font/fetch-request round-trips through handleInboundMessage', async () => {
    const handler = createFontFetchMessageHandler(contextServing(WOFF2), () => {
      throw new Error('unreachable');
    });

    const response = await handleInboundMessage(
      { type: 'font/fetch-request', url: URL_UNDER_TEST },
      SENDER,
      handler,
    );

    expect(response).toEqual({
      type: 'font/fetch-response',
      ok: true,
      report: {
        byteLength: 8,
        finalUrl: URL_UNDER_TEST,
        redirected: false,
        leadingBytesHex: '77 4f 46 32',
      },
    });
  });

  it('rejects a font/fetch-request with a blank url at the boundary', () => {
    const parsed = parseTypeoverMessage({ type: 'font/fetch-request', url: '   ' });

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.path).toBe('message.url');
  });

  it('rejects a font/fetch-response carrying an unknown failure kind', () => {
    const parsed = parseTypeoverMessage({
      type: 'font/fetch-response',
      ok: false,
      failure: { kind: 'definitely-not-a-kind', message: 'nope' },
    });

    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.path).toBe('message.failure.kind');
  });
});

describe('the fetch timeout is not settable over the message boundary', () => {
  // The timeout is module policy in `fonts/fetch.ts`, not a request field: a
  // sender that could lengthen it would have a denial-of-service lever on the
  // capture, and a bound added for cost has become an input to correctness
  // three times on this project.
  //
  // That property holds today by TWO independent construction details — the
  // guard's field allow-list, and the handler calling `runFontFetch` with no
  // options argument — either of which could be undone innocently by someone
  // who does not know both are load-bearing. So each gets its own test rather
  // than resting on the coincidence of the other.

  it('detail 1: the guard drops a timeoutMs the sender tried to smuggle in', () => {
    const parsed = parseTypeoverMessage({
      type: 'font/fetch-request',
      url: URL_UNDER_TEST,
      timeoutMs: 600_000,
    });

    expect(parsed.ok).toBe(true);
    // Exact equality, not `toMatchObject`: the failure being pinned is a field
    // that SURVIVES, which a subset assertion would not see.
    if (parsed.ok)
      expect(parsed.value).toEqual({ type: 'font/fetch-request', url: URL_UNDER_TEST });
  });

  it('detail 2: the handler ignores a timeoutMs that reached it anyway', async () => {
    // Handed straight to the handler, bypassing the guard, so this test fails
    // if the handler starts forwarding the field even while the guard still
    // strips it. 1ms is far shorter than the 40ms response below, so a
    // forwarded value would come back as a `timeout` failure instead of bytes.
    const smuggled = {
      type: 'font/fetch-request',
      url: URL_UNDER_TEST,
      timeoutMs: 1,
    } as unknown as TypeoverMessage;
    const slowContext: FontFetchContext = {
      fetch: (_input, init) =>
        new Promise((resolve, reject) => {
          // Honouring the signal is load-bearing, not decoration: a fake that
          // ignored it would resolve at 40ms whatever the timeout was, and
          // this test would pass even against a handler that DID forward the
          // sender's 1ms. (It did, when the fake ignored the signal.)
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
          setTimeout(() => {
            resolve({
              status: 200,
              statusText: 'OK',
              ok: true,
              type: 'basic',
              url: URL_UNDER_TEST,
              redirected: false,
              arrayBuffer: () => Promise.resolve(toArrayBuffer(WOFF2)),
            } as unknown as Response);
          }, 40);
        }),
    };
    const handler = createFontFetchMessageHandler(slowContext, () => {
      throw new Error('unreachable');
    });

    const response = await handler(smuggled, SENDER);

    if (response.type !== 'font/fetch-response' || !response.ok) {
      throw new Error(`the sender's timeout was honoured: ${JSON.stringify(response)}`);
    }
    expect(response.report.byteLength).toBe(8);
  });
});
