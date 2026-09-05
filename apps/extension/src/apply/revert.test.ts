// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for revert (M4-5), SPEC P0-3 / §6.5, design doc §7.4.
//
// Everything here drives `runRevert` and the cleanup listener through INJECTED
// contexts, which is why there is no `chrome` mock in this file:
// `defaultRevertContext` and `defaultCleanupContext` are the only values that
// address `chrome.*`, so every branch below is reachable without a browser.
// What that CANNOT establish — that `removeCSS` of the persisted string really
// restores the page, that the string survives a service-worker eviction, that
// `changeInfo` cannot distinguish a `pushState` from a navigation — is asserted
// in tests/e2e/revert.spec.ts against real Chromium.
//
// THE STANDING RULE, applied: WHEN A TEST ASSERTS SOMETHING IS ABSENT, VERIFY
// IT WOULD HAVE BEEN PRESENT OTHERWISE. Every "did not remove" assertion below
// is written against a harness that DOES remove on the happy path in the very
// first test, and each refusal test changes exactly one thing from it — so none
// of them can pass against a revert that never calls `removeCSS` at all.

import { describe, expect, it } from 'vitest';
import type { AppliedCssHandle, AppliedCssRead } from '../storage/session.js';
import { defaultApplyContext } from './execute.js';
import {
  type AppliedCssCleanupContext,
  type AppliedCssTabEvents,
  collectStaleAppliedCss,
  createRevertMessageHandler,
  defaultCleanupContext,
  defaultRevertContext,
  type RevertContext,
  registerAppliedCssTabCleanup,
  runRevert,
} from './revert.js';
import { tabLockDepth, withTabLock } from './tab-lock.js';

const TAB = 42;
const CSS = '* { font-family: "Acme Grotesk" !important }';
const APPLIED_AT = 1_000_000;

function handle(overrides: Partial<AppliedCssHandle> = {}): AppliedCssHandle {
  return { tabId: TAB, css: CSS, appliedAt: APPLIED_AT, ...overrides };
}

type Harness = {
  context: RevertContext;
  /** Every context call, in order, so SEQUENCE is assertable and not just outcome. */
  trace: string[];
  removed: { tabId: number; css: string }[];
  records: Map<number, AppliedCssRead>;
};

type HarnessOptions = {
  read?: AppliedCssRead;
  removeCssThrows?: boolean;
  removeRecordThrows?: boolean;
  getThrows?: boolean;
  /**
   * Run WHILE `removeCss` is in flight — the interleaving point C3 lives at.
   * `removeCSS` is a message round trip to the renderer, measured at up to
   * 3000ms on a busy one, so "another handler ran during it" is the ordinary
   * case rather than an exotic one.
   */
  duringRemoveCss?: (records: Map<number, AppliedCssRead>) => void;
};

function harness(options: HarnessOptions = {}): Harness {
  const trace: string[] = [];
  const removed: { tabId: number; css: string }[] = [];
  const records = new Map<number, AppliedCssRead>();
  records.set(TAB, options.read ?? { state: 'present', handle: handle() });

  const context: RevertContext = {
    applied: {
      get: async (tabId) => {
        trace.push(`get(${tabId})`);
        if (options.getThrows === true) throw new Error('session storage is unavailable');
        return records.get(tabId) ?? { state: 'none' };
      },
      remove: async (tabId) => {
        trace.push(`removeRecord(${tabId})`);
        if (options.removeRecordThrows === true) throw new Error('record removal failed');
        records.delete(tabId);
      },
      removeIfUnchanged: async (tabId, expected) => {
        trace.push(`removeRecordIfUnchanged(${tabId})`);
        if (options.removeRecordThrows === true) throw new Error('record removal failed');
        const current = records.get(tabId);
        if (current === undefined || current.state !== 'present') return false;
        if (
          current.handle.css !== expected.css ||
          current.handle.appliedAt !== expected.appliedAt
        ) {
          return false;
        }
        records.delete(tabId);
        return true;
      },
    },
    target: {
      removeCss: async (tabId, css) => {
        trace.push(`removeCss(${tabId})`);
        options.duringRemoveCss?.(records);
        if (options.removeCssThrows === true) throw new Error('the tab could not be reached');
        removed.push({ tabId, css });
      },
    },
  };
  return { context, trace, removed, records };
}

// ---------------------------------------------------------------------------
// The happy path — and the control every refusal below is measured against
// ---------------------------------------------------------------------------

describe('runRevert', () => {
  it('removes the exact persisted string, then drops the record', async () => {
    const h = harness();
    const response = await runRevert(TAB, h.context);

    expect(response).toEqual({ type: 'revert/response', ok: true, tabId: TAB });
    // BYTE-IDENTICAL, not "a string containing the rules". `removeCSS` matches
    // on the exact text and resolves successfully on a miss, so an implementation
    // that recomposed or trimmed would pass every other assertion here.
    expect(h.removed).toEqual([{ tabId: TAB, css: CSS }]);
    // The order is the design: remove from the page BEFORE dropping the record,
    // so a failed removal leaves the page still revertable.
    expect(h.trace).toEqual([
      `get(${TAB})`,
      `removeCss(${TAB})`,
      `removeRecordIfUnchanged(${TAB})`,
    ]);
    expect(h.records.has(TAB)).toBe(false);
  });

  it('passes the tab id through to both the removal and the record', async () => {
    const h = harness();
    h.records.set(7, { state: 'present', handle: handle({ tabId: 7, css: 'p { color: red }' }) });
    const response = await runRevert(7, h.context);
    expect(response).toMatchObject({ ok: true, tabId: 7 });
    expect(h.removed).toEqual([{ tabId: 7, css: 'p { color: red }' }]);
    // The tab that was NOT named keeps its record.
    expect(h.records.has(TAB)).toBe(true);
  });

  it('succeeds without touching the page when nothing is applied', async () => {
    const h = harness({ read: { state: 'none' } });
    const response = await runRevert(TAB, h.context);

    // DECISION 2: the property revert promises already holds.
    expect(response).toEqual({ type: 'revert/response', ok: true, tabId: TAB });
    // The control for this absence is the first test in this describe, which
    // uses the same harness and DOES record a removal.
    expect(h.removed).toEqual([]);
    expect(h.trace).toEqual([`get(${TAB})`]);
  });

  it('is idempotent — a second revert is a success that removes nothing', async () => {
    const h = harness();
    expect((await runRevert(TAB, h.context)).ok).toBe(true);
    expect(h.removed).toHaveLength(1);

    const second = await runRevert(TAB, h.context);
    expect(second).toEqual({ type: 'revert/response', ok: true, tabId: TAB });
    expect(h.removed).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// DECISION 1 — the unreadable record
// ---------------------------------------------------------------------------

describe('runRevert: an unreadable record', () => {
  const UNREADABLE: AppliedCssRead = {
    state: 'unreadable',
    reason: 'session.appliedCss[42].appliedAt must be a finite number',
  };

  it('is refused rather than guessed at', async () => {
    const h = harness({ read: UNREADABLE });
    const response = await runRevert(TAB, h.context);

    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('unreachable');
    expect(response.error.code).toBe('internal-error');
    // Salvaging a `css` field out of a record that failed to parse would let
    // `removeCSS` match nothing and RESOLVE, reporting success over a page that
    // is still restyled. See DECISION 1.
    expect(h.removed).toEqual([]);
  });

  it('leaves the record in place, so a later apply cannot stack on it', async () => {
    // The load-bearing half. Deleting the record here would "unstick" the tab
    // for apply — and apply would then believe the page is pristine and inject
    // a SECOND sheet on top of a first whose string is already lost. That is
    // the exact fail-open defect review found in M4-4.
    const h = harness({ read: UNREADABLE });
    await runRevert(TAB, h.context);
    expect(h.trace).toEqual([`get(${TAB})`]);
    expect(h.records.get(TAB)).toEqual(UNREADABLE);
  });

  it('names the reason and the action that actually fixes it', async () => {
    const h = harness({ read: UNREADABLE });
    const response = await runRevert(TAB, h.context);
    if (response.ok) throw new Error('unreachable');
    // P0-6: the user is owed a sentence they can act on. A refusal whose remedy
    // has to be guessed is only half of DECISION 1.
    expect(response.error.message).toContain('Reload the tab');
    expect(response.error.message).toContain('appliedAt must be a finite number');
    // And it must be non-blank, or `guards.ts` would reject our own failure
    // response at the receiver.
    expect(response.error.message.trim().length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Failure handling
// ---------------------------------------------------------------------------

describe('runRevert: failures', () => {
  it('keeps the record when the removal fails, so the page stays revertable', async () => {
    const h = harness({ removeCssThrows: true });
    const response = await runRevert(TAB, h.context);

    expect(response.ok).toBe(false);
    if (response.ok) throw new Error('unreachable');
    expect(response.error.code).toBe('internal-error');
    // REVIEW I2: Chrome's own internals are no longer handed to the user raw.
    // The underlying reason is kept, and both remedies are named — and both are
    // real, because the record is deliberately retained on this path.
    expect(response.error.message).toContain('the tab could not be reached');
    expect(response.error.message).toContain('Try again');
    expect(response.error.message).toContain('reload the tab');
    expect(response.error.message).toContain('the page is unchanged');
    // THE POINT OF THE STEP ORDER. The record survives, so clicking Revert again
    // once the tab is reachable still works. Dropping it would turn one
    // transient failure into a permanently unrevertable page.
    expect(h.records.has(TAB)).toBe(true);
    expect(h.trace).toEqual([`get(${TAB})`, `removeCss(${TAB})`]);
  });

  it('still reports success when only the record removal fails', async () => {
    const h = harness({ removeRecordThrows: true });
    const response = await runRevert(TAB, h.context);

    // The sheet is off the page, which is what the user asked for. Reporting a
    // failure would be the lie pointing the other way.
    expect(response).toEqual({ type: 'revert/response', ok: true, tabId: TAB });
    expect(h.removed).toEqual([{ tabId: TAB, css: CSS }]);
  });

  it('turns a thrown read into a typed failure rather than a rejection', async () => {
    const h = harness({ getThrows: true });
    const response = await runRevert(TAB, h.context);
    expect(response).toEqual({
      type: 'revert/response',
      ok: false,
      error: { code: 'internal-error', message: 'session storage is unavailable' },
    });
    expect(h.removed).toEqual([]);
  });

  it('blank-guards a thrown reason so the response still parses at the receiver', async () => {
    const context: RevertContext = {
      applied: {
        get: async () => {
          throw new Error('   ');
        },
        remove: async () => undefined,
        removeIfUnchanged: async () => false,
      },
      target: { removeCss: async () => undefined },
    };
    const response = await runRevert(TAB, context);
    if (response.ok) throw new Error('unreachable');
    expect(response.error.message).toBe('revert failed without reporting a reason');
  });
});

// ---------------------------------------------------------------------------
// The origin coupling
// ---------------------------------------------------------------------------

describe('the removal origin', () => {
  it('is the SAME FUNCTION apply injects through, not a second one that agrees', async () => {
    // `removeCSS` is origin-matched and fails SILENTLY on a mismatch (measured,
    // M4-4). Two call sites that each read `APPLY_CSS_ORIGIN` would still be two
    // places to get wrong; one shared function is not. `scripting-origin.test.ts`
    // asserts the other half — that no third call site exists anywhere in `src/`.
    expect(defaultRevertContext.target.removeCss).toBe(defaultApplyContext.target.removeCss);
  });
});

// ---------------------------------------------------------------------------
// The router handler
// ---------------------------------------------------------------------------

describe('createRevertMessageHandler', () => {
  const sender = {} as chrome.runtime.MessageSender;

  it('answers revert/request with the executor', async () => {
    const h = harness();
    const handler = createRevertMessageHandler(async () => {
      throw new Error('next must not be called for revert/request');
    }, h.context);

    const response = await handler({ type: 'revert/request', tabId: TAB }, sender);
    expect(response).toEqual({ type: 'revert/response', ok: true, tabId: TAB });
    expect(h.removed).toEqual([{ tabId: TAB, css: CSS }]);
  });

  it('delegates every other message to next, untouched', async () => {
    const h = harness();
    const seen: string[] = [];
    const handler = createRevertMessageHandler(async (message) => {
      seen.push(message.type);
      return { type: 'error', error: { code: 'unknown-message-type', message: 'from next' } };
    }, h.context);

    await handler({ type: 'apply/scan-request' }, sender);
    await handler({ type: 'capture/request' }, sender);
    expect(seen).toEqual(['apply/scan-request', 'capture/request']);
    // And the delegation is a pass-through, not a swallow.
    expect(h.trace).toEqual([]);
  });

  it('takes the tab id off the MESSAGE, never off the sender', async () => {
    const h = harness();
    h.records.set(9, { state: 'present', handle: handle({ tabId: 9, css: 'a { color: red }' }) });
    const handler = createRevertMessageHandler(async () => {
      throw new Error('unreachable');
    }, h.context);

    // The popup sends this and has no tab of its own; a sender tab that
    // disagreed with the message must not win.
    const response = await handler({ type: 'revert/request', tabId: 9 }, {
      tab: { id: TAB },
    } as chrome.runtime.MessageSender);
    expect(response).toMatchObject({ ok: true, tabId: 9 });
    expect(h.removed).toEqual([{ tabId: 9, css: 'a { color: red }' }]);
  });
});

// ---------------------------------------------------------------------------
// DECISION 3 — the staleness predicate
// ---------------------------------------------------------------------------

type CleanupHarness = {
  context: AppliedCssCleanupContext;
  removedRecords: number[];
  scripted: number[];
  records: Map<number, AppliedCssRead>;
};

function cleanupHarness(
  options: {
    read?: AppliedCssRead;
    documentStartedAt?: number | null;
    /** Run WHILE `documentStartedAt` is in flight — C2's interleaving point. */
    duringDocumentStartedAt?: (records: Map<number, AppliedCssRead>) => void;
  } = {},
): CleanupHarness {
  const removedRecords: number[] = [];
  const scripted: number[] = [];
  const records = new Map<number, AppliedCssRead>();
  records.set(TAB, options.read ?? { state: 'present', handle: handle() });
  const context: AppliedCssCleanupContext = {
    applied: {
      get: async (tabId) => records.get(tabId) ?? { state: 'none' },
      remove: async (tabId) => {
        removedRecords.push(tabId);
        records.delete(tabId);
      },
      removeIfUnchanged: async (tabId, expected) => {
        const current = records.get(tabId);
        if (current === undefined || current.state !== 'present') return false;
        if (
          current.handle.css !== expected.css ||
          current.handle.appliedAt !== expected.appliedAt
        ) {
          return false;
        }
        removedRecords.push(tabId);
        records.delete(tabId);
        return true;
      },
    },
    target: {
      documentStartedAt: async (tabId) => {
        scripted.push(tabId);
        options.duringDocumentStartedAt?.(records);
        return options.documentStartedAt === undefined ? APPLIED_AT + 1 : options.documentStartedAt;
      },
    },
  };
  return { context, removedRecords, scripted, records };
}

describe('collectStaleAppliedCss', () => {
  it('is true when the document began after the apply', async () => {
    // The CONTROL for every `false` below: the same harness, one number changed.
    const h = cleanupHarness({ documentStartedAt: APPLIED_AT + 1 });
    expect(await collectStaleAppliedCss(TAB, h.context)).toBe(true);
  });

  it('is false when the document predates the apply (the same-document case)', async () => {
    // A `pushState` leaves `timeOrigin` untouched, so this is the SPA reader
    // whose live sheet must not be orphaned.
    const h = cleanupHarness({ documentStartedAt: APPLIED_AT - 1 });
    expect(await collectStaleAppliedCss(TAB, h.context)).toBe(false);
  });

  it('is false at exact equality', async () => {
    // `appliedAt` is sampled AFTER the injection, so a document that reports the
    // same millisecond cannot be a later one.
    const h = cleanupHarness({ documentStartedAt: APPLIED_AT });
    expect(await collectStaleAppliedCss(TAB, h.context)).toBe(false);
  });

  it('is false when the document start cannot be read', async () => {
    // No host access, a chrome:// page, a tab that went away. Unknown is never
    // treated as "old" or "new"; it keeps the record.
    const h = cleanupHarness({ documentStartedAt: null });
    expect(await collectStaleAppliedCss(TAB, h.context)).toBe(false);
  });

  it('is false when there is no record, without scripting the tab', async () => {
    const h = cleanupHarness({ read: { state: 'none' } });
    expect(await collectStaleAppliedCss(TAB, h.context)).toBe(false);
    // Nothing to collect, so the page is never touched. The control is the first
    // test in this describe, where `scripted` is non-empty.
    expect(h.scripted).toEqual([]);
  });

  it('is false for an unreadable record, and does not script the tab', async () => {
    const h = cleanupHarness({
      read: {
        state: 'unreadable',
        reason: 'session.appliedCss[42].css must be a non-blank string',
      },
    });
    expect(await collectStaleAppliedCss(TAB, h.context)).toBe(false);
    expect(h.scripted).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The lifetime listeners
// ---------------------------------------------------------------------------

type FakeTabs = AppliedCssTabEvents & {
  fireRemoved: (tabId: number) => void;
  fireUpdated: (tabId: number, changeInfo: { status?: string }) => void;
  updatedFilters: (undefined | { properties: string[] })[];
};

function fakeTabs(options: { rejectFilter?: boolean } = {}): FakeTabs {
  const removedListeners: ((tabId: number) => void)[] = [];
  const updatedListeners: ((tabId: number, changeInfo: { status?: string }) => void)[] = [];
  const updatedFilters: (undefined | { properties: string[] })[] = [];
  return {
    onRemoved: { addListener: (listener) => removedListeners.push(listener) },
    onUpdated: {
      addListener: (listener, filter) => {
        if (options.rejectFilter === true && filter !== undefined) {
          throw new Error('this browser does not accept an onUpdated filter');
        }
        updatedFilters.push(filter);
        updatedListeners.push(listener);
      },
    },
    fireRemoved: (tabId) => {
      for (const listener of removedListeners) listener(tabId);
    },
    fireUpdated: (tabId, changeInfo) => {
      for (const listener of updatedListeners) listener(tabId, changeInfo);
    },
    updatedFilters,
  };
}

/** Let the listeners' fire-and-forget promise chains settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A promise a test can resolve by hand, to park a task inside the lock. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => {
    throw new Error('the deferred was resolved before its executor ran');
  };
  const promise = new Promise<void>((settleIt) => {
    resolve = () => {
      settleIt();
    };
  });
  return { promise, resolve: () => resolve() };
}

describe('registerAppliedCssTabCleanup', () => {
  it('drops the record unconditionally when the tab closes', async () => {
    // No proof is needed or possible: the tab is gone, and its id will be reused.
    const h = cleanupHarness({ documentStartedAt: null });
    const tabs = fakeTabs();
    registerAppliedCssTabCleanup(tabs, h.context);

    tabs.fireRemoved(TAB);
    await settle();
    expect(h.removedRecords).toEqual([TAB]);
    // And it does NOT go asking a closed tab for its document.
    expect(h.scripted).toEqual([]);
  });

  it('drops the record on complete when the document is proven new', async () => {
    const h = cleanupHarness({ documentStartedAt: APPLIED_AT + 5 });
    const tabs = fakeTabs();
    registerAppliedCssTabCleanup(tabs, h.context);

    tabs.fireUpdated(TAB, { status: 'complete' });
    await settle();
    expect(h.removedRecords).toEqual([TAB]);
  });

  it('keeps the record on complete when the document is the same one', async () => {
    // THE SPA READER. `pushState` emits exactly the `{status:'loading'}` then
    // `{status:'complete'}` pair a real navigation does (measured, Chromium 151
    // — pinned in tests/e2e/revert.spec.ts), so this is the case a `status`-only
    // rule gets wrong, and getting it wrong makes the next revert report success
    // over a still-restyled page.
    const h = cleanupHarness({ documentStartedAt: APPLIED_AT - 5 });
    const tabs = fakeTabs();
    registerAppliedCssTabCleanup(tabs, h.context);

    tabs.fireUpdated(TAB, { status: 'complete' });
    await settle();
    // The control that this is not a listener that never fires: the test above
    // uses the same harness with one number changed and DOES remove.
    expect(h.removedRecords).toEqual([]);
  });

  it('ignores every non-complete update, including a bare loading', async () => {
    // `loading` fires when a navigation STARTS. An aborted navigation (a link to
    // a 204, a download) emits no events at all and leaves the document — and
    // its sheet — in place, so acting on `loading` would drop a live record.
    const h = cleanupHarness({ documentStartedAt: APPLIED_AT + 5 });
    const tabs = fakeTabs();
    registerAppliedCssTabCleanup(tabs, h.context);

    tabs.fireUpdated(TAB, { status: 'loading' });
    tabs.fireUpdated(TAB, {});
    tabs.fireUpdated(TAB, { status: 'unloaded' });
    await settle();
    expect(h.removedRecords).toEqual([]);
    expect(h.scripted).toEqual([]);

    // Same listener, same harness, one field changed — so the absences above are
    // the filter working and not a listener that was never registered.
    tabs.fireUpdated(TAB, { status: 'complete' });
    await settle();
    expect(h.removedRecords).toEqual([TAB]);
  });

  it('asks the browser to filter to status updates', async () => {
    const h = cleanupHarness();
    const tabs = fakeTabs();
    registerAppliedCssTabCleanup(tabs, h.context);
    expect(tabs.updatedFilters).toEqual([{ properties: ['status'] }]);
  });

  it('still registers a listener when the browser rejects the filter', async () => {
    // A browser that throws on the second argument would otherwise leave this
    // extension with NO cleanup at all, silently.
    const h = cleanupHarness({ documentStartedAt: APPLIED_AT + 5 });
    const tabs = fakeTabs({ rejectFilter: true });
    registerAppliedCssTabCleanup(tabs, h.context);
    expect(tabs.updatedFilters).toEqual([undefined]);

    tabs.fireUpdated(TAB, { status: 'complete' });
    await settle();
    expect(h.removedRecords).toEqual([TAB]);
  });

  it('swallows a rejected cleanup rather than reaching the worker', async () => {
    // A listener cannot await, so an unhandled rejection here would surface in
    // the worker's global handler.
    const context: AppliedCssCleanupContext = {
      applied: {
        get: async () => {
          throw new Error('session storage is unavailable');
        },
        remove: async () => {
          throw new Error('record removal failed');
        },
        removeIfUnchanged: async () => {
          throw new Error('conditional record removal failed');
        },
      },
      target: { documentStartedAt: async () => null },
    };
    const tabs = fakeTabs();
    registerAppliedCssTabCleanup(tabs, context);

    expect(() => tabs.fireRemoved(TAB)).not.toThrow();
    expect(() => tabs.fireUpdated(TAB, { status: 'complete' })).not.toThrow();
    await settle();
  });
});

// ---------------------------------------------------------------------------
// The default contexts
// ---------------------------------------------------------------------------

describe('the default contexts', () => {
  it('are the only values in this module that address chrome.*', () => {
    // Constructing them must not touch `chrome`, or nothing above would be
    // reachable without a browser. This test running at all is the assertion;
    // the shape checks below just make the intent explicit.
    expect(typeof defaultRevertContext.applied.get).toBe('function');
    expect(typeof defaultCleanupContext.target.documentStartedAt).toBe('function');
    // Both cleanup paths and revert read the SAME record, through the same
    // function — a second reader that parsed differently would be a second
    // opinion about whether a tab has an apply on it.
    expect(defaultCleanupContext.applied.get).toBe(defaultRevertContext.applied.get);
    expect(defaultCleanupContext.applied.remove).toBe(defaultRevertContext.applied.remove);
  });
});

// ---------------------------------------------------------------------------
// Concurrency — the review's C1/C2/C3
// ---------------------------------------------------------------------------
//
// EVERY WRITER OF THE PER-TAB RECORD DOES read -> await -> write. `runApply`,
// `runRevert` and the cleanup listener are three of them, they all key on
// `tabId` alone, and `chrome.storage.session` offers no compare-and-swap. Until
// M4-5 there were two writers and the second was rare; the cleanup listener is
// a third that fires on every page load.
//
// The awaits in the middle are not short. MEASURED by review: an
// `executeScript` round trip is 2ms against an idle renderer and 3000ms against
// one busy hydrating a page. So "another handler ran during the await" is the
// ordinary case, not an exotic one.
//
// Two mechanisms, and BOTH are kept deliberately:
//
//   1. `withTabLock` serialises the three flows per tab, which is what actually
//      makes them correct.
//   2. `removeIfUnchanged` refuses to delete a record that is not the one that
//      was read. Under (1) it can never fire — it is the invariant written down
//      as code rather than as a comment, it fails CLOSED (keeps the record),
//      and it still holds if a future caller forgets the lock or an extension
//      page writes the area directly (which this repo's own e2e tests do).

describe('withTabLock', () => {
  it('serialises tasks for the same tab', async () => {
    const order: string[] = [];
    const gate = deferred();

    const first = withTabLock(TAB, async () => {
      order.push('first:start');
      await gate.promise;
      order.push('first:end');
    });
    const second = withTabLock(TAB, async () => {
      order.push('second:start');
    });

    // The second task has not begun, even though its predecessor is parked —
    // which is exactly the window an unserialised apply would run in.
    await settle();
    expect(order).toEqual(['first:start']);

    gate.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(['first:start', 'first:end', 'second:start']);
  });

  it('does not serialise across different tabs', async () => {
    const order: string[] = [];
    const gate = deferred();

    const blocked = withTabLock(1, async () => {
      order.push('tab1:start');
      await gate.promise;
      order.push('tab1:end');
    });
    const free = withTabLock(2, async () => {
      order.push('tab2:ran');
    });

    await free;
    // Tab 2 finished while tab 1 is still parked — the lock is per tab, so one
    // renderer stuck hydrating for three seconds cannot delay a Revert click on
    // any other tab.
    expect(order).toEqual(['tab1:start', 'tab2:ran']);
    gate.resolve();
    await blocked;
  });

  it('lets the next task run after its predecessor rejects', async () => {
    const failed = withTabLock(TAB, async () => {
      throw new Error('boom');
    });
    await expect(failed).rejects.toThrow('boom');
    // A rejection must not wedge the chain for that tab forever.
    await expect(withTabLock(TAB, async () => 'ok')).resolves.toBe('ok');
  });

  it('propagates the task result and does not leak the chain', async () => {
    expect(await withTabLock(TAB, async () => 7)).toBe(7);
    // The map entry is released once the chain drains, so a browser session
    // with thousands of tabs does not accumulate one promise per tab forever.
    await settle();
    expect(tabLockDepth()).toBe(0);
  });
});

describe('runRevert under concurrency (C3)', () => {
  it('does not delete a record that a newer apply wrote while removeCSS was in flight', async () => {
    // THE RACE, forced. Revert reads handle A, and while its `removeCSS` is out
    // at the renderer an apply lands, injects sheet B and persists handle B.
    // Deleting by `tabId` alone destroys handle B — leaving sheet B live on the
    // page with no record, which is permanently unrevertable.
    const newer = handle({ css: 'NEWER SHEET', appliedAt: APPLIED_AT + 10 });
    const h = harness({
      duringRemoveCss: (records) => {
        records.set(TAB, { state: 'present', handle: newer });
      },
    });

    const response = await runRevert(TAB, h.context);

    // The old sheet was still removed — that part is right and must stay right.
    expect(h.removed).toEqual([{ tabId: TAB, css: CSS }]);
    expect(response).toMatchObject({ ok: true, tabId: TAB });
    // THE ASSERTION THAT WAS FALSE BEFORE THE FIX: the newer record survives.
    expect(h.records.get(TAB)).toEqual({ state: 'present', handle: newer });
  });

  it('still deletes the record when nothing raced it', async () => {
    // The control. Without it the assertion above passes against a revert that
    // never deletes anything at all.
    const h = harness();
    await runRevert(TAB, h.context);
    expect(h.records.has(TAB)).toBe(false);
  });

  it('serialises two reverts of the same tab, so the second sees the first is done', async () => {
    const h = harness();
    const [first, second] = await Promise.all([
      runRevert(TAB, h.context),
      runRevert(TAB, h.context),
    ]);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    // ONE removal, not two. Under an unserialised implementation both reads see
    // the same record and both call `removeCSS`.
    expect(h.removed).toEqual([{ tabId: TAB, css: CSS }]);
  });
});

describe('collectStaleAppliedCss under concurrency (C2)', () => {
  it('does not delete a record that a newer apply wrote while the document was being probed', async () => {
    // THE TOCTOU, forced. The cleanup reads handle A, and while `executeScript`
    // is out at the renderer — up to 3000ms on a busy one — an apply lands and
    // persists handle B for the NEW document. The stale local copy still says
    // "the document is newer than A", and deleting by `tabId` destroys B.
    const newer = handle({ css: 'NEWER SHEET', appliedAt: APPLIED_AT + 5_000 });
    const h = cleanupHarness({
      documentStartedAt: APPLIED_AT + 1,
      duringDocumentStartedAt: (records) => {
        records.set(TAB, { state: 'present', handle: newer });
      },
    });

    expect(await collectStaleAppliedCss(TAB, h.context)).toBe(false);
    // THE ASSERTION THAT WAS FALSE BEFORE THE FIX.
    expect(h.records.get(TAB)).toEqual({ state: 'present', handle: newer });
    expect(h.removedRecords).toEqual([]);
  });

  it('still collects when nothing raced it', async () => {
    // The control for the absence above, same harness, hook removed.
    const h = cleanupHarness({ documentStartedAt: APPLIED_AT + 1 });
    expect(await collectStaleAppliedCss(TAB, h.context)).toBe(true);
    expect(h.records.has(TAB)).toBe(false);
  });

  it('does not collect a record whose own apply is newer than the probed document', async () => {
    // The same protection stated the other way round: even with no interleaving
    // hook, a record written after the document started is not stale.
    const h = cleanupHarness({
      read: { state: 'present', handle: handle({ appliedAt: APPLIED_AT }) },
      documentStartedAt: APPLIED_AT - 1,
    });
    expect(await collectStaleAppliedCss(TAB, h.context)).toBe(false);
    expect(h.records.has(TAB)).toBe(true);
  });
});
