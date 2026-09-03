// SPDX-License-Identifier: GPL-3.0-or-later
// The typed message surface between popup, background, and content script —
// SPEC §6.6 / design doc §6 (data flow) and §8 (security model). This file
// is the single place every message the system sends is declared as a
// member of one discriminated union (`TypeoverMessage`). Nothing that
// crosses a `chrome.runtime`/`chrome.tabs` message boundary should be typed
// ad hoc elsewhere — a new message kind is added here, once.
//
// Design doc §6's flow names the three round trips this protocol covers:
//   - capture: popup asks the content script (via the background router) to
//     sample the active page and hand back a `Capture` (design doc §6,
//     "popup: Copy").
//   - apply: popup asks the background worker to read a stored capture's
//     bytes back out of session storage and inject them into a target tab
//     (design doc §6, "popup: Apply").
//   - revert: popup asks the background worker to undo a prior apply on a
//     given tab (design doc §7.4).
//
// Every message this protocol defines is plain, JSON-serialisable data (no
// functions, no class instances) — required for it to survive
// `chrome.runtime.sendMessage`'s structured-clone-like transport, and
// exactly the property `parseCapture` and this file's own `guards.ts`
// validator both assume.
//
// Deliberately NOT covered here: `FontApplyOutcome` (packages/core's
// `types/capture.ts`) has no message of its own. Per that file's design
// note, it's discovered by the content script attempting the injection on
// its own tab, not communicated as a distinct request/response pair — the
// `apply/response` failure path (a `blocked-by-target-csp`-flavoured
// `MessageError`, once M4 produces one) carries that outcome instead of a
// dedicated message shape.
import type { Capture } from '@typeover/core';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * The fixed set of ways a message can fail to be understood or acted on.
 * `invalid-message` / `invalid-capture` are boundary failures (this file's
 * own guard rejected the shape); `unknown-message-type` is a `type` this
 * union does not define; `internal-error` is a handler throwing while
 * processing an otherwise well-formed message. Kept as a closed enum-like
 * union (not a bare `string`) so a consumer can `switch` over it
 * exhaustively if it ever needs to.
 */
export type MessageErrorCode =
  | 'invalid-message'
  | 'invalid-capture'
  | 'unknown-message-type'
  | 'internal-error';

/**
 * A typed failure carried inside a response, never thrown across the
 * message boundary. `path`, when present, is a dotted, JS-property-access
 * style path (e.g. `capture.fonts[0].transfer.url`) — for a `capture/*`
 * failure this is `parseCapture`'s own `CaptureParseError.path`, threaded
 * through unmodified per the M1-3 report's guidance so a rejected capture's
 * most direct debugging signal survives the message envelope.
 */
export type MessageError = {
  code: MessageErrorCode;
  message: string;
  path?: string;
};

// ---------------------------------------------------------------------------
// Capture
// ---------------------------------------------------------------------------

/** Sent by the popup (via the background router) to the content script of the active tab. */
export type CaptureRequestMessage = {
  type: 'capture/request';
};

export type CaptureResponseMessage =
  | { type: 'capture/response'; ok: true; capture: Capture }
  | { type: 'capture/response'; ok: false; error: MessageError };

// ---------------------------------------------------------------------------
// Apply
// ---------------------------------------------------------------------------

/**
 * Sent by the popup to the background worker. `libraryEntryId` addresses a
 * capture already persisted by `storage/library.ts` — Apply never re-derives
 * a capture from a message payload, per design doc §6's "Capture is
 * self-contained."
 */
export type ApplyRequestMessage = {
  type: 'apply/request';
  libraryEntryId: string;
  targetTabId: number;
};

export type ApplyResponseMessage =
  | { type: 'apply/response'; ok: true; tabId: number }
  | { type: 'apply/response'; ok: false; error: MessageError };

// ---------------------------------------------------------------------------
// Revert
// ---------------------------------------------------------------------------

/** Sent by the popup to the background worker. `tabId` is the target tab an apply ran on. */
export type RevertRequestMessage = {
  type: 'revert/request';
  tabId: number;
};

export type RevertResponseMessage =
  | { type: 'revert/response'; ok: true; tabId: number }
  | { type: 'revert/response'; ok: false; error: MessageError };

// ---------------------------------------------------------------------------
// Protocol-level failure
// ---------------------------------------------------------------------------

/**
 * A failure the protocol boundary itself produced — the raw payload didn't
 * parse as any known message at all (unknown `type`, wrong shape, not an
 * object). Distinct from a response message's own `ok: false` branch (e.g.
 * `CaptureResponseMessage`'s), which is a domain-level failure (e.g. a
 * capture that failed to parse) returned by a handler that otherwise
 * understood the request. See `guards.ts`'s `parseTypeoverMessage` and
 * `handleInboundMessage`, which are what actually produce values of this
 * type.
 */
export type ProtocolErrorMessage = {
  type: 'error';
  error: MessageError;
};

// ---------------------------------------------------------------------------
// The union
// ---------------------------------------------------------------------------

/** Every message this system sends across a `chrome.runtime` boundary, in one place. */
export type TypeoverMessage =
  | CaptureRequestMessage
  | CaptureResponseMessage
  | ApplyRequestMessage
  | ApplyResponseMessage
  | RevertRequestMessage
  | RevertResponseMessage
  | ProtocolErrorMessage;

export type TypeoverMessageType = TypeoverMessage['type'];

/**
 * Maps each *request* message's `type` to its request and response shapes.
 * This is what lets `sendTypeoverMessage` below type-check a sender's
 * request/response pairing rather than merely typing each message in
 * isolation: passing a `type` this map doesn't have a key for is a compile
 * error, and the second argument is constrained to exactly that request's
 * own payload shape (no missing/extra/mismatched fields).
 */
export type MessageContract = {
  'capture/request': { request: CaptureRequestMessage; response: CaptureResponseMessage };
  'apply/request': { request: ApplyRequestMessage; response: ApplyResponseMessage };
  'revert/request': { request: RevertRequestMessage; response: RevertResponseMessage };
};

/** The only `type` values a sender may originate a request with. */
export type RequestMessageType = keyof MessageContract;

/**
 * Exhaustiveness helper mirroring `@typeover/core`'s `assertNever` — call in
 * the `default` branch of a switch over `TypeoverMessage['type']` (or any
 * sub-union here) so an added message variant with no matching `case` is a
 * `pnpm typecheck` failure, not a runtime surprise.
 */
export function assertNeverMessage(x: never): never {
  throw new Error(`Unhandled message type: ${JSON.stringify(x)}`);
}

/**
 * Send a request and get back its correctly-typed response — the
 * request/response pairing itself is checked by `pnpm typecheck`, not by
 * convention: `type` must be a key of `MessageContract` (an unlisted string
 * fails to compile), and `payload` must be exactly that request's own field
 * set (`Omit<request, 'type'>`), so a caller cannot send an `apply/request`
 * shaped like a `revert/request` or omit a required field.
 *
 * This function does not itself validate the *response* it gets back —
 * `chrome.runtime.sendMessage` resolves with whatever the receiving end
 * sent, which may be a well-behaved extension context or (in principle) a
 * compromised one. Callers that need that guarantee should run the result
 * through `guards.ts`'s `parseTypeoverMessage` before trusting it; this
 * function only owns the compile-time request/response pairing.
 */
export function sendTypeoverMessage<T extends RequestMessageType>(
  type: T,
  payload: Omit<MessageContract[T]['request'], 'type'>,
): Promise<MessageContract[T]['response']> {
  const message = { type, ...payload } as MessageContract[T]['request'];
  return chrome.runtime.sendMessage(message) as Promise<MessageContract[T]['response']>;
}
