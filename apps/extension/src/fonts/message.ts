// SPDX-License-Identifier: GPL-3.0-or-later
// The message adapter for M3-1: what a `font/fetch-request` does when it
// reaches the content script, and what comes back.
//
// ---------------------------------------------------------------------------
// One router, one listener — this is a decorator, not a second router
// ---------------------------------------------------------------------------
//
// `registerMessageRouter` (messaging/guards.ts) installs a
// `chrome.runtime.onMessage` listener that returns `true` — "a response is
// coming" — UNCONDITIONALLY, for every message. Chrome delivers the first
// `sendResponse` to win, so a SECOND `registerMessageRouter` call in this same
// content script would race the capture router already registered there, and
// its `unknown-message-type` reply would sometimes beat this handler's real
// response. `capture/execute.ts` states that warning explicitly.
//
// So this file exports a handler DECORATOR rather than a router: it answers
// `font/fetch-request` and delegates everything else to the handler it wraps
// (the capture handler, which stays the terminal one and keeps producing
// `unknown-message-type`). `entrypoints/content.ts` composes the two and calls
// `registerMessageRouter` exactly once, as before.
//
// ---------------------------------------------------------------------------
// Why the response does NOT carry the bytes
// ---------------------------------------------------------------------------
//
// `chrome.runtime.sendMessage` / `chrome.tabs.sendMessage` serialise their
// payload as JSON, not as a structured clone. An `ArrayBuffer` survives that
// as `{}` and a `Uint8Array` as `{"0":119,"1":79,...}` — either would be a
// silent, byte-shaped corruption of exactly the thing this milestone exists to
// move. Design doc §6.4 already names the correct envelope: "encode to base64,
// hand to the service worker" — and base64 encoding is `encode.ts` (M3-3),
// which the transfer driver owns, not this task.
//
// So this response carries a REPORT about the bytes — their length, where they
// actually came from, and their leading magic number — and the bytes themselves
// stay in the content script's own memory. Two consequences worth stating
// plainly rather than discovering later:
//
//   - The report is enough for the e2e suite to assert on real content (an
//     exact byte length and a `wOF2` signature that a zero-byte or opaque
//     response cannot produce), which is the whole reason this message exists
//     at this milestone.
//   - It is NOT yet enough for the transfer driver, which will need a
//     `base64` field alongside `report` once `encode.ts` is wired in. That is
//     an additive change to this one response type.
//
// `leadingBytesHex` is hex-encoded for the same reason `FontRejection`'s is
// (core's `fonts/validate.ts`): those bytes are attacker-chosen, they end up
// in diagnostics and potentially in user-facing copy, and hex is inert,
// fixed-width and diagnosable where a verbatim echo of four arbitrary bytes is
// none of those things.
import type { InboundMessageHandler } from '../messaging/guards.js';
import type {
  FontFetchReport,
  FontFetchResponseMessage,
  TypeoverMessage,
} from '../messaging/protocol.js';
import {
  describeFontFetchFailure,
  type FontFetchContext,
  type FontFetchFailure,
  type FontFetchOptions,
  fetchFontBytes,
} from './fetch.js';

/** How many leading bytes are reported. Four is what every signature validate.ts sniffs needs. */
const LEADING_BYTES = 4;

/** Lower case, space separated — the format `describeFontRejection` already uses. */
function leadingBytesHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes, 0, Math.min(LEADING_BYTES, bytes.byteLength))]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join(' ');
}

export function fontFetchReport(value: {
  bytes: ArrayBuffer;
  byteLength: number;
  finalUrl: string;
  redirected: boolean;
}): FontFetchReport {
  return {
    byteLength: value.byteLength,
    finalUrl: value.finalUrl,
    redirected: value.redirected,
    leadingBytesHex: leadingBytesHex(value.bytes),
  };
}

/**
 * Run one `font/fetch-request` and turn every outcome into a
 * `font/fetch-response`.
 *
 * A fetch failure comes back as this response's own `ok: false` branch, NOT as
 * a `ProtocolErrorMessage` and not as a thrown exception — protocol.ts is
 * explicit that `error` is for a payload that did not parse as a message at
 * all, while a response's `ok: false` is "a handler that otherwise understood
 * the request". A CDN refusing us is the second: the request was understood
 * perfectly and rung 1 simply did not produce bytes. Reporting it as a
 * protocol error would tell the caller the extension is broken when the honest
 * answer is "try rung 2".
 */
export async function runFontFetch(
  url: string,
  context: FontFetchContext,
  options?: FontFetchOptions,
): Promise<FontFetchResponseMessage> {
  const result = await fetchFontBytes(url, context, options);
  if (!result.ok) {
    return {
      type: 'font/fetch-response',
      ok: false,
      failure: {
        kind: result.failure.kind,
        message: describeFontFetchFailure(result.failure),
      },
    };
  }
  return { type: 'font/fetch-response', ok: true, report: fontFetchReport(result.value) };
}

/**
 * Wrap `next` with a handler for `font/fetch-request`.
 *
 * The `catch` is not redundant with `handleInboundMessage`'s. That one turns a
 * throwing handler into a `ProtocolErrorMessage`, which is a DIFFERENT message
 * type from the one `font/fetch-request` contracts for in `MessageContract` —
 * the same argument `capture/execute.ts` makes for its own try/catch. And
 * `fetchFontBytes` is contracted never to throw, so reaching this branch means
 * a bug in THIS code, which is exactly the case that must not be allowed to
 * masquerade as "the font could not be fetched" — hence the `internal-error`
 * failure kind, whose copy blames the extension rather than the font.
 */
export function createFontFetchMessageHandler(
  context: FontFetchContext,
  next: InboundMessageHandler,
): InboundMessageHandler {
  return async (message: TypeoverMessage, sender): Promise<TypeoverMessage> => {
    if (message.type !== 'font/fetch-request') return next(message, sender);
    try {
      return await runFontFetch(message.url, context);
    } catch {
      // Deliberately no detail from the thrown value: a content script's
      // `console` and its message payloads are both readable by the page, and
      // `capture/execute.ts` makes the same call for the same reason.
      const failure: FontFetchFailure = { kind: 'internal-error' };
      return {
        type: 'font/fetch-response',
        ok: false,
        failure: { kind: failure.kind, message: describeFontFetchFailure(failure) },
      };
    }
  };
}
