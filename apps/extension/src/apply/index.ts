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

export * from './execute.js';
export * from './scan.js';
