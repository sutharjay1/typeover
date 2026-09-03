// SPDX-License-Identifier: GPL-3.0-or-later
// Playwright config for the M0-13 extension e2e harness. `pnpm test:e2e`
// (root package.json) builds the extension first, then runs this config.
//
// Two things this config is doing on purpose:
//  - `webServer` starts tests/server.mjs, the zero-dependency static file
//    server for the five fixture pages under tests/fixtures/, so they are
//    reachable over http://localhost:<port> (not file://) - required for
//    realistic CSP enforcement and webfont loading. Fixture tests read
//    `baseURL` below.
//  - The actual extension-loading project intentionally does NOT use
//    Playwright's normal browser/context launch options (`use.headless`
//    etc. are irrelevant to it): tests/e2e/extension.ts's `context` fixture
//    calls `chromium.launchPersistentContext` directly, which is the only
//    way Playwright currently supports loading an unpacked MV3 extension.
import { defineConfig, devices } from '@playwright/test';

const FIXTURE_SERVER_PORT = 4173;

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: process.env.CI ? [['github'], ['list']] : 'list',
  timeout: 60_000,
  expect: {
    timeout: 10_000,
  },

  use: {
    baseURL: `http://localhost:${FIXTURE_SERVER_PORT}`,
    trace: 'on-first-retry',
  },

  webServer: {
    command: 'node tests/server.mjs',
    port: FIXTURE_SERVER_PORT,
    reuseExistingServer: !process.env.CI,
    timeout: 10_000,
  },

  projects: [
    {
      name: 'extension',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
});
