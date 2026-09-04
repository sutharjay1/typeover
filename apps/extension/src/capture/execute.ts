// SPDX-License-Identifier: GPL-3.0-or-later
// The capture executor (M2-7): the adapter between `@typeover/core`'s
// dependency-injected capture engine and the one context that legitimately
// holds the real browser globals.
//
// packages/core never reads a global — `document`, the style reader, the
// clock and the page's origin are all arguments (see
// packages/core/src/capture/orchestrate.ts's core-boundary note, enforced by
// `pnpm guard:core` and biome's `noRestrictedGlobals` override). A content
// script is the opposite end of that boundary: it is the only place in this
// codebase that runs *inside* the page and can hand the engine a live
// `Document`, a real `getComputedStyle`, `performance.now()` and
// `location.origin`. That asymmetry is the whole reason this file exists as
// a module rather than as a few lines inside `entrypoints/content.ts` —
// `entrypoints/*` is evaluated by WXT's build pipeline and is awkward to
// unit test, so the entrypoint stays a wiring statement and everything with a
// decision in it lives here.
//
// ---------------------------------------------------------------------------
// Why this file catches, when `handleInboundMessage` already does
// ---------------------------------------------------------------------------
//
// `captureDocument` deliberately does NOT wrap its phases in try/catch: its
// doc comment states that an injected reader that throws is a caller bug, and
// that swallowing it would emit a capture built from partial data whose
// incompleteness the engine could not describe. It names turning that fault
// into a typed failure as this milestone's job.
//
// `guards.ts`'s `handleInboundMessage` also catches a throwing handler — so
// the narrow claim "an engine throw does not escape into the page" is already
// true without this file's try/catch. What is NOT true without it is the
// SHAPE of the failure. `handleInboundMessage` converts a throw into a
// `ProtocolErrorMessage` (`{ type: 'error', … }`), a *different message type*
// from the one a `capture/request` contracts for: `protocol.ts`'s
// `MessageContract` types the popup's `sendTypeoverMessage('capture/request',
// …)` as resolving to a `CaptureResponseMessage`, and `protocol.ts` is
// explicit that a response's own `ok: false` branch is the domain-level
// failure ("a handler that otherwise understood the request") while `error`
// is for a payload that did not parse as a message at all. An engine fault is
// the first of those, not the second. So the catch here is not redundant with
// `handleInboundMessage`'s — it is what keeps a foreseeable engine fault
// inside the capture round trip's own response type, and leaves
// `handleInboundMessage`'s catch as the genuine last resort for a bug in
// THIS file.
//
// ---------------------------------------------------------------------------
// What happens to `CaptureReport`
// ---------------------------------------------------------------------------
//
// The engine returns a `CaptureReport` alongside every outcome, and
// `CaptureResponseMessage` has nowhere to put it. Two things this file
// deliberately does not do with it:
//
//   - It is not smuggled into the `Capture`. `parseCapture` would reject the
//     extra field, and a capture is a persisted document — the report is
//     about one RUN of the pipeline, not about the typography.
//   - `report.withinBudget === false` is NOT mapped to a failure. That flag
//     has two distinct meanings, which the M2-6 header is careful to keep
//     apart: the budget was genuinely exceeded (`budget-exceeded` warning),
//     or the injected clock produced a non-finite elapsed time so nothing was
//     measured at all (`unusable-clock` warning). Neither says anything about
//     whether the capture is any good — the budget can only skip the
//     `@font-face` walk, and an unusable clock cannot change the capture's
//     content at all. Turning either into `ok: false` would collapse two
//     different facts into one wrong one ("capture failed") and would throw
//     away a capture the engine had already validated.
//
// So the report is returned in process, on {@link CaptureExecution}, where a
// test asserts on it today and a caller that grows a carrier for it can read
// it tomorrow. Adding one to `protocol.ts` is a protocol change with a blast
// radius past this task (a new field every parser, every guard test and the
// popup would have to agree on), so it is proposed rather than taken here.
import {
  type CaptureDependencies,
  type CaptureReport,
  type ComputedTextStyle,
  captureDocument,
  type IconComputedStyle,
} from '@typeover/core';
import type { InboundMessageHandler } from '../messaging/guards.js';
import type {
  CaptureResponseMessage,
  MessageError,
  TypeoverMessage,
} from '../messaging/protocol.js';

// ---------------------------------------------------------------------------
// The browser context
// ---------------------------------------------------------------------------

/**
 * The globals {@link captureDependencies} needs, as a structural type rather
 * than as `Window`.
 *
 * A real content script passes its `window` and satisfies this exactly. The
 * reason it is not typed `Window` is that a test wants to pass something else
 * — a happy-dom window, or a hand-built object that makes one specific global
 * misbehave — and `Window` is a nominal-in-practice DOM interface with
 * hundreds of members no test can supply. Listing only what is read also
 * makes the audit question ("what does the capture path touch in the page?")
 * answerable from this one declaration.
 *
 * `getComputedStyle` is declared returning the two narrow shapes the engine
 * reads rather than `CSSStyleDeclaration`; a real one satisfies that
 * structurally, so `window` still assigns to this type unchanged.
 */
export type CaptureBrowserContext = {
  document: Document;
  location: Pick<Location, 'origin'>;
  performance: Pick<Performance, 'now'>;
  getComputedStyle: (
    element: Element,
    pseudoElement?: string | null,
  ) => ComputedTextStyle & IconComputedStyle;
};

/**
 * An opaque origin serialises as the literal string `'null'` — every
 * `data:`/`blob:`/sandboxed-iframe document reports one. Writing that into
 * `capture.source.origin` would show a user a library entry from a site
 * called "null", so an unusable origin is withheld and the engine falls back
 * to `document.baseURI`, which at least names the document. See
 * `resolveDocumentOrigin` in orchestrate.ts, which does the same thing from
 * the other side.
 */
function usableOrigin(origin: string): string | undefined {
  const trimmed = origin.trim();
  return trimmed.length === 0 || trimmed === 'null' ? undefined : trimmed;
}

/**
 * Build the engine's injected dependencies from a live browsing context.
 *
 * Call this per request, not once at injection time: `capturedAt` below is
 * stamped here, and a content script outlives many messages, so hoisting this
 * to module scope would date every capture to whenever the page happened to
 * load.
 */
export function captureDependencies(context: CaptureBrowserContext): CaptureDependencies {
  const { document } = context;

  const dependencies: CaptureDependencies = {
    document,
    // The engine merges sample.ts's element-only reader and icon-fonts.ts's
    // pseudo-aware one into this single two-argument shape on purpose (see
    // `CaptureStyleReader`), so both phases describe the same page. The
    // wrapper closure rather than a bare `context.getComputedStyle` reference
    // is load-bearing: `getComputedStyle` is a method on `window` and throws
    // "Illegal invocation" when called with the wrong receiver.
    readStyle: (element, pseudoElement) => context.getComputedStyle(element, pseudoElement),
    // Monotonic, for measuring phase durations only.
    now: () => context.performance.now(),
    // Wall-clock epoch milliseconds, and emphatically NOT `now()`.
    // `performance.now()` counts from document creation, so it returns
    // something like 1834.2; `parseCapture` only checks that `capturedAt` is
    // finite, so that value validates cleanly and surfaces months later as a
    // library entry dated January 1970. The engine takes the two as separate
    // required fields precisely so this cannot be a one-character mistake.
    capturedAt: Date.now(),
    // `baseURI`, not `location.href`: a `<base href>` changes what a relative
    // `@font-face` `src` resolves against, and that resolution is what this
    // value is for.
    documentBaseUrl: document.baseURI,
  };

  const origin = usableOrigin(context.location.origin);
  if (origin !== undefined) dependencies.origin = origin;

  // `document.fonts` is typed non-optional by lib.dom but is genuinely absent
  // in some environments (happy-dom implements no `FontFaceSet`), so the
  // widening assignment below is deliberate rather than defensive noise.
  //
  // Absence must reach the engine as an ABSENT checker, never as a checker
  // that answers `false`: faces.ts maps a missing checker to
  // `'not-corroborated'` ("nobody could ask") and a `false` answer to
  // `'not-rendered'` ("we asked, and it did not render"), and collapsing the
  // first into the second would mark every real webfont on the page as
  // unrendered. `corroborateFontFace` already catches a checker that throws
  // and treats it the same honest way, so this wrapper does not re-catch.
  const fontSet: FontFaceSet | undefined = document.fonts;
  if (fontSet !== undefined) {
    dependencies.checkFontAvailability = (shorthand) => fontSet.check(shorthand);
  }

  return dependencies;
}

// ---------------------------------------------------------------------------
// Running the engine
// ---------------------------------------------------------------------------

export type CaptureExecution = {
  /** Always a `capture/response`, whatever happened. */
  response: CaptureResponseMessage;
  /**
   * The engine's report for this run, or `null` when nothing ran to
   * completion (the dependency builder or the engine threw). Not carried by
   * the protocol — see the file header.
   */
  report: CaptureReport | null;
};

/**
 * Extracting a description is itself fallible, which is not paranoia: a
 * null-prototype object has no `toString`, so `String(x)` throws, and an
 * `Error` can carry a throwing `message` getter. Either would escape
 * `runCapture`'s catch and contradict its "every outcome, including a thrown
 * one" contract — and the last-resort net does not hold either, because
 * `handleInboundMessage` does the same `String(err)` in its own `.catch`, so
 * its promise would REJECT, `registerMessageRouter` has no `.catch`,
 * `sendResponse` would never fire and the sender would hang forever. Not
 * reachable from anything on this path today (the engine and the dependency
 * builder throw real `Error`s), so the fix is one line rather than a
 * redesign: give up and return blank, which {@link failure} already
 * normalises into a reportable message.
 */
function describeThrown(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return '';
  }
}

/**
 * Build the failure response, enforcing the one property `guards.ts` checks
 * that this file could otherwise violate: `parseMessageError` runs both
 * `message` and (when present) `path` through `requireNonBlankString`, so a
 * blank either would make our own failure response fail to parse AT THE
 * RECEIVER — turning a reportable error into an unreportable one, which is
 * the worst possible outcome for an error path. `new Error()` and `throw ''`
 * both produce exactly a blank message, so this is a real guard rather than
 * ceremony.
 *
 * The original value is not logged anywhere on the way past. A content
 * script's `console` is the PAGE's console: writing engine internals there
 * hands them to the site being captured, and the message below travels back
 * to the extension over the protocol anyway.
 */
function failure(
  code: MessageError['code'],
  message: string,
  path?: string,
): CaptureResponseMessage {
  const trimmed = message.trim();
  const error: MessageError = {
    code,
    message: trimmed.length > 0 ? trimmed : 'the capture engine failed without reporting a reason',
  };
  const trimmedPath = path?.trim();
  if (trimmedPath !== undefined && trimmedPath.length > 0) error.path = trimmedPath;
  return { type: 'capture/response', ok: false, error };
}

/**
 * Run the capture engine and turn every outcome — including a thrown one —
 * into a `capture/response`.
 *
 * Takes a THUNK rather than a built `CaptureDependencies` so that building
 * the dependencies is inside the same try as running the engine. Reading
 * `document.baseURI` or `location.origin` off a document that has been
 * navigated or detached out from under the content script throws, and a fault
 * there is the same class of fault as one three phases into the pipeline;
 * splitting them would leave one of the two escaping to
 * `handleInboundMessage` and coming back as the wrong message type.
 */
export function runCapture(resolveDependencies: () => CaptureDependencies): CaptureExecution {
  try {
    const outcome = captureDocument(resolveDependencies());
    if (!outcome.ok) {
      // `parseCapture` rejected what the engine assembled. `invalid-capture`
      // is exactly protocol.ts's code for that, and the parse error's dotted
      // `path` is threaded through unmodified — per the M1-3 guidance
      // protocol.ts cites, it is the single most direct debugging signal a
      // rejected capture has, and rewriting it here would only lose
      // information.
      return {
        response: failure('invalid-capture', outcome.error.message, outcome.error.path),
        report: outcome.report,
      };
    }
    return {
      response: { type: 'capture/response', ok: true, capture: outcome.capture },
      report: outcome.report,
    };
  } catch (error) {
    // protocol.ts defines `internal-error` as "a handler throwing while
    // processing an otherwise well-formed message", which is precisely this.
    return { response: failure('internal-error', describeThrown(error)), report: null };
  }
}

// ---------------------------------------------------------------------------
// The router handler
// ---------------------------------------------------------------------------

/**
 * The `InboundMessageHandler` the content script registers.
 *
 * Everything that is not a `capture/request` gets `unknown-message-type`.
 * That reads oddly for, say, `apply/request` — a type `TypeoverMessage`
 * plainly defines — so it is worth stating why it is right anyway: this
 * handler is a ROUTER for one endpoint, and from the content script's side
 * "there is no route for this type here" is the same fact the code names.
 * The alternative, returning nothing and letting the sender time out, turns a
 * routing mistake into a hang; the other alternative, `internal-error`,
 * claims a failure happened when nothing was even attempted.
 *
 * Contexts other than the tab's own content script cannot reach this listener
 * in practice — `chrome.runtime.sendMessage` from the popup or the worker
 * goes to extension pages, not to content scripts, so only an explicit
 * `chrome.tabs.sendMessage` lands here — but "in practice" is not a reason to
 * leave a branch undefined.
 *
 * A warning for whoever adds the apply executor: `registerMessageRouter`'s
 * listener claims EVERY message (it returns `true`, "a response is coming",
 * unconditionally), and Chrome delivers the first `sendResponse` to win. So a
 * second `registerMessageRouter` call in this same content script would race
 * this one, and this handler's `unknown-message-type` would sometimes beat
 * the real apply response. Apply belongs on the SAME router as this one, not
 * in a second router.
 *
 * M3-1 took that route without editing this file: `fonts/message.ts`'s
 * `createFontFetchMessageHandler` WRAPS this handler, answering
 * `font/fetch-request` itself and delegating everything else here, and
 * `entrypoints/content.ts` still calls `registerMessageRouter` exactly once.
 * So this handler is now the TERMINAL one in a chain rather than the only one
 * — its `unknown-message-type` still means "no route for this type in the
 * content script", but only after every wrapper has declined. Apply can be
 * added the same way, or as another branch here.
 */
export function createCaptureMessageHandler(
  resolveDependencies: () => CaptureDependencies,
): InboundMessageHandler {
  return (message: TypeoverMessage): TypeoverMessage => {
    if (message.type === 'capture/request') return runCapture(resolveDependencies).response;
    return {
      type: 'error',
      error: {
        code: 'unknown-message-type',
        message: `the content script has no route for ${message.type}`,
      },
    };
  };
}
