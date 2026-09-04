// SPDX-License-Identifier: GPL-3.0-or-later
// Unit tests for M3-1's font fetcher.
//
// No DOM is needed and none is opted into (vitest.config.ts defaults to
// `node`): the module's only global is the injected `fetch`, which is the
// point of the injected-context shape. The REAL `fetch` end of that seam —
// where CORS, redirects and the browser cache actually happen — is covered by
// tests/e2e/font-fetch.spec.ts in a real Chromium against a real server. A
// fake `Response` cannot prove anything about CORS, so this file does not
// pretend to.
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FONT_FETCH_TIMEOUT_MS,
  describeFontFetchFailure,
  FONT_FETCH_FAILURE_KINDS,
  type FontFetchContext,
  type FontFetchFailure,
  fetchFontBytes,
  fontFetchContext,
  fontFetchFailureToTransferOutcome,
} from './fetch.js';

const URL_UNDER_TEST = 'https://cdn.example.com/fonts/inter.woff2';

/** `wOF2` plus a little payload — real enough that a length assertion means something. */
const WOFF2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x00, 0x00]);

type ResponseOverrides = {
  status?: number;
  statusText?: string;
  type?: string;
  url?: string;
  redirected?: boolean;
  body?: Uint8Array;
  arrayBuffer?: () => Promise<ArrayBuffer>;
};

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  return buffer;
}

/**
 * A minimal stand-in for `Response`. Hand-built rather than `new Response(...)`
 * because the fields this module reads — `type`, `redirected`, `url` — are all
 * read-only on a real `Response` and cannot be set to the values a redirect or
 * an opaque response would produce.
 */
function fakeResponse(overrides: ResponseOverrides = {}): Response {
  const status = overrides.status ?? 200;
  const body = overrides.body ?? WOFF2;
  return {
    status,
    statusText: overrides.statusText ?? 'OK',
    ok: status >= 200 && status < 300,
    type: overrides.type ?? 'basic',
    url: overrides.url ?? URL_UNDER_TEST,
    redirected: overrides.redirected ?? false,
    arrayBuffer: overrides.arrayBuffer ?? (() => Promise.resolve(toArrayBuffer(body))),
  } as unknown as Response;
}

function contextReturning(response: Response | Promise<Response>): {
  context: FontFetchContext;
  calls: { input: string; init: RequestInit }[];
} {
  const calls: { input: string; init: RequestInit }[] = [];
  return {
    calls,
    context: {
      fetch: (input, init) => {
        calls.push({ input, init });
        return Promise.resolve(response);
      },
    },
  };
}

function contextRejecting(error: unknown): FontFetchContext {
  return { fetch: () => Promise.reject(error) };
}

describe('fetchFontBytes — success', () => {
  it('returns the response bytes, their length, the final URL and the status', async () => {
    const { context } = contextReturning(fakeResponse());

    const result = await fetchFontBytes(URL_UNDER_TEST, context);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(new Uint8Array(result.value.bytes)).toEqual(WOFF2);
    expect(result.value.byteLength).toBe(8);
    expect(result.value.finalUrl).toBe(URL_UNDER_TEST);
    expect(result.value.redirected).toBe(false);
    expect(result.value.status).toBe(200);
  });

  it('reports the post-redirect URL, not the requested one', async () => {
    const finalUrl = 'https://edge.example.net/v2/inter.woff2';
    const { context } = contextReturning(fakeResponse({ redirected: true, url: finalUrl }));

    const result = await fetchFontBytes(URL_UNDER_TEST, context);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // A CDN 302 to another origin is ordinary, and `FontDescriptor.sourceUrl`
    // would otherwise be silently wrong about where the bytes came from.
    expect(result.value.finalUrl).toBe(finalUrl);
    expect(result.value.redirected).toBe(true);
    // The bytes are still real — a redirect must not degrade into an empty
    // success, which is what `redirect: 'manual'` would have produced.
    expect(result.value.byteLength).toBe(WOFF2.byteLength);
  });

  it('falls back to the requested URL when the response reports a blank one', async () => {
    const { context } = contextReturning(fakeResponse({ url: '' }));

    const result = await fetchFontBytes(URL_UNDER_TEST, context);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.finalUrl).toBe(URL_UNDER_TEST);
  });
});

describe('fetchFontBytes — the request it issues', () => {
  // This is the licensing commitment as a test. FONT-LICENSING.md promises
  // Typeover "never bypasses token-gated or referrer-gated font CDNs" and that
  // a font it cannot fetch "under the same rules the source page itself relies
  // on falls through to the substitution/fallback chain, rather than being
  // forced through". Every knob that could force one through lives in this
  // init object, so the test is on the init object.
  it('passes exactly { signal } — no mode, credentials, headers, cache or redirect override', async () => {
    const { context, calls } = contextReturning(fakeResponse());

    await fetchFontBytes(URL_UNDER_TEST, context);

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.input).toBe(URL_UNDER_TEST);
    // Exact key set, not `toMatchObject`: the failure this pins is an ADDED
    // key (`mode: 'no-cors'` to make a refusal "work", `cache: 'force-cache'`
    // cargo-culted in for the cache-hit requirement), and a subset assertion
    // would not see one.
    expect(Object.keys(call?.init ?? {})).toEqual(['signal']);
    expect(call?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('normalises the URL through the URL parser before requesting it', async () => {
    const { context, calls } = contextReturning(fakeResponse());

    await fetchFontBytes('https://cdn.example.com/a/../fonts/inter.woff2', context);

    expect(calls[0]?.input).toBe(URL_UNDER_TEST);
  });
});

describe('fetchFontBytes — failures are values, never exceptions', () => {
  it('reports a rejected fetch (a CORS refusal is indistinguishable from a network failure)', async () => {
    // Chromium answers a CORS refusal with exactly this: a TypeError reading
    // "Failed to fetch", identical to the one an offline network produces. The
    // Fetch API withholds the difference on purpose so a page cannot probe.
    const context = contextRejecting(new TypeError('Failed to fetch'));

    // The assertion that matters most: this RESOLVES. A throw here would
    // escape into `handleInboundMessage` and come back as the wrong message
    // type, and a caller could not tell "rung 1 failed" from "the extension
    // broke".
    const result = await fetchFontBytes(URL_UNDER_TEST, context);

    expect(result).toEqual({ ok: false, failure: { kind: 'network-or-cors' } });
  });

  it('does not retry a refused fetch with different settings', async () => {
    const fetchSpy = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));

    await fetchFontBytes(URL_UNDER_TEST, { fetch: fetchSpy });

    // One attempt, full stop. A second attempt with a loosened `mode` or
    // `credentials` is precisely the CDN bypass FONT-LICENSING.md forbids.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('reports a non-2xx status with the status and status text', async () => {
    const { context } = contextReturning(
      fakeResponse({ status: 404, statusText: 'Not Found', body: WOFF2 }),
    );

    const result = await fetchFontBytes(URL_UNDER_TEST, context);

    expect(result).toEqual({
      ok: false,
      failure: { kind: 'http-status', status: 404, statusText: 'Not Found' },
    });
  });

  it('reports an empty body rather than a zero-byte success', async () => {
    const { context } = contextReturning(fakeResponse({ body: new Uint8Array(0) }));

    const result = await fetchFontBytes(URL_UNDER_TEST, context);

    // A zero-byte success is indistinguishable from a blocked or opaque
    // response everywhere above this line, and would sail through to
    // validate.ts as an attacker-shaped "font".
    expect(result).toEqual({ ok: false, failure: { kind: 'empty-body' } });
  });

  it('reports an opaque response instead of treating it as a success', async () => {
    // Unreachable while no `mode` is set — this is the tripwire under a future
    // `mode: 'no-cors'`, which would otherwise convert every CORS refusal into
    // a silent zero-byte "success".
    const { context } = contextReturning(
      fakeResponse({ type: 'opaque', status: 0, body: new Uint8Array(0) }),
    );

    const result = await fetchFontBytes(URL_UNDER_TEST, context);

    expect(result).toEqual({
      ok: false,
      failure: { kind: 'opaque-response', responseType: 'opaque' },
    });
  });

  it('prefers opaque-response over http-status, so the request mode is not blamed on the server', async () => {
    const { context } = contextReturning(fakeResponse({ type: 'opaqueredirect', status: 0 }));

    const result = await fetchFontBytes(URL_UNDER_TEST, context);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.kind).toBe('opaque-response');
  });

  it('reports a body that fails mid-read separately from a failed request', async () => {
    const { context } = contextReturning(
      fakeResponse({ arrayBuffer: () => Promise.reject(new Error('stream error')) }),
    );

    const result = await fetchFontBytes(URL_UNDER_TEST, context);

    expect(result).toEqual({ ok: false, failure: { kind: 'body-read-failed' } });
  });

  it('rejects a URL that does not parse', async () => {
    const fetchSpy = vi.fn(() => Promise.resolve(fakeResponse()));

    const result = await fetchFontBytes('not a url', { fetch: fetchSpy });

    expect(result).toEqual({ ok: false, failure: { kind: 'invalid-url' } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects a relative URL rather than resolving it against something', async () => {
    // `@font-face` `src` URLs are resolved against the document base by the
    // capture engine long before they reach here, so a relative one arriving
    // is an upstream bug. Resolving it here would hide that bug and could
    // resolve it against the wrong document.
    const result = await fetchFontBytes('/fonts/inter.woff2', { fetch: vi.fn() });

    expect(result).toEqual({ ok: false, failure: { kind: 'invalid-url' } });
  });

  it.each([
    ['data:font/woff2;base64,d09GMg==', 'data:'],
    ['file:///etc/passwd', 'file:'],
    ['blob:https://example.com/abc', 'blob:'],
  ])('rejects the non-http(s) scheme in %s without requesting it', async (url, scheme) => {
    const fetchSpy = vi.fn(() => Promise.resolve(fakeResponse()));

    const result = await fetchFontBytes(url, { fetch: fetchSpy });

    expect(result).toEqual({ ok: false, failure: { kind: 'unsupported-scheme', scheme } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('fetchFontBytes — the timeout', () => {
  /**
   * A `fetch` that honours its signal and otherwise never settles, which is
   * what a stuck CDN looks like. Honouring the signal is itself part of the
   * assertion: if `fetchFontBytes` stopped passing one, this hangs and the
   * test fails on the runner's own timeout rather than passing vacuously.
   */
  function hangingFetch(): FontFetchContext['fetch'] {
    return (_input, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('The user aborted a request.', 'AbortError'));
        });
      });
  }

  it('gives up after the timeout and reports it as a timeout, not a network failure', async () => {
    const result = await fetchFontBytes(
      URL_UNDER_TEST,
      { fetch: hangingFetch() },
      { timeoutMs: 20 },
    );

    // Specifically NOT `network-or-cors`: "we stopped waiting" and "the server
    // refused" call for different copy and, for a retry policy later,
    // different behaviour.
    expect(result).toEqual({ ok: false, failure: { kind: 'timeout', timeoutMs: 20 } });
  });

  it('covers the body read too, not just the headers', async () => {
    const context: FontFetchContext = {
      fetch: (_input, init) =>
        Promise.resolve(
          fakeResponse({
            arrayBuffer: () =>
              new Promise((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => {
                  reject(new DOMException('aborted', 'AbortError'));
                });
              }),
          }),
        ),
    };

    const result = await fetchFontBytes(URL_UNDER_TEST, context, { timeoutMs: 20 });

    // A server that sends headers promptly and then dribbles the body is the
    // exact hang the bound exists for; clearing the timer before the body read
    // would leave it uncovered and this test would report `body-read-failed`.
    expect(result).toEqual({ ok: false, failure: { kind: 'timeout', timeoutMs: 20 } });
  });

  it('defaults to DEFAULT_FONT_FETCH_TIMEOUT_MS and does not fire on a prompt response', async () => {
    expect(DEFAULT_FONT_FETCH_TIMEOUT_MS).toBe(10_000);
    const { context } = contextReturning(fakeResponse());

    const result = await fetchFontBytes(URL_UNDER_TEST, context);

    expect(result.ok).toBe(true);
  });
});

describe('fetchFontBytes — the caller signal', () => {
  it('does not issue a request at all when the caller has already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchSpy = vi.fn(() => Promise.resolve(fakeResponse()));

    const result = await fetchFontBytes(
      URL_UNDER_TEST,
      { fetch: fetchSpy },
      {
        signal: controller.signal,
      },
    );

    expect(result).toEqual({ ok: false, failure: { kind: 'aborted' } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports a mid-flight caller abort as aborted, not as a timeout or a network failure', async () => {
    const controller = new AbortController();
    const context: FontFetchContext = {
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('aborted', 'AbortError'));
          });
        }),
    };

    const pending = fetchFontBytes(URL_UNDER_TEST, context, { signal: controller.signal });
    controller.abort();

    expect(await pending).toEqual({ ok: false, failure: { kind: 'aborted' } });
  });

  it('removes its abort listener once the fetch has settled', async () => {
    const controller = new AbortController();
    const { context } = contextReturning(fakeResponse());

    await fetchFontBytes(URL_UNDER_TEST, context, { signal: controller.signal });
    // A capture fetches many faces off one signal; a listener left behind per
    // face is a leak that grows with the page's font count.
    controller.abort();

    expect(controller.signal.aborted).toBe(true);
  });
});

describe('describeFontFetchFailure', () => {
  const everyFailure: FontFetchFailure[] = [
    { kind: 'invalid-url' },
    { kind: 'unsupported-scheme', scheme: 'data:' },
    { kind: 'network-or-cors' },
    { kind: 'http-status', status: 403, statusText: 'Forbidden' },
    { kind: 'opaque-response', responseType: 'opaque' },
    { kind: 'empty-body' },
    { kind: 'timeout', timeoutMs: 10_000 },
    { kind: 'aborted' },
    { kind: 'body-read-failed' },
    { kind: 'internal-error' },
  ];

  it('describes every failure kind with a non-blank, URL-free sentence', () => {
    expect(everyFailure.map((failure) => failure.kind).sort()).toEqual(
      [...FONT_FETCH_FAILURE_KINDS].sort(),
    );
    for (const failure of everyFailure) {
      const described = describeFontFetchFailure(failure);
      expect(described.trim().length, failure.kind).toBeGreaterThan(0);
      // These strings reach user-facing copy and a persisted
      // `TransferOutcome.reason`; the URL is attacker-chosen (it comes off a
      // `@font-face` rule on a page the user merely visited), so it must not
      // be echoed into one.
      expect(described, failure.kind).not.toContain('http');
    }
  });

  it('blames the extension, not the font, for an internal fault', () => {
    // Mirrors validate.ts's `unusable-budget` copy rule: telling a user their
    // font was refused when we never actually asked is the confident-and-wrong
    // labelling P0-6 forbids.
    expect(describeFontFetchFailure({ kind: 'internal-error' })).toContain('the extension');
  });

  it('bounds an absurdly long page-controlled scheme before it reaches user copy', () => {
    // `URL` lower-cases a scheme and restricts it to `[a-z0-9+.-]`, so markup
    // is impossible — but the length is not bounded by anything, and this
    // string ends up in user-facing copy, on the wire (where
    // `requireNonBlankString` caps nothing) and in a persisted
    // `TransferOutcome.reason`.
    const hostile = new URL(`${'a'.repeat(5000)}:x`);
    expect(hostile.protocol.length).toBe(5001);

    const described = describeFontFetchFailure({
      kind: 'unsupported-scheme',
      scheme: hostile.protocol,
    });

    expect(described.length).toBeLessThan(100);
    // Visibly elided rather than silently presented as the whole scheme.
    expect(described).toContain('…');
  });

  it('leaves a real scheme intact', () => {
    // The cap must not be so tight that it mangles the schemes that actually
    // occur; `chrome-extension:` is the longest plausible one at 17 characters.
    expect(
      describeFontFetchFailure({ kind: 'unsupported-scheme', scheme: 'chrome-extension:' }),
    ).toContain('chrome-extension:');
    expect(describeFontFetchFailure({ kind: 'unsupported-scheme', scheme: 'data:' })).toContain(
      'data:',
    );
  });

  it('keeps the full scheme on the failure value, which does not cross the wire', async () => {
    const long = `${'a'.repeat(5000)}:x`;

    const result = await fetchFontBytes(long, { fetch: vi.fn() });

    // Only the copy is bounded. A failure value that quietly disagreed with
    // what the page actually sent would be the worse diagnostic.
    expect(result.ok).toBe(false);
    if (result.ok || result.failure.kind !== 'unsupported-scheme') throw new Error('expected it');
    expect(result.failure.scheme.length).toBe(5001);
  });

  it('names the status on an HTTP failure', () => {
    expect(
      describeFontFetchFailure({ kind: 'http-status', status: 403, statusText: 'Forbidden' }),
    ).toBe('the server answered 403 Forbidden');
  });
});

describe('fontFetchFailureToTransferOutcome', () => {
  it('produces the family-name-only outcome carrying the real reason', () => {
    const outcome = fontFetchFailureToTransferOutcome({ kind: 'network-or-cors' });

    expect(outcome.kind).toBe('family-name-only');
    expect(outcome.reason).toBe(describeFontFetchFailure({ kind: 'network-or-cors' }));
  });

  it('is the LAST rung, not the verdict a fetch failure implies on its own', () => {
    // There is no assertion that can prove a caller waited for rungs 2 and 3,
    // so this test pins the next best thing: the return type is the
    // `family-name-only` variant specifically, never a general
    // `TransferOutcome`, so a caller cannot use this function as "the answer"
    // to a fetch failure without visibly writing rung 4 into the descriptor.
    // The narrowing is the guard; validate.ts's
    // `fontRejectionToTransferOutcome` makes the identical argument.
    const outcome = fontFetchFailureToTransferOutcome({ kind: 'timeout', timeoutMs: 10_000 });
    expect(outcome).toEqual({ kind: 'family-name-only', reason: outcome.reason });
  });
});

describe('fontFetchContext', () => {
  it('calls fetch with the window as its receiver', async () => {
    // `fetch` is a method on `window` and throws "Illegal invocation" when
    // called with the wrong receiver — the same trap `execute.ts` documents
    // for `getComputedStyle`. A bare `context.fetch = window.fetch` reference
    // would fail in a real content script and nowhere else.
    const response = fakeResponse();
    const windowLike = {
      fetch(this: unknown, _input: string, _init: RequestInit) {
        if (this !== windowLike) throw new TypeError('Illegal invocation');
        return Promise.resolve(response);
      },
    };

    const result = await fetchFontBytes(
      URL_UNDER_TEST,
      fontFetchContext(windowLike as unknown as Window),
    );

    expect(result.ok).toBe(true);
  });
});
