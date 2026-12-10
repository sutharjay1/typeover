// SPDX-License-Identifier: GPL-3.0-or-later
// Loading a Google Fonts face (M3-5) — the extension half of rung 2 of SPEC
// §6.4's fallback chain. `@typeover/core`'s `fonts/google.ts` decides WHETHER
// rung 2 is available and what URL it would use; this file is the only thing
// in the codebase that actually goes and gets it.
//
// ---------------------------------------------------------------------------
// "User-initiated only" — how that is enforced rather than merely intended
// ---------------------------------------------------------------------------
//
// SPEC §8.3's carve-out is narrow and its narrowness is the whole point:
// "fetching a font file from Google Fonts' public CDN as a FALLBACK,
// INITIATED BY THE USER'S ACTION." A request that fires on page load, during
// capture, or from a background task is not covered by it, regardless of how
// useful it would be.
//
// The enforcement here is structural, not a flag:
//
//   1. `packages/core` issues no requests at all. There is nothing in the
//      catalogue, the URL builder or the sanitiser that can reach a network,
//      so the only code path that can request a GOOGLE FONTS URL is the one
//      below. (Not the only path that produces egress at all — `fetch.ts`
//      reaches a third-party font CDN in the common case. The difference,
//      and it is the one SPEC §8.3 turns on, is that `fetch.ts` only ever
//      re-issues a request the source page's own `@font-face` already made,
//      while this file requests an origin Typeover chose.)
//   2. The only caller of {@link loadGoogleFontsStylesheet} inside the
//      extension is {@link createGoogleFontsMessageHandler}'s branch for
//      `font/google-request`. Nothing in `entrypoints/content.ts`'s `main()`
//      calls it; capture does not call it; there is no timer, no
//      `onInstalled`, no `onUpdated` hook anywhere near it.
//   3. `font/google-request` can only arrive over `chrome.runtime.onMessage`,
//      which is reachable from extension contexts (the popup, the service
//      worker) — and NOT from the page. A web page can only message an
//      extension when the manifest declares `externally_connectable`, and
//      `wxt.config.ts` declares no such key. So a hostile source page cannot
//      cause this request either.
//   4. THE REFUSALS COST NOTHING. `not-in-catalogue`, `weight-unavailable`
//      and `italic-unavailable` are all decided by core BEFORE any fetch, so
//      a family rung 2 cannot serve produces exactly zero egress rather than
//      a request that comes back 400. tests/e2e/google-fallback.spec.ts
//      asserts the request counter stays at zero for that case, and — in the
//      same run — that it goes UP for a family rung 2 can serve, because a
//      "no request was made" assertion is worthless without the paired proof
//      that a request would otherwise have been made.
//
// ---------------------------------------------------------------------------
// Why the fetch runs in the CONTENT SCRIPT
// ---------------------------------------------------------------------------
//
// Not for the reason M3-1's does. `fonts/fetch.ts` runs in the content script
// because it must reuse the SOURCE PAGE's CORS grant; fonts.googleapis.com
// answers `access-control-allow-origin: *` to everyone, so there is no grant
// to reuse and the service worker could fetch it just as successfully.
//
// The reason is what the request LOOKS LIKE from the other end. From the
// content script it carries the page's own `Origin`, which is what SPEC §8.3
// means by "the same request the source site was already making". From the
// service worker it would carry `Origin: chrome-extension://<id>` — a request
// that exists nowhere in normal browsing and that identifies the extension,
// and its installation, to Google on every fallback. That is a worse privacy
// posture for no functional gain, and PRIVACY.md's promises are the kind of
// thing that should be true by construction.
//
// A consequence worth stating: this module therefore runs inside a world it
// shares with an untrusted page. It never puts anything from the page into
// the request — the family, weight and style come from the CAPTURE, and core
// will only build a URL for a family in its own catalogue — and it never
// trusts the response, which goes through core's
// `sanitizeGoogleFontsStylesheet` before it is handed to anyone.
//
// ---------------------------------------------------------------------------
// This rung has no message-boundary problem, and that is worth noticing
// ---------------------------------------------------------------------------
//
// M3-1's response deliberately does NOT carry the bytes it fetched, because
// `chrome.runtime.sendMessage` serialises as JSON and an `ArrayBuffer`
// arrives as `{}`. Rung 2's payload is CSS TEXT — a string — so it crosses
// the boundary intact with no encoding step, no base64, and nothing for M4 to
// reassemble. Where rung 1 needs a base64 hand-off designed (M4's job), rung 2
// needs only for someone to call this and put the returned `css` into an
// `insertCSS` payload.
//
// ---------------------------------------------------------------------------
// What this file does NOT do
// ---------------------------------------------------------------------------
//
// IT DOES NOT INJECT. It returns validated CSS and stops. Injection is apply
// (M4): the selectors, the `!important` ladder, the revert pill and the
// `removeCSS` teardown are all M4's, and a rung that quietly styled the page
// on its own would be a second, untracked apply path for M4 to discover.
//
// It also cannot inject, under the current permission posture, and that is
// measured rather than assumed: `chrome.scripting.insertCSS` on a tab this
// extension has no host permission for fails with "Cannot access contents of
// the page. Extension manifest must request permission to access the
// respective host." — even on an origin listed in the content script's
// `matches`, which grants a content script but not `scripting` access. M4's
// `chrome.scripting.registerContentScripts` / `activeTab` work is what makes
// injection possible at all.
import {
  DEFAULT_MAX_FACE_BYTES,
  describeGoogleFontsRefusal,
  describeGoogleFontsStylesheetRejection,
  encodeBase64,
  GOOGLE_FONTS_ASSET_ORIGIN,
  type GoogleFontsFaceRequest,
  resolveGoogleFontsFace,
  sanitizeGoogleFontsStylesheet,
} from '@typeover/core';
import type { InboundMessageHandler } from '../messaging/guards.js';
import type {
  FontGoogleResponseMessage,
  FontGoogleStylesheet,
  TypeoverMessage,
} from '../messaging/protocol.js';
import { fetchFontBytes } from './fetch.js';

// ---------------------------------------------------------------------------
// The browser context
// ---------------------------------------------------------------------------

/**
 * The one global this module touches, as a structural type — the same
 * dependency-injection shape `fonts/fetch.ts` and `capture/execute.ts` use,
 * and for the same reasons: a test wants to pass something that is not a
 * `Window`, and listing what is read makes "what does this path touch in the
 * page?" answerable from one declaration.
 */
export type GoogleFontsContext = {
  fetch: (input: string, init: RequestInit) => Promise<Response>;
};

/**
 * Build a {@link GoogleFontsContext} from a live browsing context. The
 * wrapper closure is load-bearing: `fetch` is a method on `window` and throws
 * "Illegal invocation" when called with the wrong receiver.
 */
export function googleFontsContext(window: Pick<Window, 'fetch'>): GoogleFontsContext {
  return { fetch: (input, init) => window.fetch(input, init) };
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

/**
 * Why rung 2 did not produce a stylesheet.
 *
 * A closed union, exhaustively switched, for the reason `FontFetchFailure`
 * and `FontRejection` are: the cases mean different things to a user (P0-6),
 * and — more sharply here — SOME OF THEM COST A NETWORK REQUEST AND SOME DO
 * NOT. The first three are core's verdict, reached before any egress.
 *
 * NOTHING HERE IS A RUNG-4 VERDICT. Rung 2 failing leaves rung 3 untried, and
 * this module cannot evaluate it. `resolveFontTransfer` in core is the only
 * thing that decides the chain is exhausted; see `fonts/fetch.ts`'s
 * `fontFetchFailureToTransferOutcome` for the identical argument on rung 1's
 * side.
 */
export type GoogleFontsLoadFailureKind =
  /** Core refused before fetching: no catalogue row for the family. */
  | 'not-in-catalogue'
  /** Core refused before fetching: the family has no such weight. */
  | 'weight-unavailable'
  /** Core refused before fetching: the family has no italic cut. */
  | 'italic-unavailable'
  /**
   * `fetch` rejected. As in `fonts/fetch.ts`, the Fetch API deliberately
   * refuses to say whether it was CORS or the network, so this cannot be
   * split without guessing. It is ALSO what a `400: Font family not found`
   * looks like from here — that response carries no
   * `access-control-allow-origin`, so its status is unreadable cross-origin
   * (measured; see docs/spikes/2026-09-google-fonts-csp.md). Which is exactly
   * why membership is decided by core's catalogue and never by a probe.
   */
  | 'network-or-cors'
  /** A readable non-2xx. */
  | 'http-status'
  /** {@link DEFAULT_GOOGLE_FONTS_TIMEOUT_MS} fired. */
  | 'timeout'
  /** The caller's signal aborted. */
  | 'aborted'
  /** Headers arrived; the body could not be read. */
  | 'body-read-failed'
  /** Core's `sanitizeGoogleFontsStylesheet` refused what came back. */
  | 'stylesheet-rejected'
  /** THE EXTENSION, not Google, was the problem — this module threw, which its
   * contract says it cannot. Same purpose and same reasoning as
   * `FontFetchFailure`'s variant of the same name: blaming the font for our
   * own bug is the confident-and-wrong labelling P0-6 forbids. */
  | 'internal-error';

/**
 * Every failure kind, as a value. Written as an exhaustive `Record` so adding
 * a variant without adding it here is a `pnpm typecheck` failure —
 * `guards.ts` validates the wire form against this set, so a kind missing
 * from it would be a message the receiver rejects.
 */
const LOAD_FAILURE_KIND_FLAGS: Record<GoogleFontsLoadFailureKind, true> = {
  'not-in-catalogue': true,
  'weight-unavailable': true,
  'italic-unavailable': true,
  'network-or-cors': true,
  'http-status': true,
  timeout: true,
  aborted: true,
  'body-read-failed': true,
  'stylesheet-rejected': true,
  'internal-error': true,
};

export const GOOGLE_FONTS_LOAD_FAILURE_KINDS: ReadonlySet<GoogleFontsLoadFailureKind> = new Set(
  Object.keys(LOAD_FAILURE_KIND_FLAGS) as GoogleFontsLoadFailureKind[],
);

export type GoogleFontsLoadFailure = {
  kind: GoogleFontsLoadFailureKind;
  /** A user-facing sentence (P0-6), produced by core's describers where core decided. */
  message: string;
  /** True when this verdict was reached WITHOUT a network request. */
  decidedLocally: boolean;
};

export type GoogleFontsLoadSuccess = {
  /** The CSS2 stylesheet URL — what goes in `TransferOutcome.url`. */
  url: string;
  /**
   * Validated CSS, ready to be concatenated into an `insertCSS` payload.
   * Rebuilt by core's sanitiser from the `@font-face` blocks it checked, so
   * what is injected is exactly what was validated.
   */
  css: string;
  faceCount: number;
};

export type GoogleFontsLoadResult =
  | { ok: true; value: GoogleFontsLoadSuccess }
  | { ok: false; failure: GoogleFontsLoadFailure };

// ---------------------------------------------------------------------------
// The fetch
// ---------------------------------------------------------------------------

/**
 * How long the CSS2 stylesheet fetch may take, headers and body together.
 *
 * Shorter than rung 1's ten seconds because the payload is far smaller — a
 * measured CSS2 response is 0.8-3.3 KB, against rung 1's 2 MB cap — so five
 * seconds is already far longer than a working request needs, and this one
 * sits in front of a user who has just clicked something.
 *
 * A COST BOUND, NOT A STATEMENT ABOUT THE FAMILY. A `timeout` means rung 2
 * was too slow once; it does not mean the family is unavailable and it must
 * never be mapped to rung 4 without rung 3 being tried. This project has
 * three times had a bound added for cost quietly become an input to
 * correctness, which is why the warning is written down again here.
 *
 * Not settable over the message boundary: a sender that could lengthen it
 * would have a denial-of-service lever, the same reason
 * `FontFetchRequestMessage` carries only a URL.
 */
export const DEFAULT_GOOGLE_FONTS_TIMEOUT_MS = 5_000;

export type GoogleFontsLoadOptions = {
  /** Overrides {@link DEFAULT_GOOGLE_FONTS_TIMEOUT_MS}. Not settable over the wire. */
  timeoutMs?: number;
  /** The caller's own cancellation. Distinguished from our timeout. */
  signal?: AbortSignal;
};

/** Read `signal.aborted` through a call rather than inline, so control-flow
 * analysis cannot narrow it to `false` for the whole function after the early
 * return at the top — the same trap `fonts/fetch.ts` documents. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Fetch and validate the Google Fonts stylesheet for one face.
 *
 * Never throws and never rejects: every outcome is a
 * {@link GoogleFontsLoadResult}.
 *
 * The order is deliberate and is the thing to preserve if this is ever
 * refactored: **core decides first, and only then is anything fetched.** A
 * family outside the catalogue, or a weight the catalogue says does not
 * exist, costs no request at all. Reversing that — fetch, then interpret the
 * response — is the probe design docs/spikes/2026-09-google-fonts-csp.md
 * rejects, and it would both leak a family name to Google for every failed
 * lookup and, far worse, happily load the commercial families Google serves
 * from its restricted delivery path.
 */
export async function loadGoogleFontsStylesheet(
  request: GoogleFontsFaceRequest,
  context: GoogleFontsContext,
  options: GoogleFontsLoadOptions = {},
): Promise<GoogleFontsLoadResult> {
  const callerSignal = options.signal;
  if (isAborted(callerSignal)) {
    return {
      ok: false,
      failure: {
        kind: 'aborted',
        message: 'the request was cancelled before the font stylesheet was fetched',
        decidedLocally: true,
      },
    };
  }

  const resolved = resolveGoogleFontsFace(request);
  if (!resolved.ok) {
    return {
      ok: false,
      failure: {
        kind: resolved.refusal.kind,
        message: describeGoogleFontsRefusal(resolved.refusal, request.family),
        decidedLocally: true,
      },
    };
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_GOOGLE_FONTS_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onCallerAbort = () => controller.abort();
  callerSignal?.addEventListener('abort', onCallerAbort);

  try {
    let response: Response;
    try {
      // The init is exactly `{ signal }`. No `mode` (an opaque response would
      // be an unreadable body masquerading as a success), no `credentials`
      // (the default `same-origin` already sends nothing cross-origin, and
      // sending the user's Google cookies to fetch a public stylesheet would
      // be indefensible), no custom headers, no `cache` override — the
      // response carries `cache-control: private, max-age=86400`, so a repeat
      // apply is served from the browser's cache with no second request, and
      // an explicit `cache` value would only take that away.
      response = await context.fetch(resolved.url, { signal: controller.signal });
    } catch {
      return { ok: false, failure: abortAwareFailure(timedOut, timeoutMs, callerSignal) };
    }

    if (!response.ok) {
      return {
        ok: false,
        failure: {
          kind: 'http-status',
          message: `Google Fonts answered ${response.status} ${response.statusText}`.trimEnd(),
          decidedLocally: false,
        },
      };
    }

    let text: string;
    try {
      text = await response.text();
    } catch {
      if (timedOut || isAborted(callerSignal)) {
        return { ok: false, failure: abortAwareFailure(timedOut, timeoutMs, callerSignal) };
      }
      return {
        ok: false,
        failure: {
          kind: 'body-read-failed',
          message: 'the Google Fonts stylesheet could not be read to the end',
          decidedLocally: false,
        },
      };
    }

    // The gate. Everything past this point is CSS that has been checked to
    // contain nothing but `@font-face` blocks pointing at fonts.gstatic.com.
    const sanitized = sanitizeGoogleFontsStylesheet(text);
    if (!sanitized.ok) {
      return {
        ok: false,
        failure: {
          kind: 'stylesheet-rejected',
          message: describeGoogleFontsStylesheetRejection(sanitized.rejection),
          decidedLocally: false,
        },
      };
    }

    return {
      ok: true,
      value: { url: resolved.url, css: sanitized.css, faceCount: sanitized.faceCount },
    };
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * Which abort-shaped cause produced a rejection. Our own timeout is checked
 * first, because a caller signal aborting in the same tick would otherwise
 * mask the more specific explanation. Same shape as `fonts/fetch.ts`'s.
 */
function abortAwareFailure(
  timedOut: boolean,
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
): GoogleFontsLoadFailure {
  if (timedOut) {
    return {
      kind: 'timeout',
      message: `the Google Fonts stylesheet did not arrive within ${Math.round(timeoutMs / 1000)}s`,
      decidedLocally: false,
    };
  }
  if (isAborted(callerSignal)) {
    return {
      kind: 'aborted',
      message: 'the request was cancelled before the font stylesheet arrived',
      decidedLocally: false,
    };
  }
  return {
    kind: 'network-or-cors',
    // Deliberately covers both readings, and a third: an unreadable 400 looks
    // identical from script. See the variant's comment.
    message: 'the Google Fonts stylesheet could not be retrieved',
    decidedLocally: false,
  };
}

// ---------------------------------------------------------------------------
// The message adapter
// ---------------------------------------------------------------------------

/**
 * Run one `font/google-request` and turn every outcome into a
 * `font/google-response`.
 *
 * A load failure comes back on this response's own `ok: false` branch, never
 * as a `ProtocolErrorMessage`: the request was understood perfectly and rung
 * 2 simply did not produce a stylesheet. Reporting it as a protocol error
 * would tell the caller the extension is broken when the honest answer is
 * "try rung 3". Same distinction `fonts/message.ts` draws for rung 1.
 */
export async function runGoogleFontsLoad(
  request: GoogleFontsFaceRequest,
  context: GoogleFontsContext,
  options?: GoogleFontsLoadOptions,
): Promise<FontGoogleResponseMessage> {
  const result = await loadGoogleFontsStylesheet(request, context, options);
  if (!result.ok) {
    return { type: 'font/google-response', ok: false, failure: result.failure };
  }
  return { type: 'font/google-response', ok: true, stylesheet: result.value };
}

/**
 * Inline a complete original that the canonical open-font stylesheet verifies.
 * Ranged or subset faces use the stylesheet so glyph coverage stays intact.
 */
export async function readVerifiedOriginal(
  source: string,
  stylesheet: FontGoogleStylesheet,
  context: GoogleFontsContext,
): Promise<string | null> {
  if (stylesheet.faceCount !== 1 || /unicode-range\s*:/i.test(stylesheet.css)) return null;

  let url: URL;
  try {
    url = new URL(source);
  } catch {
    return null;
  }
  if (
    url.origin !== GOOGLE_FONTS_ASSET_ORIGIN ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.startsWith('/s/')
  ) {
    return null;
  }

  const declarations = [...stylesheet.css.matchAll(/url\(\s*["']?([^\s"'()]+)["']?\s*\)/gi)];
  if (declarations.length !== 1 || declarations[0]?.[1] !== url.href) return null;

  const result = await fetchFontBytes(
    url.href,
    {
      fetch: (input, init) =>
        context.fetch(input, { ...init, redirect: 'error', credentials: 'omit' }),
    },
    { timeoutMs: 1500 },
  );
  if (
    !result.ok ||
    result.value.finalUrl !== url.href ||
    result.value.byteLength > DEFAULT_MAX_FACE_BYTES
  ) {
    return null;
  }
  return encodeBase64(new Uint8Array(result.value.bytes));
}

/**
 * Wrap `next` with a handler for `font/google-request`.
 *
 * A DECORATOR, not a second router, for the reason `fonts/message.ts` spells
 * out at length: `registerMessageRouter` installs a listener that claims
 * every message unconditionally, and Chrome delivers the first
 * `sendResponse` to win, so a second registration in the same content script
 * would race the first. New content-script endpoints compose onto the single
 * handler; the capture handler stays the terminal one.
 *
 * The `catch` is not redundant with `handleInboundMessage`'s. That one turns
 * a throwing handler into a `ProtocolErrorMessage`, a DIFFERENT message type
 * from the one `font/google-request` contracts for — and
 * `loadGoogleFontsStylesheet` is contracted never to throw, so reaching this
 * branch means a bug in THIS code, which must not be allowed to masquerade as
 * "Google Fonts was unavailable".
 */
export function createGoogleFontsMessageHandler(
  context: GoogleFontsContext,
  next: InboundMessageHandler,
): InboundMessageHandler {
  return async (message: TypeoverMessage, sender): Promise<TypeoverMessage> => {
    if (message.type !== 'font/google-request') return next(message, sender);
    try {
      const response = await runGoogleFontsLoad(
        { family: message.family, weight: message.weight, style: message.style },
        context,
      );
      if (!response.ok || !message.originalUrl) return response;
      const originalBase64 = await readVerifiedOriginal(
        message.originalUrl,
        response.stylesheet,
        context,
      );
      return originalBase64
        ? { ...response, stylesheet: { ...response.stylesheet, originalBase64 } }
        : response;
    } catch {
      // Deliberately no detail from the thrown value: a content script's
      // console and its message payloads are both readable by the page.
      return {
        type: 'font/google-response',
        ok: false,
        failure: {
          kind: 'internal-error',
          message: 'the extension failed while loading this font from Google Fonts',
          decidedLocally: true,
        },
      };
    }
  };
}
