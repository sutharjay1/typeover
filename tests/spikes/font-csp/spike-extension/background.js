// SPDX-License-Identifier: GPL-3.0-or-later
// M1-1 SPIKE — throwaway. This background service worker exists only so the
// spike extension has a real MV3 SW context to drive with Playwright's
// `worker.evaluate()`. All the actual chrome.scripting.insertCSS calls are
// issued from tests/spikes/font-csp/csp-font-src.spike.spec.ts, evaluated
// directly inside this worker (which is what "called from the extension's
// background/service-worker context via chrome.scripting" means for this
// investigation) — there is no application logic here to test.
