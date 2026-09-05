// SPDX-License-Identifier: GPL-3.0-or-later
// apply: the extension's two halves of M4-4, one per context.
//
//   execute.ts — SERVICE WORKER. Reads the capture and its session font bytes,
//                asks the target for its icon scan, composes through
//                `@typeover/core`, and performs the one
//                `chrome.scripting.insertCSS` call. Owns the origin decision
//                and the idempotency ordering; read its header before changing
//                either.
//   scan.ts    — CONTENT SCRIPT. Runs M4-3's `buildIconPreservation` against
//                the live document, because a worker has no `Document`. Writes
//                nothing to the page.
//
// The split is not incidental: it is the same asymmetry `capture/execute.ts`
// exists for, in the opposite direction, and the message between them is the
// only reason `apply/scan-request` is in the protocol.
//
// M4-5 adds the third half, and it lives beside apply rather than in a module
// of its own because it is the same lifecycle:
//
//   revert.ts  — SERVICE WORKER. Reads the persisted string back out of session
//                storage and hands it to the SAME `removeCSS` function
//                `execute.ts` injects through, so the origin `removeCSS`
//                matches on cannot drift. Also owns the tab-lifetime cleanup
//                for those persisted strings. Read its DECISION 1 before
//                changing what an unreadable record does, and DECISION 3
//                before touching the navigation rule.
//   tab-lock.ts — SERVICE WORKER. Per-tab mutual exclusion shared by all three
//                of the above. `chrome.storage.session` has no
//                compare-and-swap, so apply, revert and the cleanup listener
//                are each a read-modify-write on one key; review reproduced two
//                concurrent applies stacking two sheets under one record, which
//                one revert cannot undo. Read its header before adding a fourth
//                writer, and note that it MUST NOT be nested.

export * from './execute.js';
export * from './revert.js';
export * from './scan.js';
export * from './tab-lock.js';
