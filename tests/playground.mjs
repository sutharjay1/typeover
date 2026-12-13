// SPDX-License-Identifier: GPL-3.0-or-later
// Run after building apps/web. The static site also works from a file URL.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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
    assert.equal(await page.getByRole('button', { name: /play demo|pause demo/i }).count(), 0);
    const action = page.locator('.toolbar button');
    const frame = page.locator('.window');
    const address = frame.locator('.address');
    const previous = page.getByRole('button', { name: 'Previous tab' });
    const next = page.getByRole('button', { name: 'Next tab' });
    const state = () =>
      page.locator('.playground').evaluate((el) => [el.dataset.view, el.dataset.stage]);
    await page.waitForFunction(() => document.querySelector('.pointer').style.transform);
    const bounds = await frame.boundingBox();
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= width);
    if (width === 1440) assert.ok(Math.abs(bounds.height - (bounds.width * 9) / 16) < 1);
    const tabStrip = await frame.locator('.tabs').boundingBox();
    const bar = await address.boundingBox();
    const button = await action.boundingBox();
    assert.equal(tabStrip.x, bar.x);
    assert.equal(bar.x + bar.width, button.x + button.width);
    assert.equal(await address.innerText(), 'fieldnotes.example');
    assert.equal(await action.innerText(), 'Copy styles');
    await page.clock.runFor(2300);
    assert.deepEqual(await state(), ['source', 'copied']);
    await page.clock.runFor(1600);
    assert.deepEqual(await state(), ['target', 'copied']);
    assert.equal(await address.innerText(), 'trailjournal.example');
    assert.equal(await action.innerText(), 'Apply styles');
    assert.deepEqual(await action.boundingBox(), button);
    assert.equal(await page.locator('.hint').innerText(), 'Try Barlow Condensed');
    await page.clock.runFor(1800);
    assert.deepEqual(await state(), ['target', 'applied']);
    assert.equal(await action.innerText(), 'Revert');
    assert.deepEqual(await action.boundingBox(), button);
    assert.deepEqual(await frame.boundingBox(), bounds);
    assert.equal(await frame.locator('.browser-tools img').count(), 0);
    await page.clock.runFor(4400);
    assert.deepEqual(await state(), ['source', 'ready']);

    await action.click();
    await action.click();
    await page.getByText('Source tab', { exact: true }).click();
    await action.click();
    await page.clock.runFor(6000);
    assert.deepEqual(await state(), ['target', 'applied']);
    await action.click();
    assert.deepEqual(await state(), ['target', 'copied']);

    await page.locator('#reset').click();
    await page.locator('input[value=source]').focus();
    await page.keyboard.press('ArrowRight');
    await page.clock.runFor(6000);
    assert.deepEqual(await state(), ['target', 'ready']);
    assert.ok(await next.isDisabled());
    await previous.click();
    assert.deepEqual(await state(), ['source', 'ready']);
    assert.ok(await previous.isDisabled());
    await next.click();
    assert.deepEqual(await state(), ['target', 'ready']);
    await page.clock.runFor(7500);
    assert.deepEqual(await state(), ['source', 'copied']);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.reload();
    await page.clock.runFor(5500);
    assert.equal(
      await page.locator('.pointer').evaluate((el) => getComputedStyle(el).opacity),
      '0',
    );
    assert.deepEqual(await state(), ['source', 'ready']);
    await page.close();
  }
});

test('resource URLs keep the landing page navigation and column positions', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  const positions = async () => {
    await page.evaluate(() => document.fonts.ready);
    return page.locator('.rail, main, .rail-footer').evaluateAll((columns) =>
      columns.map((column) => {
        const { x, y, width } = column.getBoundingClientRect();
        return { x, y, width };
      }),
    );
  };
  await page.goto(landing);
  const home = await positions();
  assert.equal(await page.locator('.rail > a').count(), 1);
  assert.deepEqual(await page.locator('.rail .stores a').allInnerTexts(), [
    'Chrome Web Store',
    'Firefox Add-ons',
    'Download source ZIP',
  ]);
  assert.equal(await page.locator('main #install').count(), 0);
  const resources = page.getByRole('navigation', { name: 'Resources' });
  const links = await resources
    .getByRole('link')
    .evaluateAll((items) => items.map((item) => ({ url: item.href, label: item.textContent })));
  assert.deepEqual(
    links.map(({ label }) => label),
    ['Articles', 'GitHub', 'Privacy', 'Font licensing', 'Security'],
  );
  assert.deepEqual(
    links.map(({ url }) => url),
    [
      'articles/',
      'https://github.com/sutharjay1/typeover',
      'privacy/',
      'font-licensing/',
      'security/',
    ].map((slug) => new URL(slug, landing).href),
  );
  for (const { url, label } of links.slice(2)) {
    for (const path of [new URL('index.html', url).href, url.replace(/\/$/, '.html')]) {
      await page.goto(path);
      assert.deepEqual(await positions(), home);
      assert.equal(await resources.locator('[aria-current="page"]').innerText(), label);
      assert.equal(
        await page.locator('.rail .brand').evaluate((link) => link.href),
        new URL('./', landing).href,
      );
      assert.equal(await page.locator('main h1').count(), 1);
    }
  }
});

test('the footer dot follows hover and focus and returns to the current page', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1694, height: 1023 } });
  await page.goto(`${landing}#capture`);
  const articles = page.locator('.rail-footer .articles-link');
  const github = page.locator('.rail-footer .github');
  await articles.hover();
  await articles.locator('.nav-dot').waitFor();
  await page.mouse.move(0, 0);
  await page.locator('.nav-dot').waitFor({ state: 'detached' });

  await page.goto(new URL('privacy/index.html', landing).href);
  const selected = page.locator('.rail-footer [aria-current="page"]');
  assert.equal(await selected.innerText(), 'Privacy');

  await articles.hover();
  assert.equal(
    await articles.evaluate((link) => getComputedStyle(link).textDecorationLine),
    'none',
  );
  await articles.locator('.nav-dot').waitFor();
  assert.equal(await page.locator('.nav-dot').count(), 1);
  await page.mouse.move(0, 0);
  await selected.locator('.nav-dot').waitFor();

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await articles.focus();
  await page.keyboard.press('Tab');
  const dot = github.locator('.nav-dot');
  assert.equal(await dot.evaluate((el) => el.getAnimations().length), 0);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await dot.isHidden());
});

test('the site ships the animated brand without the logo gallery', async (t) => {
  for (const path of ['logo/', 'logo.html', 'logo-studies.css', 'logo-studies.js']) {
    assert.equal(existsSync(new URL(path, landing)), false, path);
  }
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'no-preference' });
  await page.goto(landing);
  const brand = page.locator('.brand');
  const mark = brand.locator('svg > g');
  const flat = await mark.getAttribute('transform');
  await brand.hover();
  await page.waitForFunction(
    (initial) => document.querySelector('.brand svg > g').getAttribute('transform') !== initial,
    flat,
  );
  await page.mouse.move(0, 0);
  await page.waitForFunction(
    (initial) => document.querySelector('.brand svg > g').getAttribute('transform') === initial,
    flat,
  );
});
