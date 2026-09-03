// SPDX-License-Identifier: GPL-3.0-or-later
// M1-2 SPIKE — throwaway fixture. Same pattern as
// tests/spikes/font-csp/extension.ts and tests/e2e/extension.ts
// (persistent-context launch, extension id read off the background service
// worker's URL), pointed at ./spike-extension.
//
// Unlike the M1-1 font-csp spike extension, this one's manifest is a
// deliberate mirror of apps/extension/wxt.config.ts's real permission set
// (activeTab, scripting, storage; host_permissions: []) — permission
// acquisition IS what this spike tests, so substituting persistent host
// permissions here (as M1-1 did, for an unrelated question) would answer a
// different question than the one asked. See docs/spikes/2026-09-activetab-lifetime.md.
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
