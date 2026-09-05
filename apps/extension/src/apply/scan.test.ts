// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for the apply-time target scan (M4-4, content-script half).
//
// `happy-dom` rather than `node`, opted into per-file the way
// `capture/execute.test.ts` does, because `buildIconPreservation` needs a real
// `Document`, `querySelectorAll` and `getElementsByClassName`.
//
// WHAT THIS FILE DOES NOT ASSERT: that the resulting rules actually repair the
// icons. That is a rendering claim, it is M4-3's, and it is measured in real
// Chromium by tests/e2e/icon-preservation.spec.ts against painted advance
// widths — happy-dom's CSS cascade cannot see it. This file asserts the three
// things that ARE this module's: the flattening onto the wire, the fault
// handling, and the router delegation.

import { describe, expect, it } from 'vitest';
import type { TypeoverMessage } from '../messaging/protocol.js';
import {
  type ApplyScanBrowserContext,
  applyScanContext,
  createApplyScanMessageHandler,
  iconRestorationRuleToStyleRule,
  runApplyScan,
} from './scan.js';

// ---------------------------------------------------------------------------
// A page with real icon markup
// ---------------------------------------------------------------------------

/**
 * A stand-in style reader. `buildIconPreservation` reads only `fontFamily`,
 * `content` and `fontWeight`, and happy-dom's own `getComputedStyle` does not
 * resolve an author `font-family` off a stylesheet — so the reader is driven
 * off a `data-family` attribute instead. That keeps the test measuring THIS
 * module's flattening rather than happy-dom's cascade, which selectors.test.ts
 * documents at length as untrustworthy.
 */
function readerFor(document: Document) {
  return (element: Element, pseudoElement?: string | null) => {
    const family =
      pseudoElement === null || pseudoElement === undefined
        ? (element.getAttribute('data-family') ?? 'Body Face')
        : (element.getAttribute(`data-family-${pseudoElement.replace(/^:+/, '')}`) ?? 'Body Face');
    const content = element.getAttribute('data-content') ?? 'none';
    const weight = element.getAttribute('data-weight') ?? '400';
    void document;
    return { fontFamily: family, content, fontWeight: weight };
  };
}

function pageWith(html: string): ApplyScanBrowserContext {
  document.body.innerHTML = html;
  return { document, getComputedStyle: readerFor(document) };
}

const ICON_PAGE = `
  <p>Ordinary prose.</p>
  <i class="material-icons" data-family="Material Icons" data-weight="400">home</i>
  <i class="material-icons" data-family="Material Icons" data-weight="400">star</i>
`;

// ---------------------------------------------------------------------------
// Flattening
// ---------------------------------------------------------------------------

describe('runApplyScan', () => {
  it('flattens M4-3 rules onto the wire shape', () => {
    const response = runApplyScan(() => pageWith(ICON_PAGE));
    expect(response).toMatchObject({ type: 'apply/scan-response', ok: true, truncated: false });
    if (!response.ok) throw new Error('expected a successful scan');
    expect(response.rules).toEqual([
      { selector: '.material-icons', stack: ['Material Icons'], weight: 400 },
    ]);
    expect(response.iconElements).toBe(2);
    expect(response.preservedElements).toBe(2);
  });

  it('reports an empty rule set for a page with no icon fonts', () => {
    const response = runApplyScan(() => pageWith('<p>Just prose.</p><h1>And a heading.</h1>'));
    if (!response.ok) throw new Error('expected a successful scan');
    expect(response.rules).toEqual([]);
    // THE CONTROL that keeps the assertion above from being vacuous: the same
    // scanner on the icon page emits a rule. Without this, a `runApplyScan`
    // that always returned `[]` would pass.
    const withIcons = runApplyScan(() => pageWith(ICON_PAGE));
    if (!withIcons.ok) throw new Error('expected a successful scan');
    expect(withIcons.rules).toHaveLength(1);
  });

  it('distinguishes "no icon fonts" from "icons found and none hookable"', () => {
    // An icon element with no usable class token has no hook. The counts are
    // the only signal P0-4 has for that case, and an empty `rules` array alone
    // cannot express it.
    const response = runApplyScan(() =>
      pageWith(`<p>Prose.</p><i data-family="Material Icons" data-weight="400">home</i>`),
    );
    if (!response.ok) throw new Error('expected a successful scan');
    expect(response.rules).toEqual([]);
    expect(response.iconElements).toBe(1);
    expect(response.preservedElements).toBe(0);
  });

  it('carries a null weight rather than omitting the field', () => {
    const response = runApplyScan(() =>
      pageWith(
        `<i class="acme-icon" data-family="Material Icons" data-weight="not-a-number">x</i>`,
      ),
    );
    if (!response.ok) throw new Error('expected a successful scan');
    expect(response.rules[0]).toEqual({
      selector: '.acme-icon',
      stack: ['Material Icons'],
      weight: null,
    });
    // `null` and absent are different values to `guards.ts`, which is why the
    // key must be present.
    expect(Object.hasOwn(response.rules[0] ?? {}, 'weight')).toBe(true);
  });

  it('turns a thrown context into a typed ok:false, never a rejection', () => {
    const response = runApplyScan(() => {
      throw new Error('the document was detached');
    });
    expect(response).toEqual({
      type: 'apply/scan-response',
      ok: false,
      error: { code: 'internal-error', message: 'the document was detached' },
    });
  });

  it('never reports a blank error message', () => {
    // `guards.ts`'s `parseMessageError` runs `message` through
    // `requireNonBlankString`, so a blank one makes our own failure response
    // fail to parse AT THE RECEIVER. `new Error()` produces exactly that.
    const response = runApplyScan(() => {
      throw new Error();
    });
    if (response.ok) throw new Error('expected a failed scan');
    expect(response.error.message.trim().length).toBeGreaterThan(0);
  });

  it('survives a thrown style reader', () => {
    const response = runApplyScan(() => ({
      document,
      getComputedStyle: () => {
        throw new Error('illegal invocation');
      },
    }));
    expect(response).toMatchObject({ ok: false, error: { code: 'internal-error' } });
  });
});

// ---------------------------------------------------------------------------
// The inverse
// ---------------------------------------------------------------------------

describe('iconRestorationRuleToStyleRule', () => {
  it('round-trips a rule back into the shape M4-1 consumes', () => {
    expect(iconRestorationRuleToStyleRule({ selector: '.fa', stack: ['FA'], weight: 900 })).toEqual(
      {
        selector: '.fa',
        declarations: [
          { property: 'font-family', value: ['FA'] },
          { property: 'font-weight', value: 900 },
        ],
      },
    );
  });

  it('omits font-weight when the computed weight did not parse', () => {
    const rule = iconRestorationRuleToStyleRule({ selector: '.fa', stack: ['FA'], weight: null });
    expect(rule.declarations).toEqual([{ property: 'font-family', value: ['FA'] }]);
  });

  it("leaves `important` at M4-1's default of true", () => {
    // Not cosmetic: a normal-importance restoration rule loses to M4-2's base
    // `*` no matter how specific it is, and would ship tofu. selectors.ts
    // measured that against a Material-Icons-shaped page.
    const rule = iconRestorationRuleToStyleRule({ selector: '.fa', stack: ['FA'], weight: null });
    expect(rule.important).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

describe('applyScanContext', () => {
  it('binds getComputedStyle to its window', () => {
    // Unbound, `getComputedStyle` throws "Illegal invocation". This is the
    // same defect `captureDependencies` guards against.
    const context = applyScanContext(window);
    document.body.innerHTML = '<p id="x">hi</p>';
    const element = document.getElementById('x');
    if (element === null) throw new Error('fixture missing');
    expect(() => context.getComputedStyle(element, null)).not.toThrow();
  });
});

describe('createApplyScanMessageHandler', () => {
  it('answers apply/scan-request', async () => {
    const handler = createApplyScanMessageHandler(
      () => pageWith(ICON_PAGE),
      () => ({ type: 'error', error: { code: 'unknown-message-type', message: 'next' } }),
    );
    const response = await handler(
      { type: 'apply/scan-request' },
      {} as chrome.runtime.MessageSender,
    );
    expect(response).toMatchObject({ type: 'apply/scan-response', ok: true });
  });

  it('delegates every other message type to the next handler', async () => {
    // ONE `registerMessageRouter` call in the content script; wrappers decline.
    const seen: TypeoverMessage['type'][] = [];
    const handler = createApplyScanMessageHandler(
      () => pageWith(ICON_PAGE),
      (message) => {
        seen.push(message.type);
        return { type: 'error', error: { code: 'unknown-message-type', message: 'next' } };
      },
    );
    await handler({ type: 'capture/request' }, {} as chrome.runtime.MessageSender);
    await handler(
      { type: 'font/fetch-request', url: 'https://x.example/a.woff2' },
      {} as chrome.runtime.MessageSender,
    );
    expect(seen).toEqual(['capture/request', 'font/fetch-request']);
  });

  it('re-reads the document on every request', async () => {
    // A content script outlives many messages. Caching the context at
    // construction would answer a later request about an earlier DOM.
    let html = '<p>Nothing here.</p>';
    const handler = createApplyScanMessageHandler(
      () => pageWith(html),
      () => ({ type: 'error', error: { code: 'unknown-message-type', message: 'next' } }),
    );
    const before = await handler(
      { type: 'apply/scan-request' },
      {} as chrome.runtime.MessageSender,
    );
    html = ICON_PAGE;
    const after = await handler({ type: 'apply/scan-request' }, {} as chrome.runtime.MessageSender);
    expect(before).toMatchObject({ ok: true, rules: [] });
    expect(after).toMatchObject({ ok: true, rules: [{ selector: '.material-icons' }] });
  });
});
