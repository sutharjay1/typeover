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
import { parseCapture } from '@typeover/core';
import {
  FieldError as BaseFieldError,
  field,
  requireBoolean,
  requireEnum,
  requireFiniteNumber,
  requireNonBlankString,
  requireObject,
} from '../shared/validate.js';
import type {
  ApplyRequestMessage,
  ApplyResponseMessage,
  CaptureRequestMessage,
  CaptureResponseMessage,
  MessageError,
  MessageErrorCode,
  ProtocolErrorMessage,
  RevertRequestMessage,
  RevertResponseMessage,
  TypeoverMessage,
} from './protocol.js';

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
    return {
      type: 'apply/response',
      ok: true,
      tabId: requireFiniteNumber(field(obj, 'tabId'), `${path}.tabId`),
    };
  }
  return {
    type: 'apply/response',
    ok: false,
    error: parseMessageError(field(obj, 'error'), `${path}.error`),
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
      case 'capture/request':
        return { ok: true, value: parseCaptureRequest() };
      case 'capture/response':
        return { ok: true, value: parseCaptureResponse(obj, 'message') };
      case 'apply/request':
        return { ok: true, value: parseApplyRequest(obj, 'message') };
      case 'apply/response':
        return { ok: true, value: parseApplyResponse(obj, 'message') };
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
