// SPDX-License-Identifier: GPL-3.0-or-later
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, chromium } from '@playwright/test';

export const EXTENSION_PATH = fileURLToPath(
  new URL('../../apps/extension/.output/chrome-mv3', import.meta.url),
);
export const FIXTURE_ORIGIN = 'http://localhost:4173';
export const EXPECTED_MATCHES = [`${FIXTURE_ORIGIN}/*`];
export const EXPECTED_PERMISSIONS = ['activeTab', 'scripting', 'storage'];

type ManifestShape = {
  permissions?: string[];
  host_permissions?: string[];
  optional_host_permissions?: string[];
  content_scripts?: unknown[];
};

// Message-level fixtures register the built content script on the local page.
// Apply fixtures also grant scripting access. The toolbar acceptance test uses
// the original artifact so it exercises activeTab as a user would.
export async function useFixtureBuild(
  use: (context: BrowserContext) => Promise<void>,
  grantHost = false,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'typeover-fixture-'));
  try {
    const path = join(directory, 'chrome-mv3');
    await cp(EXTENSION_PATH, path, { recursive: true });
    const manifestPath = join(path, 'manifest.json');
    const manifest: ManifestShape = JSON.parse(await readFile(manifestPath, 'utf8'));
    const permissions = [...(manifest.permissions ?? [])].sort();
    if (
      JSON.stringify(permissions) !== JSON.stringify(EXPECTED_PERMISSIONS) ||
      manifest.host_permissions?.length ||
      manifest.optional_host_permissions?.length ||
      manifest.content_scripts?.length
    ) {
      throw new Error('The shipped manifest must limit page access to activeTab.');
    }

    await writeFile(
      manifestPath,
      JSON.stringify({
        ...manifest,
        content_scripts: [{ matches: EXPECTED_MATCHES, js: ['capture-content.js'] }],
        ...(grantHost ? { host_permissions: EXPECTED_MATCHES } : {}),
      }),
    );

    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      args: ['--mute-audio', `--disable-extensions-except=${path}`, `--load-extension=${path}`],
    });
    try {
      await use(context);
    } finally {
      await context.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
