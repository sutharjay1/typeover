// SPDX-License-Identifier: GPL-3.0-or-later
// M1-2 SPIKE — throwaway. Real MV3 background service worker for the
// activeTab-lifetime spike. Mirrors the shape SPEC.md §6 describes for the
// real extension (capture writes to chrome.storage.session; apply reads
// from it and calls chrome.scripting.insertCSS) but with a fake capture
// payload standing in for real font bytes — the payload's *content* is not
// what this spike is testing; its *persistence* and *reachability without
// tab A* are.
//
// A random value is written to chrome.storage.session under WORKER_INSTANCE_KEY
// every time this module's top-level code runs (i.e. once per service-worker
// instantiation). Comparing it before/after a forced CDP Target.closeTarget
// is how the harness proves a storage.session read after "eviction" came
// from a genuinely new worker instance, not a worker that never actually
// died.

const CAPTURE_KEY = 'typeover_spike_capture';
const LOG_KEY = 'typeover_spike_log';
const WORKER_INSTANCE_KEY = 'typeover_spike_worker_instance';

const workerInstanceId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
chrome.storage.session.set({ [WORKER_INSTANCE_KEY]: workerInstanceId });

async function appendLog(entry) {
  const { [LOG_KEY]: log = [] } = await chrome.storage.session.get(LOG_KEY);
  log.push({ ts: Date.now(), workerInstanceId, ...entry });
  await chrome.storage.session.set({ [LOG_KEY]: log });
}

// Finding A: does a chrome.commands keyboard shortcut, driven through
// Playwright, land here at all — and if it does, does the activeTab grant
// it should carry actually let chrome.scripting.executeScript succeed on
// the active tab (proof of grant, not just proof the event fired)?
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'activate-typeover') return;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || typeof tab.id !== 'number') {
      await appendLog({ type: 'command-fired', ok: false, error: 'no active tab found' });
      return;
    }
    const injection = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => ({ title: document.title, href: location.href }),
    });
    const result = injection?.[0]?.result;
    await chrome.storage.session.set({
      [CAPTURE_KEY]: {
        capturedAt: Date.now(),
        tabId: tab.id,
        url: tab.url,
        pageTitle: result?.title,
        // Stand-in for real captured font bytes (SPEC.md §6.4/6.5) - a
        // base64 marker, not an actual font. What this spike verifies is
        // that *this value*, once written, survives independently of tab
        // A - not the encoding of real font data, which is M3's job.
        fakeFontBytes: 'ZmFrZS1mb250LWJ5dGVzLXNwaWtl',
      },
    });
    await appendLog({ type: 'command-fired', ok: true, tabId: tab.id, url: tab.url });
  } catch (err) {
    await appendLog({ type: 'command-fired', ok: false, error: String(err) });
  }
});

// --- Shared handler logic ---------------------------------------------
// Defined once, then reachable two ways:
//   1. chrome.runtime.onMessage, for genuine cross-context callers (the
//      real production pattern: a popup or content script messaging the
//      background). wake.html's PING uses exactly this path.
//   2. Exposed directly on `self` for the Playwright harness to call via
//      `worker.evaluate()`. This matters because `worker.evaluate()` runs
//      code *inside this exact service-worker context* — and Chrome's
//      messaging APIs do not deliver a script's own chrome.runtime.sendMessage
//      calls back to its own chrome.runtime.onMessage listeners ("Could not
//      establish connection. Receiving end does not exist." — empirically
//      confirmed while building this harness). Calling these functions
//      directly sidesteps that self-messaging limitation; it is not a
//      shortcut around any permission check the real code paths perform.

async function applyToTab(tabId) {
  try {
    const { [CAPTURE_KEY]: capture } = await chrome.storage.session.get(CAPTURE_KEY);
    if (!capture) throw new Error('no capture in storage.session to apply');
    // Finding E: apply to tab B using ONLY what's in storage.session -
    // never touches tab A, never reads anything about it.
    await chrome.scripting.insertCSS({
      target: { tabId },
      css: "body::after { content: 'typeover-spike-applied'; display: block; }",
    });
    return { ok: true, usedCapture: capture };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

async function tryExecuteWithoutGesture(tabId) {
  try {
    const injection = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => document.title,
    });
    return { ok: true, result: injection?.[0]?.result };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

async function tryOpenPopup() {
  try {
    await chrome.action.openPopup();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

async function getState() {
  const state = await chrome.storage.session.get([CAPTURE_KEY, LOG_KEY, WORKER_INSTANCE_KEY]);
  return { ok: true, state, workerInstanceId };
}

self.__typeoverSpike = { applyToTab, tryExecuteWithoutGesture, tryOpenPopup, getState };

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'PING') {
      sendResponse({ ok: true, workerInstanceId });
      return;
    }
    if (msg?.type === 'APPLY_TO_TAB') {
      sendResponse(await applyToTab(msg.tabId));
      return;
    }
    if (msg?.type === 'TRY_EXECUTE_WITHOUT_GESTURE') {
      sendResponse(await tryExecuteWithoutGesture(msg.tabId));
      return;
    }
    if (msg?.type === 'TRY_OPEN_POPUP') {
      sendResponse(await tryOpenPopup());
      return;
    }
    if (msg?.type === 'GET_STATE') {
      sendResponse(await getState());
      return;
    }
  })();
  return true; // keep the message channel open for the async response
});
