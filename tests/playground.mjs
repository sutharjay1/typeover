// SPDX-License-Identifier: GPL-3.0-or-later
// Run after building apps/web. The static site also works from a file URL.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium } from '@playwright/test';

const landing = new URL('../apps/web/dist/index.html', import.meta.url).href;

test('playground loops without resizing and hands control to the visitor', async (t) => {
  const browser = await chromium.launch({ args: ['--mute-audio'] });
  t.after(() => browser.close());
  for (const width of [320, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.clock.install();
    await page.goto(landing);
    await page.evaluate(() => document.fonts.ready);
    const play = page.locator('#play');
    const action = page.locator('.toolbar button');
    const frame = page.locator('.window');
    const state = () =>
      page.locator('.playground').evaluate((el) => [el.dataset.view, el.dataset.stage]);
    await page.waitForFunction(() => document.querySelector('.pointer').style.transform);
    const bounds = await frame.boundingBox();
    await page.clock.runFor(2300);
    assert.deepEqual(await state(), ['source', 'copied']);
    await page.clock.runFor(1600);
    assert.deepEqual(await state(), ['target', 'copied']);
    await page.clock.runFor(1800);
    assert.deepEqual(await state(), ['target', 'applied']);
    assert.deepEqual(await frame.boundingBox(), bounds);
    await page.clock.runFor(4400);
    assert.deepEqual(await state(), ['source', 'ready']);

    await action.click();
    await action.click();
    await page.getByText('Source tab', { exact: true }).click();
    await action.click();
    await page.clock.runFor(12000);
    assert.deepEqual(await state(), ['target', 'applied']);
    await action.click();
    assert.deepEqual(await state(), ['target', 'copied']);

    await page.locator('#reset').click();
    await page.locator('input[value=source]').focus();
    await page.keyboard.press('ArrowRight');
    assert.deepEqual(await state(), ['target', 'ready']);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.reload();
    await page.clock.runFor(5500);
    assert.equal(await play.locator('span').textContent(), 'Play demo');
    assert.deepEqual(await state(), ['source', 'ready']);
    await page.close();
  }
});
