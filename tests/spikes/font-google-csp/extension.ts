// SPDX-License-Identifier: GPL-3.0-or-later
// M3-5 SPIKE — throwaway fixture. Same pattern as
// tests/spikes/font-csp/extension.ts (persistent-context launch, extension id
// read off the background service worker's URL), pointed at this spike's own
// throwaway extension.
//
// Why a separate spike extension rather than reusing apps/extension's build:
// the shipped extension requests only `activeTab` (SPEC §6.6 keeps
// `host_permissions` empty), and `activeTab` is granted by a real user gesture
// on the toolbar icon, which Playwright cannot simulate. Permission
// ACQUISITION is orthogonal to what this spike measures — Chrome's CSP
// enforcement against `chrome.scripting.insertCSS`-injected CSS does not vary
// by how the extension obtained access to the tab, only by which code path
// injects. So the spike extension declares persistent host permissions for
// exactly its targets, to make the `insertCSS` call deterministic under
// automation, while still exercising the real `chrome.scripting` API from a
// real MV3 background service worker. The M1-1 spike made the same call for
// the same reason; see docs/spikes/2026-09-font-src-csp.md.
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
