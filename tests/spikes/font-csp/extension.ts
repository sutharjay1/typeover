// SPDX-License-Identifier: GPL-3.0-or-later
// M1-1 SPIKE — throwaway fixture. Same pattern as tests/e2e/extension.ts
// (persistent-context launch, extension id read off the background service
// worker's URL) but pointed at the spike-only extension in
// ./spike-extension instead of the built Typeover extension.
//
// Why a separate spike extension rather than reusing apps/extension's
// build: apps/extension only ever requests activeTab (no persistent host
// permissions — see wxt.config.ts) so it can call chrome.scripting.insertCSS
// on a tab; activeTab is granted by a real user gesture on the toolbar
// icon, which Playwright cannot simulate (page.goto() to the popup URL does
// not fire the browser-action click event that grants it). That
// permission-acquisition mechanism is orthogonal to the question this spike
// answers — Chrome's font-src enforcement against extension-injected CSS
// does not vary by *how* the extension obtained access to the tab, only by
// whether chrome.scripting.insertCSS is the code path used at all (vs. a
// page-injected <style> tag, which is a different, non-exempt path). So the
// spike extension declares persistent host_permissions for exactly the
// three test targets, to make the insertCSS call itself deterministic and
// automatable, while still exercising the real chrome.scripting API from a
// real MV3 background service worker. See docs/spikes/2026-09-font-src-csp.md
// for the write-up of this decision and why it doesn't affect the verdict.
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, test as base, chromium } from '@playwright/test';

const here = fileURLToPath(new URL('.', import.meta.url));

export const SPIKE_EXTENSION_PATH = resolve(here, 'spike-extension');

type SpikeExtensionFixtures = {
  context: BrowserContext;
  extensionId: string;
};

export const test = base.extend<SpikeExtensionFixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: required by the Playwright fixture signature
  context: async ({}, use) => {
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      args: [
        `--disable-extensions-except=${SPIKE_EXTENSION_PATH}`,
        `--load-extension=${SPIKE_EXTENSION_PATH}`,
      ],
    });
    await use(context);
    await context.close();
  },

  extensionId: async ({ context }, use) => {
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker');
    const extensionId = worker.url().split('/')[2];
    if (!extensionId) throw new Error('Could not resolve extension id from service worker URL');
    await use(extensionId);
  },
});

export const expect = test.expect;
