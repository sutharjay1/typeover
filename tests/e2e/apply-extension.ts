// SPDX-License-Identifier: GPL-3.0-or-later
// Apply mechanics use a one-host test fixture. Toolbar acceptance tests use
// the unmodified artifact and exercise temporary grants in both browsers.
import { type BrowserContext, test as base, type Worker } from '@playwright/test';
import { useFixtureBuild } from './fixture-build';

export {
  EXPECTED_MATCHES,
  EXPECTED_PERMISSIONS,
  EXTENSION_PATH,
  FIXTURE_ORIGIN,
} from './fixture-build';

type ApplyFixtures = {
  context: BrowserContext;
  background: Worker;
  extensionId: string;
};

export const test = base.extend<ApplyFixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: required by the Playwright fixture signature
  context: async ({}, use) => {
    await useFixtureBuild(use, true);
  },

  background: async ({ context }, use) => {
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker', { timeout: 15_000 });
    await use(worker);
  },

  extensionId: async ({ background }, use) => {
    const extensionId = new URL(background.url()).hostname;
    if (!extensionId) throw new Error('Could not resolve extension id from service worker URL');
    await use(extensionId);
  },
});

export const expect = test.expect;
