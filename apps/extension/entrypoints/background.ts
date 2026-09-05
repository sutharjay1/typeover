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
// still exactly one `registerMessageRouter` call below. Revert (M4-5) composes
// on the same way. This is the composition `entrypoints/content.ts` has used
// since M3-1, now in the worker.

import { createApplyMessageHandler } from '../src/apply/index.js';
import { registerMessageRouter } from '../src/messaging/guards.js';
import {
  createFontStoreMessageHandler,
  registerFontAssetTabCleanup,
} from '../src/storage/broker.js';

export default defineBackground(() => {
  registerMessageRouter(createApplyMessageHandler(createFontStoreMessageHandler()));

  // `tabs.onRemoved` needs no `tabs` permission — it reports an id and a
  // `removeInfo`, never a URL — so this does not widen the permission set
  // SPEC §6.6 is careful about. It releases the font bytes a closed tab was
  // holding; see `storage/broker.ts` for exactly which rows that covers.
  registerFontAssetTabCleanup(chrome.tabs);
});
