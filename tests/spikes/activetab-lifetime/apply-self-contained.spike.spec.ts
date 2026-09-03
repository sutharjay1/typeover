// SPDX-License-Identifier: GPL-3.0-or-later
//
// M1-2 SPIKE — throwaway-but-committed. CONTROL test, complementing
// activetab-lifetime.spike.spec.ts's Finding E.
//
// Finding E (in the main spec) tried to demonstrate a real, successful
// Apply to tab B after tab A had already closed — but it depends on tab B
// actually holding an activeTab grant, and Finding A already found that
// Playwright cannot automate the real gesture (keyboard shortcut) that
// would produce one. So Finding E's insertCSS call fails, but *only*
// because of tab B's own missing grant (its error is about tab B's
// permission, not about anything related to tab A). That's informative,
// but it stops short of what the M1-2 brief actually asks for: "can Apply
// still complete on tab B using only data already in storage.session? It
// should — verify it, don't assume."
//
// This file verifies the mechanical claim directly, with a genuine
// success, using a separate CONTROL extension (./control-extension) that
// declares persistent host_permissions scoped to the local fixture server
// ONLY — never <all_urls>, never a real third-party host. This is the same
// pattern (and the same justification) tests/spikes/font-csp/spike-extension
// used for M1-1: PERMISSION ACQUISITION (how tab access is obtained) and
// APPLY MECHANICS (what apply needs, once some tab access exists) are two
// separate questions. The main spec (activetab-lifetime.spike.spec.ts)
// answers the first question honestly, including its automation limits.
// This file answers the second question with a real, deterministic pass:
// once ANY grant on tab B exists, does chrome.scripting.insertCSS need
// anything about tab A? Tab A is fully closed before Apply ever runs here,
// so if Apply succeeds, the answer is demonstrated, not assumed.
//
// NOT wired into `pnpm test:e2e`. Run via `pnpm spike:activetab` (it's
// matched by the same testMatch as the main activeTab-lifetime spec).
// Entirely offline (tests/server.mjs fixtures only).

import { expect, test } from './extension-control';

const LOCAL_BASE = 'http://localhost:4173';
const TAB_A_URL = `${LOCAL_BASE}/self-hosted-webfont/`;
const TAB_B_URL = `${LOCAL_BASE}/shadow-dom/`;

function logResult(id: string, result: unknown) {
  console.log(`\n===== SPIKE RESULT: ${id} =====`);
  console.log(JSON.stringify(result, null, 2));
  console.log(`===== END SPIKE RESULT: ${id} =====\n`);
}

test('control: apply to tab B needs nothing from tab A, once tab B has access', async ({
  context,
  extensionId,
}) => {
  test.setTimeout(60_000);

  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');

  // Tab A "captures": a fake payload standing in for real font bytes (the
  // content of the payload is irrelevant here — see the main spec for that;
  // this file is purely about what Apply needs once something is in
  // storage.session).
  const tabA = await context.newPage();
  await tabA.goto(TAB_A_URL, { waitUntil: 'load' });

  const capture = {
    capturedAt: Date.now(),
    sourceUrl: tabA.url(),
    fakeFontBytes: 'ZmFrZS1mb250LWJ5dGVzLXNwaWtl',
  };
  const writeResult = await worker.evaluate(
    (c) =>
      (
        self as unknown as { __typeoverControl: { writeCapture: (c: unknown) => Promise<unknown> } }
      ).__typeoverControl.writeCapture(c),
    capture,
  );

  // Tab A is now fully closed. Nothing about it is reachable from this
  // point on — no tabId, no content script, nothing.
  await tabA.close();

  // Tab B opens fresh, with no relationship to tab A whatsoever.
  const tabB = await context.newPage();
  await tabB.goto(TAB_B_URL, { waitUntil: 'load' });
  const tabBId = await worker.evaluate(
    (url) =>
      new Promise<number | null>((resolve) => {
        chrome.tabs.query({}, (tabs) => resolve(tabs.find((t) => t.url === url)?.id ?? null));
      }),
    tabB.url(),
  );

  const applyResult = await worker.evaluate(
    (tabId) =>
      (
        self as unknown as { __typeoverControl: { applyToTab: (id: number) => Promise<unknown> } }
      ).__typeoverControl.applyToTab(tabId as number),
    tabBId,
  );
  const domReflectsApply = await tabB.evaluate(
    () => getComputedStyle(document.body, '::after').content,
  );

  const result = {
    extensionId,
    capture,
    writeResult,
    tabAClosedBeforeApply: true,
    tabBId,
    applyResult,
    domOnTabBReflectsAppliedRule: domReflectsApply,
    verdict:
      (applyResult as { ok?: boolean })?.ok && domReflectsApply.includes('typeover-control-applied')
        ? 'CONFIRMED: insertCSS on tab B succeeded using ONLY chrome.storage.session, with tab A fully closed beforehand — Apply is self-contained once tab B has any access, independent of tab A entirely'
        : 'insertCSS did NOT succeed — see applyResult.error',
  };
  logResult('control-apply-self-contained', result);

  expect((writeResult as { ok?: boolean })?.ok).toBe(true);
  expect((applyResult as { ok?: boolean })?.ok, `applyResult: ${JSON.stringify(applyResult)}`).toBe(
    true,
  );
  expect(domReflectsApply).toContain('typeover-control-applied');
});
