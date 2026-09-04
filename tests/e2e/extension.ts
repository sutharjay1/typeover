// SPDX-License-Identifier: GPL-3.0-or-later
// Shared Playwright fixtures for loading the built Typeover extension as an
// unpacked MV3 extension in a real Chromium, per the current documented
// approach (https://playwright.dev/docs/chrome-extensions): a persistent
// context launched with --disable-extensions-except / --load-extension on
// the `chromium` channel (the full browser build, not the headless-shell
// variant, which does not support extensions), and the extension id read
// off its background service worker's URL.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, test as base, chromium, type Worker } from '@playwright/test';

const here = fileURLToPath(new URL('.', import.meta.url));

// M0-13 brief: "Playwright must load THAT built directory as an unpacked
// extension" - `pnpm --filter extension build` (wired ahead of this test
// run by the `test:e2e` script) writes it here.
export const EXTENSION_PATH = resolve(here, '../../apps/extension/.output/chrome-mv3');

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
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
    });
    await use(context);
    await context.close();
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
