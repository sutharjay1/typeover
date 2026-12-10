// SPDX-License-Identifier: GPL-3.0-or-later
// Unit tests for M3-5's Google Fonts loader (rung 2).
//
// No DOM and none opted into: the module's only global is the injected
// `fetch`. The REAL end of that seam — a live cross-origin request, real CSP
// behaviour, and whether the resulting CSS actually paints — is covered by
// tests/e2e/google-fallback.spec.ts in a real Chromium and by
// docs/spikes/2026-09-google-fonts-csp.md. A fake `Response` can prove none
// of that and this file does not pretend to.
//
// What it CAN prove, and what nothing else can, is the property SPEC §8.3
// actually constrains: WHICH INPUTS CAUSE A REQUEST AT ALL. Every "no request
// was made" assertion below is paired, in the same test, with an input that
// does cause one — because a test asserting a fetch did not happen passes
// perfectly well against a module that never fetches anything.
import { describe, expect, it, vi } from 'vitest';
import type { InboundMessageHandler } from '../messaging/guards.js';
import type { TypeoverMessage } from '../messaging/protocol.js';
import {
  createGoogleFontsMessageHandler,
  DEFAULT_GOOGLE_FONTS_TIMEOUT_MS,
  GOOGLE_FONTS_LOAD_FAILURE_KINDS,
  type GoogleFontsContext,
  googleFontsContext,
  loadGoogleFontsStylesheet,
  readVerifiedOriginal,
  runGoogleFontsLoad,
} from './google.js';

/** A family core's catalogue verifies, at a weight and style it has. */
const SERVABLE = { family: 'Inter', weight: 400, style: 'normal' } as const;

/**
 * A response body shaped like the live CSS2 endpoint's — comments naming each
 * `unicode-range` subset, flat `@font-face` blocks, `fonts.gstatic.com/s/…`
 * sources. Trimmed from a real 2026-09-05 response.
 */
const REAL_SHAPED_CSS = `/* latin */
@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 400;
  font-display: swap;
  src: url(https://fonts.gstatic.com/s/inter/v20/aaa.woff2) format('woff2');
  unicode-range: U+0000-00FF;
}
`;

type ResponseOverrides = {
  status?: number;
  statusText?: string;
  body?: string;
  text?: () => Promise<string>;
};

/**
 * A minimal stand-in for `Response`. Hand-built rather than `new Response(…)`
 * so a body-read failure can be modelled — `text()` on a real `Response`
 * cannot be made to reject. Same reasoning as fetch.test.ts's `fakeResponse`.
 */
function fakeResponse(overrides: ResponseOverrides = {}): Response {
  const status = overrides.status ?? 200;
  const body = overrides.body ?? REAL_SHAPED_CSS;
  return {
    status,
    statusText: overrides.statusText ?? 'OK',
    ok: status >= 200 && status < 300,
    text: overrides.text ?? (() => Promise.resolve(body)),
  } as unknown as Response;
}

/** A context whose `fetch` records every call. `calls` is the request counter
 * every "did this cause egress?" assertion below reads. */
function recordingContext(
  respond: (url: string) => Promise<Response> = () => Promise.resolve(fakeResponse()),
): GoogleFontsContext & { calls: { url: string; init: RequestInit }[] } {
  const calls: { url: string; init: RequestInit }[] = [];
  return {
    calls,
    fetch: (url, init) => {
      calls.push({ url, init });
      return respond(url);
    },
  };
}

describe('loadGoogleFontsStylesheet — what does and does not cause a request', () => {
  it('fetches the exact CSS2 URL core built, and returns the sanitised CSS', async () => {
    const context = recordingContext();
    const result = await loadGoogleFontsStylesheet(SERVABLE, context);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(context.calls.length).toBe(1);
    expect(context.calls[0]?.url).toBe(
      'https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,400&display=swap',
    );
    expect(result.value.url).toBe(context.calls[0]?.url);
    expect(result.value.faceCount).toBe(1);
    expect(result.value.css).toContain('https://fonts.gstatic.com/s/inter/v20/aaa.woff2');
  });

  it('makes NO request for a family the catalogue does not verify — and would for one it does', async () => {
    // The whole SPEC §8.3 property, stated as a pair. The first half alone is
    // satisfied by a module that never fetches; the second half is what makes
    // it mean something.
    const refused = recordingContext();
    const refusedResult = await loadGoogleFontsStylesheet(
      { family: 'Nonexistent Grotesk Kowalski', weight: 400, style: 'normal' },
      refused,
    );
    expect(refused.calls.length).toBe(0);
    expect(refusedResult.ok).toBe(false);
    if (refusedResult.ok) return;
    expect(refusedResult.failure.kind).toBe('not-in-catalogue');
    expect(refusedResult.failure.decidedLocally).toBe(true);

    const served = recordingContext();
    await loadGoogleFontsStylesheet(SERVABLE, served);
    expect(served.calls.length).toBe(1);
  });

  it('makes NO request for a weight the family does not have — and would at one it does', async () => {
    // Lato ships 100/300/400/700/900. Same family both times, so the
    // difference is the WEIGHT and not a module that refuses Lato.
    const missing = recordingContext();
    const missingResult = await loadGoogleFontsStylesheet(
      { family: 'Lato', weight: 500, style: 'normal' },
      missing,
    );
    expect(missing.calls.length).toBe(0);
    expect(missingResult.ok).toBe(false);
    if (missingResult.ok) return;
    expect(missingResult.failure.kind).toBe('weight-unavailable');

    const present = recordingContext();
    await loadGoogleFontsStylesheet({ family: 'Lato', weight: 700, style: 'normal' }, present);
    expect(present.calls.length).toBe(1);
  });

  it('makes NO request for an italic a family does not cut — and would for its upright', async () => {
    const italic = recordingContext();
    const italicResult = await loadGoogleFontsStylesheet(
      { family: 'Anton', weight: 400, style: 'italic' },
      italic,
    );
    expect(italic.calls.length).toBe(0);
    expect(italicResult.ok).toBe(false);
    if (italicResult.ok) return;
    expect(italicResult.failure.kind).toBe('italic-unavailable');

    const upright = recordingContext();
    await loadGoogleFontsStylesheet({ family: 'Anton', weight: 400, style: 'normal' }, upright);
    expect(upright.calls.length).toBe(1);
  });

  it('makes no request when the caller has already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const context = recordingContext();
    const result = await loadGoogleFontsStylesheet(SERVABLE, context, {
      signal: controller.signal,
    });
    expect(context.calls.length).toBe(0);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe('aborted');

    // The control: the same request with a live signal does fetch.
    const live = recordingContext();
    await loadGoogleFontsStylesheet(SERVABLE, live, { signal: new AbortController().signal });
    expect(live.calls.length).toBe(1);
  });
});

describe('loadGoogleFontsStylesheet — the request itself', () => {
  it('passes an init containing exactly one key: signal', async () => {
    // Pinned verbatim, the same guard fetch.test.ts puts on rung 1's init. A
    // well-meaning `credentials: 'include'` would send the user's Google
    // cookies to fetch a public stylesheet; a `cache` override would discard
    // the `max-age=86400` that makes a repeat apply free; a `mode` would let
    // an unreadable opaque response look like a success.
    const context = recordingContext();
    await loadGoogleFontsStylesheet(SERVABLE, context);
    expect(Object.keys(context.calls[0]?.init ?? {})).toEqual(['signal']);
  });

  it('sends nothing the caller supplied but the face', async () => {
    // The URL is built by core from its own catalogue, so a caller cannot
    // point this at a host of their choosing. Asserted on the ORIGIN rather
    // than argued.
    const context = recordingContext();
    await loadGoogleFontsStylesheet(
      { family: '  "iNtEr"  ', weight: 700, style: 'italic' },
      context,
    );
    const url = new URL(context.calls[0]?.url ?? '');
    expect(url.origin).toBe('https://fonts.googleapis.com');
    expect(url.pathname).toBe('/css2');
    // Core's canonical spelling, not the caller's — the endpoint is
    // case-sensitive.
    expect(context.calls[0]?.url).toContain('family=Inter:');
  });
});

describe('loadGoogleFontsStylesheet — failures', () => {
  it('reports a readable non-2xx as http-status', async () => {
    const context = recordingContext(() =>
      Promise.resolve(fakeResponse({ status: 500, statusText: 'Internal Server Error' })),
    );
    const result = await loadGoogleFontsStylesheet(SERVABLE, context);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe('http-status');
    expect(result.failure.message).toContain('500');
    expect(result.failure.decidedLocally).toBe(false);
  });

  it('reports a rejected fetch as network-or-cors, not as an exception', async () => {
    const context = recordingContext(() => Promise.reject(new TypeError('Failed to fetch')));
    const result = await loadGoogleFontsStylesheet(SERVABLE, context);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe('network-or-cors');
  });

  it('reports our own timeout distinctly from a caller abort', async () => {
    vi.useFakeTimers();
    try {
      const context: GoogleFontsContext = {
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              reject(new DOMException('Aborted', 'AbortError'));
            });
          }),
      };
      const pending = loadGoogleFontsStylesheet(SERVABLE, context, { timeoutMs: 50 });
      await vi.advanceTimersByTimeAsync(60);
      const result = await pending;
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.kind).toBe('timeout');
      expect(result.failure.message).toContain('0s');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a mid-flight caller abort as aborted', async () => {
    const controller = new AbortController();
    const context: GoogleFontsContext = {
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
          controller.abort();
        }),
    };
    const result = await loadGoogleFontsStylesheet(SERVABLE, context, {
      signal: controller.signal,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe('aborted');
  });

  it('reports a body that cannot be read as body-read-failed', async () => {
    const context = recordingContext(() =>
      Promise.resolve(fakeResponse({ text: () => Promise.reject(new Error('boom')) })),
    );
    const result = await loadGoogleFontsStylesheet(SERVABLE, context);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe('body-read-failed');
  });

  it('refuses a response core will not sanitise, and says the response was the problem', async () => {
    // The realistic hostile-ish case: something other than a font stylesheet
    // comes back at a 200. A caller must not be told the FAMILY is
    // unavailable — that would be false, and it is what a lazier mapping
    // would say.
    const context = recordingContext(() =>
      Promise.resolve(fakeResponse({ body: 'body { display: none !important; }' })),
    );
    const result = await loadGoogleFontsStylesheet(SERVABLE, context);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe('stylesheet-rejected');
    expect(result.failure.message.toLowerCase()).not.toContain('not in typeover');

    // THE CONTROL: the identical call with a real-shaped body succeeds, so
    // the refusal is the RESPONSE and not the request, the URL or the family.
    const good = recordingContext();
    expect((await loadGoogleFontsStylesheet(SERVABLE, good)).ok).toBe(true);
  });

  it('refuses a stylesheet pointing anywhere but gstatic, and injects nothing from it', async () => {
    const hostile = `@font-face { font-family: 'Inter'; src: url(https://evil.example.invalid/x.woff2) format('woff2'); }`;
    const context = recordingContext(() => Promise.resolve(fakeResponse({ body: hostile })));
    const result = await loadGoogleFontsStylesheet(SERVABLE, context);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.kind).toBe('stylesheet-rejected');
    // Nothing from the hostile body reaches a caller. The whole result is
    // stringified rather than checking one field, so a future field that
    // echoed the body would fail here.
    expect(JSON.stringify(result)).not.toContain('evil.example.invalid/x.woff2');
  });

  it('marks every locally-decided failure as such, and every remote one as not', async () => {
    // `decidedLocally` is what lets a caller assert "this cost no egress"
    // from the response alone. It has to be right in both directions.
    const local = await loadGoogleFontsStylesheet(
      { family: 'Nope Nope Nope', weight: 400, style: 'normal' },
      recordingContext(),
    );
    expect(local.ok).toBe(false);
    if (!local.ok) expect(local.failure.decidedLocally).toBe(true);

    const remote = await loadGoogleFontsStylesheet(
      SERVABLE,
      recordingContext(() =>
        Promise.resolve(fakeResponse({ status: 404, statusText: 'Not Found' })),
      ),
    );
    expect(remote.ok).toBe(false);
    if (!remote.ok) expect(remote.failure.decidedLocally).toBe(false);
  });
});

describe('the failure-kind set', () => {
  it('is derived from the union, so guards.ts cannot fall behind it', () => {
    // The set `guards.ts` validates inbound messages against. A hand-kept
    // copy would typecheck forever while silently rejecting a kind the loader
    // emits.
    expect(GOOGLE_FONTS_LOAD_FAILURE_KINDS.has('not-in-catalogue')).toBe(true);
    expect(GOOGLE_FONTS_LOAD_FAILURE_KINDS.has('stylesheet-rejected')).toBe(true);
    expect(GOOGLE_FONTS_LOAD_FAILURE_KINDS.size).toBe(10);
  });

  it('has a default timeout that is a number of seconds, not a mistake', () => {
    expect(DEFAULT_GOOGLE_FONTS_TIMEOUT_MS).toBeGreaterThan(0);
    expect(DEFAULT_GOOGLE_FONTS_TIMEOUT_MS).toBeLessThanOrEqual(10_000);
  });
});

describe('runGoogleFontsLoad', () => {
  it('reports a load failure on the response’s own ok:false branch', async () => {
    const response = await runGoogleFontsLoad(
      { family: 'Nope Nope Nope', weight: 400, style: 'normal' },
      recordingContext(),
    );
    expect(response.type).toBe('font/google-response');
    expect(response.ok).toBe(false);
    if (response.ok) return;
    // NOT a `{ type: 'error' }` protocol failure: the handler understood the
    // request perfectly and rung 2 simply cannot serve this family.
    expect(response.failure.kind).toBe('not-in-catalogue');
    // And not a rung-4 verdict dressed up as one — that decision belongs to
    // core's resolver after rung 3 has been tried.
    expect(JSON.stringify(response)).not.toContain('family-name-only');
  });
});

describe('createGoogleFontsMessageHandler', () => {
  const passthrough: InboundMessageHandler = (message) =>
    ({
      type: 'error',
      error: { code: 'unknown-message-type', message: `saw ${message.type}` },
    }) as TypeoverMessage;

  const sender = {} as chrome.runtime.MessageSender;

  it('answers font/google-request and delegates everything else', async () => {
    const context = recordingContext();
    const handler = createGoogleFontsMessageHandler(context, passthrough);

    const answered = await handler(
      { type: 'font/google-request', family: 'Inter', weight: 400, style: 'normal' },
      sender,
    );
    expect(answered.type).toBe('font/google-response');

    // THE CONTROL: another type falls through to `next` untouched, and
    // crucially causes no fetch — a decorator that answered everything, or
    // that fetched before checking the type, would fail one of these.
    const delegated = await handler({ type: 'capture/request' }, sender);
    expect(delegated.type).toBe('error');
    expect(context.calls.length).toBe(1);
  });

  it('makes no request while merely being installed', async () => {
    // The structural half of "user-initiated only": constructing the handler
    // — which is what `entrypoints/content.ts` does on every page load — must
    // not touch the network. Only a message can.
    const context = recordingContext();
    createGoogleFontsMessageHandler(context, passthrough);
    expect(context.calls.length).toBe(0);
  });

  it('blames the extension, not Google, when the loader itself throws', async () => {
    // `loadGoogleFontsStylesheet` is contracted never to throw FOR A
    // WELL-TYPED REQUEST, and every failure inside it is a typed value. The
    // contract does not extend to a request that is not the shape its type
    // says — `guards.ts` is what guarantees that upstream — and this branch is
    // the backstop for the day something gets past it or the loader acquires a
    // real bug.
    //
    // Driven here with a non-string `family`, which makes core's identity fold
    // throw a `TypeError` before any fetch is attempted. That is the honest
    // way to reach the branch: a context whose `fetch` throws does NOT reach
    // it, because a throwing fetch is an ordinary `network-or-cors` failure
    // and is handled as one.
    const context = recordingContext();
    const handler = createGoogleFontsMessageHandler(context, passthrough);
    const malformed = {
      type: 'font/google-request',
      family: 42,
      weight: 400,
      style: 'normal',
    } as unknown as TypeoverMessage;

    const response = await handler(malformed, sender);
    expect(response.type).toBe('font/google-response');
    if (response.type !== 'font/google-response' || response.ok) return;
    expect(response.failure.kind).toBe('internal-error');
    // The copy blames us, not the font and not Google — nothing was learned
    // about either. Same call `describeFontFetchFailure`'s `internal-error`
    // makes.
    expect(response.failure.message).toContain('extension');
    expect(response.failure.message.toLowerCase()).not.toContain('not in typeover');
    // And nothing was fetched, so the failure really is ours.
    expect(context.calls.length).toBe(0);

    // THE CONTROL: the same handler, the same context, a well-formed request
    // — answered normally. So the `internal-error` above is the malformed
    // input and not a handler that fails on everything.
    const good = await handler(
      { type: 'font/google-request', family: 'Inter', weight: 400, style: 'normal' },
      sender,
    );
    expect(good.type).toBe('font/google-response');
    if (good.type !== 'font/google-response') return;
    expect(good.ok).toBe(true);
  });
});

describe('googleFontsContext', () => {
  it('calls fetch with the window as its receiver', async () => {
    // `fetch` is a method on `window` and throws "Illegal invocation" when
    // called with the wrong receiver — a bare `context.fetch = window.fetch`
    // reference would fail in a real content script and nowhere else.
    const response = fakeResponse();
    const windowLike = {
      fetch(this: unknown, _input: string, _init: RequestInit) {
        if (this !== windowLike) throw new TypeError('Illegal invocation');
        return Promise.resolve(response);
      },
    };
    const context = googleFontsContext(windowLike as unknown as Window);
    await expect(context.fetch('https://example.invalid/', {})).resolves.toBe(response);
  });
});

describe('reusing a verified original font', () => {
  const url = 'https://fonts.gstatic.com/s/inter/v20/aaa.woff2';
  const css = REAL_SHAPED_CSS.replace(/unicode-range:[^;]+;/, '');
  const sheet = { url: 'https://fonts.googleapis.com/css2?family=Inter', css, faceCount: 1 };

  it('fetches only the verified URL without cookies or redirects', async () => {
    const response = new Response(new Uint8Array([0x77, 0x4f, 0x46, 0x32]));
    Object.defineProperty(response, 'url', { value: url });
    const fetch = vi.fn().mockResolvedValue(response);

    expect(await readVerifiedOriginal(url, sheet, { fetch })).toBe('d09GMg==');
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      url,
      expect.objectContaining({ credentials: 'omit', redirect: 'error' }),
    );
  });

  it.each([
    ['https://font.example/a.woff2', sheet],
    ['not a URL', sheet],
    ['https://fonts.gstatic.com/unverified.woff2', sheet],
    [`${url}?tracking=1`, sheet],
    [`${url}#fragment`, sheet],
    [url, { ...sheet, faceCount: 2 }],
    [url, { ...sheet, css: REAL_SHAPED_CSS }],
    [url, { ...sheet, css: css.replace(url, 'https://fonts.gstatic.com/s/other/v1/other.woff2') }],
  ])('does not fetch an unverified or partial original', async (source, stylesheet) => {
    const fetch = vi.fn();
    expect(await readVerifiedOriginal(source, stylesheet, { fetch })).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});
