// SPDX-License-Identifier: GPL-3.0-or-later
// M4-5 end to end: `pnpm test:e2e -g "revert"` is this task's verification
// command, so every test title here contains that word — and the named one,
// `-g "revert after eviction"`, is the test that kills the service worker.
//
// ===========================================================================
// WHAT IS ASSERTED HERE THAT CANNOT BE ASSERTED ANYWHERE ELSE
// ===========================================================================
//
// revert.test.ts drives every branch of `runRevert` through an injected
// context. None of the following is visible from there, because all four are
// facts about Chromium rather than about this code:
//
//   - THAT `removeCSS` OF THE PERSISTED STRING RESTORES THE PAGE. The unit test
//     can only see that `removeCss` was called with the right bytes.
//   - THAT THE STRING SURVIVES THE WORKER DYING. The whole reason it is in
//     session storage rather than in a module-level `Map`. A unit test cannot
//     evict anything.
//   - THAT `changeInfo` CANNOT TELL A pushState FROM A NAVIGATION. This is the
//     measurement `apply/revert.ts` DECISION 3 is built on, and it is pinned
//     below so that a future Chromium change to it fails loudly here rather
//     than quietly re-enabling a rule that would orphan live sheets.
//   - THAT `removeCSS` IS ORIGIN-MATCHED. Pinned below for the same reason.
//
// ===========================================================================
// THE ORACLE, AND WHY IT CANNOT PASS VACUOUSLY
// ===========================================================================
//
// "Revert restores the page" has an obvious vacuous pass: if apply never
// changed anything, every after-revert snapshot equals every before-apply
// snapshot. THE STANDING RULE IS APPLIED IN THE SAME RUN, never in a separate
// test — each restoration assertion is preceded by
//
//     expect(styled).not.toEqual(pristine)
//
// against the SAME page, from the same fixture, in the same browser. A revert
// test that passes because apply did nothing is impossible: the control fails
// first.
//
// The comparison is deliberately TWO fingerprints, not one:
//
//   - `snapshot` — the five type properties, on a fixed selector set. This is
//     what apply MOVES, so it is what revert has to move back.
//   - `preservedStyles` — 24 non-type properties on EVERY element, keyed by
//     document index and tag name. Apply must never have moved these, so this
//     one is not really about revert restoring them; it is about revert not
//     BREAKING anything on its way out, and (because the keys are index+tag) it
//     is also the assertion that the element set is byte-for-byte the same
//     count, tags and order.
//
// A THIRD, `outerHTML`, is a TRIPWIRE AND NOT A MEASUREMENT, and saying so is
// the point (review, minor). Apply produces no DOM change at all on current
// code, so that assertion cannot fail today — it has no positive control, and
// calling it "criterion 3's measurable half" overstated it. It is here for
// M5-2's revert pill: review verified it does detect a leftover element that
// carries a CLOSED shadow root (the host is in the markup even when the root is
// not), and confirmed it does NOT see `adoptedStyleSheets`, which M5-2 should
// assert separately if the pill uses them.

import type { BrowserContext, Page, Worker } from '@playwright/test';
import { expect, FIXTURE_ORIGIN, test } from './apply-extension';
import {
  APPLIED_CSS_KEY,
  FAMILY,
  FIXTURES,
  openPopup,
  persistedCss,
  preservedStyles,
  seed,
  sendApply,
  snapshot,
  tabIdFor,
} from './apply-harness';

// ---------------------------------------------------------------------------
// Sending a revert
// ---------------------------------------------------------------------------

type RevertResult = {
  type: string;
  ok: boolean;
  tabId?: number;
  error?: { code: string; message: string };
};

/**
 * Send a real `revert/request` from a real extension page.
 *
 * NOT `background.evaluate(() => chrome.runtime.sendMessage(...))`, for the
 * reason `sendApply` gives: a script's own `sendMessage` is never delivered back
 * to its own `onMessage` listeners. Sending from the popup also means the
 * message travels the real transport and is validated by the real `guards.ts` on
 * arrival — and, critically for `revert after eviction`, that it is capable of
 * WAKING a worker that is not running.
 */
async function sendRevert(popup: Page, tabId: number): Promise<RevertResult> {
  return popup.evaluate(
    (target) =>
      chrome.runtime.sendMessage({
        type: 'revert/request',
        tabId: target,
      }) as Promise<RevertResult>,
    tabId,
  );
}

/** Whether the session area still holds a record for this tab. */
async function hasRecord(worker: Worker, tabId: number): Promise<boolean> {
  return worker.evaluate(async (key) => {
    const result = await chrome.storage.session.get(key);
    return result[key] !== undefined;
  }, APPLIED_CSS_KEY(tabId));
}

/**
 * Read the applied-CSS record from an EXTENSION PAGE rather than from the
 * worker.
 *
 * The M1-2 spike found that a `Worker` handle whose worker has been stopped is
 * not reliably re-evaluatable — `worker.evaluate()` on it hung indefinitely. An
 * extension page has `chrome.storage.session` too (the area's default
 * `TRUSTED_CONTEXTS` access level includes extension pages, and excludes content
 * scripts, which is the property P0-5 depends on), so post-eviction reads go
 * through the popup.
 */
async function hasRecordViaPage(page: Page, tabId: number): Promise<boolean> {
  return page.evaluate(async (key) => {
    const result = await chrome.storage.session.get(key);
    return result[key] !== undefined;
  }, APPLIED_CSS_KEY(tabId));
}

/** Deep-equality for two style snapshots, without pulling in a matcher. */
function isEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

// ---------------------------------------------------------------------------
// P0-3: the restoration itself, on every fixture
// ---------------------------------------------------------------------------

for (const fixture of FIXTURES) {
  test(`revert: ${fixture} is restored exactly, with no residue`, async ({
    context,
    background,
    extensionId,
  }) => {
    test.setTimeout(60_000);
    await seed(background);
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await page.goto(`${FIXTURE_ORIGIN}/${fixture}/`, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);

    const pristineTypes = await snapshot(page);
    const pristinePreserved = await preservedStyles(page);
    // Every node, verbatim. This is acceptance criterion 3's measurable half:
    // whatever apply and revert do between them, the DOM they hand back has to
    // be the DOM they were given — no injected element, no attribute, no
    // stray `<style>` and (when M5-2 lands) no leftover shadow host.
    const pristineHtml = await page.evaluate(() => document.documentElement.outerHTML);
    const pristineNodes = await page.evaluate(() => document.querySelectorAll('*').length);

    const popup = await openPopup(context, extensionId);
    const tabId = await tabIdFor(background, page.url());

    const applied = await sendApply(popup, tabId);
    expect(applied.ok, `apply failed: ${JSON.stringify(applied.error)}`).toBe(true);
    await page.evaluate(() => document.fonts.ready);

    // THE CONTROL, in this run, on this page. Without it every assertion below
    // passes against an apply that did nothing.
    const styledTypes = await snapshot(page);
    expect(styledTypes).not.toEqual(pristineTypes);
    expect(await persistedCss(background, tabId)).not.toBeNull();

    const reverted = await sendRevert(popup, tabId);
    expect(reverted, `revert failed: ${JSON.stringify(reverted.error)}`).toMatchObject({
      type: 'revert/response',
      ok: true,
      tabId,
    });
    await page.evaluate(() => document.fonts.ready);

    // P0-3, exactly: "computed styles on a sampled element set match the
    // pre-capture snapshot exactly".
    expect(await snapshot(page)).toEqual(pristineTypes);
    expect(await preservedStyles(page)).toEqual(pristinePreserved);
    // NO RESIDUE — a tripwire for M5-2, not a claim about today. Apply changes
    // no DOM, so this cannot currently fail; see the header. It catches an added
    // node, a changed attribute and a stray `<style>`, and it catches the HOST
    // element of a closed shadow root even though the root itself is invisible
    // to it. It does not see `adoptedStyleSheets`.
    expect(await page.evaluate(() => document.documentElement.outerHTML)).toBe(pristineHtml);
    expect(await page.evaluate(() => document.querySelectorAll('*').length)).toBe(pristineNodes);
    // And the record is gone, so the tab is back to "nothing applied".
    expect(await persistedCss(background, tabId)).toBeNull();
    expect(pageErrors).toEqual([]);
  });
}

// ---------------------------------------------------------------------------
// The eviction — this task's named verification
// ---------------------------------------------------------------------------

type ServiceWorkerVersion = { versionId: string; scriptURL: string; runningStatus: string };

/** A live view of one extension worker's CDP lifecycle, plus the kill switch. */
type WorkerLifecycle = {
  versionId: string;
  /** Appended to as `ServiceWorker.workerVersionUpdated` arrives. Read late. */
  transitions: string[];
  stop: () => Promise<void>;
};

/**
 * Attach to the extension's background service worker over CDP so its running
 * status can be OBSERVED, and hand back the means to terminate it.
 *
 * `ServiceWorker.stopWorker`, NOT `Target.closeTarget`. The M1-2 spike measured
 * that `closeTarget` on a `service_worker` target does not terminate execution
 * at all: the "closed" worker kept running and a later `evaluate()` hung. That
 * failure mode is exactly the shape of a test that proves nothing, so the
 * mechanism is named here rather than rediscovered.
 *
 * The CDP session is opened on a THROWAWAY page rather than on anything under
 * test, so that nothing this observation does can be confused with the
 * extension's own behaviour.
 */
async function attachToBackgroundWorker(
  context: BrowserContext,
  driver: Page,
  extensionId: string,
): Promise<WorkerLifecycle> {
  const cdp = await context.newCDPSession(driver);
  const versions: ServiceWorkerVersion[] = [];
  const transitions: string[] = [];
  cdp.on('ServiceWorker.workerVersionUpdated', (event) => {
    for (const version of (event as { versions: ServiceWorkerVersion[] }).versions) {
      if (!version.scriptURL.includes(extensionId)) continue;
      versions.push(version);
      // Deduplicated: Chromium re-emits the same status several times while a
      // worker starts, and a repeated entry would make the ORDER assertions
      // below noisier without making them stronger.
      if (transitions.at(-1) !== version.runningStatus) transitions.push(version.runningStatus);
    }
  });
  await cdp.send('ServiceWorker.enable');
  // Let the initial version dump arrive.
  await driver.waitForTimeout(700);

  const running = versions.filter((version) => version.runningStatus === 'running').at(-1);
  if (running === undefined) {
    throw new Error(
      `no running service worker version for ${extensionId}; saw ${JSON.stringify(transitions)}`,
    );
  }
  return {
    versionId: running.versionId,
    transitions,
    stop: async () => {
      await cdp.send('ServiceWorker.stopWorker', { versionId: running.versionId });
    },
  };
}

/**
 * Whether `worker` responds to an `evaluate` within `timeoutMs`.
 *
 * A STOPPED service worker does not reject an `evaluate` — the call HANGS
 * indefinitely (measured here, and recorded by the M1-2 spike before that). So
 * "does not answer" is the liveness probe, and it is only meaningful next to a
 * control showing the SAME handle answering promptly, which the test below has.
 */
async function respondsToEvaluate(worker: Worker, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const answered = worker
    .evaluate(() => true)
    .then(() => true)
    // A rejection is also "not running" for our purposes, and must not become an
    // unhandled rejection when the worker later restarts and settles this.
    .catch(() => false);
  const timedOut = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  try {
    return await Promise.race([answered, timedOut]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

type NonceScope = { __typeoverEvictionNonce?: string };

test('revert after eviction: a worker that has been terminated still restores the page exactly', async ({
  context,
  background,
  extensionId,
}) => {
  // ==========================================================================
  // THIS IS THE TASK. The string is persisted because MV3 workers die after
  // ~30s idle and `removeCSS` needs the byte-identical text `insertCSS` got. A
  // test that "terminates" a worker which keeps running proves nothing, so the
  // death is established THREE independent ways, each an assertion:
  //
  //   1. CDP SAYS SO. `ServiceWorker.workerVersionUpdated` reports the version
  //      going `running` -> `stopping` -> `stopped`, and later `starting` ->
  //      `running` again. That is Chromium's own account of the worker's life.
  //   2. THE WORKER STOPS ANSWERING. An `evaluate` on the handle, which returned
  //      in milliseconds moments earlier, does not come back at all. (It HANGS
  //      rather than rejecting — measured. Recorded because a test author
  //      reaching for `expect(...).rejects` here would find nothing to catch.)
  //   3. ITS GLOBAL SCOPE IS GONE. A nonce written on `globalThis` before the
  //      kill reads back as absent afterwards. This is the strongest of the
  //      three: it is a fact about the JS heap rather than a status string, and
  //      it means the module top level RE-RAN — so every listener the revert
  //      depends on was re-registered by a re-evaluated `background.js`, which
  //      is the exact path a real user's click takes a minute after applying.
  //
  // WHAT DOES NOT WORK, recorded so it is not re-attempted: Playwright does not
  // fire a `close` event for a stopped extension service worker, does not emit a
  // new `serviceworker` event when it respawns, and keeps returning the SAME
  // `Worker` object across the restart (verified: `context.serviceWorkers()`
  // length stays 1 and the object is identical). An eviction test written
  // against those signals passes while asserting nothing.
  // ==========================================================================
  test.setTimeout(120_000);
  await seed(background);

  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const pristine = await snapshot(page);
  const pristineHtml = await page.evaluate(() => document.documentElement.outerHTML);

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());

  const applied = await sendApply(popup, tabId);
  expect(applied.ok, `apply failed: ${JSON.stringify(applied.error)}`).toBe(true);
  await page.evaluate(() => document.fonts.ready);

  // THE CONTROL: the page really is restyled, so "restored" below is a claim.
  const styled = await snapshot(page);
  expect(styled).not.toEqual(pristine);
  expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toContain(FAMILY);
  expect(await persistedCss(background, tabId)).not.toBeNull();

  // --- Mark this worker instance's global scope ------------------------------
  const NONCE = `typeover-worker-${Date.now()}`;
  await background.evaluate((nonce) => {
    (globalThis as unknown as NonceScope).__typeoverEvictionNonce = nonce;
  }, NONCE);
  // The control for the post-restart read: the nonce IS readable now, and the
  // handle DOES answer promptly, so a later absence means the scope is gone
  // rather than that the read never worked.
  expect(
    await background.evaluate(
      () => (globalThis as unknown as NonceScope).__typeoverEvictionNonce ?? null,
    ),
  ).toBe(NONCE);
  expect(await respondsToEvaluate(background, 5_000)).toBe(true);

  // --- Kill it ---------------------------------------------------------------
  const driver = await context.newPage();
  await driver.goto('about:blank');
  const lifecycle = await attachToBackgroundWorker(context, driver, extensionId);
  await lifecycle.stop();

  // --- Proof 1: Chromium's own account ---------------------------------------
  await expect
    .poll(() => lifecycle.transitions.join(' '), { timeout: 20_000 })
    .toContain('stopped');
  expect(lifecycle.transitions).toEqual(['running', 'stopping', 'stopped']);

  // --- Proof 2: it no longer answers -----------------------------------------
  expect(
    await respondsToEvaluate(background, 5_000),
    'the worker still answered an evaluate — the eviction did not happen',
  ).toBe(false);

  // The record has to be readable while the worker is not running, which is the
  // property this whole design exists for. Read through the popup, not the
  // stopped worker handle — see `hasRecordViaPage`.
  expect(await hasRecordViaPage(popup, tabId)).toBe(true);
  // And the page is still restyled: the worker dying does not un-apply anything,
  // so there is genuinely something left to revert.
  expect(await snapshot(page)).toEqual(styled);

  // --- The revert itself, which is also what wakes the worker ---------------
  const reverted = await sendRevert(popup, tabId);

  // --- Proof 1 (second half) + Proof 3 ---------------------------------------
  await expect
    .poll(() => lifecycle.transitions.join(' '), { timeout: 20_000 })
    .toContain('stopped starting');
  expect(lifecycle.transitions.at(-1)).toBe('running');
  // eslint-disable-next-line no-console -- the transitions are the evidence
  console.log(
    `[revert eviction] version ${lifecycle.versionId}: ${lifecycle.transitions.join(' -> ')}`,
  );

  const nonceAfter = await background.evaluate(
    () => (globalThis as unknown as NonceScope).__typeoverEvictionNonce ?? null,
  );
  expect(
    nonceAfter,
    'the worker global survived, so the "evicted" worker was the same instance',
  ).toBeNull();

  // --- And the actual claim --------------------------------------------------
  expect(reverted, `revert failed: ${JSON.stringify(reverted.error)}`).toMatchObject({
    type: 'revert/response',
    ok: true,
    tabId,
  });
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).toEqual(pristine);
  expect(await page.evaluate(() => document.documentElement.outerHTML)).toBe(pristineHtml);
  expect(await hasRecordViaPage(popup, tabId)).toBe(false);
});

test('revert: works after the tab has been idle for well over the 30s worker lifetime', async ({
  context,
  background,
  extensionId,
}) => {
  // The second acceptance criterion, taken literally: a user applies a capture,
  // READS THE PAGE FOR A MINUTE, and then clicks Revert. Nothing touches the
  // worker in between.
  //
  // WHAT THIS TEST DOES AND DOES NOT PROVE, stated plainly rather than implied:
  // it proves the FUNCTIONAL claim (revert works after a long idle). It does NOT
  // independently prove the worker was evicted, because Playwright is attached
  // to it over CDP and an attached worker may be kept alive. The nonce below is
  // therefore REPORTED, not asserted — the eviction proof lives in `revert after
  // eviction`, which forces the termination rather than waiting for it. A test
  // that asserted eviction here would be asserting a scheduler's behaviour under
  // a debugger, which is not a property this product has.
  test.setTimeout(180_000);
  await seed(background);

  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const pristine = await snapshot(page);

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  expect((await sendApply(popup, tabId)).ok).toBe(true);
  await page.evaluate(() => document.fonts.ready);

  const styled = await snapshot(page);
  expect(styled).not.toEqual(pristine);

  const NONCE = `typeover-idle-${Date.now()}`;
  await background.evaluate((nonce) => {
    (globalThis as unknown as { __typeoverIdleNonce?: string }).__typeoverIdleNonce = nonce;
  }, NONCE);

  // 45 seconds of nothing: no message, no evaluate, no CDP traffic to the
  // worker. Chrome's documented MV3 idle timeout is ~30s.
  await page.waitForTimeout(45_000);

  const reverted = await sendRevert(popup, tabId);
  expect(reverted, `revert failed: ${JSON.stringify(reverted.error)}`).toMatchObject({
    ok: true,
    tabId,
  });
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).toEqual(pristine);

  const live = context.serviceWorkers()[0];
  const survived =
    live === undefined
      ? 'no worker'
      : await live
          .evaluate(
            () =>
              (globalThis as unknown as { __typeoverIdleNonce?: string }).__typeoverIdleNonce ??
              null,
          )
          .catch(() => 'unreadable');
  // eslint-disable-next-line no-console -- reported, deliberately not asserted
  console.log(
    `[revert idle] after 45s idle the worker global was ${survived === null ? 'GONE (evicted)' : 'still present (not evicted under CDP attachment)'}`,
  );
});

// ---------------------------------------------------------------------------
// The measurements DECISION 3 rests on
// ---------------------------------------------------------------------------

test('revert: tabs.onUpdated cannot distinguish a same-document navigation from a real one', async ({
  context,
  background,
}) => {
  // THE MEASUREMENT `apply/revert.ts` DECISION 3 IS BUILT ON, pinned so that a
  // future Chromium change fails here rather than silently making a
  // `status`-only cleanup rule look safe again.
  //
  // Two columns per transition, and they are what matter together: the
  // `changeInfo` sequence the listener would see, and whether an injected sheet
  // actually survived. Wherever "survives" is YES, a cleanup that fired would
  // orphan a live sheet.
  test.setTimeout(120_000);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  const tabId = await tabIdFor(background, page.url());

  const PROBE_CSS = 'body { outline: 3px solid rgb(1, 2, 3) !important }';
  await background.evaluate(() => {
    (globalThis as unknown as { __log: { status: string | null }[] }).__log = [];
    chrome.tabs.onUpdated.addListener((_tabId, changeInfo) => {
      (globalThis as unknown as { __log: { status: string | null }[] }).__log.push({
        status: (changeInfo as { status?: string }).status ?? null,
      });
    });
  });

  const inject = () =>
    background.evaluate(
      ([id, css]) =>
        chrome.scripting.insertCSS({
          target: { tabId: id as number },
          css: css as string,
          origin: 'AUTHOR',
        }),
      [tabId, PROBE_CSS] as const,
    );
  const sheetLives = () =>
    page.evaluate(() => getComputedStyle(document.body).outlineColor === 'rgb(1, 2, 3)');
  const reset = () =>
    background.evaluate(() => {
      (globalThis as unknown as { __log: unknown[] }).__log = [];
    });
  const statuses = async () =>
    (
      await background.evaluate(
        () => (globalThis as unknown as { __log: { status: string | null }[] }).__log,
      )
    ).map((entry) => entry.status);

  await inject();
  // The control for every "survives" below: the probe sheet is genuinely on the
  // page to begin with.
  expect(await sheetLives()).toBe(true);

  await reset();
  await page.evaluate(() => history.pushState({}, '', '/apply-target/?pushed=1'));
  await page.waitForTimeout(1200);
  const pushState = { statuses: await statuses(), survives: await sheetLives() };

  await reset();
  await page.evaluate(() => {
    location.hash = '#frag';
  });
  await page.waitForTimeout(1200);
  const hashChange = { statuses: await statuses(), survives: await sheetLives() };

  await reset();
  await page.evaluate(() => {
    const anchor = document.createElement('a');
    anchor.href = '/__no-content';
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
  });
  await page.waitForTimeout(2000);
  const abortedNavigation = { statuses: await statuses(), survives: await sheetLives() };

  await reset();
  await page.goto(`${FIXTURE_ORIGIN}/icon-fonts/`, { waitUntil: 'load' });
  await page.waitForTimeout(1200);
  const fullNavigation = { statuses: await statuses(), survives: await sheetLives() };

  // eslint-disable-next-line no-console -- the table is the deliverable
  console.log(
    `[revert onUpdated] ${JSON.stringify({ pushState, hashChange, abortedNavigation, fullNavigation }, null, 2)}`,
  );

  // THE FINDING: a same-document navigation emits the SAME status pair as a real
  // one, and leaves the sheet in place.
  expect(pushState.statuses).toEqual(['loading', 'complete']);
  expect(pushState.survives).toBe(true);
  expect(hashChange.statuses).toEqual(['loading', 'complete']);
  expect(hashChange.survives).toBe(true);
  expect(fullNavigation.statuses).toContain('loading');
  expect(fullNavigation.statuses).toContain('complete');
  expect(fullNavigation.survives).toBe(false);
  // So the two are indistinguishable by `status`, which is the entire reason the
  // cleanup asks the DOCUMENT rather than the event.
  expect(pushState.statuses).toEqual(fullNavigation.statuses.filter((status) => status !== null));

  // AND: an aborted navigation — one that STARTS and never replaces the document
  // — emits nothing at all, while leaving the sheet live. So a transition that
  // would have been the most dangerous for an event-shape rule never even
  // reaches the listener. (This is NOT the reason the cleanup keys on
  // `complete`; see `apply/revert.ts` DECISION 3, which records that an earlier
  // draft claimed exactly that and the measurement contradicted it.)
  expect(abortedNavigation.statuses).toEqual([]);
  expect(abortedNavigation.survives).toBe(true);
});

test('revert: removeCSS is origin-matched, so the injector and the reverter must agree', async ({
  context,
  background,
  extensionId,
}) => {
  // M4-4 measured this and `apply/execute.ts` DECISION 1 depends on it; M4-5
  // makes it structural (one shared `removeApplyCss`). Pinned here because the
  // structure is only worth having while the underlying browser behaviour holds:
  // if `removeCSS` ever stopped being origin-matched this test would go red and
  // the coupling could be relaxed deliberately rather than by accident.
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const pristine = await snapshot(page);

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  expect((await sendApply(popup, tabId)).ok).toBe(true);
  await page.evaluate(() => document.fonts.ready);
  const styled = await snapshot(page);
  expect(styled).not.toEqual(pristine);
  const css = (await persistedCss(background, tabId)) ?? '';

  // The WRONG origin, with the right string. Resolves successfully.
  await background.evaluate(
    ([id, text]) =>
      chrome.scripting.removeCSS({
        target: { tabId: id as number },
        css: text as string,
        origin: 'USER',
      }),
    [tabId, css] as const,
  );
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).toEqual(styled);

  // The right origin, same string — which is what the shipped revert does.
  const reverted = await sendRevert(popup, tabId);
  expect(reverted).toMatchObject({ ok: true });
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).toEqual(pristine);
});

// ---------------------------------------------------------------------------
// The lifetime cleanup
// ---------------------------------------------------------------------------

test('revert: a pushState does not orphan the record, so an SPA reader can still revert', async ({
  context,
  background,
  extensionId,
}) => {
  // THE CASE A `status`-KEYED CLEANUP GETS WRONG. Under that rule the record
  // would be dropped here, the next revert would answer `none` → `ok: true`, and
  // the page would still be restyled — a lie of exactly the shape SPEC §6.5 says
  // destroys trust, for a user who did nothing but click an in-app link.
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const pristine = await snapshot(page);

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  expect((await sendApply(popup, tabId)).ok).toBe(true);
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).not.toEqual(pristine);

  // Three same-document navigations, each of which emits the full
  // `loading`/`complete` pair the real cleanup listener sees.
  await page.evaluate(() => history.pushState({}, '', '/apply-target/?view=a'));
  await page.evaluate(() => history.pushState({}, '', '/apply-target/?view=b'));
  await page.evaluate(() => {
    location.hash = '#section';
  });
  await page.waitForTimeout(2000);

  // The record survived every one of them.
  expect(await hasRecord(background, tabId)).toBe(true);
  // And the sheet is still live, so the record is describing something real.
  expect(await snapshot(page)).not.toEqual(pristine);

  const reverted = await sendRevert(popup, tabId);
  expect(reverted, `revert failed: ${JSON.stringify(reverted.error)}`).toMatchObject({ ok: true });
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).toEqual(pristine);
});

test('revert: a full navigation drops the stale record', async ({
  context,
  background,
  extensionId,
}) => {
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  expect((await sendApply(popup, tabId)).ok).toBe(true);
  // THE CONTROL for the absence asserted below: the record was there first.
  expect(await hasRecord(background, tabId)).toBe(true);

  await page.goto(`${FIXTURE_ORIGIN}/icon-fonts/`, { waitUntil: 'load' });
  await expect.poll(() => hasRecord(background, tabId), { timeout: 10_000 }).toBe(false);

  // And revert on the now-pristine document is a success that removes nothing —
  // the page carries no Typeover sheet, which is what revert promises.
  expect(await sendRevert(popup, tabId)).toMatchObject({ ok: true, tabId });
});

test('revert: closing the tab drops the record', async ({ context, background, extensionId }) => {
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  expect((await sendApply(popup, tabId)).ok).toBe(true);
  expect(await hasRecord(background, tabId)).toBe(true);

  // The id will be reused by a future tab, so a record left behind here would be
  // inherited by an unrelated page.
  await page.close();
  await expect.poll(() => hasRecord(background, tabId), { timeout: 10_000 }).toBe(false);
});

// ---------------------------------------------------------------------------
// The refusals
// ---------------------------------------------------------------------------

test('revert: an unreadable record is refused, and is deliberately kept rather than cleared', async ({
  context,
  background,
  extensionId,
}) => {
  // DECISION 1. Salvaging a `css` field out of a record that failed to parse
  // would let `removeCSS` match nothing, RESOLVE, and report success over a page
  // that is still restyled. So revert refuses — and does not clear the record,
  // because clearing it is what would let the next apply stack a second sheet on
  // top of one whose string is already lost.
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const pristine = await snapshot(page);

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  expect((await sendApply(popup, tabId)).ok).toBe(true);
  await page.evaluate(() => document.fonts.ready);
  const styled = await snapshot(page);
  expect(styled).not.toEqual(pristine);
  const css = (await persistedCss(background, tabId)) ?? '';

  // Corrupt exactly one field, the way a schema change would. The CSS text is
  // left intact — so the sheet on the page IS still removable by someone who can
  // read the record, which is what makes the refusal a policy rather than an
  // inability.
  await background.evaluate(
    async ([key, text]) => {
      await chrome.storage.session.set({
        [key as string]: { tabId: 'not-a-number', css: text, appliedAt: 'not-a-number' },
      });
    },
    [APPLIED_CSS_KEY(tabId), css] as const,
  );

  const refused = await sendRevert(popup, tabId);
  expect(refused.ok).toBe(false);
  expect(refused.error?.code).toBe('internal-error');
  // P0-6: the sentence names the action that actually fixes it.
  expect(refused.error?.message).toContain('Reload the tab');
  // The page was not touched by the refusal.
  expect(await snapshot(page)).toEqual(styled);
  // And the record is still there — apply will refuse on it too, which is the
  // point: the tab is inert for both verbs until it is reloaded.
  expect(await hasRecord(background, tabId)).toBe(true);

  const apply = await sendApply(popup, tabId);
  expect(apply.ok).toBe(false);
  expect(await snapshot(page)).toEqual(styled);

  // THE REMEDY THE MESSAGE PROMISES, exercised rather than asserted in prose: a
  // reload really does clear it.
  await page.reload({ waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).toEqual(pristine);
});

test('revert: a tab with nothing applied succeeds and changes nothing', async ({
  context,
  background,
  extensionId,
}) => {
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const pristine = await snapshot(page);
  const pristineHtml = await page.evaluate(() => document.documentElement.outerHTML);

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());

  const reverted = await sendRevert(popup, tabId);
  expect(reverted).toMatchObject({ type: 'revert/response', ok: true, tabId });
  expect(await snapshot(page)).toEqual(pristine);
  expect(await page.evaluate(() => document.documentElement.outerHTML)).toBe(pristineHtml);

  // The control that this is not a revert which cannot do anything at all: the
  // SAME popup, the SAME tab, after an apply, does change the page and change it
  // back.
  expect((await sendApply(popup, tabId)).ok).toBe(true);
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).not.toEqual(pristine);
  expect((await sendRevert(popup, tabId)).ok).toBe(true);
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).toEqual(pristine);
});

test('revert: reverting twice is idempotent, and the second one is not a failure', async ({
  context,
  background,
  extensionId,
}) => {
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const pristine = await snapshot(page);

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  expect((await sendApply(popup, tabId)).ok).toBe(true);
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).not.toEqual(pristine);

  expect((await sendRevert(popup, tabId)).ok).toBe(true);
  expect((await sendRevert(popup, tabId)).ok).toBe(true);
  expect((await sendRevert(popup, tabId)).ok).toBe(true);
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).toEqual(pristine);
});

test('revert: applying three times then reverting once returns the page to pristine', async ({
  context,
  background,
  extensionId,
}) => {
  // The other half of M4-4's idempotency claim, now through the real revert
  // rather than through a raw `removeCSS` in the test. `insertCSS` with the
  // identical string twice inserts TWO sheets (measured, M4-4), so under a
  // cumulative apply this single revert would leave the page styled.
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const pristine = await snapshot(page);

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  for (let attempt = 0; attempt < 3; attempt += 1) {
    expect((await sendApply(popup, tabId)).ok).toBe(true);
  }
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).not.toEqual(pristine);

  expect((await sendRevert(popup, tabId)).ok).toBe(true);
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).toEqual(pristine);
});

test('revert: a request naming a tab that was never applied to is refused nothing and injects nothing', async ({
  context,
  background,
  extensionId,
}) => {
  // Two tabs, one apply. The record is keyed by tab id, so reverting the OTHER
  // tab must not touch the applied one — an off-by-one here would revert the
  // wrong page, which no snapshot of a single tab could catch.
  test.setTimeout(60_000);
  await seed(background);
  const applied = await context.newPage();
  await applied.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  const other = await context.newPage();
  await other.goto(`${FIXTURE_ORIGIN}/icon-fonts/`, { waitUntil: 'load' });
  await applied.evaluate(() => document.fonts.ready);

  const popup = await openPopup(context, extensionId);
  const appliedTabId = await tabIdFor(background, applied.url());
  const otherTabId = await tabIdFor(background, other.url());
  expect(appliedTabId).not.toBe(otherTabId);

  const pristine = await snapshot(applied);
  expect((await sendApply(popup, appliedTabId)).ok).toBe(true);
  await applied.evaluate(() => document.fonts.ready);
  const styled = await snapshot(applied);
  expect(styled).not.toEqual(pristine);

  expect(await sendRevert(popup, otherTabId)).toMatchObject({ ok: true, tabId: otherTabId });
  await applied.evaluate(() => document.fonts.ready);
  // The applied tab is untouched.
  expect(await snapshot(applied)).toEqual(styled);
  expect(await hasRecord(background, appliedTabId)).toBe(true);

  // And its own revert still works.
  expect((await sendRevert(popup, appliedTabId)).ok).toBe(true);
  await applied.evaluate(() => document.fonts.ready);
  expect(await snapshot(applied)).toEqual(pristine);
});

test('revert: the popup sends a real revert/request that the shipped guards accept', async ({
  context,
  background,
  extensionId,
}) => {
  // The protocol boundary, not the executor: a malformed `revert/request` must
  // come back as a typed protocol error rather than reaching `runRevert`.
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  expect((await sendApply(popup, tabId)).ok).toBe(true);

  const malformed = (await popup.evaluate(() =>
    chrome.runtime.sendMessage({ type: 'revert/request', tabId: 'not-a-number' }),
  )) as { type: string; error?: { code: string; path?: string } };
  expect(malformed).toMatchObject({
    type: 'error',
    error: { code: 'invalid-message', path: 'message.tabId' },
  });
  // The record survived the malformed request, so nothing was reverted behind
  // the boundary.
  expect(await hasRecord(background, tabId)).toBe(true);

  // And the well-formed one, from the same page, does work — so the rejection
  // above is the validator and not a broken transport.
  expect((await sendRevert(popup, tabId)).ok).toBe(true);
  expect(await hasRecord(background, tabId)).toBe(false);
});

// ---------------------------------------------------------------------------
// Concurrency — the review's C1
// ---------------------------------------------------------------------------

test('revert: two concurrent applies leave one sheet, which one revert removes completely', async ({
  context,
  background,
  extensionId,
}) => {
  // THE CRITICAL FINDING, end to end. Both `apply/request` messages read
  // `state: 'none'` before either writes, so NEITHER performs the
  // replace-not-add removal, and both `insertCSS` the identical string — which
  // M4-4 measured inserts TWO sheets. One handle is persisted. A single revert
  // removes one sheet, reports `ok: true`, and drops the record, leaving the
  // page restyled with nothing left to undo it. Reproduced 3/3 in review with
  // no artificial delays; the user gesture is a double-click on Apply, or Apply
  // from two windows.
  //
  // `applying three times then reverting once` does not catch this: its applies
  // are sequential, which is the right test of the wrong interleaving.
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const pristine = await snapshot(page);

  // TWO popups, so the two messages genuinely originate from different contexts
  // rather than being queued by one page's event loop.
  const popupA = await openPopup(context, extensionId);
  const popupB = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());

  const [first, second] = await Promise.all([sendApply(popupA, tabId), sendApply(popupB, tabId)]);
  expect(first.ok, `apply A failed: ${JSON.stringify(first.error)}`).toBe(true);
  expect(second.ok, `apply B failed: ${JSON.stringify(second.error)}`).toBe(true);
  await page.evaluate(() => document.fonts.ready);

  // THE CONTROL: the page really is restyled, so "restored" below is a claim.
  expect(await snapshot(page)).not.toEqual(pristine);

  // EXACTLY ONE of the two applies may report that it found nothing to replace.
  // Under the racy implementation both report `false`, which is the report-level
  // symptom of the same defect: the second apply stacked rather than replaced.
  const replaced = [first.report?.replacedPriorApply, second.report?.replacedPriorApply];
  expect(replaced.filter((value) => value === false)).toHaveLength(1);
  expect(replaced.filter((value) => value === true)).toHaveLength(1);

  const reverted = await sendRevert(popupA, tabId);
  expect(reverted, `revert failed: ${JSON.stringify(reverted.error)}`).toMatchObject({ ok: true });
  await page.evaluate(() => document.fonts.ready);

  // THE LOAD-BEARING ASSERTION. One revert, one sheet, pristine page.
  expect(await snapshot(page)).toEqual(pristine);
  expect(await hasRecord(background, tabId)).toBe(false);
});

test('revert: a concurrent apply and revert do not leave the page styled with no record', async ({
  context,
  background,
  extensionId,
}) => {
  // The other interleaving of the same defect class: whichever order the worker
  // ends up running them in, the invariant is that the page and the record
  // AGREE afterwards — either a sheet with a record that can remove it, or no
  // sheet and no record. "Styled with no record" is the unrecoverable state.
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const pristine = await snapshot(page);

  const popupA = await openPopup(context, extensionId);
  const popupB = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());

  expect((await sendApply(popupA, tabId)).ok).toBe(true);
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).not.toEqual(pristine);

  await Promise.all([sendApply(popupA, tabId), sendRevert(popupB, tabId)]);
  await page.evaluate(() => document.fonts.ready);

  const styledNow = !isEqual(await snapshot(page), pristine);
  const recordNow = await hasRecord(background, tabId);
  // eslint-disable-next-line no-console -- the observed interleaving is evidence
  console.log(`[revert concurrency] styled=${styledNow} record=${recordNow}`);
  // Whatever order won, they agree. And if a sheet is on the page, one more
  // revert removes it — which is the property P0-3 actually promises.
  expect(styledNow).toBe(recordNow);
  expect((await sendRevert(popupB, tabId)).ok).toBe(true);
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).toEqual(pristine);
  expect(await hasRecord(background, tabId)).toBe(false);
});
