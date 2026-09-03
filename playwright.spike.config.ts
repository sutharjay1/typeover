// SPDX-License-Identifier: GPL-3.0-or-later
// M1-1 SPIKE config — deliberately separate from playwright.config.ts so the
// standard `pnpm test:e2e` run (testDir './tests/e2e') never sees or
// depends on this. Run via `pnpm spike:csp`. Two of the four targets in
// tests/spikes/font-csp/csp-font-src.spike.spec.ts hit the live network
// (github.com, stripe.com) — this config is a one-off local/manual
// investigation tool, not part of CI.
import { defineConfig } from '@playwright/test';

const FIXTURE_SERVER_PORT = 4173;

export default defineConfig({
  testDir: './tests/spikes',
  testMatch: '**/*.spike.spec.ts',
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  timeout: 90_000,

  webServer: {
    command: 'node tests/server.mjs',
    port: FIXTURE_SERVER_PORT,
    reuseExistingServer: true,
    timeout: 10_000,
  },
});
