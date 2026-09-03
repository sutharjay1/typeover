// SPDX-License-Identifier: GPL-3.0-or-later
// Scaffolding placeholder (M0-6). The content script will grow into the
// capture + apply executors: CAPTURE walks a page's computed styles,
// resolves @font-face rules, and detects icon fonts via `@typeover/core`'s
// capture module; APPLY injects @font-face + typography override CSS and
// mounts the shadow-root revert UI via its apply module. `matches` below
// is a narrow placeholder — per
// SPEC.md §6.6 the extension keeps `host_permissions` empty and requests
// `<all_urls>` only as an optional, runtime-granted permission, so real
// per-site targeting will come from `chrome.scripting.registerContentScripts`
// (dynamic, permission-gated) rather than widening this static `matches`
// list. Does not inject or run anything yet.
export default defineContentScript({
  matches: ['*://*.example.com/*'],
  main() {},
});
