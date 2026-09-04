// SPDX-License-Identifier: GPL-3.0-or-later
// M3-5 SPIKE — throwaway. This background service worker exists only so the
// spike extension has a real MV3 SW context to drive with Playwright's
// `worker.evaluate()`. All the actual chrome.scripting.insertCSS calls are
// issued from tests/spikes/font-google-csp/google-font-src.spike.spec.ts,
// evaluated directly inside this worker — there is no application logic here
// to test. Same pattern, and same reasoning, as
// tests/spikes/font-csp/spike-extension/background.js.
