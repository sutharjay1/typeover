// SPDX-License-Identifier: GPL-3.0-or-later
// Playwright fixtures for the M4-4 apply e2e — the shipped extension, loaded
// with ONE line of its manifest changed.
//
// ===========================================================================
// THE PROBLEM: `activeTab` cannot be granted from Playwright
// ===========================================================================
//
// `chrome.scripting.insertCSS` needs `activeTab` or a host permission for the
// target tab, and SPEC §6.6 fixes the shipped posture at `permissions:
// [activeTab, scripting, storage]` with `host_permissions: []`. `activeTab` is
// granted by exactly four documented gestures (action click, context menu,
// keyboard command, `chrome.action.openPopup` under a gesture), and the M1-2
// spike measured all of the automatable candidates:
//
//   - the `chrome.commands` keyboard shortcut is not CDP-drivable — Playwright's
//     key dispatch never reaches Chrome's global accelerator table
//     (docs/spikes/2026-09-activetab-lifetime.md, Finding A, reproducible
//     across every run);
//   - opening the popup by URL does NOT grant it (Finding B);
//   - `chrome.action.openPopup()` from script has no gesture behind it
//     (Finding C).
//
// M4-4 re-measured the one remaining hope, because it would have been free:
// does a `content_scripts.matches` entry grant the `chrome.scripting` API
// access to those hosts (Chromium folds `matches` into `scriptable_hosts`)?
// IT DOES NOT. From this build's own service worker, against a
// `http://localhost:4173/*` tab that the content script is demonstrably running
// in:
//
//   chrome.scripting.insertCSS({ target: { tabId }, css, origin: 'AUTHOR' })
//   → "Cannot access contents of the page. Extension manifest must request
//      permission to access the respective host."
//
// (Chromium 151, 2026-09-05. `apply: the shipped artifact cannot inject
// without a grant` in apply.spec.ts asserts exactly this, so it is a pinned
// measurement and not a note.)
//
// ===========================================================================
// THE SUBSTITUTION, AND EXACTLY WHAT IT DOES AND DOES NOT CHANGE
// ===========================================================================
//
// This fixture copies `.output/chrome-mv3` to a temp directory and adds ONE
// key to the copy's manifest:
//
//   "host_permissions": ["http://localhost:4173/*"]
//
// Nothing else is touched. `background.js`, `content-scripts/content.js` and
// every other file are byte-identical to the artifact `pnpm build` produces, so
// every line of apply logic under test is the shipped line. The `.output`
// directory itself is never modified.
//
// WHAT THE SUBSTITUTION IS FAITHFUL ABOUT: `activeTab`, once granted, gives the
// extension exactly the access a host permission for that origin gives —
// `scripting`, `tabs.sendMessage`, `tabs.url`, for that tab. So every
// permission check the apply path performs resolves the same way under either.
//
// WHAT IT IS NOT: it does not test PERMISSION ACQUISITION. Whether the user's
// click really produces the grant, whether the grant survives a navigation, and
// whether it is revoked on tab close are all outside what this harness can see.
// That is the exact split the M1-2 spike drew between "permission acquisition"
// and "apply mechanics" — it answered the first question honestly, including its
// automation limits, and demonstrated the second with a separate control
// extension. This file is the same split, one milestone later, with the
// difference that the code under test is now the real extension rather than a
// stand-in.
//
// THE GUARD THAT KEEPS THIS HONEST: `grantedExtensionPath` FAILS if the built
// manifest's `host_permissions` is not already `[]`, or if `permissions` or the
// content script's `matches` differ from SPEC §6.6's fixed sets. So a future
// change that widens the shipped posture cannot hide behind this harness — the
// e2e suite goes red, on the fixture whose whole job is to add the one
// permission back.

import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type BrowserContext, test as base, chromium, type Worker } from '@playwright/test';

const here = fileURLToPath(new URL('.', import.meta.url));

export const EXTENSION_PATH = resolve(here, '../../apps/extension/.output/chrome-mv3');

/** The origin the fixture server serves, and the only host this harness grants. */
export const FIXTURE_ORIGIN = 'http://localhost:4173';

/** SPEC §6.6's fixed permission set. Asserted, never assumed. */
export const EXPECTED_PERMISSIONS = ['activeTab', 'scripting', 'storage'];
/** The content script's fixed `matches`. Asserted, never assumed. */
export const EXPECTED_MATCHES = ['*://*.example.com/*', 'http://localhost:4173/*'];

type ManifestShape = {
  permissions?: unknown;
  host_permissions?: unknown;
  content_scripts?: { matches?: unknown }[];
};

/**
 * Whether `value` is an array holding exactly the same SET of strings as
 * `expected`, order and duplicates ignored.
 *
 * ORDER-INSENSITIVE, and the first version was not. A manifest that listed the
 * same three permissions in a different order threw this file's "SPEC §6.6 has
 * been widened" error — which fails closed, so nothing unsafe got through, but
 * it accused a harmless reordering of being a permission widening and would have
 * sent whoever hit it looking in the wrong place. The property actually being
 * guarded is membership; the JSON array's order is not part of it.
 */
function sameStrings(value: unknown, expected: readonly string[]): boolean {
  if (!Array.isArray(value)) return false;
  const actual = [...value];
  if (actual.length !== expected.length) return false;
  if (!actual.every((entry) => typeof entry === 'string')) return false;
  const left = (actual as string[]).slice().sort();
  const right = expected.slice().sort();
  return left.every((entry, index) => entry === right[index]);
}

/**
 * Copy the built extension and add the one host permission `activeTab` would
 * otherwise supply. Returns the copy's path.
 *
 * The three assertions before the edit are the point of the function as much as
 * the edit is: they are what stops this harness from quietly papering over a
 * widened permission posture in the shipped manifest.
 */
export async function grantedExtensionPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'typeover-apply-'));
  const destination = join(directory, 'chrome-mv3');
  await cp(EXTENSION_PATH, destination, { recursive: true });

  const manifestPath = join(destination, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as ManifestShape;

  if (!sameStrings(manifest.host_permissions, [])) {
    throw new Error(
      `SPEC §6.6 fixes host_permissions to []; the built manifest has ${JSON.stringify(manifest.host_permissions)}. ` +
        'This harness exists to add ONE host back for a test that cannot perform the activeTab gesture — ' +
        'it must never be the reason a widened shipped posture goes unnoticed.',
    );
  }
  if (!sameStrings(manifest.permissions, EXPECTED_PERMISSIONS)) {
    throw new Error(
      `SPEC §6.6 fixes permissions to ${JSON.stringify(EXPECTED_PERMISSIONS)}; the built manifest has ${JSON.stringify(manifest.permissions)}.`,
    );
  }
  const matches = manifest.content_scripts?.[0]?.matches;
  if (!sameStrings(matches, EXPECTED_MATCHES)) {
    throw new Error(
      `SPEC §6.6 fixes the content script matches to ${JSON.stringify(EXPECTED_MATCHES)}; the built manifest has ${JSON.stringify(matches)}.`,
    );
  }

  await writeFile(
    manifestPath,
    JSON.stringify({ ...manifest, host_permissions: [`${FIXTURE_ORIGIN}/*`] }, null, 2),
  );
  return destination;
}

type ApplyFixtures = {
  context: BrowserContext;
  background: Worker;
  extensionId: string;
};

export const test = base.extend<ApplyFixtures>({
  // biome-ignore lint/correctness/noEmptyPattern: required by the Playwright fixture signature
  context: async ({}, use) => {
    const path = await grantedExtensionPath();
    const context = await chromium.launchPersistentContext('', {
      channel: 'chromium',
      args: [`--disable-extensions-except=${path}`, `--load-extension=${path}`],
    });
    await use(context);
    await context.close();
  },

  background: async ({ context }, use) => {
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker');
    await use(worker);
  },

  extensionId: async ({ background }, use) => {
    const extensionId = background.url().split('/')[2];
    if (!extensionId) throw new Error('Could not resolve extension id from service worker URL');
    await use(extensionId);
  },
});

export const expect = test.expect;
