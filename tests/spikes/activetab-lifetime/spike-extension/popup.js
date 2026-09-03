// SPDX-License-Identifier: GPL-3.0-or-later
// M1-2 SPIKE — throwaway. Finding B: does opening this popup's URL directly
// (Playwright `page.goto('chrome-extension://<id>/popup.html?targetTabId=…')`)
// confer activeTab on a specific already-open tab the way a real toolbar
// click would? The target tab id is passed explicitly via query string
// (rather than queried via `active: true`) so the test is precise about
// which tab is under test regardless of which tab Chrome happens to focus
// when the popup opens as a plain navigated-to tab — real activeTab grants
// are scoped to "the tab active at click time", not "whatever is active
// right now", so this mirrors that scoping deliberately.
//
// If opening-by-URL conferred activeTab, chrome.scripting.executeScript
// below would succeed. If it doesn't (the expected, documented behavior —
// activeTab is granted by the *click gesture on the action*, not by the
// popup document merely existing), it should throw a permission error.
// Either way, the result is written to chrome.storage.session so the
// Playwright harness can assert on it directly rather than scraping this
// popup page's own DOM/console.
const RESULT_KEY = 'typeover_spike_popup_gesture_test';

(async () => {
  const statusEl = document.getElementById('status');
  try {
    const params = new URLSearchParams(location.search);
    const targetTabId = Number(params.get('targetTabId'));
    if (!Number.isInteger(targetTabId)) {
      throw new Error(`missing/invalid targetTabId query param: ${params.get('targetTabId')}`);
    }
    const injection = await chrome.scripting.executeScript({
      target: { tabId: targetTabId },
      func: () => document.title,
    });
    const result = { ok: true, tabId: targetTabId, scriptResult: injection?.[0]?.result };
    await chrome.storage.session.set({ [RESULT_KEY]: result });
    statusEl.textContent = 'ok';
  } catch (err) {
    const result = { ok: false, error: String(err) };
    await chrome.storage.session.set({ [RESULT_KEY]: result });
    statusEl.textContent = `error: ${String(err)}`;
  }
})();
