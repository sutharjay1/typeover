// SPDX-License-Identifier: GPL-3.0-or-later
// Revert (M4-5) — SPEC P0-3, design doc §7.4. The service-worker half.
//
// One `chrome.scripting.removeCSS`, passed the byte-identical string
// `insertCSS` received, read back out of `chrome.storage.session` rather than
// out of worker memory. Plus the lifetime wiring that keeps those persisted
// strings from outliving the sheets they describe.
//
// Everything with a decision in it lives here rather than in
// `entrypoints/background.ts`, for the reason that file's header gives: WXT
// evaluates `entrypoints/*` as part of its build pipeline and logic buried
// there is disproportionately hard to unit test.
//
// ===========================================================================
// WHY THE STRING IS PERSISTED AT ALL
// ===========================================================================
//
// MV3 service workers are terminated after roughly 30 seconds idle.
// `chrome.scripting.removeCSS` requires the byte-identical string that
// `insertCSS` received — anything else resolves successfully and removes
// nothing. Holding that string in worker memory would mean revert silently
// failing for any user who applies a capture, reads the page for a minute, and
// then clicks Revert, which is the NORMAL usage pattern rather than an edge
// case. `storage/session.ts` holds it, keyed by tab id; this file is the
// consumer, and `tests/e2e/revert.spec.ts` kills the worker mid-test and proves
// a fresh instance still reverts.
//
// It is persisted rather than RECOMPOSED for a second, independent reason:
// composition reads a live target page (M4-3's icon scan) and a live session
// area (the font bytes), and either can move between apply and revert. A
// recomposed string that differs by one byte removes nothing, successfully.
//
// ===========================================================================
// DECISION 1 — `unreadable` is a REFUSAL here too, and the reasoning is not
//              apply's reasoning
// ===========================================================================
//
// `readAppliedCss` is a tri-state (`none` / `present` / `unreadable`). M4-4's
// apply executor refuses on `unreadable`, and refusing costs the user nothing
// there: they wanted a preview, they do not get one, the page is untouched.
//
// REVERT'S ASYMMETRY IS REAL AND IS NOT WAVED AWAY: a refusal here leaves the
// user looking at a restyled page. So the question was worked out from the
// user's side, not the code's.
//
// The alternatives, and what each one actually delivers to the person holding
// the mouse:
//
//   (a) SALVAGE. Reach past the failed parse into the raw record, pull whatever
//       is in its `css` field, and `removeCSS` that. Where the corruption is in
//       some OTHER field this works perfectly. Where the corruption is IN THE
//       CSS STRING — truncated, re-encoded, half-written — `removeCSS` matches
//       nothing, RESOLVES ANYWAY (measured: removing a sheet that is not there
//       succeeds silently), and revert reports `ok: true` over a page that is
//       still restyled. The two cases are indistinguishable from inside this
//       function, so (a) is not "revert works more often"; it is "revert
//       sometimes lies", and SPEC §6.5 is explicit that a revert which leaves
//       the page looking different is the thing that destroys trust.
//   (b) REFUSE, and say what actually fixes it. A refusal is not a dead end:
//       RELOADING THE TAB discards the injected CSS completely — that is the
//       same fact the navigation cleanup below is built on, measured in
//       tests/e2e/revert.spec.ts, not assumed. So the honest failure converts
//       an unknown state into one user action that is guaranteed to work, and
//       the message says so in as many words rather than leaving them to guess.
//
// (b) is taken. The cost is a page reload — the reader's scroll position and
// any form state, which is a real cost and is named here rather than minimised.
// The alternative cost is P0-3 being reported as satisfied when it is not.
//
// THE LIMIT OF THIS GUARD, WHICH IS NARROWER THAN THE HAZARD IT NAMES (review
// I1). Everything above is about a record that FAILS TO PARSE. A record whose
// `css` is wrong but whose SHAPE is still valid — truncated, re-encoded, half
// written — parses as `present` and takes the happy path: `removeCSS` matches
// nothing, RESOLVES anyway, and revert reports `ok: true` and drops the record
// over a page that is still restyled. Demonstrated by review. That is precisely
// the outcome this decision says must never happen, and it is not guarded.
//
// It is not guarded because it CANNOT be, from here. `removeCSS` reports
// nothing about what it matched — that is the same measured fact that makes
// salvage unsafe — so a worker holding a valid-shaped record has no way to
// learn that the string is wrong. Detecting it needs evidence from the PAGE: a
// computed-style probe of the target after the removal, compared against what
// the sheet was supposed to be doing. That is M4-7's sampling machinery (it
// already has to sample for `FontApplyOutcome`), and it is named here as owed
// rather than pretended away.
//
// SO STATE THE ASYMMETRY PLAINLY RATHER THAN LEAVING IT IMPLIED: an
// `unreadable` record is refused and kept; a `present`-but-wrong record is
// silently succeeded and dropped. The defensible half is that the two carry
// different evidence — a parse failure is positive evidence that the record
// cannot be trusted, while a well-formed record is the only evidence there is
// and there is nothing better to act on. The indefensible half would be
// claiming the guard covers more than it does, which is what this paragraph
// exists to stop.
//
// AND THE RECORD IS NOT DELETED ON THAT PATH. Deleting it would "unstick" the
// tab for apply — which is precisely the wrong repair, because apply would then
// believe the page is pristine and stack a second sheet on top of a first whose
// string is already lost. That is the exact fail-open defect review found in
// M4-4 (see `AppliedCssRead`'s doc comment). A tab with an unreadable record is
// deliberately inert for BOTH verbs until it is reloaded or closed.
//
// ===========================================================================
// DECISION 2 — `none` is SUCCESS, not a failure
// ===========================================================================
//
// Nothing is applied to this tab, so the property revert promises — "this page
// carries no Typeover sheet" — already holds. Reporting a failure would make
// the popup show an error for a page that is in exactly the state the user
// asked for, and would make revert non-idempotent for no gain. It also makes
// revert correct after a navigation, where the sheet died with the document and
// the cleanup below dropped the record.
//
// The thing that makes this safe rather than convenient is the cleanup rule
// below: a record is only ever dropped when the document that carried its sheet
// is PROVEN gone. If cleanup were sloppy, `none` meaning success would turn
// every over-eager cleanup into a silent false "reverted".
//
// ===========================================================================
// DECISION 3 — which `tabs.onUpdated` transitions invalidate a sheet
// ===========================================================================
//
// A full navigation discards injected CSS; a `pushState` does not. The obvious
// implementation keys on `changeInfo.status` and is WRONG. MEASURED, Chromium
// 151, 2026-09-05, one listener over one tab (tests/e2e/revert.spec.ts pins
// this):
//
//   transition            changeInfo sequence                  sheet survives
//   -------------------------------------------------------------------------
//   history.pushState     {status:loading,url} {status:complete}     YES
//   history.replaceState  {status:loading,url} {status:complete}     YES
//   location.hash = …     {status:loading,url} {status:complete}     YES
//   reload                {status:loading}     {status:complete}     no
//   full navigation       {status:loading,url} {title} {status:complete}  no
//   aborted nav (204)     — no events at all —                       YES
//
// The same-document navigations are BYTE-FOR-BYTE the same event sequence as a
// full navigation. There is no `changeInfo` field that separates them.
//
// And `changeInfo.url` is not a rescue even where the table shows it differing:
// `url`, `title` and `favIconUrl` are withheld from `onUpdated` unless the
// extension holds host access for that tab, and the shipped posture is
// `host_permissions: []` with `activeTab` — which a cross-origin navigation
// revokes. In production, all three rows above can arrive as a bare
// `{status:'loading'}` then `{status:'complete'}`.
//
// So the listener CANNOT decide from its argument, and the consequence of
// deciding wrongly is not symmetric: dropping a record whose sheet is still
// live makes the next revert report `none` → success over a restyled page, for
// a user who did nothing more exotic than click a link in a single-page app.
//
// WHAT IS USED INSTEAD: `performance.timeOrigin` of the tab's current
// main-frame document, compared against `AppliedCssHandle.appliedAt`.
// `timeOrigin` is fixed when a document is created and is Unix-epoch
// milliseconds off the same system clock `Date.now()` reads, so:
//
//   timeOrigin > appliedAt  ⇒  this document began AFTER the injection ⇒ it is
//                              a different document ⇒ the sheet is gone.
//   timeOrigin <= appliedAt ⇒  this is the document that was injected into ⇒
//                              the sheet may well still be live ⇒ KEEP.
//
// MEASURED against the same transitions (values in ms):
//
//   at apply            timeOrigin 1788630162077.5   appliedAt 1788630162195
//   after pushState     timeOrigin 1788630162077.5   → unchanged → keep ✓
//   after full nav      timeOrigin 1788630162714.7   → newer     → drop  ✓
//   after back          timeOrigin 1788630163288.3   → newer     → drop  ✓
//   after cross-origin  executeScript throws "Cannot access contents of the
//                       page" → unverifiable → keep
//
// It reads NOTHING from the page and mutates nothing: `executeScript` runs in
// the ISOLATED world, returns a number, and leaves no DOM residue (M4-6
// measures exactly that).
//
// BFCACHE: REASONED, NOT MEASURED, and flagged as such rather than listed with
// the measurements above. A document restored from the back/forward cache is
// the same document object, so it should keep both its injected sheet and its
// original `timeOrigin`, which would make this rule retain the record where any
// event-shape rule would drop it. Nothing in this repo exercises it — the one
// back-navigation that was measured did NOT come out of bfcache (its
// `timeOrigin` was new) — so treat it as an argument for the design rather than
// as evidence for it.
//
// EVERY UNCERTAIN ANSWER KEEPS THE RECORD. No host access, a `chrome://` page,
// a non-numeric result, a throw: all mean "cannot prove the document changed",
// and the row survives. What that costs is a stale row until the tab closes —
// bounded, since the key is the tab id and `onRemoved` collects it. What it
// buys is that this listener can never be the reason a live sheet becomes
// unrevertable.
//
// AND WHY `complete` RATHER THAN `loading`, stated as what was measured rather
// than as what sounds right. Once the DOCUMENT is the oracle, the event is no
// longer a safety decision at all — a wrong event cannot drop a live record,
// because the comparison would say "same document" and keep it. The event only
// decides whether the cleanup gets a USEFUL answer, and `loading` does not
// reliably have one: it fires when a navigation STARTS, so what `executeScript`
// then observes is a race between that script and the navigation committing.
// MEASURED against this repo's local fixture server, where a navigation commits
// almost instantly, `loading` already reported the NEW document's `timeOrigin`
// (1788631217867.7, identical to the `complete` reading) — so the race is won on
// a fast server and would be lost on a slow one, silently, by never cleaning up.
// `complete` fires once a document has finished loading, which is a determinate
// point, and the cleanup is hygiene rather than correctness, so a determinate
// answer at a slightly later moment beats a racy one now.
//
// A NOTE AGAINST AN EARLIER DRAFT OF THIS COMMENT, kept because it is the kind
// of thing that gets written and never checked: it claimed `loading` was UNSAFE
// because an aborted navigation would fire it and leave the document in place.
// The measurement says otherwise — an aborted navigation (the `/__no-content`
// 204 route in tests/server.mjs) fires NO `tabs.onUpdated` events at all, so the
// listener is never reached. The aborted row above is still evidence, just for a
// different claim: a navigation that never replaces the document does not even
// get as far as this listener, which is one more reason the record survives it.
//
// WHY THE ROW IS WORTH COLLECTING AT ALL, since "it is only one row per tab"
// undersells it: the persisted string carries the capture's `@font-face`
// blocks, so it is the base64 of every transferred face — hundreds of
// kilobytes, sometimes more — and it is stored in the SAME 10 MB session area
// the font broker budgets against (`SESSION_QUOTA_BYTES`). A handful of
// abandoned handles is real quota taken from faces a user is still looking at.
//
// AND HOW OFTEN THIS COLLECTOR ACTUALLY RUNS IN THE SHIPPED POSTURE, which is
// in tension with the paragraph above and belongs next to it rather than in a
// handoff note (review I3). SPEC §6.6 ships `host_permissions: []` with
// `activeTab`, and a CROSS-ORIGIN navigation revokes that grant — so on exactly
// the navigation most likely to strand a record, `executeScript` throws, the
// answer is unknown, and the record is kept. In practice this listener collects
// same-origin navigations and little else; `tabs.onRemoved` is the real
// collector.
//
// That is a weaker guarantee than "stale rows are collected", and it is
// deliberately the safe side of the trade. It is also BOUNDED rather than a
// leak: the key is the tab id, so a tab holds at most one row no matter how
// many times it is navigated or re-applied to, and closing it releases that row
// unconditionally. The worst case is one abandoned row per open tab that has
// ever been applied to, not unbounded growth.

import type { InboundMessageHandler } from '../messaging/guards.js';
import type {
  MessageError,
  MessageErrorCode,
  RevertResponseMessage,
  TypeoverMessage,
} from '../messaging/protocol.js';
import {
  type AppliedCssHandle,
  type AppliedCssRead,
  readAppliedCss,
  removeAppliedCss,
  removeAppliedCssIfUnchanged,
} from '../storage/session.js';
import { removeApplyCss } from './execute.js';
import { withTabLock } from './tab-lock.js';

// ---------------------------------------------------------------------------
// The injected context
// ---------------------------------------------------------------------------

/**
 * Everything revert touches outside itself, injected rather than reached for —
 * the same shape and the same three reasons as `ApplyContext`: every branch is
 * drivable from a unit test without a browser, "what does revert touch?" is
 * answerable from this declaration, and nothing is grabbed from a global a test
 * cannot reach.
 */
export type RevertContext = {
  applied: {
    /** A TRI-STATE. See DECISION 1 for what revert does with `unreadable`. */
    get: (tabId: number) => Promise<AppliedCssRead>;
    remove: (tabId: number) => Promise<void>;
    /**
     * Delete ONLY IF the stored record is still the one that was read. See
     * `storage/session.ts` for why identity is `css` + `appliedAt`, and
     * `apply/tab-lock.ts` for the race this closes.
     */
    removeIfUnchanged: (tabId: number, expected: AppliedCssHandle) => Promise<boolean>;
  };
  target: {
    removeCss: (tabId: number, css: string) => Promise<void>;
  };
};

/**
 * The real wiring.
 *
 * `target.removeCss` IS `apply/execute.ts`'s {@link removeApplyCss}, the same
 * function object apply's own default context uses — not a second arrow that
 * happens to pass the same `origin`. `removeCSS` is origin-matched and fails
 * silently on a mismatch, so the coupling is made structural: there is one
 * function, and no second call site to get wrong. `revert.test.ts` asserts the
 * identity, and `scripting-origin.test.ts` asserts no other module reaches for
 * `chrome.scripting.removeCSS` at all.
 */
export const defaultRevertContext: RevertContext = {
  applied: {
    get: readAppliedCss,
    remove: removeAppliedCss,
    removeIfUnchanged: removeAppliedCssIfUnchanged,
  },
  target: { removeCss: removeApplyCss },
};

// ---------------------------------------------------------------------------
// Failure shaping
// ---------------------------------------------------------------------------

/** See `capture/execute.ts`'s `describeThrown` for why extracting this can itself throw. */
function describeThrown(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return '';
  }
}

/**
 * Build the failure response, blank-guarding `message` for the reason
 * `apply/execute.ts` gives: `guards.ts` runs it through
 * `requireNonBlankString`, so a blank one would make our own failure response
 * fail to parse AT THE RECEIVER.
 */
function failure(code: MessageErrorCode, message: string): RevertResponseMessage {
  const trimmed = message.trim();
  const error: MessageError = {
    code,
    message: trimmed.length > 0 ? trimmed : 'revert failed without reporting a reason',
  };
  return { type: 'revert/response', ok: false, error };
}

/**
 * The one sentence a user gets when the TAB could not be reached.
 *
 * IMPORTANT (review I2): the catch-all used to hand Chrome's own internals
 * straight to the user — "Cannot access contents of the page. Extension
 * manifest must request permission to access the respective host." — from a
 * module that is otherwise meticulous about naming a remedy. Both remedies are
 * named here and both are real: the record is deliberately KEPT on this path,
 * so a retry genuinely can succeed once the tab is reachable again, and a
 * reload clears the sheet unconditionally.
 */
export function unreachableTabMessage(reason: string): string {
  return (
    'Typeover could not reach this tab to undo the change, so the page is unchanged ' +
    `(${reason}). Try again, or reload the tab to clear it.`
  );
}

/**
 * The one sentence a user gets when their record cannot be read. It names the
 * ACTION that fixes it, because a refusal whose remedy the user has to guess is
 * only half of DECISION 1 — see that decision for why "reload" really is a
 * complete repair.
 */
export function unreadableHandleMessage(reason: string): string {
  return (
    'Typeover cannot read what it applied to this tab, so it cannot promise to remove ' +
    `exactly that and nothing else (${reason}). Reload the tab to clear it.`
  );
}

// ---------------------------------------------------------------------------
// The revert itself
// ---------------------------------------------------------------------------

/**
 * Undo the apply on `tabId`, turning every outcome — including a thrown one —
 * into a `revert/response`.
 *
 * The step order is the design:
 *
 *   1. READ the persisted handle. `unreadable` refuses without touching the
 *      page or the record (DECISION 1); `none` succeeds (DECISION 2).
 *   2. `removeCSS` the exact persisted string, at apply's own origin.
 *   3. ONLY THEN drop the record.
 *
 * (2) BEFORE (3) is load-bearing in one direction and forgiving in the other. A
 * failed `removeCSS` leaves the record intact, so the page is still restyled AND
 * still revertable — the user can click Revert again once whatever blocked it
 * (a tab that briefly lost its grant, say) has passed. The reverse order would
 * turn one transient failure into a permanently unrevertable page.
 *
 * A failure of (3) does NOT fail the revert, and that is the same call
 * `runApply`'s step 1 makes for the same reason: the sheet is already off the
 * page at that point, so the user got exactly what they asked for and saying
 * otherwise would be the lie pointing the other way. The residue is a record
 * naming a sheet that is gone, whose worst consequence is that a later apply
 * reports `replacedPriorApply: true` having removed nothing — measured
 * harmless — and which the next successful revert or apply overwrites anyway.
 */
export async function runRevert(
  tabId: number,
  context: RevertContext = defaultRevertContext,
): Promise<RevertResponseMessage> {
  // THE WHOLE FLOW IS SERIALISED PER TAB. The read below and the delete at the
  // end are separated by a `removeCSS` round trip to the renderer, which review
  // measured at up to 3000ms on a busy one — long enough for an apply to land,
  // inject a new sheet, and persist a new record in between. See
  // `apply/tab-lock.ts`.
  return withTabLock(tabId, async () => {
    try {
      const applied = await context.applied.get(tabId);

      if (applied.state === 'unreadable') {
        // `internal-error` because `MessageErrorCode` has no member for "this
        // extension's own stored state is corrupt" and inventing one is a
        // protocol change with a blast radius past this task (every parser,
        // every guard test, and the popup would have to agree on it). Named
        // here as owed rather than smuggled in — the same call
        // `apply/execute.ts` DECISION 3 makes about `restricted-page`.
        return failure('internal-error', unreadableHandleMessage(applied.reason));
      }

      if (applied.state === 'none') {
        // Already in the state revert promises. See DECISION 2.
        return { type: 'revert/response', ok: true, tabId };
      }

      try {
        await context.target.removeCss(tabId, applied.handle.css);
      } catch (error) {
        // The record is NOT deleted, so the page is still restyled AND still
        // revertable — which is what makes "try again" in the message below an
        // honest instruction rather than a hope. See review I2.
        return failure('internal-error', unreachableTabMessage(describeThrown(error)));
      }

      // CONDITIONAL, not `remove(tabId)`. Under the lock nothing can have
      // changed the record since the read above, so this can only ever delete
      // the record it read — which is the point: the invariant is written down
      // rather than assumed, and it fails closed if the lock is ever bypassed.
      await context.applied.removeIfUnchanged(tabId, applied.handle).catch(() => false);
      return { type: 'revert/response', ok: true, tabId };
    } catch (error) {
      // protocol.ts defines `internal-error` as "a handler throwing while
      // processing an otherwise well-formed message", which is precisely this.
      return failure('internal-error', describeThrown(error));
    }
  });
}

// ---------------------------------------------------------------------------
// The router handler
// ---------------------------------------------------------------------------

/**
 * Answer `revert/request`; delegate everything else to `next`.
 *
 * The WRAPPER shape, exactly as `entrypoints/background.ts`'s header requires:
 * `registerMessageRouter`'s listener claims EVERY message (it returns `true`
 * unconditionally) and Chrome delivers the first `sendResponse` to win, so a
 * second router in this worker would race the first. Revert composes onto the
 * one router alongside apply and the storage broker.
 */
export function createRevertMessageHandler(
  next: InboundMessageHandler,
  context: RevertContext = defaultRevertContext,
): InboundMessageHandler {
  return (message: TypeoverMessage, sender: chrome.runtime.MessageSender) => {
    if (message.type !== 'revert/request') return next(message, sender);
    // `tabId` comes off the MESSAGE, not off `sender.tab`, for the reason
    // `createApplyMessageHandler` gives: revert is sent by the POPUP, which has
    // no tab of its own, about a different tab the user picked. `removeCSS`
    // enforces the actual access check against the extension's grants for that
    // tab, so a number naming a tab we may not touch produces a rejected
    // promise and a reported failure, never a removal.
    return runRevert(message.tabId, context);
  };
}

// ---------------------------------------------------------------------------
// Tab lifetime wiring
// ---------------------------------------------------------------------------

/**
 * The narrow slice of `chrome.tabs` this module uses, as a structural type so a
 * test can supply one — the same shape and reasoning as `broker.ts`'s
 * `TabRemovalSource`.
 *
 * NEITHER EVENT NEEDS THE `tabs` PERMISSION. `onRemoved` reports an id and a
 * `removeInfo`; `onUpdated` delivers `changeInfo.status` to any extension and
 * withholds only `url`, `title` and `favIconUrl` without host access. Nothing
 * below reads any of those three — see DECISION 3, where that restriction is
 * one of the reasons `changeInfo` is not trusted to identify a navigation.
 */
export type AppliedCssTabEvents = {
  onRemoved: { addListener: (listener: (tabId: number) => void) => void };
  onUpdated: {
    addListener: (
      listener: (tabId: number, changeInfo: { status?: string }) => void,
      filter?: { properties: string[] },
    ) => void;
  };
};

/**
 * How the cleanup listener learns whether a tab's document was replaced. See
 * DECISION 3 for the measurements behind `documentStartedAt`.
 */
export type AppliedCssCleanupContext = {
  applied: {
    get: (tabId: number) => Promise<AppliedCssRead>;
    remove: (tabId: number) => Promise<void>;
    removeIfUnchanged: (tabId: number, expected: AppliedCssHandle) => Promise<boolean>;
  };
  target: {
    /**
     * `performance.timeOrigin` of the tab's current main-frame document, in
     * Unix-epoch milliseconds, or `null` when it cannot be obtained.
     *
     * `null` is "unknown", never "old" or "new": every caller below treats it
     * as a reason to KEEP the record.
     */
    documentStartedAt: (tabId: number) => Promise<number | null>;
  };
};

export const defaultCleanupContext: AppliedCssCleanupContext = {
  applied: {
    get: readAppliedCss,
    remove: removeAppliedCss,
    removeIfUnchanged: removeAppliedCssIfUnchanged,
  },
  target: {
    documentStartedAt: async (tabId) => {
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          // ISOLATED world (the default), main frame only (the default). Reads
          // one number, writes nothing, and leaves no DOM residue — which is
          // what lets M4-6 assert exact computed-style equality across a
          // capture/apply/revert cycle that includes navigations.
          func: () => performance.timeOrigin,
        });
        const value = results[0]?.result;
        // A non-number (a shimmed environment, a frame that returned nothing)
        // is UNKNOWN, and is reported as `null` rather than as a number.
        //
        // BE PRECISE ABOUT WHAT THAT BUYS, because an earlier version of this
        // comment claimed returning 0 would "silently disable the cleanup" and
        // MUTATION TESTING PROVED THAT FALSE: `0 > appliedAt` is also false, so
        // 0 and `null` keep the record identically and no test in this repo can
        // tell them apart. The real reason is that this function's contract is
        // "when did the current document start", and 0 is an ANSWER to that
        // question while `null` is a refusal to answer — so a future second
        // caller reading it for anything but this one comparison is not handed
        // a fabricated timestamp. It is type honesty, not a behaviour change.
        return typeof value === 'number' && Number.isFinite(value) ? value : null;
      } catch {
        // No host access for this tab (an `activeTab` grant revoked by a
        // cross-origin navigation is the common one), a `chrome://` page, a tab
        // that has gone away. All unknown; all keep the record.
        return null;
      }
    },
  },
};

/**
 * Drop the record for `tabId` if — and only if — the document that carried its
 * sheet is provably gone. Returns whether it was dropped.
 *
 * The staleness rule is the whole of DECISION 3. The SHAPE of this function is
 * the whole of review finding C2, which is worth stating separately because the
 * rule was right and the flow around it was not:
 *
 *   1. A FAST-PATH READ, outside the lock. Most `complete` events are for tabs
 *      with no record at all, and taking a lock — let alone scripting the page
 *      — for those would make every page load in the browser pay for this.
 *   2. THE DOCUMENT PROBE, also outside the lock. It is the expensive step
 *      (measured up to 3000ms against a renderer busy hydrating), and holding
 *      the tab's lock across it would park a user's Revert click behind a page
 *      load for seconds.
 *   3. THE DECISION AND THE DELETE, inside the lock, against a FRESH read.
 *
 * Step 3 re-reading is the fix. The original compared `startedAt` against the
 * record read in step 1, which by then was up to three seconds old: if an apply
 * landed during step 2 it wrote a record for the NEW document, whose `appliedAt`
 * is later than that document's `timeOrigin` — but the stale copy still said
 * "older", so the cleanup deleted a live sheet's only record. Comparing against
 * the fresh read makes the new apply win by construction.
 */
export async function collectStaleAppliedCss(
  tabId: number,
  context: AppliedCssCleanupContext = defaultCleanupContext,
): Promise<boolean> {
  const first = await context.applied.get(tabId);
  // Nothing to collect; and an UNREADABLE record has no `appliedAt` to compare,
  // so nothing about it can be proven. It must also not be dropped, for the
  // reason DECISION 1 gives — dropping it is what would let a later apply stack
  // on top of a sheet whose string is already lost.
  if (first.state !== 'present') return false;

  const startedAt = await context.target.documentStartedAt(tabId);
  if (startedAt === null) return false;

  return withTabLock(tabId, async () => {
    const current = await context.applied.get(tabId);
    if (current.state !== 'present') return false;
    // STRICTLY greater. A document that started at the same millisecond the
    // apply was recorded cannot be a LATER document — `appliedAt` is sampled
    // after the injection, which is after the document existed — so equality is
    // the same document and keeps the record.
    if (startedAt <= current.handle.appliedAt) return false;
    return context.applied.removeIfUnchanged(tabId, current.handle);
  });
}

/**
 * Wire the applied-CSS record to the tab lifetime: closed tabs release theirs
 * outright, and tabs whose document was replaced release theirs once that
 * replacement is proven.
 *
 * `onRemoved` is unconditional and needs no proof — the tab is gone, so
 * whatever it was carrying is gone with it, and the id itself will be reused by
 * a future tab. A record left behind here would be inherited by that unrelated
 * tab, which is a far worse failure than a wasted row: the next revert on it
 * would `removeCSS` a string from a page nobody applied to. (Harmless in
 * effect, but it would also make apply report `replacedPriorApply: true` on a
 * pristine page.)
 *
 * `onUpdated` is filtered to `status` where the browser supports the filter
 * argument, because this listener would otherwise wake the service worker for
 * every title and favicon change in every tab. The filter is Chrome's and is
 * passed defensively: a browser that rejects the second argument would
 * otherwise register NO listener at all and lose the cleanup silently, so the
 * throw is caught and the unfiltered form registered instead.
 */
export function registerAppliedCssTabCleanup(
  tabs: AppliedCssTabEvents,
  context: AppliedCssCleanupContext = defaultCleanupContext,
): void {
  tabs.onRemoved.addListener((tabId) => {
    // Fire and forget: a listener cannot await, and a rejection here must not
    // reach the worker's global handler.
    //
    // SERIALISED like the others, and not because the record needs protecting
    // from a closed tab — it does not — but because an apply may still be IN
    // FLIGHT for it. Deleting underneath that apply lets its step 5 `put` write
    // a record for a tab that will never fire `onRemoved` again, which is the
    // one way this row leaks permanently.
    void withTabLock(tabId, () => context.applied.remove(tabId)).catch(() => undefined);
  });

  const onUpdated = (tabId: number, changeInfo: { status?: string }) => {
    // `complete` rather than `loading`. NOT a safety choice — the DOCUMENT is
    // the oracle, so a wrong event cannot drop a live record — but a
    // determinacy one: at `loading` the navigation has not committed, so what
    // `documentStartedAt` observes is a race it can lose silently. See
    // DECISION 3's note on the measurement, including the reason this comment
    // no longer claims `loading` is unsafe.
    if (changeInfo.status !== 'complete') return;
    void collectStaleAppliedCss(tabId, context).catch(() => undefined);
  };

  try {
    tabs.onUpdated.addListener(onUpdated, { properties: ['status'] });
  } catch {
    tabs.onUpdated.addListener(onUpdated);
  }
}
