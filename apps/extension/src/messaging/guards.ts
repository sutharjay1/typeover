// SPDX-License-Identifier: GPL-3.0-or-later
// Runtime validation for every inbound message defined in `protocol.ts`.
//
// Why this exists alongside the types in `protocol.ts`: a content script
// shares its page's DOM with an untrusted site, and `chrome.runtime`'s
// transport does not itself guarantee that what arrives on the other end
// still matches the TypeScript type it was sent as — a stale build, a
// tampered page context, or plain data corruption can all produce a
// malformed payload. `parseTypeoverMessage` below is the runtime boundary
// that catches that: every listener must run its raw input through it (or
// `handleInboundMessage`, which does so automatically) before touching the
// payload as a `TypeoverMessage`.
//
// Where a message carries a `Capture` (`capture/response`), the `capture`
// field is handed to `@typeover/core`'s `parseCapture` untouched — read
// straight off the raw input object, before this file does any field-by-
// field work of its own on it. Per the M1-3 report's concern #3, a
// serialisation step that reshapes a value before `parseCapture` sees it
// could accidentally let extra properties leak onto `assets`; passing the
// raw value straight through avoids that class of bug entirely.

import {
  DEFAULT_MAX_FACE_BYTES,
  FONT_STYLES,
  MAX_FONT_FAMILY_STACK,
  MAX_ICON_RESTORATION_RULES,
  parseCapture,
  TYPE_ROLES,
} from '@typeover/core';
import { FONT_FETCH_FAILURE_KINDS } from '../fonts/fetch.js';
import { GOOGLE_FONTS_LOAD_FAILURE_KINDS } from '../fonts/google.js';
import {
  FieldError as BaseFieldError,
  field,
  requireBoolean,
  requireEnum,
  requireFiniteNumber,
  requireNonBlankString,
  requireObject,
} from '../shared/validate.js';
import { parsePopupState, WORKFLOW_ACTIONS } from '../workflow/state.js';
import type {
  ApplyRequestMessage,
  ApplyResponseMessage,
  ApplyScanRequestMessage,
  ApplyScanResponseMessage,
  CaptureRequestMessage,
  CaptureResponseMessage,
  FontFetchRequestMessage,
  FontFetchResponseMessage,
  FontGoogleRequestMessage,
  FontGoogleResponseMessage,
  FontStoreFacePayload,
  FontStoreRequestMessage,
  FontStoreResponseMessage,
  IconRestorationRule,
  MessageError,
  MessageErrorCode,
  ProtocolErrorMessage,
  RevertRequestMessage,
  RevertResponseMessage,
  TypeoverMessage,
} from './protocol.js';
import { FONT_STORE_SKIP_KINDS } from './protocol.js';

// ---------------------------------------------------------------------------
// Message-specific error wrapping. The shared `requireX` helpers (imported
// above) throw the shared, code-less `FieldError`; this file's own
// `FieldError` subclass attaches the `MessageErrorCode` this boundary needs
// (`invalid-message` by default, `invalid-capture` where noted below) so the
// top-level catch in `parseTypeoverMessage` can report the right code
// without every `requireX` call site needing to specify one.
// ---------------------------------------------------------------------------

class FieldError extends BaseFieldError {
  readonly code: MessageErrorCode;

  constructor(path: string, message: string, code: MessageErrorCode = 'invalid-message') {
    super(path, message);
    this.code = code;
  }
}

function fail(path: string, message: string, code?: MessageErrorCode): never {
  throw new FieldError(path, message, code);
}

const MESSAGE_ERROR_CODES: ReadonlySet<MessageErrorCode> = new Set([
  'invalid-message',
  'invalid-capture',
  'unknown-message-type',
  'internal-error',
]);

// ---------------------------------------------------------------------------
// Per-field parsers
// ---------------------------------------------------------------------------

function parseMessageError(value: unknown, path: string): MessageError {
  const obj = requireObject(value, path);
  const code = requireEnum(field(obj, 'code'), MESSAGE_ERROR_CODES, `${path}.code`);
  const message = requireNonBlankString(field(obj, 'message'), `${path}.message`);
  const pathRaw = field(obj, 'path');
  if (pathRaw === undefined) return { code, message };
  return { code, message, path: requireNonBlankString(pathRaw, `${path}.path`) };
}

function parseCaptureRequest(): CaptureRequestMessage {
  return { type: 'capture/request' };
}

function parseCaptureResponse(obj: Record<string, unknown>, path: string): CaptureResponseMessage {
  const ok = requireBoolean(field(obj, 'ok'), `${path}.ok`);
  if (ok) {
    // Deliberately the raw, untouched value — see the file header note.
    const result = parseCapture(field(obj, 'capture'));
    if (!result.ok) {
      // `result.error.path` already starts with `capture` (parseCapture's
      // own root), so this is `${path}.capture...`, not `${path}.capture.capture...`.
      return fail(`${path}.${result.error.path}`, result.error.message, 'invalid-capture');
    }
    return { type: 'capture/response', ok: true, capture: result.value };
  }
  return {
    type: 'capture/response',
    ok: false,
    error: parseMessageError(field(obj, 'error'), `${path}.error`),
  };
}

function parseFontFetchRequest(
  obj: Record<string, unknown>,
  path: string,
): FontFetchRequestMessage {
  // Shape only. Whether the string is a usable absolute `http(s)` URL is
  // `fonts/fetch.ts`'s decision, and it reports `invalid-url` /
  // `unsupported-scheme` as ordinary typed failures — duplicating that check
  // here would give the same input two different verdicts (a boundary
  // rejection and a fetch failure) depending on which layer noticed first.
  return {
    type: 'font/fetch-request',
    url: requireNonBlankString(field(obj, 'url'), `${path}.url`),
  };
}

function parseFontFetchResponse(
  obj: Record<string, unknown>,
  path: string,
): FontFetchResponseMessage {
  const ok = requireBoolean(field(obj, 'ok'), `${path}.ok`);
  if (ok) {
    const report = requireObject(field(obj, 'report'), `${path}.report`);
    return {
      type: 'font/fetch-response',
      ok: true,
      report: {
        byteLength: requireFiniteNumber(field(report, 'byteLength'), `${path}.report.byteLength`),
        finalUrl: requireNonBlankString(field(report, 'finalUrl'), `${path}.report.finalUrl`),
        redirected: requireBoolean(field(report, 'redirected'), `${path}.report.redirected`),
        // Non-blank because a report only exists for a non-empty body (an
        // empty one is an `empty-body` FAILURE, never a success), so at least
        // one byte was always available to encode.
        leadingBytesHex: requireNonBlankString(
          field(report, 'leadingBytesHex'),
          `${path}.report.leadingBytesHex`,
        ),
      },
    };
  }
  const failure = requireObject(field(obj, 'failure'), `${path}.failure`);
  return {
    type: 'font/fetch-response',
    ok: false,
    failure: {
      // Validated against `fonts/fetch.ts`'s own derived set rather than a
      // second hand-written copy — a list duplicated here would typecheck
      // forever while silently disagreeing the first time a failure kind is
      // added.
      kind: requireEnum(field(failure, 'kind'), FONT_FETCH_FAILURE_KINDS, `${path}.failure.kind`),
      message: requireNonBlankString(field(failure, 'message'), `${path}.failure.message`),
    },
  };
}

function parseFontGoogleRequest(
  obj: Record<string, unknown>,
  path: string,
): FontGoogleRequestMessage {
  const originalUrl = field(obj, 'originalUrl');
  return {
    // Shape only. Whether the family is one core's catalogue verifies, and
    // whether the weight exists for it, are `fonts/google.ts`'s decisions and
    // come back as ordinary typed failures — checking them here too would give
    // one input two different verdicts depending on which layer noticed first,
    // the same call `parseFontFetchRequest` makes about URLs.
    type: 'font/google-request',
    family: requireNonBlankString(field(obj, 'family'), `${path}.family`),
    weight: requireFiniteNumber(field(obj, 'weight'), `${path}.weight`),
    // Against `@typeover/core`'s own set, not a copy: a style this build did
    // not know would otherwise be passed through to the URL builder and
    // silently produce an upright face for an italic request.
    style: requireEnum(field(obj, 'style'), FONT_STYLES, `${path}.style`),
    ...(originalUrl === undefined
      ? {}
      : { originalUrl: requireNonBlankString(originalUrl, `${path}.originalUrl`) }),
  };
}

function parseFontGoogleResponse(
  obj: Record<string, unknown>,
  path: string,
): FontGoogleResponseMessage {
  const ok = requireBoolean(field(obj, 'ok'), `${path}.ok`);
  if (ok) {
    const sheet = requireObject(field(obj, 'stylesheet'), `${path}.stylesheet`);
    const originalBase64 = field(sheet, 'originalBase64');
    if (
      typeof originalBase64 === 'string' &&
      originalBase64.length > 4 * Math.ceil(DEFAULT_MAX_FACE_BYTES / 3)
    ) {
      fail(`${path}.stylesheet.originalBase64`, 'exceeds the single-font size limit');
    }
    return {
      type: 'font/google-response',
      ok: true,
      stylesheet: {
        url: requireNonBlankString(field(sheet, 'url'), `${path}.stylesheet.url`),
        // Non-blank because the sanitiser only reports success for at least
        // one `@font-face` block, so an empty string here would mean the
        // sender and this validator disagree about what success means.
        css: requireNonBlankString(field(sheet, 'css'), `${path}.stylesheet.css`),
        faceCount: requireFiniteNumber(field(sheet, 'faceCount'), `${path}.stylesheet.faceCount`),
        ...(originalBase64 === undefined
          ? {}
          : {
              originalBase64: requireNonBlankString(
                originalBase64,
                `${path}.stylesheet.originalBase64`,
              ),
            }),
      },
    };
  }
  const failure = requireObject(field(obj, 'failure'), `${path}.failure`);
  return {
    type: 'font/google-response',
    ok: false,
    failure: {
      // Derived from `fonts/google.ts`'s own exhaustive record, same reasoning
      // as the fetch failure kinds above.
      kind: requireEnum(
        field(failure, 'kind'),
        GOOGLE_FONTS_LOAD_FAILURE_KINDS,
        `${path}.failure.kind`,
      ),
      message: requireNonBlankString(field(failure, 'message'), `${path}.failure.message`),
      decidedLocally: requireBoolean(
        field(failure, 'decidedLocally'),
        `${path}.failure.decidedLocally`,
      ),
    },
  };
}

function parseFontStoreFace(value: unknown, path: string): FontStoreFacePayload {
  const obj = requireObject(value, path);
  return {
    fontId: requireNonBlankString(field(obj, 'fontId'), `${path}.fontId`),
    // Against `@typeover/core`'s own set, not a copy: the broker orders and
    // evicts by role, so a role this build does not know would silently sort
    // as "least important" and be the first thing dropped.
    role: requireEnum(field(obj, 'role'), TYPE_ROLES, `${path}.role`),
    // Shape only — whether the string decodes, and whether what it decodes to
    // is a font at all, is the broker's decision and comes back as a typed
    // skip. Checking it twice would give one input two different verdicts.
    base64: requireNonBlankString(field(obj, 'base64'), `${path}.base64`),
  };
}

function parseFontStoreRequest(
  obj: Record<string, unknown>,
  path: string,
): FontStoreRequestMessage {
  const facesRaw = field(obj, 'faces');
  if (!Array.isArray(facesRaw)) fail(`${path}.faces`, 'must be an array');
  return {
    type: 'font/store-request',
    faces: facesRaw.map((face, index) => parseFontStoreFace(face, `${path}.faces[${index}]`)),
  };
}

function parseFontStoreResponse(
  obj: Record<string, unknown>,
  path: string,
): FontStoreResponseMessage {
  const ok = requireBoolean(field(obj, 'ok'), `${path}.ok`);
  if (!ok) {
    return {
      type: 'font/store-response',
      ok: false,
      error: parseMessageError(field(obj, 'error'), `${path}.error`),
    };
  }
  const report = requireObject(field(obj, 'report'), `${path}.report`);
  const storedRaw = field(report, 'stored');
  const evictedRaw = field(report, 'evicted');
  const skippedRaw = field(report, 'skipped');
  if (!Array.isArray(storedRaw)) fail(`${path}.report.stored`, 'must be an array');
  if (!Array.isArray(evictedRaw)) fail(`${path}.report.evicted`, 'must be an array');
  if (!Array.isArray(skippedRaw)) fail(`${path}.report.skipped`, 'must be an array');

  const noticeRaw = field(report, 'notice');
  // `null` is the meaningful "nothing to tell the user" value, so it is
  // accepted explicitly rather than falling through to the non-blank check.
  const notice =
    noticeRaw === null ? null : requireNonBlankString(noticeRaw, `${path}.report.notice`);

  return {
    type: 'font/store-response',
    ok: true,
    report: {
      stored: storedRaw.map((id, index) =>
        requireNonBlankString(id, `${path}.report.stored[${index}]`),
      ),
      evicted: evictedRaw.map((id, index) =>
        requireNonBlankString(id, `${path}.report.evicted[${index}]`),
      ),
      skipped: skippedRaw.map((raw, index) => {
        const skipPath = `${path}.report.skipped[${index}]`;
        const skip = requireObject(raw, skipPath);
        return {
          fontId: requireNonBlankString(field(skip, 'fontId'), `${skipPath}.fontId`),
          // Derived from `protocol.ts`'s own union, same reasoning as the
          // fetch failure kinds above.
          kind: requireEnum(field(skip, 'kind'), FONT_STORE_SKIP_KINDS, `${skipPath}.kind`),
          reason: requireNonBlankString(field(skip, 'reason'), `${skipPath}.reason`),
        };
      }),
      notice,
    },
  };
}

function parseApplyRequest(obj: Record<string, unknown>, path: string): ApplyRequestMessage {
  const libraryEntryId = requireNonBlankString(
    field(obj, 'libraryEntryId'),
    `${path}.libraryEntryId`,
  );
  const targetTabId = requireFiniteNumber(field(obj, 'targetTabId'), `${path}.targetTabId`);
  return { type: 'apply/request', libraryEntryId, targetTabId };
}

function parseApplyResponse(obj: Record<string, unknown>, path: string): ApplyResponseMessage {
  const ok = requireBoolean(field(obj, 'ok'), `${path}.ok`);
  if (ok) {
    const report = requireObject(field(obj, 'report'), `${path}.report`);
    return {
      type: 'apply/response',
      ok: true,
      tabId: requireFiniteNumber(field(obj, 'tabId'), `${path}.tabId`),
      report: {
        cssLength: requireFiniteNumber(field(report, 'cssLength'), `${path}.report.cssLength`),
        fontFaces: requireFiniteNumber(field(report, 'fontFaces'), `${path}.report.fontFaces`),
        droppedFaces: requireFiniteNumber(
          field(report, 'droppedFaces'),
          `${path}.report.droppedFaces`,
        ),
        ladderLevels: requireFiniteNumber(
          field(report, 'ladderLevels'),
          `${path}.report.ladderLevels`,
        ),
        iconRules: requireFiniteNumber(field(report, 'iconRules'), `${path}.report.iconRules`),
        iconElements: requireFiniteNumber(
          field(report, 'iconElements'),
          `${path}.report.iconElements`,
        ),
        iconScanTruncated: requireBoolean(
          field(report, 'iconScanTruncated'),
          `${path}.report.iconScanTruncated`,
        ),
        replacedPriorApply: requireBoolean(
          field(report, 'replacedPriorApply'),
          `${path}.report.replacedPriorApply`,
        ),
      },
    };
  }
  return {
    type: 'apply/response',
    ok: false,
    error: parseMessageError(field(obj, 'error'), `${path}.error`),
  };
}

function parseApplyScanRequest(): ApplyScanRequestMessage {
  return { type: 'apply/scan-request' };
}

/**
 * One icon restoration rule off the wire.
 *
 * BOUNDED, not merely shaped, and every bound is `@typeover/core`'s own rather
 * than a number chosen here. This payload is composed by a CONTENT SCRIPT,
 * which shares a world with an untrusted page, and it goes on to be
 * interpolated (through M4-1's serialisers) into CSS injected into that same
 * page. `buildStyleRule` would refuse an unsafe selector and
 * `serializeDeclaration` an unusable family, so nothing here is the last line
 * of defence — but a 10,000-entry stack that is dropped one layer later is
 * still 10,000 entries this worker allocated and walked on a hostile page's
 * say-so, and `MAX_FONT_FAMILY_STACK` is the number M4-1 will apply anyway.
 */
function parseIconRestorationRule(value: unknown, path: string): IconRestorationRule {
  const obj = requireObject(value, path);
  const stackRaw = field(obj, 'stack');
  if (!Array.isArray(stackRaw)) fail(`${path}.stack`, 'must be an array');
  if (stackRaw.length === 0) fail(`${path}.stack`, 'must contain at least one entry');
  if (stackRaw.length > MAX_FONT_FAMILY_STACK) {
    fail(`${path}.stack`, `must contain at most ${MAX_FONT_FAMILY_STACK} entries`);
  }
  const weightRaw = field(obj, 'weight');
  return {
    selector: requireNonBlankString(field(obj, 'selector'), `${path}.selector`),
    stack: stackRaw.map((entry, index) => requireNonBlankString(entry, `${path}.stack[${index}]`)),
    // `null` is the documented "did not parse" value and is NOT the same as a
    // missing field — see `IconRestorationRule`.
    weight: weightRaw === null ? null : requireFiniteNumber(weightRaw, `${path}.weight`),
  };
}

function parseApplyScanResponse(
  obj: Record<string, unknown>,
  path: string,
): ApplyScanResponseMessage {
  const ok = requireBoolean(field(obj, 'ok'), `${path}.ok`);
  if (!ok) {
    return {
      type: 'apply/scan-response',
      ok: false,
      error: parseMessageError(field(obj, 'error'), `${path}.error`),
    };
  }
  const rulesRaw = field(obj, 'rules');
  if (!Array.isArray(rulesRaw)) fail(`${path}.rules`, 'must be an array');
  // M4-3 emits at most `MAX_ICON_RESTORATION_RULES` and raises `truncated`
  // rather than exceeding it, so more than that did not come from
  // `buildIconPreservation`.
  if (rulesRaw.length > MAX_ICON_RESTORATION_RULES) {
    fail(`${path}.rules`, `must contain at most ${MAX_ICON_RESTORATION_RULES} entries`);
  }
  return {
    type: 'apply/scan-response',
    ok: true,
    rules: rulesRaw.map((rule, index) => parseIconRestorationRule(rule, `${path}.rules[${index}]`)),
    iconElements: requireFiniteNumber(field(obj, 'iconElements'), `${path}.iconElements`),
    preservedElements: requireFiniteNumber(
      field(obj, 'preservedElements'),
      `${path}.preservedElements`,
    ),
    truncated: requireBoolean(field(obj, 'truncated'), `${path}.truncated`),
  };
}

function parseRevertRequest(obj: Record<string, unknown>, path: string): RevertRequestMessage {
  return {
    type: 'revert/request',
    tabId: requireFiniteNumber(field(obj, 'tabId'), `${path}.tabId`),
  };
}

function parseRevertResponse(obj: Record<string, unknown>, path: string): RevertResponseMessage {
  const ok = requireBoolean(field(obj, 'ok'), `${path}.ok`);
  if (ok) {
    return {
      type: 'revert/response',
      ok: true,
      tabId: requireFiniteNumber(field(obj, 'tabId'), `${path}.tabId`),
    };
  }
  return {
    type: 'revert/response',
    ok: false,
    error: parseMessageError(field(obj, 'error'), `${path}.error`),
  };
}

function parseProtocolError(obj: Record<string, unknown>, path: string): ProtocolErrorMessage {
  return { type: 'error', error: parseMessageError(field(obj, 'error'), `${path}.error`) };
}

// ---------------------------------------------------------------------------
// The boundary
// ---------------------------------------------------------------------------

export type MessageParseResult =
  | { ok: true; value: TypeoverMessage }
  | { ok: false; error: MessageError };

/**
 * Parse and validate an unknown value as a `TypeoverMessage`. Never throws —
 * every failure, including one raised deep inside `parseCapture`, is
 * returned as a typed `{ ok: false, error }` result, so a caller (in
 * particular a `chrome.runtime.onMessage` listener, which runs inside the
 * service worker) can never let a malformed message turn into an uncaught
 * exception.
 */
export function parseTypeoverMessage(input: unknown): MessageParseResult {
  try {
    const obj = requireObject(input, 'message');
    const type = field(obj, 'type');
    switch (type) {
      case 'workflow/request': {
        const tabId = field(obj, 'tabId');
        if (
          tabId !== null &&
          (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId < 0)
        ) {
          fail('message.tabId', 'must identify an active tab');
        }
        return {
          ok: true,
          value: {
            type,
            action: requireEnum(field(obj, 'action'), WORKFLOW_ACTIONS, 'message.action'),
            tabId,
          },
        };
      }
      case 'workflow/response':
        return {
          ok: true,
          value: { type, state: parsePopupState(field(obj, 'state'), 'message.state') },
        };
      case 'capture/request':
        return { ok: true, value: parseCaptureRequest() };
      case 'capture/response':
        return { ok: true, value: parseCaptureResponse(obj, 'message') };
      case 'font/fetch-request':
        return { ok: true, value: parseFontFetchRequest(obj, 'message') };
      case 'font/fetch-response':
        return { ok: true, value: parseFontFetchResponse(obj, 'message') };
      case 'font/google-request':
        return { ok: true, value: parseFontGoogleRequest(obj, 'message') };
      case 'font/google-response':
        return { ok: true, value: parseFontGoogleResponse(obj, 'message') };
      case 'font/store-request':
        return { ok: true, value: parseFontStoreRequest(obj, 'message') };
      case 'font/store-response':
        return { ok: true, value: parseFontStoreResponse(obj, 'message') };
      case 'apply/request':
        return { ok: true, value: parseApplyRequest(obj, 'message') };
      case 'apply/response':
        return { ok: true, value: parseApplyResponse(obj, 'message') };
      case 'apply/scan-request':
        return { ok: true, value: parseApplyScanRequest() };
      case 'apply/scan-response':
        return { ok: true, value: parseApplyScanResponse(obj, 'message') };
      case 'revert/request':
        return { ok: true, value: parseRevertRequest(obj, 'message') };
      case 'revert/response':
        return { ok: true, value: parseRevertResponse(obj, 'message') };
      case 'error':
        return { ok: true, value: parseProtocolError(obj, 'message') };
      default:
        return {
          ok: false,
          error: {
            code: 'unknown-message-type',
            message: `unknown message type ${JSON.stringify(type)}`,
          },
        };
    }
  } catch (err) {
    // Check the local, code-carrying subclass first — a plain `BaseFieldError`
    // (thrown directly by the shared `requireX` helpers, e.g. the top-level
    // `requireObject` above) is not an instance of it, so it falls through
    // to the `invalid-message` default below.
    if (err instanceof FieldError) {
      return { ok: false, error: { code: err.code, message: err.message, path: err.path } };
    }
    if (err instanceof BaseFieldError) {
      return {
        ok: false,
        error: { code: 'invalid-message', message: err.message, path: err.path },
      };
    }
    // Defensive: nothing in the parsers above should throw anything else,
    // but a caller must still get a typed result, not an exception.
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: { code: 'internal-error', message } };
  }
}

// ---------------------------------------------------------------------------
// Listener wiring
// ---------------------------------------------------------------------------

export type InboundMessageHandler = (
  message: TypeoverMessage,
  sender: chrome.runtime.MessageSender,
) => TypeoverMessage | Promise<TypeoverMessage>;

/**
 * Validate `raw`, then run `handler` — the one path every listener should
 * use rather than touching `raw` directly. Two failure modes are both
 * converted into a typed `ProtocolErrorMessage` instead of throwing:
 *
 *   1. `raw` doesn't parse as a `TypeoverMessage` at all (malformed/hostile
 *      input) — `handler` is never called.
 *   2. `handler` itself throws (synchronously or via a rejected promise)
 *      while processing an otherwise well-formed message.
 *
 * Either way, this function's returned promise always resolves — it never
 * rejects — so a `chrome.runtime.onMessage` listener built on it can never
 * crash the service worker on bad input.
 */
export function handleInboundMessage(
  raw: unknown,
  sender: chrome.runtime.MessageSender,
  handler: InboundMessageHandler,
): Promise<TypeoverMessage> {
  const parsed = parseTypeoverMessage(raw);
  if (!parsed.ok) {
    const errorMessage: ProtocolErrorMessage = { type: 'error', error: parsed.error };
    return Promise.resolve(errorMessage);
  }
  return Promise.resolve()
    .then(() => handler(parsed.value, sender))
    .catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      const errorMessage: ProtocolErrorMessage = {
        type: 'error',
        error: { code: 'internal-error', message },
      };
      return errorMessage;
    });
}

/**
 * Register `handler` as the extension's single `chrome.runtime.onMessage`
 * router. Every message a future listener wants to act on should go through
 * this (or `handleInboundMessage` directly, for tests) rather than a bare
 * `chrome.runtime.onMessage.addListener` call — that bare form is exactly
 * the "listener touches the payload before validating" shape this file
 * exists to prevent.
 */
export function registerMessageRouter(handler: InboundMessageHandler): void {
  chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
    handleInboundMessage(message, sender, handler).then(sendResponse);
    return true;
  });
}
