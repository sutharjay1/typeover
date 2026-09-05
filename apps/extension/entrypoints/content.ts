// SPDX-License-Identifier: GPL-3.0-or-later
// The content script. It runs inside the page and owns the two operations
// that can only happen there: CAPTURE (M2-7, wired below) walks the live
// document's computed styles, resolves its `@font-face` rules and detects its
// icon fonts through `@typeover/core`'s capture engine; APPLY (M4) will
// inject the override CSS and mount the shadow-root revert UI.
//
// Everything with a decision in it lives in `src/capture/execute.ts` — this
// file is wiring, because WXT evaluates `entrypoints/*` as part of its build
// pipeline and logic buried here is disproportionately hard to unit test.
//
// ---------------------------------------------------------------------------
// `matches`, and the permission posture it must not undo
// ---------------------------------------------------------------------------
//
// SPEC.md §6.6: broad host permissions turn Chrome Web Store review from
// hours into weeks, so the extension keeps `host_permissions` EMPTY and
// requests `<all_urls>` only as an optional, runtime-granted permission (see
// wxt.config.ts). Real per-site targeting will come from
// `chrome.scripting.registerContentScripts` — dynamic and permission-gated —
// rather than from this static list, which stays a placeholder until M4
// builds that path.
//
// `http://localhost:4173/*` is here so `pnpm test:e2e` can exercise the
// capture path against the fixture pages `tests/server.mjs` serves. Two
// things about that entry, stated because it is the one line in this file a
// reviewer should be suspicious of:
//
//   - It is not permission-neutral, and an earlier draft of this comment
//     wrongly claimed it was. Chromium folds a content script's `matches`
//     into the extension's `scriptable_hosts`, which is unioned with the
//     explicit host permissions to compute the install-time warning, so this
//     is a second warned host alongside `*://*.example.com/*`. What it does
//     NOT do is change the posture the paragraph above describes:
//     `host_permissions` is still `[]` and `<all_urls>` is still optional, so
//     the `<all_urls>` review cliff SPEC §6.6 is about is untouched.
//     M4-4 measured the other half of that sentence, because apply depends on
//     it: a `matches` entry contributes to the install-time WARNING and does
//     NOT grant the `chrome.scripting` API access to those hosts.
//     `scripting.insertCSS` on a `localhost:4173` tab, from this build's own
//     service worker, fails with "Cannot access contents of the page.
//     Extension manifest must request permission to access the respective
//     host." (Chromium 151, 2026-09-05). Apply therefore still needs
//     `activeTab` or a granted host permission on the target tab; the entry
//     below buys the content script and nothing else.
//   - The port is explicit. Match patterns take an optional `:port` and treat
//     its absence as `:*`, so bare `http://localhost/*` would have injected
//     this script — and its message listener — into every HTTP page on every
//     localhost port, on every user's own machine. That is a real cost, not a
//     theoretical one, and the narrow form is what the mechanism actually
//     supports; the port is pinned to `FIXTURE_SERVER_PORT` in
//     playwright.config.ts, a coupling the fixture server already has.
//
// Gating the entry on the build mode so production ships without it was
// considered and is moot: the narrowed pattern still ships, so `pnpm
// test:e2e` still exercises the artifact users install — which is the point
// of an end-to-end test — with none of the `import.meta.env` machinery a
// per-mode manifest would need. The whole static list goes away when M4
// replaces it with `chrome.scripting.registerContentScripts`.
import { applyScanContext, createApplyScanMessageHandler } from '../src/apply/index.js';
import { captureDependencies, createCaptureMessageHandler } from '../src/capture/execute.js';
import {
  createFontFetchMessageHandler,
  createGoogleFontsMessageHandler,
  fontFetchContext,
  googleFontsContext,
} from '../src/fonts/index.js';
import { registerMessageRouter } from '../src/messaging/guards.js';

export default defineContentScript({
  matches: ['*://*.example.com/*', 'http://localhost:4173/*'],
  main() {
    // `registerMessageRouter`, never a bare `chrome.runtime.onMessage`
    // listener: the bare form is the "listener touches the payload before
    // validating it" shape guards.ts exists to prevent, and a content script
    // shares its world with an untrusted page, so it is the last place to
    // trust an inbound payload's declared type.
    //
    // The dependency thunk closes over `window` and is re-run per request so
    // each capture is stamped with its own `capturedAt` and reads the
    // document as it is at that moment.
    //
    // ONE `registerMessageRouter` CALL, and it must stay one. That function's
    // listener returns `true` ("a response is coming") unconditionally, for
    // every message, and Chrome delivers the first `sendResponse` to win — so
    // a second router registered here would race this one and its
    // `unknown-message-type` reply would sometimes beat a real response. New
    // content-script endpoints are therefore composed onto this single
    // handler, as M3-1's font fetcher is below: `createFontFetchMessageHandler`
    // answers `font/fetch-request` and delegates every other type to the
    // capture handler, which stays the terminal one.
    //
    // The font fetch runs HERE, in the page's own context, and not in the
    // service worker — SPEC §6.4 and FONT-LICENSING.md both turn on that: only
    // this context inherits the CORS grant the page's own font loading already
    // relies on.
    //
    // M3-5's rung-2 loader composes on the same way M3-1's fetcher does. It
    // makes NO request unless a `font/google-request` arrives — nothing here
    // calls it, and a page cannot send it (`externally_connectable` is not
    // declared), which is what makes SPEC §8.3's "initiated by the user's
    // action" a structural property rather than a convention.
    //
    // Registering it here rather than in the service worker is a privacy
    // decision, not a CORS one: fonts.googleapis.com answers
    // `access-control-allow-origin: *` so the worker could fetch it too, but
    // the request would then carry `Origin: chrome-extension://<id>` and
    // identify this installation to Google on every fallback. From here it
    // carries the page's own origin — "the same request the source site was
    // already making", in SPEC §8.3's words. See src/fonts/google.ts.
    //
    // M4-4's target scan composes on the same way. It answers
    // `apply/scan-request` — sent by the BACKGROUND WORKER, the one round trip
    // on this router that arrives from the worker rather than being answered
    // back to it — by running M4-3's icon-font detection against this document
    // so the worker can put the page's own icon faces back into the sheet it is
    // about to inject (P0-4). It reads the DOM and writes nothing to it.
    registerMessageRouter(
      createApplyScanMessageHandler(
        () => applyScanContext(window),
        createGoogleFontsMessageHandler(
          googleFontsContext(window),
          createFontFetchMessageHandler(
            fontFetchContext(window),
            createCaptureMessageHandler(() => captureDependencies(window)),
          ),
        ),
      ),
    );
  },
});
