// SPDX-License-Identifier: GPL-3.0-or-later
// Fetching font bytes from the SOURCE PAGE's own context (M3-1) — rung 1 of
// SPEC §6.4's fallback chain, and the only rung that can produce real bytes.
//
// ---------------------------------------------------------------------------
// Why this runs in the content script and nowhere else
// ---------------------------------------------------------------------------
//
// SPEC §6.4: "fetch the font bytes **from the content script on the source
// page**, not from the service worker. The source page already loaded that
// font successfully, which means either it's same-origin or the CDN already
// sends permissive CORS headers for cross-origin font loading."
//
// Since Chrome 85, a content script's `fetch` is a page-origin request
// subject to ordinary CORS — the `Origin` header is the page's, and the
// response is checked against the page's origin exactly as the page's own
// `@font-face` load was. That is the whole point: we get precisely the answer
// the page got, no more and no less. The service worker has the extension's
// origin and a different privilege model; fetching there would fail on fonts
// the page loads fine (a CDN that allow-lists the site's origin) and could
// succeed on fonts the page was never permitted to load, which is worse.
// FONT-LICENSING.md states this as a design commitment the project's legal
// position rests on: "Font bytes are fetched directly by the content script
// running on the source page — reusing the exact CORS grant that page's own
// font-loading already relies on."
//
// ---------------------------------------------------------------------------
// WHAT THIS FILE DELIBERATELY DOES NOT DO — read before "fixing" a refusal
// ---------------------------------------------------------------------------
//
// FONT-LICENSING.md, second commitment: "Never bypasses token-gated or
// referrer-gated font CDNs. A font that can't be fetched under the same rules
// the source page itself relies on falls through to the substitution/fallback
// chain, rather than being forced through."
//
// So {@link fetchFontBytes} passes `fetch` an init containing EXACTLY ONE
// property — `signal` — and there is a unit test that asserts that key set
// verbatim. Everything below was considered and rejected on purpose; none of
// it is an oversight to be tidied up later:
//
//   - `mode: 'no-cors'`. This is the tempting one: it makes the fetch
//     "succeed" against a CDN that refused us. What comes back is an OPAQUE
//     response — status 0, unreadable body, `arrayBuffer()` resolving to zero
//     bytes. That is not a font; it is a silent, byte-shaped lie that would
//     travel all the way to validate.ts before anyone noticed. The
//     `opaque-response` failure below exists specifically so that a future
//     change setting `mode` produces a loud typed failure rather than a
//     zero-byte success.
//   - `credentials: 'include'`. Would send the user's cookies for the font
//     host to a third party during what the user asked to be a read of
//     typography. It also does not work: a CDN answering `ACAO: *` (which is
//     what font CDNs answer) rejects credentialed requests outright.
//   - Custom headers, a spoofed `Referer`, or a `referrerPolicy` override.
//     `Origin`/`Referer` are forbidden header names the Fetch spec will not
//     let script set anyway, but the intent matters more than the mechanism:
//     a referrer-gated CDN must see exactly what the page's own request made
//     it see. Defeating that gate is the thing FONT-LICENSING.md promises we
//     do not do.
//   - Retrying a refused fetch with different settings, or falling back to
//     the service worker, `chrome.scripting`, `declarativeNetRequest` header
//     rewriting, or any proxy. There is no proxy; there is no server.
//
// A refusal is a RESULT, not an error to be worked around. It is reported
// below and the caller moves to rung 2.
//
// ---------------------------------------------------------------------------
// Cache hits
// ---------------------------------------------------------------------------
//
// SPEC §6.4: "Re-fetching from that same page context hits the browser cache
// and succeeds under the same rules the page itself relied on."
//
// The correct implementation of that sentence is to write no code at all, and
// that is deliberate rather than an omission. `fetch(url, { signal })`
// defaults to `cache: 'default'`, `mode: 'cors'` and `credentials:
// 'same-origin'`. A CSS `@font-face` load is also a CORS-mode,
// no-credentials request, in the same cache partition (the content script
// shares the page's), so the request this file issues matches the HTTP cache
// entry the page's own font load created and is normally served from it with
// no second network round trip — which is also why the CORS answer cannot
// drift between the page's load and ours.
//
// THE PRECONDITION, stated because "normally" is doing real work in that
// sentence: a cache hit requires the response to have a freshness lifetime.
// Where it has none, `cache: 'default'` revalidates and the server DOES see a
// second request — correctly, and with no consequence for this file, which
// delegates either way and still degrades a refused re-fetch to a typed
// failure. Real font CDNs send long `max-age` values (fonts.gstatic.com sends
// a year), and the fixture that proves the hit end to end sends
// `Cache-Control: public, max-age=300` for exactly this reason; a font served
// `no-store` is simply re-fetched.
//
// The three explicit `cache` values are all worse:
//   - `'reload'` / `'no-store'` force a fresh network request, discarding the
//     one property SPEC §6.4 is relying on, and give a token-gated or
//     rate-limited CDN a second chance to answer differently.
//   - `'force-cache'` suppresses revalidation and would happily hand back a
//     stale entry.
// So no `cache` option is set, and the unit test that pins the init key set
// is what keeps a well-meaning `cache: 'force-cache'` from being added later.
//
// ---------------------------------------------------------------------------
// Redirects
// ---------------------------------------------------------------------------
//
// A font URL that 302s to another origin is ordinary CDN behaviour. `fetch`
// defaults to `redirect: 'follow'`, and the CORS check is applied AT EVERY
// HOP — a redirect to an origin that does not grant us access fails exactly
// as a direct request to it would, so following redirects cannot smuggle us
// past a grant. That is why the default is kept rather than
// `redirect: 'manual'` (which yields an opaque-redirect response with no
// readable body) or `redirect: 'error'` (which would fail on a completely
// normal CDN).
//
// The bytes therefore may not come from the URL we asked for, and
// {@link FontFetchSuccess} carries `finalUrl` and `redirected` so a caller can
// record that rather than assuming `FontDescriptor.sourceUrl` describes where
// the bytes came from.
import { assertNever, type FamilyNameOnlyOutcome, type FontBytesInput } from '@typeover/core';

// ---------------------------------------------------------------------------
// The browser context
// ---------------------------------------------------------------------------

/**
 * The one global this module touches, as a structural type — the same
 * dependency-injection shape `capture/execute.ts` uses for the capture
 * engine, and for the same reasons: a test wants to pass something that is
 * not a `Window`, and listing what is read makes "what does this path touch
 * in the page?" answerable from one declaration.
 *
 * A real content script passes `fontFetchContext(window)` below rather than
 * `window` directly. `fetch` is a method on `window` and throws "Illegal
 * invocation" when called with the wrong receiver, exactly as
 * `getComputedStyle` does in `execute.ts`, so the wrapper closure is
 * load-bearing.
 */
export type FontFetchContext = {
  fetch: (input: string, init: RequestInit) => Promise<Response>;
};

/** Build a {@link FontFetchContext} from a live browsing context. */
export function fontFetchContext(window: Pick<Window, 'fetch'>): FontFetchContext {
  return { fetch: (input, init) => window.fetch(input, init) };
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

/**
 * A successful fetch. `bytes` is handed on UNEXAMINED — this module does not
 * sniff, validate, cap, encode or store; `@typeover/core`'s
 * `fonts/validate.ts` is the gate every byte passes through next, and
 * duplicating any part of it here would create a second opinion that can
 * disagree with the first.
 *
 * The one thing that is checked is that the body is non-empty, and that is a
 * fetch-level fact rather than a validation one — see `empty-body` below.
 */
export type FontFetchSuccess = {
  /**
   * The response body, uncopied. `ArrayBuffer` rather than `Uint8Array`
   * because that is what `Response.arrayBuffer()` produces and
   * `validateFontBytes` accepts either ({@link FontBytesInput}).
   */
  bytes: ArrayBuffer;
  /** `bytes.byteLength`, carried so a caller need not touch the buffer to log a size. */
  byteLength: number;
  /**
   * `Response.url` — where the bytes ACTUALLY came from, after any redirects.
   * Falls back to the requested URL when the environment reports a blank one.
   */
  finalUrl: string;
  /** True when at least one redirect was followed to reach `finalUrl`. */
  redirected: boolean;
  status: number;
};

/**
 * Why rung 1 did not produce bytes.
 *
 * A discriminated union rather than a boolean or a bare string, for the same
 * reason `FontRejection` (core's `fonts/validate.ts`) and `TransferOutcome`
 * (core's `types/capture.ts`) are ones: the cases mean different things to
 * both the caller and the user, and P0-6 requires the user be told which
 * actually happened.
 *
 * NOTHING HERE IS A RUNG-4 VERDICT. Every variant means "rung 1 failed",
 * which leaves rung 2 (the same family from Google Fonts, M3-5) and rung 3 (a
 * metric substitute, M3-6) untried. See
 * {@link fontFetchFailureToTransferOutcome} for the one narrow place that
 * boundary is crossed, and validate.ts's `fontRejectionToTransferOutcome` for
 * the identical argument on the validation side.
 *
 * No variant carries the requested URL or the browser's own error text. The
 * URL comes off a `@font-face` rule on a page the user merely visited, so it
 * is attacker-chosen, and these strings end up in user-facing copy and in a
 * persisted `TransferOutcome.reason` (P0-6) — the same reasoning that makes
 * `FontRejection.leadingBytesHex` hex rather than raw bytes. The caller
 * already knows which URL it asked for.
 */
export type FontFetchFailure =
  /** `url` did not parse as an absolute URL at all. */
  | { kind: 'invalid-url' }
  /**
   * Parsed, but not `http:`/`https:`. A `data:` `@font-face` `src` is the
   * realistic case here and it is deliberately NOT fetched: those bytes are
   * already inline and a later task should decode them directly rather than
   * round-tripping them through the network stack. Every other scheme
   * (`file:`, `blob:`, `chrome-extension:`) is a page pointing us somewhere we
   * have no business going.
   */
  | { kind: 'unsupported-scheme'; scheme: string }
  /**
   * `fetch` rejected. The Fetch API deliberately does not tell script WHY —
   * a CORS refusal, a DNS failure, an offline network and a connection reset
   * are all the same opaque `TypeError` ("Failed to fetch"), specifically so
   * that a page cannot probe a host it has no access to. So this variant
   * genuinely cannot be split into "CORS refused" and "network failed", and
   * pretending otherwise by string-matching the browser's message would be
   * guessing. Both readings lead to the same action anyway: rung 1 is
   * unavailable, try rung 2.
   */
  | { kind: 'network-or-cors' }
  /** The server answered, with something other than a 2xx. */
  | { kind: 'http-status'; status: number; statusText: string }
  /**
   * The response was CORS-filtered into an opaque one — status 0, unreadable
   * body. Unreachable while this file passes no `mode`, and that is the
   * point: it is the tripwire under the `no-cors` "fix" described in the file
   * header. Without it, that change turns every refusal into a zero-byte
   * success.
   */
  | { kind: 'opaque-response'; responseType: string }
  /**
   * 200 with nothing in it. Refused here rather than passed on because a
   * zero-length success is indistinguishable from a blocked or opaque one at
   * every layer above, and this project has shipped green-but-meaningless
   * results before. It is the ONLY thing this module looks at inside the
   * body; a non-empty body goes to validate.ts unexamined, which reports its
   * own `too-short` for a body that is short but not empty.
   */
  | { kind: 'empty-body' }
  /** Our own {@link DEFAULT_FONT_FETCH_TIMEOUT_MS} bound fired. */
  | { kind: 'timeout'; timeoutMs: number }
  /** The CALLER's signal aborted — the capture was cancelled or the tab went away. */
  | { kind: 'aborted' }
  /** The response headers arrived but the body could not be read to completion. */
  | { kind: 'body-read-failed' }
  /**
   * THE EXTENSION, not the font, was the problem — {@link fetchFontBytes}
   * itself threw, which its contract says it cannot. Never produced by
   * `fetchFontBytes`; produced only by its callers' last-resort catch (see
   * `message.ts`).
   *
   * It is a member of this union rather than a separate protocol error for
   * the same reason validate.ts keeps `unusable-budget` inside
   * `FontRejection`: a caller has to be able to handle every way a face can
   * fail to arrive with one exhaustive switch, and the honest user-facing
   * copy for an internal fault ("we broke") is different from, and must not
   * be confused with, a fact about the font ("the server refused"). Blaming
   * the font for our own bug is exactly the confident-and-wrong labelling
   * P0-6 forbids.
   */
  | { kind: 'internal-error' };

export type FontFetchFailureKind = FontFetchFailure['kind'];

/**
 * Every failure kind, as a value.
 *
 * Written as a `Record<FontFetchFailureKind, true>` rather than a hand-kept
 * array so that adding a variant to {@link FontFetchFailure} without adding
 * it here is a `pnpm typecheck` failure — the same guarantee `assertNever`
 * gives {@link describeFontFetchFailure}, which the derived set below would
 * not otherwise have. `guards.ts` validates the wire form against this set,
 * so a kind missing from it would be a message the receiver rejects.
 */
const FAILURE_KIND_FLAGS: Record<FontFetchFailureKind, true> = {
  'invalid-url': true,
  'unsupported-scheme': true,
  'network-or-cors': true,
  'http-status': true,
  'opaque-response': true,
  'empty-body': true,
  timeout: true,
  aborted: true,
  'body-read-failed': true,
  'internal-error': true,
};

export const FONT_FETCH_FAILURE_KINDS: ReadonlySet<FontFetchFailureKind> = new Set(
  Object.keys(FAILURE_KIND_FLAGS) as FontFetchFailureKind[],
);

/**
 * The result of one fetch. A discriminated result, never a thrown error:
 * {@link fetchFontBytes} is called once per `@font-face` on a page the
 * extension does not control, and the M3-1 scope line requires that "every
 * failure maps to a `TransferOutcome` variant rather than an exception".
 */
export type FontFetchResult =
  | { ok: true; value: FontFetchSuccess }
  | { ok: false; failure: FontFetchFailure };

// ---------------------------------------------------------------------------
// Description and outcome mapping
// ---------------------------------------------------------------------------

/**
 * Exhaustive-switch consumer over {@link FontFetchFailure} — same shape and
 * purpose as core's `describeFontRejection` and `describeTransferOutcome`:
 * add a variant without a `case` here and `pnpm typecheck` fails on
 * `assertNever`.
 *
 * The strings are user-facing (P0-6) and are phrased as facts about rung 1,
 * not as verdicts about the font. "The font could not be downloaded" invites
 * "so my font is gone"; "this site would not release the font file to another
 * page" is what actually happened and leaves room for the substitute the user
 * is about to be shown.
 */
/**
 * Bound a page-controlled string before it enters user-facing copy.
 *
 * `URL` restricts a scheme to `[a-zA-Z0-9+.-]` and lower-cases it, so no
 * markup can reach a UI through one — but its LENGTH is unbounded, and
 * `'a'.repeat(5000) + ':x'` parses happily into a 5001-character `protocol`.
 * That string would flow verbatim into the sentence below, across the message
 * boundary (`requireNonBlankString` in guards.ts caps nothing), and per P0-6
 * into a persisted `TransferOutcome.reason`. Every real scheme is short —
 * `chrome-extension:` is the longest that plausibly appears here at 17
 * characters — so the cap costs nothing diagnostically, and the ellipsis makes
 * the elision visible rather than silently presenting a truncated scheme as
 * the whole one.
 *
 * Only the COPY is bounded. `FontFetchFailure.scheme` keeps the full value:
 * it stays in-process (only `{ kind, message }` crosses the wire), and a
 * failure value that quietly disagreed with what the page actually sent would
 * be a worse diagnostic than a long one.
 */
const MAX_SCHEME_COPY_LENGTH = 32;

function truncateForCopy(value: string): string {
  return value.length <= MAX_SCHEME_COPY_LENGTH
    ? value
    : `${value.slice(0, MAX_SCHEME_COPY_LENGTH)}…`;
}

export function describeFontFetchFailure(failure: FontFetchFailure): string {
  switch (failure.kind) {
    case 'invalid-url':
      return "the font's source address could not be read";
    case 'unsupported-scheme':
      return `the font's source address uses an unsupported scheme (${truncateForCopy(failure.scheme)})`;
    case 'network-or-cors':
      // Deliberately covers both readings — see the variant's own comment for
      // why the Fetch API cannot tell us which, and why guessing would be
      // worse than this sentence.
      return 'the font file could not be retrieved from where the page loads it (the server refused this request or was unreachable)';
    case 'http-status':
      return `the server answered ${failure.status} ${failure.statusText}`.trimEnd();
    case 'opaque-response':
      return `the response could not be read (${failure.responseType})`;
    case 'empty-body':
      return 'the server returned an empty file';
    case 'timeout':
      return `the font file did not arrive within ${Math.round(failure.timeoutMs / 1000)}s`;
    case 'aborted':
      return 'the capture was cancelled before the font file arrived';
    case 'body-read-failed':
      return 'the font file could not be read to the end';
    case 'internal-error':
      // Deliberately does not blame the font: nothing was learned about it.
      // Same reasoning, and almost the same sentence, as
      // `describeFontRejection`'s `unusable-budget` case.
      return 'the extension failed while retrieving this font';
    default:
      return assertNever(failure);
  }
}

/**
 * The rung-4 outcome for a font whose bytes could not be fetched.
 *
 * Narrowly typed on purpose, and for exactly the reason validate.ts's
 * `fontRejectionToTransferOutcome` is: it returns the `family-name-only`
 * variant specifically, not a general `TransferOutcome`, so no caller can
 * mistake it for "the answer".
 *
 * A FETCH FAILURE IS NOT BY ITSELF A RUNG-4 VERDICT. Rung 1 failing leaves
 * rung 2 (the same family from Google Fonts, M3-5) and rung 3 (a metric
 * substitute, M3-6) untried, and this module cannot evaluate either — whether
 * a family exists on Google Fonts and whether the substitution table has an
 * entry are facts it has no access to. So the transfer driver calls this only
 * once the chain is exhausted. Calling it the moment a CORS refusal comes
 * back would skip two rungs and hand the user a worse result while claiming
 * it was the only one available, which is precisely the dishonest-fallback
 * failure P0-6 exists to prevent.
 */
export function fontFetchFailureToTransferOutcome(
  failure: FontFetchFailure,
): FamilyNameOnlyOutcome {
  return { kind: 'family-name-only', reason: describeFontFetchFailure(failure) };
}

// ---------------------------------------------------------------------------
// The fetch
// ---------------------------------------------------------------------------

/**
 * How long one face's fetch may take, headers and body together.
 *
 * WHAT IT IS: a cost bound, so one hanging CDN cannot stall a capture
 * indefinitely. Ten seconds is far longer than any font this extension would
 * accept takes to arrive (validate.ts caps a face at 2 MB), so a fetch that
 * reaches it is stuck rather than slow.
 *
 * WHAT IT IS NOT, and this matters because a bound added for cost on this
 * project has three times become an input to correctness:
 *
 *   - It is NOT a statement about the font. A `timeout` failure means rung 1
 *     was too slow ONCE; it does not mean the family is unavailable, and it
 *     must never be mapped to rung 4 without trying rungs 2 and 3 (see
 *     {@link fontFetchFailureToTransferOutcome}).
 *   - It is NOT a capture-wide budget. It applies per call, so a caller
 *     fetching N faces sequentially can spend N × this. Bounding a whole
 *     capture is the caller's job and wants the caller's `signal`, which is
 *     why one is accepted below.
 *   - It is NOT a size bound. A fast server can deliver an unbounded body
 *     inside it; see {@link fetchFontBytes} on why no size cap lives here.
 *   - It is NOT observable by the source page or by any message sender. It is
 *     module policy, not a request field — a page that could lengthen it
 *     would have a denial-of-service lever on the capture.
 */
export const DEFAULT_FONT_FETCH_TIMEOUT_MS = 10_000;

export type FontFetchOptions = {
  /** Overrides {@link DEFAULT_FONT_FETCH_TIMEOUT_MS}. Not settable over the message boundary. */
  timeoutMs?: number;
  /** The caller's own cancellation — e.g. the capture was abandoned. Distinguished from our timeout. */
  signal?: AbortSignal;
};

const HTTP_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:']);

/**
 * Read `signal.aborted` through a call rather than inline.
 *
 * Not style: an inline `callerSignal?.aborted === true` is narrowed by the
 * compiler to `false` at every later use, because the early return at the top
 * of {@link fetchFontBytes} already established it was not `true` and control
 * flow analysis cannot see that the browser flips it asynchronously in
 * between. That turned the mid-flight abort checks below into comparisons
 * TypeScript believed were dead. A function call re-reads the live value and
 * defeats the (here wrong) narrowing.
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * Fetch one font file from the source page's context.
 *
 * Never throws and never rejects: every outcome is a {@link FontFetchResult}.
 *
 * NO SIZE CAP IS ENFORCED HERE, and that is a decision rather than an
 * omission. `validate.ts` owns the 2 MB per-face and 8 MB per-capture caps;
 * adding a second cap here would create two numbers that can disagree, and
 * the only cheap version of it (trusting `Content-Length`) is both absent on
 * chunked responses and set by the same server whose bytes we do not trust.
 * The residual risk is real and worth naming: a hostile source page can serve
 * an enormous body at a font URL and this function will buffer all of it
 * before validate.ts ever sees a byte. Closing that properly means a
 * streaming read with a running byte count, which is a follow-up, not a
 * one-liner.
 *
 * The `Content-Type` header is not checked either — font CDNs serve fonts as
 * everything from `font/woff2` to `application/octet-stream` to
 * `binary/octet-stream`, and validate.ts's magic-number sniff is a strictly
 * better test that does not trust the server's own label.
 */
export async function fetchFontBytes(
  url: string,
  context: FontFetchContext,
  options: FontFetchOptions = {},
): Promise<FontFetchResult> {
  const callerSignal = options.signal;
  // Checked before anything else: a caller that has already given up should
  // not cause a request at all.
  if (isAborted(callerSignal)) return { ok: false, failure: { kind: 'aborted' } };

  const parsed = parseFontUrl(url);
  if (!parsed.ok) return parsed;

  const timeoutMs = options.timeoutMs ?? DEFAULT_FONT_FETCH_TIMEOUT_MS;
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
      // The init is EXACTLY `{ signal }`. See the file header for every
      // option that is deliberately absent and why adding one would break a
      // commitment in FONT-LICENSING.md. `fetch.test.ts` asserts this key set
      // verbatim.
      response = await context.fetch(parsed.href, { signal: controller.signal });
    } catch {
      return { ok: false, failure: abortAwareFailure(timedOut, timeoutMs, callerSignal) };
    }

    // Checked before `response.ok`, because an opaque response reports status
    // 0 and would otherwise be reported as an HTTP failure — hiding the fact
    // that the request mode, not the server, produced it.
    if (response.type === 'opaque' || response.type === 'opaqueredirect') {
      return { ok: false, failure: { kind: 'opaque-response', responseType: response.type } };
    }
    if (!response.ok) {
      return {
        ok: false,
        failure: {
          kind: 'http-status',
          status: response.status,
          statusText: response.statusText,
        },
      };
    }

    let bytes: ArrayBuffer;
    try {
      // Inside the same timeout as the headers, deliberately: a server that
      // sends headers and then dribbles the body is the exact hang the bound
      // exists for, and clearing the timer before this line would leave it
      // uncovered.
      bytes = await response.arrayBuffer();
    } catch {
      if (timedOut || isAborted(callerSignal)) {
        return { ok: false, failure: abortAwareFailure(timedOut, timeoutMs, callerSignal) };
      }
      return { ok: false, failure: { kind: 'body-read-failed' } };
    }

    if (bytes.byteLength === 0) return { ok: false, failure: { kind: 'empty-body' } };

    return {
      ok: true,
      value: {
        bytes,
        byteLength: bytes.byteLength,
        // `Response.url` is the post-redirect URL; some non-browser
        // implementations leave it blank, in which case the URL we asked for
        // is the honest answer rather than an empty string.
        finalUrl: response.url === '' ? parsed.href : response.url,
        redirected: response.redirected === true,
        status: response.status,
      },
    };
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}

/**
 * Which of the three abort-shaped causes produced a rejection.
 *
 * Order matters: our own timeout is checked first, because a caller signal
 * that aborts in the same tick would otherwise mask the more specific
 * explanation. A rejection with neither flag set is an ordinary network or
 * CORS failure.
 */
function abortAwareFailure(
  timedOut: boolean,
  timeoutMs: number,
  callerSignal: AbortSignal | undefined,
): FontFetchFailure {
  if (timedOut) return { kind: 'timeout', timeoutMs };
  if (isAborted(callerSignal)) return { kind: 'aborted' };
  return { kind: 'network-or-cors' };
}

/**
 * Parse and scheme-check the URL before issuing a request.
 *
 * `new URL(url)` with no base on purpose: `@font-face` `src` URLs are
 * resolved against the document base by the capture engine
 * (`capture/faces.ts`, via `documentBaseUrl`) long before they reach here, so
 * a relative URL arriving at this point is a bug upstream, and quietly
 * resolving it against something would hide that bug and could resolve it
 * against the wrong document.
 */
function parseFontUrl(
  url: string,
): { ok: true; href: string } | { ok: false; failure: FontFetchFailure } {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, failure: { kind: 'invalid-url' } };
  }
  if (!HTTP_SCHEMES.has(parsed.protocol)) {
    return { ok: false, failure: { kind: 'unsupported-scheme', scheme: parsed.protocol } };
  }
  return { ok: true, href: parsed.href };
}
