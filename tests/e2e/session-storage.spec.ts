// SPDX-License-Identifier: GPL-3.0-or-later
// M3-4 end-to-end: drive the real session storage broker inside a real
// Chromium and check where the bytes actually landed. `pnpm test:e2e -g
// "session storage"` is this task's verification command, so every test title
// here contains that phrase.
//
// ---------------------------------------------------------------------------
// How a test reaches the broker
// ---------------------------------------------------------------------------
//
// The broker runs in the background service worker, because that is the only
// context that can write session storage at all — the area is left at its
// default `TRUSTED_CONTEXTS` access level so content scripts cannot read font
// bytes back out (design doc §8's threat table). A message therefore has to
// originate somewhere else, and `chrome.runtime.sendMessage` is not delivered
// to the context that sent it, so the worker cannot message itself. The
// extension's own popup page, opened in a tab, is the sender: it is a
// privileged extension context with `chrome.runtime`, and being a real tab is
// also what gives the request a `sender.tab.id` for the tab-lifetime test
// below.
//
// ---------------------------------------------------------------------------
// What these tests assert, and the trap they are written to avoid
// ---------------------------------------------------------------------------
//
// "Font bytes never reach the persistent area" is an assertion about ABSENCE,
// and this project has shipped a test that passed because the feature under
// test was not running at all. So every absence assertion here is PAIRED with
// the positive fact that makes it meaningful, in the same run: the persistent
// area is checked empty only after the exact base64 of the exact fixture font
// has been found in the session area. A broker that stored nothing fails the
// first half and never reaches the second.
//
// The bytes are a real woff2 — tests/fixtures/assets/typeover-test-sans.woff2,
// the same file the capture fixtures serve — so a change that broke signature
// sniffing or base64 encoding fails here rather than passing against a
// synthetic buffer built to satisfy the code under test.
//
// ---------------------------------------------------------------------------
// NOT covered here, and cannot be
// ---------------------------------------------------------------------------
//
// The third M3-4 acceptance criterion — "after a browser restart, no font
// bytes persist anywhere on disk" — is a MANUAL check. Playwright's persistent
// context is destroyed at the end of each test, and restarting a browser and
// then grepping its profile directory is not something this harness does.
// What is automated is the property that makes the restart safe: the bytes are
// only ever in the session area, which Chrome does not persist. See this
// task's report for the manual procedure.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page, Worker } from '@playwright/test';
import { expect, test } from './extension';

const here = fileURLToPath(new URL('.', import.meta.url));
const FIXTURE_FONT = resolve(here, '../fixtures/assets/typeover-test-sans.woff2');

const FONT_ID = 'typeover-test-sans-400-normal';
const FONT_KEY = `typeover.session.font.${FONT_ID}`;

type StoreReport = {
  stored: string[];
  skipped: { fontId: string; kind: string; reason: string }[];
  evicted: string[];
  notice: string | null;
};

type StoreResponse =
  | { type: 'font/store-response'; ok: true; report: StoreReport }
  | { type: 'font/store-response'; ok: false; error: { code: string; message: string } };

function fixtureFontBase64(): string {
  return readFileSync(FIXTURE_FONT).toString('base64');
}

/** Open the extension's own popup page in a tab — a privileged sender with a tab id. */
async function openExtensionPage(page: Page, extensionId: string): Promise<void> {
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(page.locator('#app h1')).toBeVisible();
}

async function sendStoreRequest(
  page: Page,
  faces: { fontId: string; role: string; base64: string }[],
): Promise<StoreResponse> {
  return page.evaluate(
    async (payload) =>
      (await chrome.runtime.sendMessage({
        type: 'font/store-request',
        faces: payload,
      })) as unknown,
    faces,
  ) as Promise<StoreResponse>;
}

/** Everything in the session area, read from the worker — the only context that can. */
async function readSessionArea(background: Worker): Promise<Record<string, unknown>> {
  return background.evaluate(async () => chrome.storage.session.get(null)) as Promise<
    Record<string, unknown>
  >;
}

async function readLocalArea(background: Worker): Promise<Record<string, unknown>> {
  return background.evaluate(async () => chrome.storage.local.get(null)) as Promise<
    Record<string, unknown>
  >;
}

test('session storage holds the font bytes, and no area that survives a restart holds them', async ({
  page,
  background,
  extensionId,
}) => {
  const base64 = fixtureFontBase64();
  await openExtensionPage(page, extensionId);

  const response = await sendStoreRequest(page, [{ fontId: FONT_ID, role: 'body', base64 }]);
  expect(response.ok, JSON.stringify(response)).toBe(true);
  if (!response.ok) throw new Error('unreachable: asserted ok above');
  expect(response.report.stored).toEqual([FONT_ID]);
  expect(response.report.skipped).toEqual([]);
  // Everything travelled, so the user is owed no explanation.
  expect(response.report.notice).toBeNull();

  // POSITIVE HALF FIRST. The absence assertions below are only meaningful
  // because this one passed on the same run: the exact bytes of the fixture
  // font, base64-encoded, addressed by `FontDescriptor.id`, in the session
  // area — which is memory-backed and cleared when the browser closes.
  const session = await readSessionArea(background);
  expect(session[FONT_KEY]).toEqual({ fontId: FONT_ID, format: 'woff2', base64 });

  // ...and now the absence half, three ways.
  const local = await readLocalArea(background);
  expect(local[FONT_KEY]).toBeUndefined();
  expect(JSON.stringify(local)).not.toContain(base64.slice(0, 64));

  // A sync-area write would replicate the bytes off-device, which is strictly
  // worse than writing them to disk.
  const sync = await background.evaluate(async () => {
    try {
      return await chrome.storage.sync.get(null);
    } catch {
      // Unavailable without a signed-in profile — an empty area either way.
      return {};
    }
  });
  expect(JSON.stringify(sync)).not.toContain(base64.slice(0, 64));

  // IndexedDB is reachable from both the worker and this page and persists to
  // disk; nothing in this extension may create a database there.
  const databases = await page.evaluate(async () =>
    (await indexedDB.databases()).map((info) => info.name ?? ''),
  );
  expect(databases).toEqual([]);
});

test('session storage refuses a face it has no room for and explains why', async ({
  page,
  background,
  extensionId,
}) => {
  // Fill the area with something that is not a font, so the broker's quota
  // reading is a real `getBytesInUse` figure from a real browser rather than
  // a number a test injected.
  const filled = await background.evaluate(async () => {
    await chrome.storage.session.set({ 'e2e.filler': 'x'.repeat(9.6 * 1024 * 1024) });
    const inUse = await chrome.storage.session.getBytesInUse(null);
    return inUse;
  });
  expect(filled).toBeGreaterThan(9 * 1024 * 1024);

  const base64 = fixtureFontBase64();
  await openExtensionPage(page, extensionId);
  const response = await sendStoreRequest(page, [{ fontId: FONT_ID, role: 'body', base64 }]);

  expect(response.ok, JSON.stringify(response)).toBe(true);
  if (!response.ok) throw new Error('unreachable: asserted ok above');

  // Graceful: a response, not a thrown error and not a silent success.
  expect(response.report.stored).toEqual([]);
  expect(response.report.skipped).toHaveLength(1);
  expect(response.report.skipped[0]?.kind).toBe('quota-exhausted');
  expect(response.report.notice).not.toBeNull();
  expect(response.report.notice).toContain('font storage is full');

  // And nothing half-written: no asset row, no bytes.
  const session = await readSessionArea(background);
  expect(session[FONT_KEY]).toBeUndefined();

  // The pairing that keeps this test honest — the SAME font, in the SAME
  // browser, stores fine once the room is freed. Without this, a broker that
  // rejected everything would pass every assertion above.
  await background.evaluate(async () => chrome.storage.session.remove('e2e.filler'));
  const second = await sendStoreRequest(page, [{ fontId: FONT_ID, role: 'body', base64 }]);
  expect(second.ok).toBe(true);
  if (!second.ok) throw new Error('unreachable: asserted ok above');
  expect(second.report.stored).toEqual([FONT_ID]);
  expect((await readSessionArea(background))[FONT_KEY]).toEqual({
    fontId: FONT_ID,
    format: 'woff2',
    base64,
  });
});

test('session storage releases a tab-held face when that tab closes', async ({
  page,
  context,
  background,
  extensionId,
}) => {
  const base64 = fixtureFontBase64();
  // A second tab, so closing the holder does not close the whole context.
  const holder = await context.newPage();
  await openExtensionPage(holder, extensionId);
  await openExtensionPage(page, extensionId);

  const response = await sendStoreRequest(holder, [{ fontId: FONT_ID, role: 'body', base64 }]);
  expect(response.ok, JSON.stringify(response)).toBe(true);

  // The face is held, and the ledger records WHICH tab holds it — the fact
  // the cleanup depends on. Asserting it here means a regression that stopped
  // recording the holder fails with a clear cause rather than as a mysterious
  // "nothing was cleaned up".
  const before = await readSessionArea(background);
  expect(before[FONT_KEY]).toBeDefined();
  const ledger = before['typeover.session.fontLedger'] as {
    entries: { fontId: string; tabIds: number[] }[];
  };
  expect(ledger.entries).toHaveLength(1);
  expect(ledger.entries[0]?.fontId).toBe(FONT_ID);
  expect(ledger.entries[0]?.tabIds.length).toBe(1);

  await holder.close();

  await expect
    .poll(async () => (await readSessionArea(background))[FONT_KEY], {
      message: 'the closed tab’s font bytes were never released',
    })
    .toBeUndefined();
  const after = await readSessionArea(background);
  expect((after['typeover.session.fontLedger'] as { entries: unknown[] }).entries).toEqual([]);
});
