// SPDX-License-Identifier: GPL-3.0-or-later
// The apply-time target scan (M4-4, content-script half).
//
// `chrome.scripting.insertCSS` is called from the service worker, which is the
// only context that can see two tabs at once. But the sheet it injects has to
// contain M4-3's icon restoration rules, and `buildIconPreservation` needs a
// live `Document` and a real `getComputedStyle` — neither of which exists in a
// worker. This module is that half of the round trip: it runs the scan in the
// page and hands back the rules.
//
// It is the mirror of `capture/execute.ts` and follows the same three rules:
// the engine's dependencies are injected rather than reached for as globals,
// the handler WRAPS the next one rather than registering a second router (see
// `entrypoints/content.ts` — one `registerMessageRouter` call, and it must stay
// one), and every fault becomes a typed `ok: false` on this round trip's OWN
// response type rather than a `ProtocolErrorMessage` of a different shape.
//
// ---------------------------------------------------------------------------
// This module writes NOTHING to the page
// ---------------------------------------------------------------------------
//
// P0-3 requires computed styles after revert to match the pre-capture snapshot
// exactly, and M4-6 asserts it. `buildIconPreservation` is documented as
// read-only and this file adds no mutation of its own: no element is created,
// no attribute is set, no class is added, nothing is measured by forcing a
// layout it would not otherwise do. The only thing apply leaves behind on a
// target is the injected stylesheet, which `removeCSS` takes away whole.
//
// ---------------------------------------------------------------------------
// Why the wire shape is not `StyleRuleInput`
// ---------------------------------------------------------------------------
//
// `buildIconPreservation` returns `StyleRuleInput[]`, whose
// `DeclarationInput.value` is `unknown`. That is right for a builder whose
// serialisers do the checking and impossible to validate at a boundary. So this
// module FLATTENS each rule to `IconRestorationRule` — a selector, a family
// stack, an optional weight — which is exactly what M4-3 emits and which
// `guards.ts` can check field by field. The worker reassembles the
// `StyleRuleInput` on the other side. See `protocol.ts`'s note on the coupling
// this creates, which is the one icon-preservation.ts asks for and cannot
// itself enforce.

import {
  buildIconPreservation,
  type DeclarationInput,
  type IconPreservationStyle,
  type StyleRuleInput,
} from '@typeover/core';
import type { InboundMessageHandler } from '../messaging/guards.js';
import type {
  ApplyScanResponseMessage,
  IconRestorationRule,
  MessageError,
  TypeoverMessage,
} from '../messaging/protocol.js';

// ---------------------------------------------------------------------------
// The browser context
// ---------------------------------------------------------------------------

/**
 * The globals the scan needs, as a structural type rather than as `Window` —
 * the same argument `CaptureBrowserContext` makes, for the same two reasons: a
 * real content script's `window` satisfies it exactly, and "what does the apply
 * path touch in the page?" is answerable from this one declaration.
 *
 * Note what is NOT here: no `location`, no `fetch`, no `performance`. The scan
 * reads the document's shape and its computed styles and nothing else.
 */
export type ApplyScanBrowserContext = {
  document: Document;
  getComputedStyle: (element: Element, pseudoElement?: string | null) => IconPreservationStyle;
};

/**
 * Flatten one of M4-3's rules onto the wire.
 *
 * Returns `null` for a rule whose declarations are not the shape M4-3
 * documents. That is unreachable today — `buildIconPreservation` emits exactly
 * a `font-family` stack plus an optional numeric `font-weight` — and it is
 * checked anyway because the alternative is sending a rule with an empty stack,
 * which `guards.ts` would reject on arrival and which would fail the whole scan
 * rather than the one rule.
 */
function flattenRule(rule: StyleRuleInput): IconRestorationRule | null {
  let stack: string[] | null = null;
  let weight: number | null = null;
  for (const declaration of rule.declarations) {
    if (declaration.property === 'font-family') {
      const value = declaration.value;
      if (!Array.isArray(value)) return null;
      const entries = value.filter((entry): entry is string => typeof entry === 'string');
      if (entries.length === 0) return null;
      stack = entries;
    } else if (declaration.property === 'font-weight') {
      const value = declaration.value;
      if (typeof value !== 'number' || !Number.isFinite(value)) return null;
      weight = value;
    } else {
      // A property M4-3 grew that this file does not know how to carry. Dropping
      // the rule is the honest outcome: emitting it without the new declaration
      // would restore the family and leave the icon in the wrong FACE, which is
      // the Font Awesome failure P0-4 is about — a right-family tofu.
      return null;
    }
  }
  if (stack === null) return null;
  return { selector: rule.selector, stack, weight };
}

/** Rebuild a `StyleRuleInput` from the wire shape. The inverse of {@link flattenRule}. */
export function iconRestorationRuleToStyleRule(rule: IconRestorationRule): StyleRuleInput {
  const declarations: DeclarationInput[] = [{ property: 'font-family', value: rule.stack }];
  if (rule.weight !== null) declarations.push({ property: 'font-weight', value: rule.weight });
  // `important` is left at M4-1's default of `true`. A normal-importance
  // restoration rule loses to M4-2's base `*` no matter how specific it is —
  // see selectors.ts's "THE ONE INSTRUCTION M4-3 MUST NOT GET WRONG", which was
  // measured against a Material-Icons-shaped page.
  return { selector: rule.selector, declarations };
}

// ---------------------------------------------------------------------------
// Running the scan
// ---------------------------------------------------------------------------

/**
 * `describeThrown`, copied from `capture/execute.ts` for the reason that file
 * gives at length: extracting a description is itself fallible (a
 * null-prototype object has no `toString`; an `Error` can carry a throwing
 * `message` getter), and a throw escaping here would make
 * `handleInboundMessage`'s promise REJECT, which `registerMessageRouter` does
 * not catch — `sendResponse` would never fire and the worker would hang until
 * its own timeout.
 */
function describeThrown(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return '';
  }
}

function failure(code: MessageError['code'], message: string): ApplyScanResponseMessage {
  const trimmed = message.trim();
  return {
    type: 'apply/scan-response',
    ok: false,
    error: {
      code,
      // Blank-guarded because `guards.ts`'s `parseMessageError` runs `message`
      // through `requireNonBlankString`: a blank one would make our own failure
      // response fail to parse AT THE RECEIVER, turning a reportable error into
      // an unreportable one. `new Error()` and `throw ''` both produce exactly
      // a blank message.
      message: trimmed.length > 0 ? trimmed : 'the icon scan failed without reporting a reason',
    },
  };
}

/**
 * Run M4-3's scan against the live document and turn every outcome — including
 * a thrown one — into an `apply/scan-response`.
 *
 * Takes a THUNK rather than a built context so that reading the globals is
 * inside the same try as running the scan: reading `document` off a context
 * that has been navigated or detached out from under the content script throws,
 * and that is the same class of fault as one inside the scan. `runCapture`
 * makes the identical argument.
 */
export function runApplyScan(
  resolveContext: () => ApplyScanBrowserContext,
): ApplyScanResponseMessage {
  try {
    const context = resolveContext();
    const preservation = buildIconPreservation(context.document, (element, pseudoElement) =>
      // The wrapper closure rather than a bare method reference is load-bearing:
      // `getComputedStyle` is a method on `window` and throws "Illegal
      // invocation" when called with the wrong receiver.
      context.getComputedStyle(element, pseudoElement),
    );

    const rules: IconRestorationRule[] = [];
    let dropped = 0;
    for (const rule of preservation.rules) {
      const flat = flattenRule(rule);
      if (flat === null) dropped += 1;
      else rules.push(flat);
    }

    return {
      type: 'apply/scan-response',
      ok: true,
      rules,
      iconElements: preservation.iconElements,
      preservedElements: preservation.preservedElements,
      // A rule this file could not carry is a truncation of the repair exactly
      // as much as one M4-3 capped, and it reaches the user through the same
      // flag rather than being silently absent.
      truncated: preservation.truncated || dropped > 0,
    };
  } catch (error) {
    return failure('internal-error', describeThrown(error));
  }
}

// ---------------------------------------------------------------------------
// The router handler
// ---------------------------------------------------------------------------

/**
 * Adapt a live browsing context, the way `fontFetchContext` does.
 *
 * The wrapper closures are not ceremony: `getComputedStyle` is a method on
 * `window` and throws "Illegal invocation" when called with the wrong receiver,
 * so binding it here is what lets every consumer treat the context as plain
 * data.
 */
export function applyScanContext(
  window: Pick<Window, 'document' | 'getComputedStyle'>,
): ApplyScanBrowserContext {
  return {
    document: window.document,
    getComputedStyle: (element, pseudoElement) => window.getComputedStyle(element, pseudoElement),
  };
}

/**
 * Answer `apply/scan-request`; delegate everything else to `next`.
 *
 * The WRAPPER shape, not a second `registerMessageRouter` call — that
 * function's listener returns `true` ("a response is coming") for every message
 * unconditionally, so a second router in this content script would race the
 * first and its `unknown-message-type` would sometimes beat a real response.
 * `createFontFetchMessageHandler` and `createGoogleFontsMessageHandler`
 * established this composition and this is the third link in the same chain.
 *
 * Takes a THUNK, and the reason is the same one `createCaptureMessageHandler`
 * gives: a content script outlives many messages, and the document a scan is
 * asked about is the one the page has NOW, not the one it had at injection.
 */
export function createApplyScanMessageHandler(
  resolveContext: () => ApplyScanBrowserContext,
  next: InboundMessageHandler,
): InboundMessageHandler {
  return (message: TypeoverMessage, sender: chrome.runtime.MessageSender) => {
    if (message.type !== 'apply/scan-request') return next(message, sender);
    return runApplyScan(resolveContext);
  };
}
