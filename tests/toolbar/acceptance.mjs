// SPDX-License-Identifier: GPL-3.0-or-later
// biome-ignore-all lint/suspicious/noUndeclaredEnvVars: run directly with Node, outside Turborepo.
import { deepStrictEqual, notDeepStrictEqual, ok } from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { server } from '../server.mjs';
import { startChrome } from './chrome.mjs';
import { startFirefox } from './firefox.mjs';
import { waitFor } from './shared.mjs';

const artifacts = resolve(process.env.TYPEOVER_SCREENSHOTS ?? 'test-results/toolbar');
const extensionBuild = (browser) =>
  fileURLToPath(new URL(`../../apps/extension/.output/${browser}-mv3`, import.meta.url));
const targets = process.argv.slice(2);
if (targets.some((target) => target !== 'chrome' && target !== 'firefox')) {
  throw new Error('Usage: node tests/toolbar/acceptance.mjs [chrome|firefox]');
}
const selected = (target) => targets.length === 0 || targets.includes(target);
const profiles = await mkdtemp(join(tmpdir(), 'typeover-toolbar-'));

function pageStyles() {
  return Array.from(document.querySelectorAll('body, h1, p, #pixel-probe')).map((element) => {
    const style = getComputedStyle(element);
    const { x, y, width, height } = element.getBoundingClientRect();
    return {
      family: style.fontFamily,
      size: style.fontSize,
      weight: style.fontWeight,
      leading: style.lineHeight,
      tracking: style.letterSpacing,
      color: style.color,
      x,
      y,
      width,
      height,
    };
  });
}

function popupLayout() {
  const bounds = (selector) => {
    const node = document.querySelector(selector);
    const { x, y, width, height } = node.getBoundingClientRect();
    return [x, y, width, height];
  };
  return {
    app: bounds('#app'),
    copy: bounds('#copy'),
    apply: bounds('#apply'),
    revert: bounds('#revert'),
  };
}

async function popupShot(popup, name, suffix) {
  const png = await popup.screenshot();
  await writeFile(join(artifacts, `${name}-popup-${suffix}.png`), png);
  const layout = await popup.read(`(${popupLayout.toString()})()`);
  ok(layout.app[2] > 300 && layout.app[2] < 480, 'Popup has a compact visible width.');
  return layout;
}

async function waitForPreview(popup, label) {
  await waitFor(async () => {
    const state = await popup.read(`({
      busy: document.querySelector('#app').getAttribute('aria-busy'),
      applied: document.querySelector('#tab-state').textContent,
      feedback: document.querySelector('#message').textContent,
    })`);
    if (state.applied === 'Preview active') return true;
    if (state.busy === 'false' && state.feedback) throw new Error(`${label}: ${state.feedback}`);
    return false;
  }, label);
}

async function verify(name, app, origin) {
  const source = app.page;
  const target = await app.newPage();
  await target.goto(`${origin}/icon-preserve-material/`);
  await target.evaluate(() => document.fonts.ready.then(() => true));
  const original = await target.evaluate(pageStyles);
  const originalPixels = await target.screenshot();

  const sourceOrigin = origin.replace('127.0.0.1', 'localhost');
  await source.goto(`${sourceOrigin}/toolbar-source/`);
  const sourcePopup = await app.openPopup(source);
  const initial = await popupShot(sourcePopup, name, 'empty');
  await sourcePopup.click('#copy');
  await waitFor(
    () => sourcePopup.read("Boolean(document.querySelector('#role-list dt'))"),
    `${name} shows copied roles`,
  );
  const copiedHost = await sourcePopup.read("document.querySelector('#source-host').textContent");
  deepStrictEqual(copiedHost, new URL(sourceOrigin).host);
  await popupShot(sourcePopup, name, 'copied');
  await sourcePopup.close();

  // A distinct tab already exists. Closing the source must not invalidate
  // the copied styles or its optional session font data.
  await source.close();

  const preview = await app.openPopup(target);
  await preview.click('#apply');
  await waitForPreview(preview, `${name} shows the applied preview`);
  const applied = await popupShot(preview, name, 'applied');
  await preview.close();
  await target.evaluate(() => document.fonts.ready.then(() => true));
  const newStyles = await target.evaluate(pageStyles);
  const appliedPixels = await target.screenshot();
  notDeepStrictEqual(newStyles, original, 'Apply changes sampled typography.');
  ok(newStyles[0].family.includes('serif'), 'Preview uses the copied serif stack.');
  ok(!appliedPixels.equals(originalPixels), 'Apply changes rendered pixels.');

  const originalIcon = original.find((style) => style.family.includes('Material Icons'));
  const resultingIcon = newStyles.find((style) => style.family.includes('Material Icons'));
  ok(originalIcon && resultingIcon, 'Original and applied icon face are both present.');
  // Surrounding text reflows as its baseline changes. Compare the glyph's
  // own computed styles and size during Apply, then all geometry on Revert.
  const glyph = ({ x: _x, y: _y, ...metrics }) => metrics;
  deepStrictEqual(glyph(resultingIcon), glyph(originalIcon), 'Icon preserves styling and size.');

  const revertPopup = await app.openPopup(target);
  await revertPopup.click('#revert');
  await waitFor(
    () => revertPopup.read("document.querySelector('#revert').hidden"),
    `${name} resets the popup after Revert`,
  );
  await revertPopup.close();
  await target.evaluate(() => document.fonts.ready.then(() => true));
  deepStrictEqual(
    await target.evaluate(pageStyles),
    original,
    'Revert restores all sampled styles.',
  );
  await target.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
      ),
  );
  const restoredPixels = await target.screenshot();
  await writeFile(join(artifacts, `${name}-before.png`), originalPixels);
  await writeFile(join(artifacts, `${name}-after.png`), appliedPixels);
  await writeFile(join(artifacts, `${name}-reverted.png`), restoredPixels);
  ok(
    restoredPixels.equals(originalPixels),
    'Revert restores the original screenshot byte-for-byte.',
  );

  await target.goto(name === 'chrome' ? 'chrome://settings/' : 'about:addons');
  const restricted = await app.openPopup(target);
  await waitFor(
    () => restricted.read("document.querySelector('#app').getAttribute('aria-busy') === 'false'"),
    `${name} explains why the browser page is restricted`,
  );
  ok(await restricted.read("document.querySelector('#copy').disabled"));
  ok(await restricted.read("document.querySelector('#apply').disabled"));
  ok(
    await restricted.read(
      "/website|localhost/i.test(document.querySelector('#message').textContent)",
    ),
  );
  await restricted.close();

  console.log(
    `${app.version}: real toolbar Copy → Apply → Revert, icon preservation, restricted page,`,
  );
  console.log('source-tab closure, and exact per-browser screenshot restoration passed.');
  return { initial, applied };
}

async function checks(name, start, origin) {
  const browser = await start();
  try {
    return await verify(name, browser, origin);
  } finally {
    await browser.close();
  }
}

try {
  await mkdir(artifacts, { recursive: true });
  await new Promise((ready) => server.listen(0, '127.0.0.1', ready));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const results = {};
  if (selected('chrome')) {
    const binary = process.env.TYPEOVER_CHROME;
    if (!binary) throw new Error('Set TYPEOVER_CHROME to a recent Chrome for Testing executable.');
    results.chrome = await checks(
      'chrome',
      () => startChrome(binary, extensionBuild('chrome'), join(profiles, 'chrome')),
      origin,
    );
  }
  if (selected('firefox')) {
    results.firefox = await checks(
      'firefox',
      () =>
        startFirefox(
          process.env.TYPEOVER_GECKODRIVER ?? 'geckodriver',
          process.env.TYPEOVER_FIREFOX,
          extensionBuild('firefox'),
        ),
      origin,
    );
  }
  for (const [name, layout] of Object.entries(results)) {
    await writeFile(join(artifacts, `layout-${name}.json`), `${JSON.stringify(layout, null, 2)}\n`);
  }
  if (results.chrome && results.firefox) {
    await writeFile(join(artifacts, 'layout.json'), `${JSON.stringify(results, null, 2)}\n`);
    for (const state of ['initial', 'applied']) {
      for (const item of Object.keys(results.chrome[state])) {
        const a = results.chrome[state][item];
        const b = results.firefox[state][item];
        ok(
          a.every((value, index) => Math.abs(value - b[index]) <= 1),
          `${state} ${item} geometry differs between Chrome (${a}) and Firefox (${b}).`,
        );
      }
    }
    console.log('Popup geometry matches across browsers to within one CSS pixel.');
  }
} finally {
  await new Promise((resolve) => server.close(resolve));
  await rm(profiles, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
}
