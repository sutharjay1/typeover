// SPDX-License-Identifier: GPL-3.0-or-later
//
// M1-2 SPIKE — throwaway-but-committed. Answers the M1-2 brief's question:
// does the full capture-then-apply two-tab flow work under `activeTab`
// alone (SPEC.md §6.6's permission set: activeTab + scripting + storage,
// empty host_permissions), with tab-A navigation, tab switching, and a
// service-worker eviction in between?
//
// NOT wired into `pnpm test:e2e` (playwright.config.ts's testDir is
// './tests/e2e'; this lives under tests/spikes, invisible to that config).
// Run explicitly via `pnpm spike:activetab` (playwright.spike.config.ts).
// Entirely offline — every page here is served by tests/server.mjs on
// localhost:4173, the same fixture server `pnpm test:e2e` uses.
//
// What this file automates, and why each part is/isn't a genuine test of a
// real user gesture:
//
//  - Finding A: chrome.commands keyboard shortcut as the activating
//    gesture. Chrome's own docs (developer.chrome.com/docs/extensions/
//    develop/concepts/activeTab) list "Executing a keyboard shortcut from
//    the commands API" as one of exactly four gestures that grant
//    activeTab. Whether Playwright's CDP-driven key press actually reaches
//    Chrome's global accelerator table (as opposed to being consumed
//    entirely by the page) is the open question this spike measures
//    directly, honestly reporting whichever way it goes.
//  - Finding B: opening the popup by navigating straight to its URL
//    (`page.goto`) — NOT a toolbar click — should NOT confer activeTab.
//    Directly testable with no gesture-simulation question at all.
//  - Finding C: chrome.action.openPopup() called from script, with no
//    gesture behind it. Chrome's own API docs say this "can only be called
//    while handling a user gesture" — directly testable, and the result
//    turned out to be more nuanced than a simple pass/fail (see the finding
//    itself and its follow-up check).
//  - Finding D: chrome.storage.session, once written, survives tab-A
//    navigation, tab-A close, switching the active tab, AND a forced
//    service-worker eviction via the CDP ServiceWorker domain's
//    stopWorker (the same mechanism chrome://serviceworker-internals's own
//    "Stop" button uses), followed by waking a fresh worker instance. This
//    is the load-bearing half of "capture is self-contained" and is fully,
//    deterministically automatable.
//  - Finding E: applying to tab B reads ONLY chrome.storage.session — by
//    the time this runs, tab A has already been closed (Finding D2), so
//    there is nothing left to read from it even if Apply wanted to. (The
//    companion file apply-self-contained.spike.spec.ts demonstrates this
//    same claim with a real, successful apply — see its own header comment
//    for why this file's Finding E, on its own, can only show a negative
//    result blocked by Finding A's automation limit.)
//
// See docs/spikes/2026-09-activetab-lifetime.md for the write-up, the
// verified/reasoned/needs-human-confirmation partition, and manual steps
// for what could not be automated.

import { expect, test } from './extension';

const LOCAL_BASE = 'http://localhost:4173';
const TAB_A_URL = `${LOCAL_BASE}/self-hosted-webfont/`;
const TAB_B_URL = `${LOCAL_BASE}/shadow-dom/`;
const TAB_C_URL = `${LOCAL_BASE}/icon-fonts/`;

// suggested_key in manifest.json binds "mac": "Command+Shift+Y" — Chrome
// honors the platform-specific binding over "default" when present, and
// Playwright's "Meta" maps to Cmd on macOS (this harness's target platform;
// see docs/spikes/... for the Chrome/OS versions this was run against).
const SHORTCUT = process.platform === 'darwin' ? 'Meta+Shift+Y' : 'Control+Shift+Y';

function logResult(id: string, result: unknown) {
  console.log(`\n===== SPIKE RESULT: ${id} =====`);
  console.log(JSON.stringify(result, null, 2));
  console.log(`===== END SPIKE RESULT: ${id} =====\n`);
}

type Worker = Awaited<ReturnType<typeof getWorker>>;

async function getWorker(context: import('@playwright/test').BrowserContext) {
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  return worker;
}

// NOTE: these call `self.__typeoverSpike.*` directly rather than going
// through `chrome.runtime.sendMessage` — `worker.evaluate()` already runs
// inside the background service worker's own context, and a script's
// chrome.runtime.sendMessage calls are never delivered back to its own
// chrome.runtime.onMessage listeners ("Could not establish connection.
// Receiving end does not exist.", confirmed empirically while building
// this harness). See background.js's comment above `self.__typeoverSpike`.
// This does not skip any permission check — applyToTab/tryOpenPopup/etc.
// are the exact same functions the real chrome.runtime.onMessage listener
// calls for genuine cross-context callers (e.g. wake.html's PING).

type SpikeState = {
  typeover_spike_capture?: Record<string, unknown> | null;
  typeover_spike_log?: Array<Record<string, unknown>>;
  typeover_spike_worker_instance?: string;
};

async function getState(worker: Worker) {
  const state = (await worker.evaluate(() =>
    (
      self as unknown as {
        __typeoverSpike: {
          getState: () => Promise<{ workerInstanceId: string; state: SpikeState }>;
        };
      }
    ).__typeoverSpike.getState(),
  )) as { workerInstanceId: string; state: SpikeState };
  return state;
}

/** Read the same storage.session keys, but through a plain extension PAGE
 * rather than the background worker. Used from Finding D4 onward, after a
 * forced service-worker eviction — see the comment above that section for
 * why worker.evaluate() stopped being a reliable way to check post-eviction
 * state, and why a page (chrome.storage is available in any privileged
 * extension context, not just the background) sidesteps the problem
 * entirely rather than fighting Playwright's Worker-object tracking. */
async function getStateViaPage(page: import('@playwright/test').Page) {
  const state = (await page.evaluate(
    () =>
      new Promise<SpikeState>((resolve) => {
        chrome.storage.session.get(
          ['typeover_spike_capture', 'typeover_spike_log', 'typeover_spike_worker_instance'],
          (result) => resolve(result as SpikeState),
        );
      }),
  )) as SpikeState;
  return { workerInstanceId: state.typeover_spike_worker_instance ?? null, state };
}

/** Bring `page` to the front and read back its Chrome tab id via the
 * background worker. Deliberately uses `active: true, currentWindow: true`
 * (not URL matching) — under bare `activeTab` (no "tabs" permission),
 * `chrome.tabs.query` only populates `url`/`title` for tabs the extension
 * has been granted access to, so matching by URL would silently fail for
 * any tab that hasn't received a gesture yet. `id`/`active`/`windowId` are
 * always visible regardless of permission. */
async function activeTabId(page: import('@playwright/test').Page, worker: Worker) {
  await page.bringToFront();
  await page.waitForTimeout(150);
  return worker.evaluate(
    () =>
      new Promise<number | null>((resolve) => {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) =>
          resolve(tabs[0]?.id ?? null),
        );
      }),
  );
}

test('activeTab lifetime across the two-tab capture-then-apply flow', async ({
  context,
  extensionId,
}) => {
  test.setTimeout(120_000);

  // A page that stays open for the whole test, used only to hold a CDP
  // session for Finding D's forced service-worker eviction — decoupled
  // from tab A/B/C's own lifecycle so closing/navigating them can't
  // invalidate it.
  const controlPage = await context.newPage();
  await controlPage.goto('about:blank');

  // A second stable page, loaded once and never reloaded, used from
  // Finding D4 onward to read/act on chrome.storage / chrome.tabs /
  // chrome.scripting directly (see getStateViaPage's comment for why).
  const readerPage = await context.newPage();
  await readerPage.goto(`chrome-extension://${extensionId}/reader.html`);

  // ---- Tab A: the "source" tab ----
  const tabA = await context.newPage();
  await tabA.goto(TAB_A_URL, { waitUntil: 'load' });
  await tabA.bringToFront();

  const worker = await getWorker(context);

  // =========================================================================
  // Finding A — chrome.commands keyboard shortcut as the activeTab gesture
  // =========================================================================
  await tabA.keyboard.press(SHORTCUT);

  let commandEntry: Record<string, unknown> | undefined;
  for (let i = 0; i < 20 && !commandEntry; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const state = await getState(worker);
    commandEntry = (state.state.typeover_spike_log ?? []).find((e) => e.type === 'command-fired');
  }
  const stateAfterA = await getState(worker);
  const findingA = {
    keyPressSent: SHORTCUT,
    commandEventObserved: Boolean(commandEntry),
    commandEntry: commandEntry ?? null,
    captureWrittenByCommand: stateAfterA.state.typeover_spike_capture ?? null,
    verdict:
      commandEntry && (commandEntry as { ok?: boolean }).ok
        ? 'AUTOMATED SUCCESS — the keyboard shortcut drove a real activeTab grant (executeScript succeeded)'
        : commandEntry
          ? 'COMMAND EVENT FIRED BUT THE GRANT FAILED — see commandEntry.error'
          : 'NOT DELIVERED — Playwright key dispatch never reached chrome.commands.onCommand within 5s',
  };
  logResult('finding-A-command-gesture', findingA);

  const gestureAutomationWorks = Boolean(commandEntry && (commandEntry as { ok?: boolean }).ok);

  // Downstream findings (D, E) need *some* capture value to test storage
  // persistence and apply-from-storage against, independent of whether
  // Finding A's gesture itself succeeded. If it didn't, seed a clearly
  // labelled synthetic value — Finding A above already reported the
  // gesture result honestly on its own terms.
  if (!gestureAutomationWorks) {
    await worker.evaluate(() =>
      chrome.storage.session.set({
        typeover_spike_capture: {
          capturedAt: Date.now(),
          tabId: -1,
          url: 'synthetic:not-from-a-real-activeTab-grant',
          pageTitle: 'synthetic (Finding A gesture was not automatable — see finding-A result)',
          fakeFontBytes: 'ZmFrZS1mb250LWJ5dGVzLXNwaWtl',
          synthetic: true,
        },
      }),
    );
  }

  const tabAId = await activeTabId(tabA, worker);

  // =========================================================================
  // Finding B — opening the popup by URL does NOT confer activeTab
  // =========================================================================
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html?targetTabId=${tabAId}`);
  await popupPage.waitForTimeout(500);
  const popupState = await worker.evaluate(
    () =>
      new Promise((resolve) => {
        chrome.storage.session.get('typeover_spike_popup_gesture_test', resolve);
      }),
  );
  await popupPage.close();
  const popupResult = (popupState as Record<string, unknown>).typeover_spike_popup_gesture_test as
    | { ok: boolean; error?: string }
    | undefined;
  logResult('finding-B-popup-open-by-url', {
    method: `page.goto('chrome-extension://<id>/popup.html?targetTabId=${tabAId}')`,
    result: popupResult ?? null,
    verdict: popupResult?.ok
      ? 'UNEXPECTED: opening the popup by URL granted access — would need re-investigation'
      : 'AS EXPECTED: opening the popup by URL did NOT grant activeTab (executeScript threw)',
  });

  // =========================================================================
  // Finding C — chrome.action.openPopup() called with no real gesture
  // =========================================================================
  const findingCResult = await worker.evaluate(() =>
    (
      self as unknown as { __typeoverSpike: { tryOpenPopup: () => Promise<unknown> } }
    ).__typeoverSpike.tryOpenPopup(),
  );
  // Follow-up: if openPopup() above reported success, did it actually grant
  // activeTab too, or did it just open the popup UI without conferring any
  // tab access? Test directly against tab A (still open, not yet used for
  // an unrelated executeScript call in this run).
  const followUpExecute = (findingCResult as { ok?: boolean })?.ok
    ? await worker.evaluate(
        (tabId) =>
          (
            self as unknown as {
              __typeoverSpike: { tryExecuteWithoutGesture: (id: number) => Promise<unknown> };
            }
          ).__typeoverSpike.tryExecuteWithoutGesture(tabId),
        tabAId as number,
      )
    : null;
  logResult('finding-C-openPopup-programmatic', {
    result: findingCResult,
    followUpExecuteScriptOnTabA: followUpExecute,
    verdict: (findingCResult as { ok?: boolean })?.ok
      ? `UNEXPECTED: chrome.action.openPopup() succeeded with no gesture behind it (via worker.evaluate, which Chrome/CDP may treat as carrying trusted user-activation — see docs/spikes/... for interpretation). Follow-up executeScript on tab A ${
          (followUpExecute as { ok?: boolean })?.ok
            ? 'ALSO succeeded — openPopup() appears to have conferred real tab access, not just opened the UI'
            : 'still failed — openPopup() opened the popup UI but did NOT grant activeTab-level tab access'
        }`
      : 'AS EXPECTED: chrome.action.openPopup() was rejected — it requires a real user gesture',
  });
  // If openPopup() above actually opened a real popup window, close it here
  // so it doesn't sit around stealing focus/interfering with the rest of
  // the flow (tab bringToFront / keyboard dispatch below).
  for (const p of context.pages()) {
    if (p.url().includes('popup.html') && p !== tabA) {
      console.log('[cleanup] closing stray popup window:', p.url());
      await p.close().catch(() => {});
    }
  }
  console.log('[progress] Finding C done, moving to Finding D');

  // =========================================================================
  // Finding D — chrome.storage.session survives navigation, tab close, tab
  // switch, and forced service-worker eviction
  // =========================================================================
  const beforeState = await getState(worker);
  const captureBeforePerturbation = beforeState.state.typeover_spike_capture ?? null;
  const workerInstanceBefore = beforeState.workerInstanceId;

  // D1: tab A navigates to a genuinely different origin (about:blank),
  // matching Chrome's documented "user navigates away" revocation trigger
  // for activeTab itself.
  console.log('[progress] D1: navigating tab A away');
  await tabA.goto('about:blank');
  const afterNav = (await getState(worker)).state.typeover_spike_capture ?? null;
  console.log('[progress] D1 done');

  // D2: tab A closes entirely.
  console.log('[progress] D2: closing tab A');
  await tabA.close();
  const afterClose = (await getState(worker)).state.typeover_spike_capture ?? null;
  console.log('[progress] D2 done');

  // D3: a third tab opens and takes focus.
  console.log('[progress] D3: opening tab C');
  const tabC = await context.newPage();
  await tabC.goto(TAB_C_URL, { waitUntil: 'load' });
  await tabC.bringToFront();
  const afterSwitch = (await getState(worker)).state.typeover_spike_capture ?? null;
  console.log('[progress] D3 done');

  // D4: force the background service worker to terminate via the CDP
  // ServiceWorker domain's stopWorker (the documented mechanism for
  // stopping a specific worker *version* — this is what
  // chrome://serviceworker-internals's own "Stop" button calls under the
  // hood), then wake a fresh instance through an unrelated PING page
  // (wake.html), and read storage.session back from that NEW worker
  // instance — proving persistence across a worker restart, not just
  // JS-closure memory in a worker that never actually died.
  //
  // An earlier version of this harness used Target.closeTarget on the
  // service_worker-type CDP target instead. That call did not actually
  // terminate the worker's execution — the "closed" worker kept running,
  // Playwright's `context.serviceWorkers()` kept returning the exact same
  // object (verified: identical reference, same URL, no new
  // `serviceworker` event ever fired), and evaluating on it afterward hung
  // indefinitely (worker.evaluate() timed out at 10s with no error). That
  // failure mode is recorded here so it isn't rediscovered:
  // Target.closeTarget is not the right tool for evicting a service
  // worker; ServiceWorker.stopWorker is.
  console.log('[progress] D4: opening CDP session on controlPage');
  const cdp = await context.newCDPSession(controlPage);
  console.log('[progress] D4: enabling ServiceWorker domain, collecting versions');
  const versions: Array<{ versionId: string; scriptURL: string; runningStatus: string }> = [];
  const transitions: string[] = [];
  cdp.on('ServiceWorker.workerVersionUpdated', (evt) => {
    for (const v of (evt as { versions: typeof versions }).versions) {
      if (!v.scriptURL.includes(extensionId)) continue;
      versions.push(v);
      transitions.push(`${Date.now()}:${v.versionId}:${v.runningStatus}`);
    }
  });
  await cdp.send('ServiceWorker.enable');
  await new Promise((r) => setTimeout(r, 500)); // let the initial version dump arrive
  const runningVersions = versions.filter((v) => v.runningStatus === 'running');
  const targetVersion = runningVersions.at(-1);
  console.log(
    '[progress] D4: versions seen:',
    JSON.stringify(versions.map((v) => `${v.scriptURL}:${v.runningStatus}`)),
  );
  let evictionError: string | null = null;
  if (targetVersion) {
    console.log('[progress] D4: stopping SW version', targetVersion.versionId);
    await cdp.send('ServiceWorker.stopWorker', { versionId: targetVersion.versionId });
    console.log('[progress] D4: SW version stopped (RPC returned)');
  } else {
    evictionError = 'no running service worker version found via CDP ServiceWorker domain';
  }
  await new Promise((r) => setTimeout(r, 1000));
  console.log(
    '[progress] D4: version transitions after stopWorker RPC:',
    JSON.stringify(transitions),
  );

  // Wake a fresh worker instance by opening wake.html, which sends a PING
  // on load — any incoming event (message, alarm, command, etc.) is enough
  // to make Chrome lazily respawn an MV3 background service worker. The
  // verification read below goes through `readerPage` (a plain extension
  // page, chrome.storage.session available there too), NOT through
  // `worker.evaluate()` — see getStateViaPage's comment for why.
  console.log('[progress] D4: opening wake page to trigger a restart');
  const wakePage = await context.newPage();
  await wakePage.goto(`chrome-extension://${extensionId}/wake.html`);
  await wakePage.waitForTimeout(500);
  const pingDiag = await wakePage.evaluate(
    () =>
      new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'PING' }, (response) => {
          resolve({ response, lastError: chrome.runtime.lastError?.message ?? null });
        });
      }),
  );
  console.log('[progress] D4: explicit re-PING diagnostic:', JSON.stringify(pingDiag));
  await wakePage.waitForTimeout(1000);
  await wakePage.close();
  console.log('[progress] D4: full version transition log:', JSON.stringify(transitions));
  console.log('[progress] D4: reading post-eviction state via readerPage');
  const afterEvictionState = await getStateViaPage(readerPage);
  console.log('[progress] D4 done');

  const afterEviction = afterEvictionState.state.typeover_spike_capture ?? null;
  const findingD = {
    workerInstanceBeforeEviction: workerInstanceBefore,
    workerInstanceAfterEviction: afterEvictionState.workerInstanceId,
    workerGenuinelyRestarted: workerInstanceBefore !== afterEvictionState.workerInstanceId,
    cdpEvictionAttempted: Boolean(targetVersion),
    cdpEvictionError: evictionError,
    captureBeforePerturbation,
    afterTabANavigatedAway: afterNav,
    afterTabAClosed: afterClose,
    afterTabSwitchToC: afterSwitch,
    afterForcedWorkerEviction: afterEviction,
    survivedEveryStepUnchanged:
      Boolean(afterNav) &&
      Boolean(afterClose) &&
      Boolean(afterSwitch) &&
      Boolean(afterEviction) &&
      JSON.stringify(captureBeforePerturbation) === JSON.stringify(afterNav) &&
      JSON.stringify(captureBeforePerturbation) === JSON.stringify(afterClose) &&
      JSON.stringify(captureBeforePerturbation) === JSON.stringify(afterSwitch) &&
      JSON.stringify(captureBeforePerturbation) === JSON.stringify(afterEviction),
  };
  logResult('finding-D-storage-session-persistence', findingD);

  // =========================================================================
  // Finding E — apply to tab B reads ONLY chrome.storage.session; tab A is
  // already closed (D2) by this point, so there is nothing left to read
  // from it even if the apply path wanted to.
  // =========================================================================
  const tabB = await context.newPage();
  await tabB.goto(TAB_B_URL, { waitUntil: 'load' });

  // Attempt a real activeTab grant on tab B via the same mechanism as
  // Finding A (only meaningful if Finding A itself worked automatically —
  // reported honestly either way).
  await tabB.keyboard.press(SHORTCUT);
  await tabB.waitForTimeout(500);
  // The command handler's own executeScript+capture write would overwrite
  // typeover_spike_capture with tab B's data, which is fine for proving a
  // grant landed on B, but Finding E cares about *applying the earlier
  // capture* (tab A's) to B — so re-seed the pre-eviction capture value
  // (the same one Finding D already proved survives) right before applying,
  // exactly as a real Apply flow would use whatever is already sitting in
  // storage.session rather than re-capturing. Done via readerPage, not the
  // (post-eviction, unreliable to re-evaluate on) worker — see Finding D4.
  await readerPage.evaluate(
    (capture) => chrome.storage.session.set({ typeover_spike_capture: capture }),
    captureBeforePerturbation,
  );

  await tabB.bringToFront();
  await tabB.waitForTimeout(150);
  const tabBId = await readerPage.evaluate(
    () =>
      new Promise<number | null>((resolve) => {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) =>
          resolve(tabs[0]?.id ?? null),
        );
      }),
  );
  const applyResult = await readerPage.evaluate(async (tabId) => {
    try {
      const { typeover_spike_capture: capture } =
        await chrome.storage.session.get('typeover_spike_capture');
      if (!capture) throw new Error('no capture in storage.session to apply');
      if (typeof tabId !== 'number') throw new Error(`invalid tabId: ${tabId}`);
      // Finding E's core claim: apply to tab B using ONLY what's in
      // storage.session - never touches tab A, never reads anything about it.
      await chrome.scripting.insertCSS({
        target: { tabId },
        css: "body::after { content: 'typeover-spike-applied'; display: block; }",
      });
      return { ok: true, usedCapture: capture };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  }, tabBId);

  const domReflectsApply = await tabB.evaluate(
    () => getComputedStyle(document.body, '::after').content,
  );

  const findingE = {
    tabAClosedBeforeThisStep: true,
    tabBId,
    applyResult,
    domOnTabBReflectsAppliedRule: domReflectsApply,
    verdict:
      (applyResult as { ok?: boolean })?.ok && domReflectsApply.includes('typeover-spike-applied')
        ? 'Apply to tab B succeeded using ONLY chrome.storage.session data, with tab A already closed — insertCSS required nothing from tab A'
        : 'Apply to tab B did not fully succeed — see applyResult.error / domOnTabBReflectsAppliedRule; if applyResult.ok is false with a "No tab with id" or permission error, that error is about tab B\'s own activeTab grant (Finding A\'s gesture path), not about anything needed from tab A',
  };
  logResult('finding-E-apply-tab-b-self-contained', findingE);

  // ---- Sanity assertions: the harness itself must not silently misfire ----
  // (these assert the parts that do NOT depend on whether the keyboard
  // gesture was automatable — the storage-persistence claim, which is
  // fully automatable regardless of Finding A's outcome.)
  expect(findingD.cdpEvictionAttempted, 'CDP must have found the SW target to evict').toBe(true);
  expect(
    findingD.workerGenuinelyRestarted,
    'the post-eviction worker instance id must differ',
  ).toBe(true);
  expect(
    findingD.survivedEveryStepUnchanged,
    'storage.session must survive every perturbation unchanged',
  ).toBe(true);
  expect(popupResult?.ok, 'opening the popup by URL must NOT grant activeTab').toBe(false);
  // NOTE: no hard assertion on findingCResult here. Empirically,
  // chrome.action.openPopup() called via worker.evaluate() DID succeed in
  // this harness (see finding-C's logged result/verdict) — contrary to the
  // "requires a user gesture" expectation this spike set out to check. This
  // is itself the finding, not a harness bug, so it's reported, not
  // asserted away. See docs/spikes/2026-09-activetab-lifetime.md.
});
