// SPDX-License-Identifier: GPL-3.0-or-later
// Per-tab mutual exclusion for the applied-CSS record (M4-5, review C1/C2/C3).
//
// ===========================================================================
// WHY THIS EXISTS
// ===========================================================================
//
// `chrome.storage.session` has no compare-and-swap and no transaction. Every
// writer of the per-tab applied-CSS record is therefore a
// READ -> await -> WRITE keyed on nothing but the tab id, and there are three
// of them in this worker:
//
//   - `runApply`      reads the prior record, removes its sheet, scans the
//                     page, composes, injects, and writes a new record.
//   - `runRevert`     reads the record, removes its sheet, deletes the record.
//   - the `tabs.onUpdated` / `tabs.onRemoved` cleanup, which reads the record,
//     probes the document, and deletes.
//
// M4-4 shipped the first two; M4-5 adds the third, and the third fires on
// EVERY page load. Review found the consequence and reproduced it 3/3 in real
// Chromium with no artificial delays:
//
//   TWO CONCURRENT APPLIES on one tab both read `state: 'none'` before either
//   writes. Neither performs the replace-not-add removal. Both `insertCSS` the
//   identical string, which M4-4 measured inserts TWO sheets. One record is
//   persisted. The subsequent revert removes ONE sheet, reports `ok: true`, and
//   deletes the record — leaving the page restyled with nothing left that can
//   undo it. The gesture is a double-click on Apply.
//
// The awaits in the middle are NOT short. Measured by review: a
// `chrome.scripting.executeScript` round trip is 2ms against an idle renderer
// and 3000ms against one busy hydrating a page. "Another handler ran during the
// await" is the ordinary case.
//
// ===========================================================================
// WHAT THIS IS, AND WHAT IT IS NOT
// ===========================================================================
//
// A promise chain per tab id, held in this module's memory. That is the correct
// scope and it is worth being precise about why, because "a lock in a service
// worker" invites the wrong objection:
//
//   - Chrome runs exactly ONE background service worker per extension. Every
//     `runtime.onMessage` delivery, every `tabs.*` event and every one of the
//     three writers above runs on that single worker's event loop. There is no
//     second JS context racing this one, so in-memory serialisation is
//     sufficient — a cross-process lock would be solving a problem that does
//     not exist.
//   - It does NOT survive worker eviction, and does not need to: eviction can
//     only happen when nothing is in flight, because Chrome keeps the worker
//     alive while an extension API call or a message response is pending. A
//     chain that is empty at eviction time is a chain with nothing to protect.
//   - It is PER TAB. A tab whose renderer is busy for three seconds parks its
//     own record's writers and nobody else's, so one slow page cannot delay a
//     Revert click on another tab. Asserted in `revert.test.ts`.
//
// It is deliberately NOT the only defence. `removeAppliedCssIfUnchanged`
// (storage/session.ts) refuses to delete a record that is not the one its caller
// read. Under this lock that check can never fire; it is the invariant written
// down as code instead of as a comment, it fails CLOSED (keeps the record), and
// it still holds if a future caller forgets the lock or if an extension page
// writes the area directly — which this repo's own e2e tests do.

/**
 * The tail of each tab's chain. An entry exists only while work is queued for
 * that tab; the last link removes it, so a long browser session with thousands
 * of tabs does not accumulate a promise per tab forever.
 */
const chains = new Map<number, Promise<void>>();

/**
 * Run `task` once every previously queued task for `tabId` has settled.
 *
 * The returned promise settles with `task`'s own result — a rejection
 * propagates to the caller and NOT into the chain, so one failed apply cannot
 * wedge every later revert on that tab. (`revert.test.ts` asserts exactly
 * that; it is the failure mode a naive `chain = chain.then(task)` has.)
 *
 * MUST NOT BE NESTED. Calling this from inside a task for the same tab
 * deadlocks: the inner call queues behind a chain the outer call is still
 * holding. Every call site in this package is therefore a top-level entry point
 * — `runApply`, `runRevert`, `collectStaleAppliedCss` and the `onRemoved`
 * listener — and the helpers they call are lock-free by construction.
 */
export function withTabLock<T>(tabId: number, task: () => Promise<T>): Promise<T> {
  const previous = chains.get(tabId) ?? Promise.resolve();
  const result = previous.then(task);
  // The chain link never rejects, which is what keeps a thrown task from
  // poisoning every task queued behind it.
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  chains.set(tabId, settled);
  void settled.then(() => {
    // Only the CURRENT tail clears the entry; if something else queued behind
    // us in the meantime, that link owns the slot now.
    if (chains.get(tabId) === settled) chains.delete(tabId);
  });
  return result;
}

/**
 * How many tabs currently have queued work. Test-only, and exported for the
 * one assertion that the map is released rather than grown forever.
 */
export function tabLockDepth(): number {
  return chains.size;
}
