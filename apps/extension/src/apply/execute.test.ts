// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for the apply executor (M4-4), SPEC §6.5 / P0-2 / P0-4.
//
// Everything here drives `runApply` through an INJECTED `ApplyContext`, which
// is why there is no `chrome` mock in this file: `defaultApplyContext` is the
// only function that addresses `chrome.*`, so every branch below is reachable
// without a browser. What that CANNOT establish — that the injected sheet wins
// the cascade, that two applies are not cumulative in the real engine, that the
// timing budget holds — is asserted in tests/e2e/apply.spec.ts against real
// Chromium. This file is about SEQUENCE and REFUSAL.
//
// The standing rule: WHEN A TEST ASSERTS SOMETHING IS ABSENT, VERIFY IT WOULD
// HAVE BEEN PRESENT OTHERWISE. Every "did not inject" assertion below is
// written against a context that DOES inject on the happy path in the very
// first test, and each refusal test changes exactly one thing from that
// context — so none of them can pass against an executor that never injects.

import type { Capture, FontDescriptor, TypeToken } from '@typeover/core';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ApplyScanResponseMessage } from '../messaging/protocol.js';
import type { AppliedCssHandle } from '../storage/session.js';
import { type ApplyContext, createApplyMessageHandler, runApply } from './execute.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function token(role: TypeToken['role'], size: number): TypeToken {
  return {
    role,
    family: 'Acme Grotesk',
    stack: ['Acme Grotesk', 'sans-serif'],
    weight: 400,
    size,
    lineHeight: 1.5,
    letterSpacing: 0,
    sampleSelector: role,
  };
}

function descriptor(overrides: Partial<FontDescriptor> = {}): FontDescriptor {
  return {
    id: 'font-1',
    family: 'Acme Grotesk',
    weight: 400,
    style: 'normal',
    origin: 'self-hosted',
    sourceUrl: 'https://example.com/a.woff2',
    format: 'woff2',
    isIconFont: false,
    commercial: null,
    transfer: { kind: 'bytes' },
    ...overrides,
  };
}

function capture(overrides: Partial<Capture> = {}): Capture {
  return {
    version: 1,
    source: { origin: 'https://example.com', title: 'Example', capturedAt: 1 },
    tokens: { typography: [token('display', 64), token('heading', 28), token('body', 17)] },
    fonts: [descriptor()],
    scale: [
      { size: 17, lineHeight: 1.5, letterSpacing: 0 },
      { size: 24, lineHeight: 1.3, letterSpacing: 0 },
      { size: 32, lineHeight: 1.2, letterSpacing: 0 },
    ],
    assets: {},
    ...overrides,
  };
}

const SCAN_OK: ApplyScanResponseMessage = {
  type: 'apply/scan-response',
  ok: true,
  rules: [{ selector: '.material-icons', stack: ['Material Icons'], weight: 400 }],
  iconElements: 3,
  preservedElements: 3,
  truncated: false,
};

/** Everything each context does, in call order, so sequence is assertable. */
type Trace = string[];

type Harness = {
  context: ApplyContext;
  trace: Trace;
  inserted: string[];
  removed: string[];
  handles: Map<number, AppliedCssHandle>;
  touched: { fontIds: string[]; tabId: number }[];
};

type HarnessOptions = {
  capture?: Capture | null;
  scan?: ApplyScanResponseMessage;
  asset?: { format: 'woff2' | 'woff' | 'ttf' | 'otf'; base64: string } | null;
  assets?: Map<string, { format: 'woff2' | 'woff' | 'ttf' | 'otf'; base64: string }>;
  removeCssThrows?: boolean;
  insertCssThrows?: boolean;
  putThrows?: boolean;
  scanThrows?: boolean;
  /** The prior handle exists but does not parse — see `AppliedCssRead`. */
  handleUnreadable?: boolean;
  removeHandleThrows?: boolean;
};

const PAYLOAD = 'd09GMg==';

function harness(options: HarnessOptions = {}): Harness {
  const trace: Trace = [];
  const inserted: string[] = [];
  const removed: string[] = [];
  const handles = new Map<number, AppliedCssHandle>();
  const touched: { fontIds: string[]; tabId: number }[] = [];
  const storedCapture = options.capture === undefined ? capture() : options.capture;
  const assets =
    options.assets ??
    new Map(
      options.asset === null
        ? []
        : [['font-1', options.asset ?? { format: 'woff2' as const, base64: PAYLOAD }]],
    );

  const context: ApplyContext = {
    now: () => 1_700_000_000_000,
    library: {
      getCapture: async (id) => {
        trace.push(`getCapture:${id}`);
        return storedCapture;
      },
    },
    fonts: {
      read: async (fontId) => {
        trace.push(`readFont:${fontId}`);
        return assets.get(fontId) ?? null;
      },
      touch: async (fontIds, tabId) => {
        trace.push(`touch:${fontIds.join(',')}@${tabId}`);
        touched.push({ fontIds, tabId });
      },
    },
    applied: {
      get: async (tabId) => {
        trace.push(`getApplied:${tabId}`);
        if (options.handleUnreadable === true) {
          return {
            state: 'unreadable',
            reason: 'session.appliedCss[7].appliedAt must be a finite number',
          };
        }
        const handle = handles.get(tabId);
        return handle === undefined ? { state: 'none' } : { state: 'present', handle };
      },
      put: async (handle) => {
        trace.push(`putApplied:${handle.tabId}`);
        if (options.putThrows === true) throw new Error('session write failed');
        handles.set(handle.tabId, handle);
      },
      remove: async (tabId) => {
        trace.push(`removeApplied:${tabId}`);
        if (options.removeHandleThrows === true) throw new Error('session remove failed');
        handles.delete(tabId);
      },
    },
    target: {
      scan: async (tabId) => {
        trace.push(`scan:${tabId}`);
        if (options.scanThrows === true) throw new Error('no receiving end');
        return options.scan ?? SCAN_OK;
      },
      insertCss: async (tabId, css) => {
        trace.push(`insertCss:${tabId}`);
        if (options.insertCssThrows === true) throw new Error('cannot access the page');
        inserted.push(css);
      },
      removeCss: async (tabId, css) => {
        trace.push(`removeCss:${tabId}`);
        if (options.removeCssThrows === true) throw new Error('cannot access the page');
        removed.push(css);
      },
    },
  };
  return { context, trace, inserted, removed, handles, touched };
}

// ---------------------------------------------------------------------------
// The happy path — the control every refusal test below is measured against
// ---------------------------------------------------------------------------

describe('runApply — the happy path', () => {
  let h: Harness;

  beforeEach(async () => {
    h = harness();
    await runApply('entry-1', 7, h.context);
  });

  it('injects exactly one stylesheet', () => {
    expect(h.inserted).toHaveLength(1);
    expect(h.removed).toHaveLength(0);
  });

  it('injects a sheet containing the @font-face, the base rule, the ladder and the icon rule', () => {
    const css = h.inserted[0] ?? '';
    expect(css).toContain(`data:font/woff2;base64,${PAYLOAD}`);
    expect(css).toContain('* { font-family:');
    expect(css).toContain('h2 { font-size:');
    expect(css).toContain('.material-icons {');
  });

  it('persists the exact injected string for revert', () => {
    // M4-5 byte-compares this. Not "a string containing" — the same string.
    expect(h.handles.get(7)?.css).toBe(h.inserted[0]);
    expect(h.handles.get(7)).toMatchObject({ tabId: 7, appliedAt: 1_700_000_000_000 });
  });

  it('references the injected faces to the target tab', () => {
    expect(h.touched).toEqual([{ fontIds: ['font-1'], tabId: 7 }]);
  });

  it('answers ok with a report', async () => {
    const fresh = harness();
    const response = await runApply('entry-1', 7, fresh.context);
    expect(response).toMatchObject({
      type: 'apply/response',
      ok: true,
      tabId: 7,
      report: {
        fontFaces: 1,
        droppedFaces: 0,
        ladderLevels: 2,
        iconRules: 1,
        iconElements: 3,
        iconScanTruncated: false,
        replacedPriorApply: false,
      },
    });
  });

  it('scans BEFORE it composes and injects', () => {
    // The ordering M4-3's derivation depends on. A scan after the insert reads
    // the capture's own family back as every element's computed family and
    // emits no restoration rules at all.
    expect(h.trace.indexOf('scan:7')).toBeLessThan(h.trace.indexOf('insertCss:7'));
  });
});

// ---------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------

describe('runApply — applying twice is a REPLACE, not an ADD', () => {
  it('removes the prior sheet before injecting the new one', async () => {
    const h = harness();
    await runApply('entry-1', 7, h.context);
    const first = h.inserted[0];
    await runApply('entry-1', 7, h.context);

    expect(h.inserted).toHaveLength(2);
    // Exactly one removal, of exactly the first string.
    expect(h.removed).toEqual([first]);
    // And it happened BEFORE the second insert.
    const secondRun = h.trace.slice(h.trace.lastIndexOf('getApplied:7'));
    expect(secondRun.indexOf('removeCss:7')).toBeLessThan(secondRun.indexOf('insertCss:7'));
  });

  it('removes the prior sheet before the SCAN, not merely before the insert', async () => {
    // The subtle half. Scanning a page that still carries the previous sheet
    // reads the CAPTURE's family back as every element's computed family, so
    // `buildIconPreservation` matches no icon family and emits no rules — every
    // icon on the page tofus, on the second apply only.
    const h = harness();
    await runApply('entry-1', 7, h.context);
    const secondRun = h.trace.slice(h.trace.lastIndexOf('getApplied:7'));
    await runApply('entry-1', 7, h.context);
    const run = h.trace.slice(h.trace.lastIndexOf('getApplied:7'));
    expect(secondRun).not.toContain('removeCss:7');
    expect(run.indexOf('removeCss:7')).toBeLessThan(run.indexOf('scan:7'));
  });

  it('produces a byte-identical string, so the persisted CSS does not grow', async () => {
    const h = harness();
    await runApply('entry-1', 7, h.context);
    await runApply('entry-1', 7, h.context);
    await runApply('entry-1', 7, h.context);
    expect(h.inserted[1]).toBe(h.inserted[0]);
    expect(h.inserted[2]).toBe(h.inserted[0]);
    expect(h.handles.get(7)?.css).toBe(h.inserted[0]);
    expect(h.handles.size).toBe(1);
    // THE CONTROL that keeps this from being vacuous: the string is not empty,
    // so "identical" is not "identically nothing".
    expect((h.inserted[0] ?? '').length).toBeGreaterThan(100);
  });

  it('reports that it replaced a prior apply', async () => {
    const h = harness();
    const first = await runApply('entry-1', 7, h.context);
    const second = await runApply('entry-1', 7, h.context);
    expect(first).toMatchObject({ ok: true, report: { replacedPriorApply: false } });
    expect(second).toMatchObject({ ok: true, report: { replacedPriorApply: true } });
  });

  it('keeps one handle per tab and does not confuse two tabs', async () => {
    const h = harness();
    await runApply('entry-1', 7, h.context);
    await runApply('entry-1', 9, h.context);
    expect([...h.handles.keys()].sort()).toEqual([7, 9]);
    // Applying to tab 9 must not have removed tab 7's sheet.
    expect(h.removed).toHaveLength(0);
  });

  it('REFUSES when the prior handle exists but cannot be read', async () => {
    // REVIEW FINDING (I1). `getAppliedCss` used to answer `null` for both "no
    // prior apply" and "a prior apply I cannot parse", so this function skipped
    // the removal and injected a SECOND sheet on top of one whose string was
    // lost. Unrevertable, and reported as `replacedPriorApply: false` — which
    // `protocol.ts` documents as "a prior apply was removed first".
    const h = harness({ handleUnreadable: true });
    const response = await runApply('entry-1', 7, h.context);

    expect(response).toMatchObject({ type: 'apply/response', ok: false });
    if (response.ok) throw new Error('expected a refusal');
    // The reason names the parse failure, which is the only debugging signal a
    // schema drift leaves.
    expect(response.error.message).toContain('appliedAt');
    expect(h.inserted).toHaveLength(0);
    expect(h.removed).toHaveLength(0);
    // It stops BEFORE the scan, so a refused apply costs the target nothing.
    expect(h.trace).not.toContain('scan:7');
  });

  it('a readable absent handle is NOT treated as unreadable', async () => {
    // THE CONTROL for the test above. Without it, the refusal could be coming
    // from an executor that refuses every apply, and the whole first-apply path
    // would be dead.
    const h = harness();
    expect(await runApply('entry-1', 7, h.context)).toMatchObject({
      ok: true,
      report: { replacedPriorApply: false },
    });
    expect(h.inserted).toHaveLength(1);
  });

  it('continues when the prior sheet was removed but its record could not be cleared', async () => {
    // The record is cleared separately from the sheet, and a failure there does
    // NOT abort: the sheet is already off the page, so the worst case is a
    // handle naming a removed sheet — whose removal is a measured no-op — and
    // step 5's `put` overwrites it outright. Aborting would GUARANTEE the stale
    // record persists where continuing repairs it.
    const first = harness();
    await runApply('entry-1', 7, first.context);
    const priorCss = first.inserted[0] ?? '';

    const h = harness({ removeHandleThrows: true });
    h.handles.set(7, { tabId: 7, css: priorCss, appliedAt: 1 });
    const response = await runApply('entry-1', 7, h.context);

    expect(response).toMatchObject({ ok: true, report: { replacedPriorApply: true } });
    expect(h.removed).toEqual([priorCss]);
    expect(h.inserted).toHaveLength(1);
    // Repaired: the handle now names the sheet that is actually on the page.
    expect(h.handles.get(7)?.css).toBe(h.inserted[0]);
  });

  it('ABORTS rather than stacking when the prior sheet cannot be removed', async () => {
    // The one failure this ordering exists to prevent: injecting a second sheet
    // on top of one we could not take away leaves a page that needs two removals
    // and has only one persisted string.
    const first = harness();
    await runApply('entry-1', 7, first.context);
    const priorCss = first.inserted[0] ?? '';

    const h = harness({ removeCssThrows: true });
    h.handles.set(7, { tabId: 7, css: priorCss, appliedAt: 1 });
    const response = await runApply('entry-1', 7, h.context);

    expect(response).toMatchObject({ type: 'apply/response', ok: false });
    expect(h.inserted).toHaveLength(0);
    // The handle is untouched, so the sheet that IS on the page is still the
    // one revert would remove.
    expect(h.handles.get(7)?.css).toBe(priorCss);
  });
});

// ---------------------------------------------------------------------------
// Refusals
// ---------------------------------------------------------------------------

describe('runApply — refusals', () => {
  it('refuses a library entry that does not exist, and injects nothing', async () => {
    const h = harness({ capture: null });
    const response = await runApply('missing', 7, h.context);
    expect(response).toMatchObject({
      type: 'apply/response',
      ok: false,
      error: { code: 'invalid-message', path: 'message.libraryEntryId' },
    });
    expect(h.inserted).toHaveLength(0);
    expect(h.trace).not.toContain('scan:7');
  });

  it('refuses when the target cannot be scanned, rather than tofu-ing its icons', async () => {
    // DECISION 3 in the module header. A partial apply here is exactly P0-4.
    const h = harness({
      scan: {
        type: 'apply/scan-response',
        ok: false,
        error: { code: 'internal-error', message: 'Could not establish connection.' },
      },
    });
    const response = await runApply('entry-1', 7, h.context);
    expect(response).toMatchObject({ ok: false, error: { code: 'internal-error' } });
    expect(h.inserted).toHaveLength(0);
  });

  it('turns a thrown scan into a typed apply/response, never a rejection', async () => {
    const h = harness({ scanThrows: true });
    const response = await runApply('entry-1', 7, h.context);
    expect(response).toMatchObject({
      type: 'apply/response',
      ok: false,
      error: { code: 'internal-error', message: 'no receiving end' },
    });
    expect(h.inserted).toHaveLength(0);
  });

  it('refuses a capture that composes to nothing rather than injecting an empty sheet', async () => {
    // `insertCSS('')` would produce a handle whose `css` is blank, which
    // `parseAppliedCssHandle` refuses on read-back — an apply that reported
    // success and could never be reverted.
    const h = harness({
      capture: capture({ tokens: { typography: [] }, fonts: [], scale: [] }),
      // Icon rules alone are not a sheet: the composer emits them only
      // alongside the capture's own rules, since they repair damage those
      // rules do. Passing the default SCAN_OK here would still compose to
      // nothing; an empty scan makes the intent of the fixture explicit.
      scan: { ...SCAN_OK, rules: [], iconElements: 0, preservedElements: 0 },
    });
    const response = await runApply('entry-1', 7, h.context);
    expect(response).toMatchObject({ ok: false, error: { code: 'invalid-capture' } });
    expect(h.inserted).toHaveLength(0);
    expect(h.handles.size).toBe(0);
  });

  it('does not persist a handle when the injection itself fails', async () => {
    const h = harness({ insertCssThrows: true });
    const response = await runApply('entry-1', 7, h.context);
    expect(response).toMatchObject({ ok: false, error: { code: 'internal-error' } });
    expect(h.handles.size).toBe(0);
    expect(h.touched).toHaveLength(0);
  });

  it('UNDOES the injection when the handle cannot be persisted', async () => {
    // The compensating removal. Without it the page carries a sheet no revert
    // can name, which is P0-3 broken by a storage hiccup.
    const h = harness({ putThrows: true });
    const response = await runApply('entry-1', 7, h.context);
    expect(response).toMatchObject({ ok: false, error: { code: 'internal-error' } });
    expect(h.inserted).toHaveLength(1);
    expect(h.removed).toEqual([h.inserted[0]]);
    expect(h.handles.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Which faces become @font-face
// ---------------------------------------------------------------------------

describe('runApply — face selection', () => {
  async function cssFor(overrides: Partial<Capture>, options: HarnessOptions = {}) {
    const h = harness({ capture: capture(overrides), ...options });
    await runApply('entry-1', 7, h.context);
    return { css: h.inserted[0] ?? '', harness: h };
  }

  it('declares a face whose transfer resolved to rung 1', async () => {
    const { css } = await cssFor({});
    expect(css).toContain('@font-face');
  });

  it('does NOT declare a face whose transfer resolved to a substitute', async () => {
    // The bytes may still be in session storage; injecting them would undo
    // FONT-LICENSING.md's substitute-by-default mitigation by the side door.
    const { css, harness: h } = await cssFor({
      fonts: [
        descriptor({
          transfer: { kind: 'substitute', substituteFamily: 'Inter', reason: 'commercial' },
        }),
      ],
    });
    expect(css).not.toContain('@font-face');
    // The control: the bytes WERE available, so this is a refusal and not an
    // absent asset.
    expect(h.trace).not.toContain('readFont:font-1');
    expect(css.length).toBeGreaterThan(0);
  });

  it('does NOT declare a face whose transfer resolved to google-fonts', async () => {
    const { css } = await cssFor({
      fonts: [
        descriptor({ transfer: { kind: 'google-fonts', url: 'https://fonts.googleapis.com/x' } }),
      ],
    });
    expect(css).not.toContain('@font-face');
  });

  it('does NOT declare an icon font even when its transfer says bytes', async () => {
    const { css } = await cssFor({ fonts: [descriptor({ isIconFont: true })] });
    expect(css).not.toContain('@font-face');
  });

  it('takes the format from the SNIFFED asset, not from the descriptor', async () => {
    // A `.woff` URL serving woff2 bytes is the real case. Trusting the
    // descriptor would emit `data:font/woff;…` plus `format("woff")` around
    // woff2 bytes — a block Chrome discards, giving a silent no-font.
    const { css } = await cssFor(
      { fonts: [descriptor({ format: 'woff' })] },
      { asset: { format: 'woff2', base64: PAYLOAD } },
    );
    expect(css).toContain('data:font/woff2;base64,');
    expect(css).toContain('format("woff2")');
    expect(css).not.toContain('font/woff;');
  });

  it('skips a face whose bytes are gone and still applies the rest', async () => {
    const { css, harness: h } = await cssFor({}, { asset: null });
    expect(css).not.toContain('@font-face');
    // Session bytes are cache; the family name is still in every token's stack,
    // so the target renders SPEC §6.4 rung 4 rather than nothing at all.
    expect(css).toContain('Acme Grotesk');
    expect(h.inserted).toHaveLength(1);
    expect(h.touched).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// The router handler
// ---------------------------------------------------------------------------

describe('createApplyMessageHandler', () => {
  it('answers apply/request', async () => {
    const h = harness();
    const handler = createApplyMessageHandler(
      () => ({ type: 'error', error: { code: 'unknown-message-type', message: 'next' } }),
      h.context,
    );
    const response = await handler(
      { type: 'apply/request', libraryEntryId: 'entry-1', targetTabId: 7 },
      {} as chrome.runtime.MessageSender,
    );
    expect(response).toMatchObject({ type: 'apply/response', ok: true, tabId: 7 });
  });

  it('delegates every other message type to the next handler', async () => {
    // The composition `entrypoints/background.ts` requires: ONE router, wrappers
    // that decline rather than a second `registerMessageRouter` call.
    const h = harness();
    const seen: string[] = [];
    const handler = createApplyMessageHandler((message) => {
      seen.push(message.type);
      return { type: 'error', error: { code: 'unknown-message-type', message: 'next' } };
    }, h.context);
    await handler({ type: 'font/store-request', faces: [] }, {} as chrome.runtime.MessageSender);
    await handler({ type: 'revert/request', tabId: 1 }, {} as chrome.runtime.MessageSender);
    expect(seen).toEqual(['font/store-request', 'revert/request']);
    expect(h.inserted).toHaveLength(0);
  });

  it('takes the target tab from the MESSAGE, not from the sender', async () => {
    // Apply is sent by the popup, which has no tab of its own, about a
    // different tab the user picked. (The font broker takes the sender's tab
    // for the opposite reason — it decides whose closing releases bytes.)
    const h = harness();
    const handler = createApplyMessageHandler(
      () => ({ type: 'error', error: { code: 'unknown-message-type', message: 'next' } }),
      h.context,
    );
    await handler({ type: 'apply/request', libraryEntryId: 'entry-1', targetTabId: 42 }, {
      tab: { id: 99 },
    } as chrome.runtime.MessageSender);
    expect(h.handles.has(42)).toBe(true);
    expect(h.handles.has(99)).toBe(false);
  });
});
