// SPDX-License-Identifier: GPL-3.0-or-later
// Message-level fixtures load a copy of the build with localhost-only content
// script registration. The shipped artifact registers no static scripts.
import { type BrowserContext, test as base, type Worker } from '@playwright/test';
import { useFixtureBuild } from './fixture-build';

type ExtensionFixtures = {
  context: BrowserContext;
  /**
   * The extension's background service worker, exposed as its own fixture so
   * a test can `evaluate()` privileged `chrome.*` calls in it. That is the
   * only way to drive a content script from a Playwright test:
   * `page.evaluate` runs in the page's main world, which has no
   * `chrome.runtime` at all (the content script lives in an isolated world
   * Playwright cannot target), so a message to a content script has to
   * originate from an extension context.
   */
  background: Worker;
  extensionId: string;
};

export const test = base.extend<ExtensionFixtures>({
  // Playwright's fixture signature is (fixtures, use) - the empty object
  // below is "this fixture has no fixture dependencies", not an unused
  // destructure.
  // biome-ignore lint/correctness/noEmptyPattern: required by the Playwright fixture signature, see above
  context: async ({}, use) => {
    await useFixtureBuild(use);
  },

  background: async ({ context }, use) => {
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker');
    await use(worker);
  },

  extensionId: async ({ background }, use) => {
    // chrome-extension://<extension-id>/background.js
    const extensionId = background.url().split('/')[2];
    if (!extensionId) throw new Error('Could not resolve extension id from service worker URL');
    await use(extensionId);
  },
});

export const expect = test.expect;
