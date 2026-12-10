// SPDX-License-Identifier: GPL-3.0-or-later
// The background service worker. It is the extension's only TRUSTED context
// that persists across tabs, and M3-4 gives it its first real job: owning the
// session storage broker (`src/storage/broker.ts`).
//
// Why the broker has to live here and nowhere else. Session storage is left
// at its default `TRUSTED_CONTEXTS` access level — that is the entire
// mechanism behind "a content script cannot read the font bytes back out"
// (design doc §8's threat table) — so a content script can neither write the
// bytes it fetched nor read them again. They have to cross a message boundary
// into this worker, which is what `font/store-request` is for, and this file
// is where that endpoint is registered.
//
// As in `entrypoints/content.ts`, everything with a decision in it lives in
// `src/`, because WXT evaluates `entrypoints/*` as part of its build pipeline
// and logic buried here is disproportionately hard to unit test. This file is
// wiring.
//
// ONE router, deliberately. `registerMessageRouter`'s listener claims every
// message (it returns `true` — "a response is coming" — unconditionally) and
// Chrome delivers the first `sendResponse` to win, so a second
// `registerMessageRouter` call in this same worker would race this one. When
// apply and revert land (M4), they belong in the same handler as further
// branches, never in a second router.
//
// M4-4 took that route: `createApplyMessageHandler` WRAPS the broker's handler,
// answering `apply/request` itself and delegating everything else, so there is
// still exactly one `registerMessageRouter` call below. M4-5's revert composed
// on the same way, one layer further out. This is the composition
// `entrypoints/content.ts` has used since M3-1, now in the worker.
//
// THE LISTENERS ARE REGISTERED SYNCHRONOUSLY, at the top level of this
// callback, and that is a hard MV3 requirement rather than a style choice: this
// worker is TERMINATED after ~30s idle and re-evaluated from scratch when an
// event arrives, so a listener registered after an `await` may not exist yet
// when the event that woke the worker is dispatched. M4-5 exists precisely
// because that eviction happens; its own wiring must not be the thing that
// misses the wake-up.

import {
  createApplyMessageHandler,
  createRevertMessageHandler,
  registerAppliedCssTabCleanup,
} from '../src/apply/index.js';
import { registerMessageRouter } from '../src/messaging/guards.js';
import {
  createFontStoreMessageHandler,
  registerFontAssetTabCleanup,
} from '../src/storage/broker.js';

import {
  createWorkflowMessageHandler,
  registerWorkflowCleanup,
} from '../src/workflow/background.js';

export default defineBackground(() => {
  registerMessageRouter(
    createWorkflowMessageHandler(
      createRevertMessageHandler(createApplyMessageHandler(createFontStoreMessageHandler())),
    ),
  );

  // `tabs.onRemoved` needs no `tabs` permission — it reports an id and a
  // `removeInfo`, never a URL — so this does not widen the permission set
  // SPEC §6.6 is careful about. It releases the font bytes a closed tab was
  // holding; see `storage/broker.ts` for exactly which rows that covers.
  registerFontAssetTabCleanup(chrome.tabs);
  registerWorkflowCleanup();

  // The same for the applied-CSS records (M4-5): a closed tab releases its
  // record outright, and a tab whose DOCUMENT was replaced releases its record
  // once that replacement is proven. `tabs.onUpdated` needs no `tabs`
  // permission either — it withholds `url`/`title`/`favIconUrl` without host
  // access and delivers `status` regardless, and `apply/revert.ts` reads only
  // `status`. See that file's DECISION 3 for why `status` alone is not enough
  // to identify a navigation and what is used instead.
  registerAppliedCssTabCleanup(chrome.tabs);
});
