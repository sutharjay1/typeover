// SPDX-License-Identifier: GPL-3.0-or-later
// M0-13 smoke test: load the built extension in a real Chromium and confirm
// its popup actually renders. This is the one test in this harness that
// must pass now; the fixture pages exist for future P0-requirement tests to
// build on.
import { expect, test } from './extension';

test('extension popup renders', async ({ page, extensionId }) => {
  await page.goto(`chrome-extension://${extensionId}/popup.html`);

  const heading = page.locator('#app h1');
  await expect(heading).toBeVisible();
  await expect(heading).toHaveText('Typeover');
});
