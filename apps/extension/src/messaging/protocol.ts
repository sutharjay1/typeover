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
//   - font storage (M3-4): a capture's fetched font bytes are handed to the
//     background worker, the only context that can write session storage, to
//     be validated and held there for the session (design doc §7.2, P0-5).
//   - font fetch (M3-1): the source page's content script is asked for one
//     `@font-face` source's bytes, fetched under that page's own CORS grant
//     (SPEC §6.4). The one round trip that MUST originate a network request in
//     the content script and never in the service worker.
//   - Google Fonts fallback (M3-5): a content script is asked to fetch one
//     face's stylesheet from fonts.googleapis.com — SPEC §6.4 rung 2, under
//     §8.3's user-initiated carve-out. The request message IS the user action:
//     nothing in the extension's lifecycle sends it, and a page cannot.
//   - apply: popup asks the background worker to read a stored capture's
//     bytes back out of session storage and inject them into a target tab
//     (design doc §6, "popup: Apply").
//   - apply scan (M4-4): the background worker asks the TARGET tab's content
//     script to run M4-3's icon-font scan against the live document, before
//     anything is injected. The one round trip that goes worker → content
//     script rather than the other way, and the only reason it exists is that
//     `buildIconPreservation` needs a `Document` and a service worker has none.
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
import type { Capture, FontStyle, TypeRole } from '@typeover/core';
import type { FontFetchFailureKind } from '../fonts/fetch.js';
import type { GoogleFontsLoadFailureKind } from '../fonts/google.js';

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
// Font fetch (M3-1)
// ---------------------------------------------------------------------------

/**
 * Sent to the content script of the SOURCE page, asking it to fetch one
 * `@font-face` source under that page's own CORS grant (SPEC §6.4).
 *
 * `url` is the only field, and that is deliberate: the fetch timeout is module
 * policy in `fonts/fetch.ts`, not a request field. A timeout a sender could
 * lengthen would be a denial-of-service lever on the capture, and this project
 * has three times had a bound added for cost quietly become an input to
 * correctness.
 *
 * There is no service-worker equivalent of this message and there must never
 * be one — fetching font bytes from the worker is the thing SPEC §6.4 and
 * FONT-LICENSING.md both forbid.
 */
export type FontFetchRequestMessage = {
  type: 'font/fetch-request';
  /** An absolute `http:`/`https:` URL, already resolved against the source document's base. */
  url: string;
};

/**
 * What the content script learned about the bytes — NOT the bytes.
 *
 * `chrome.runtime`/`chrome.tabs` messaging serialises as JSON, so an
 * `ArrayBuffer` would arrive as `{}` and a `Uint8Array` as an object of index
 * keys. Design doc §6.4's envelope for the bytes themselves is base64, which
 * is `encode.ts` (M3-3) and belongs to the transfer driver; this response
 * grows a `base64` field when that lands. See `fonts/message.ts`'s header.
 */
export type FontFetchReport = {
  byteLength: number;
  /** `Response.url` — where the bytes came from after any redirects, which may not be the requested URL. */
  finalUrl: string;
  redirected: boolean;
  /** The leading bytes, hex-encoded, lower case, space separated — same inert form as `FontRejection`'s. */
  leadingBytesHex: string;
};

/**
 * A fetch failure on the wire. `kind` is `fonts/fetch.ts`'s closed
 * `FontFetchFailureKind`; `message` is `describeFontFetchFailure`'s user-facing
 * sentence (P0-6).
 *
 * The rich union's per-variant detail (an HTTP status, a scheme) is folded into
 * `message` rather than carried as fields, because every current consumer wants
 * the sentence and a receiver has to validate whatever crosses this boundary —
 * a closed enum plus a string is validatable in `guards.ts` without a parser
 * per variant.
 */
export type FontFetchFailureReport = {
  kind: FontFetchFailureKind;
  message: string;
};

/**
 * A fetch that produced no bytes comes back on this response's own `ok: false`
 * branch, never as a `ProtocolErrorMessage`: a CDN refusing us is a request
 * the handler understood perfectly, which is exactly the distinction the
 * `error` type's own comment below draws. And it is emphatically not a rung-4
 * verdict — see `fonts/fetch.ts`'s `fontFetchFailureToTransferOutcome`.
 */
export type FontFetchResponseMessage =
  | { type: 'font/fetch-response'; ok: true; report: FontFetchReport }
  | { type: 'font/fetch-response'; ok: false; failure: FontFetchFailureReport };

// ---------------------------------------------------------------------------
// Google Fonts fallback (M3-5)
// ---------------------------------------------------------------------------

/**
 * Sent to the content script of the page rung 2 will serve, asking it to
 * fetch one face's Google Fonts stylesheet — SPEC §6.4 rung 2, under SPEC
 * §8.3's user-initiated carve-out.
 *
 * THIS MESSAGE IS THE USER ACTION, and that is the whole design. Nothing in
 * the extension's own lifecycle sends it: no page load, no capture, no
 * background task. It originates from an extension context acting on
 * something the user clicked, and a web page cannot originate it at all
 * (`externally_connectable` is not declared, so `chrome.runtime.onMessage`
 * is not reachable from a page). See `fonts/google.ts`'s header.
 *
 * The three fields are the FACE, not a URL — deliberately. A sender cannot
 * name the address to be fetched: `@typeover/core` builds that from its own
 * verified catalogue, so no message can point this extension at an arbitrary
 * host, and no message can reach a commercial family Google would otherwise
 * serve from its restricted delivery path. The timeout is module policy in
 * `fonts/google.ts`, not a request field, for the reason
 * `FontFetchRequestMessage` gives.
 */
export type FontGoogleRequestMessage = {
  type: 'font/google-request';
  /** `FontDescriptor.family`, matched against core's catalogue by identity fold. */
  family: string;
  /** `FontDescriptor.weight`. Matched exactly — Google's endpoint 400s on a weight a family lacks. */
  weight: number;
  style: FontStyle;
};

/**
 * The stylesheet, as CSS TEXT.
 *
 * Unlike `FontFetchReport`, this response carries the actual payload, and it
 * can: `chrome.runtime` messaging serialises as JSON, which mangles an
 * `ArrayBuffer` into `{}` but carries a string intact. So rung 2 has none of
 * rung 1's message-boundary problem — no base64 envelope to design, nothing
 * for M4 to reassemble. `css` goes straight into an `insertCSS` payload.
 *
 * It is already validated when it arrives: the content script ran it through
 * `@typeover/core`'s `sanitizeGoogleFontsStylesheet`, which accepts nothing
 * but `@font-face` blocks whose every `url()` resolves to fonts.gstatic.com,
 * and REBUILDS the text from what it checked.
 */
export type FontGoogleStylesheet = {
  /** The CSS2 URL the stylesheet came from — what goes in `TransferOutcome.url`. */
  url: string;
  css: string;
  faceCount: number;
};

/**
 * A rung-2 failure on the wire. `kind` is `fonts/google.ts`'s closed
 * `GoogleFontsLoadFailureKind`; `message` is the user-facing sentence (P0-6).
 *
 * `decidedLocally` is not diagnostics. It says whether this verdict cost a
 * network request, which is the property SPEC §8.3 constrains and the one
 * M3-5's acceptance criteria measure — a caller (and a test) can assert "no
 * egress happened" from the response itself rather than by inspecting a
 * network log.
 */
export type FontGoogleFailureReport = {
  kind: GoogleFontsLoadFailureKind;
  message: string;
  decidedLocally: boolean;
};

/**
 * A face rung 2 cannot serve comes back on this response's own `ok: false`
 * branch, never as a `ProtocolErrorMessage` — the handler understood the
 * request perfectly. And it is emphatically NOT a rung-4 verdict: rung 3 is
 * still untried. See `fonts/google.ts`'s failure union.
 */
export type FontGoogleResponseMessage =
  | { type: 'font/google-response'; ok: true; stylesheet: FontGoogleStylesheet }
  | { type: 'font/google-response'; ok: false; failure: FontGoogleFailureReport };

// ---------------------------------------------------------------------------
// Font storage (M3-4)
// ---------------------------------------------------------------------------

/**
 * Sent to the BACKGROUND WORKER with a capture's fetched font bytes, for the
 * session storage broker to validate and hold (`storage/broker.ts`).
 *
 * Bytes travel base64-encoded because this transport serialises as JSON: an
 * `ArrayBuffer` arrives as `{}` and a `Uint8Array` as an object of index
 * keys. They are decoded, sniffed and size-checked by the receiver, never by
 * the sender — the content script that fetched them shares a world with the
 * page that chose them.
 *
 * There is no matching "read the bytes back" message, and there must not be
 * one: session storage is left at its default `TRUSTED_CONTEXTS` access level
 * precisely so a content script cannot obtain font bytes, and a message that
 * handed them back would undo that by hand (design doc §8's threat table).
 *
 * `role` rides along with each face because the broker orders and evicts BY
 * role, and `FontDescriptor` does not carry one — it lives on the capture's
 * tokens, which the receiver does not have.
 */
export type FontStoreFacePayload = {
  /** The `FontDescriptor.id` these bytes belong to. */
  fontId: string;
  role: TypeRole;
  /** Standard base64 of the raw bytes, exactly as fetched. */
  base64: string;
};

export type FontStoreRequestMessage = {
  type: 'font/store-request';
  faces: FontStoreFacePayload[];
};

/**
 * What the broker did — never the bytes, which no caller of this needs and
 * which the paragraph above explains why not to echo.
 *
 * `notice` is the one sentence a user is owed when something did not travel
 * (P0-6): it is `null` only when everything was stored and nothing was
 * dropped.
 */
/**
 * Why one face did not travel. Lives HERE, not in the broker, because it is
 * part of the wire contract: `guards.ts` validates an inbound report against
 * it, and a boundary validator reaching into a storage module for its
 * vocabulary is the wrong direction of dependency (it also made
 * `protocol.ts` and `broker.ts` import each other).
 *
 * The set is derived from the type through an exhaustive `Record`, so adding
 * a member without adding it to the set is a `pnpm typecheck` failure rather
 * than a validator that silently rejects a kind the broker emits.
 */
export type FontStoreSkipKind =
  | 'rejected'
  | 'unsupported-format'
  | 'quota-exhausted'
  | 'duplicate'
  | 'malformed-payload';

const FONT_STORE_SKIP_KIND_MEMBERS: Record<FontStoreSkipKind, true> = {
  rejected: true,
  'unsupported-format': true,
  'quota-exhausted': true,
  duplicate: true,
  'malformed-payload': true,
};

export const FONT_STORE_SKIP_KINDS: ReadonlySet<FontStoreSkipKind> = new Set(
  Object.keys(FONT_STORE_SKIP_KIND_MEMBERS) as FontStoreSkipKind[],
);

export type FontStoreReport = {
  /** `FontDescriptor.id`s now held in the session area. */
  stored: string[];
  skipped: { fontId: string; kind: FontStoreSkipKind; reason: string }[];
  /** Faces from an EARLIER capture dropped to make room for this one. */
  evicted: string[];
  notice: string | null;
};

/**
 * A capture whose faces did not all fit is a SUCCESS with a report, not a
 * failure: the capture survives without them and degrades down SPEC §6.4's
 * fallback chain. The `ok: false` branch is reserved for the broker itself
 * failing, which is the same distinction every other response here draws.
 */
export type FontStoreResponseMessage =
  | { type: 'font/store-response'; ok: true; report: FontStoreReport }
  | { type: 'font/store-response'; ok: false; error: MessageError };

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
  | { type: 'apply/response'; ok: true; tabId: number; report: ApplyReport }
  | { type: 'apply/response'; ok: false; error: MessageError };

/**
 * What one apply actually did. Carried on the success branch because the
 * counts answer questions `ok: true` cannot, and two of them are P0-6
 * obligations rather than diagnostics:
 *
 *   - `droppedFaces` is faces whose bytes reached the composer and then failed
 *     a gate. The user is about to see a page WITHOUT that face and is owed a
 *     reason.
 *   - `iconRules` / `iconElements` is how a caller tells "this page has no icon
 *     fonts" from "the scan found them and could not hook them" — the
 *     difference between P0-4 being satisfied and P0-4 being unmeasured.
 *
 * `cssLength` rather than `css`: the string is already in session storage under
 * `AppliedCssHandle`, which is where revert reads it from, and echoing a
 * megabyte of base64 back through the message transport for a popup to ignore
 * is pure cost.
 */
export type ApplyReport = {
  cssLength: number;
  fontFaces: number;
  droppedFaces: number;
  ladderLevels: number;
  iconRules: number;
  iconElements: number;
  /** The target's icon scan hit one of M4-3's caps; some icons may be unhooked. */
  iconScanTruncated: boolean;
  /** A prior apply on this tab was removed first. See `src/apply/execute.ts` on idempotency. */
  replacedPriorApply: boolean;
};

// ---------------------------------------------------------------------------
// Apply — the target-page scan (M4-4)
// ---------------------------------------------------------------------------

/**
 * Sent by the BACKGROUND WORKER to the TARGET tab's content script, before any
 * CSS is injected, asking it to run M4-3's icon-font scan against the live
 * document.
 *
 * Why this crosses a message boundary at all, rather than the worker doing it:
 * `buildIconPreservation` needs a `Document` and a real `getComputedStyle`, and
 * a service worker has neither. It is the same asymmetry `capture/request`
 * exists for, in the same direction.
 *
 * WHY IT IS A REQUEST AND NOT A PIGGYBACK ON `apply/request`: the scan must run
 * against the PRISTINE page. Deriving restoration rules from a document that
 * already carries an injected sheet reads back the CAPTURE's family as each
 * element's computed family, matches no icon family, and correctly emits no
 * rules — a silent, green-looking failure that reads as an M4-3 defect (found
 * the hard way; see tests/e2e/icon-preservation.spec.ts's `build` helper). A
 * separate round trip is what lets the executor sequence "remove the prior
 * sheet, then scan, then compose, then inject" in that order.
 */
export type ApplyScanRequestMessage = {
  type: 'apply/scan-request';
};

/**
 * One of M4-3's restoration rules, flattened to the narrowest shape that can be
 * validated on arrival.
 *
 * Deliberately NOT `@typeover/core`'s `StyleRuleInput`. That type's
 * `DeclarationInput.value` is `unknown` — correct for a builder whose
 * serialisers do the checking, and unvalidatable at a boundary, where
 * `guards.ts` would have to accept an arbitrary value and hope. `stack` and
 * `weight` are the only two things `buildIconPreservation` ever emits (a
 * `font-family` stack and an optional `font-weight`), so the wire carries
 * exactly those and the RECEIVER reassembles the `StyleRuleInput`. A property
 * added to M4-3's declarations therefore has to be added here too, which is the
 * coupling icon-preservation.ts's "THE COUPLING" section asks for and cannot
 * otherwise enforce.
 *
 * `weight` is `null`, never absent, when the computed weight did not parse —
 * `parseComputedWeight` returning `null` is a fact about the page, not a
 * missing field, and an optional property would let a malformed payload and a
 * genuine unparseable weight arrive as the same value.
 */
export type IconRestorationRule = {
  /** A comma-separated list of class selectors, already through `isSafeSelector`. */
  selector: string;
  /** The computed `font-family` stack to restore, most-preferred first. */
  stack: string[];
  /** The computed `font-weight` to restore, or `null` when it did not parse. */
  weight: number | null;
};

/**
 * The scan's result. Counts ride along because M4-3's own report distinguishes
 * "this page has no icon fonts" from "it has them and none could be hooked",
 * and collapsing those two into an empty `rules` array would throw away the
 * only signal P0-4 has.
 */
export type ApplyScanResponseMessage =
  | {
      type: 'apply/scan-response';
      ok: true;
      rules: IconRestorationRule[];
      /** Elements whose computed family named a detected icon face. */
      iconElements: number;
      /** Of those, how many a rule actually hooks. */
      preservedElements: number;
      /** A cap in M4-3 was hit; the rules are a subset of what the page needs. */
      truncated: boolean;
    }
  | { type: 'apply/scan-response'; ok: false; error: MessageError };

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
  | FontFetchRequestMessage
  | FontFetchResponseMessage
  | FontGoogleRequestMessage
  | FontGoogleResponseMessage
  | FontStoreRequestMessage
  | FontStoreResponseMessage
  | ApplyRequestMessage
  | ApplyResponseMessage
  | ApplyScanRequestMessage
  | ApplyScanResponseMessage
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
  'font/fetch-request': { request: FontFetchRequestMessage; response: FontFetchResponseMessage };
  'font/google-request': { request: FontGoogleRequestMessage; response: FontGoogleResponseMessage };
  'font/store-request': { request: FontStoreRequestMessage; response: FontStoreResponseMessage };
  'apply/request': { request: ApplyRequestMessage; response: ApplyResponseMessage };
  'apply/scan-request': { request: ApplyScanRequestMessage; response: ApplyScanResponseMessage };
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
