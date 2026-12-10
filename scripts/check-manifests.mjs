// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const output = process.argv[2] ?? 'apps/extension/.output';

for (const browser of ['chrome', 'firefox']) {
  const dir = join(output, `${browser}-mv3`);
  const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8'));

  assert.equal(manifest.manifest_version, 3, browser);
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['activeTab', 'scripting', 'storage'],
    `${browser}: only activeTab, scripting and storage are allowed`,
  );
  for (const key of ['host_permissions', 'optional_host_permissions', 'content_scripts']) {
    assert.deepEqual(manifest[key] ?? [], [], `${browser}: ${key} must be empty`);
  }
  assert.equal(manifest.action?.default_popup, 'popup.html', browser);
  if (browser === 'chrome') {
    assert.equal(manifest.background?.service_worker, 'background.js', browser);
    assert.equal(manifest.browser_specific_settings, undefined, browser);
  } else {
    assert.deepEqual(manifest.background?.scripts, ['background.js'], browser);
    assert.ok(manifest.browser_specific_settings?.gecko?.id, browser);
    assert.deepEqual(
      manifest.browser_specific_settings?.gecko?.data_collection_permissions?.required,
      ['browsingActivity', 'websiteContent'],
      browser,
    );
  }
  for (const file of ['capture-content.js', 'background.js', 'popup.html']) {
    await access(join(dir, file));
  }
  console.log(`${browser}: manifest, permission scope and entry points verified`);
}
