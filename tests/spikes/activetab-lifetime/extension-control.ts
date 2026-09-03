// SPDX-License-Identifier: GPL-3.0-or-later
// M1-2 SPIKE — throwaway fixture for the apply-mechanics CONTROL test. Same
// launch pattern as ./extension.ts, pointed at ./control-extension instead
// of ./spike-extension. See control-extension/manifest.json for why this
// one has host_permissions (a deliberately separate, narrower question from
// the activeTab-acquisition question ./extension.ts's spike-extension
// tests).
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, test as base, chromium } from '@playwright/test';

const here = fileURLToPath(new URL('.', import.meta.url));

export const CONTROL_EXTENSION_PATH = resolve(here, 'control-extension');

type ControlExtensionFixtures = {
  context: BrowserContext;
  extensionId: string;
};

export const test = base.extend<ControlExtensionFixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: required by the Playwright fixture signature
  context: async ({}, use) => {
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      args: [
        `--disable-extensions-except=${CONTROL_EXTENSION_PATH}`,
        `--load-extension=${CONTROL_EXTENSION_PATH}`,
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
