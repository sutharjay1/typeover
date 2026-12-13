// SPDX-License-Identifier: GPL-3.0-or-later
// Run with node scripts/render-brand.mjs after editing either SVG or the wordmark.
import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const web = 'apps/web/public';
const extension = 'apps/extension/public';
const svg = await readFile(`${web}/logo.svg`, 'utf8');
const favicon = await readFile(`${web}/favicon.svg`, 'utf8');
const inter = await readFile(`${extension}/fonts/inter-latin.woff2`, 'base64');
const browser = await chromium.launch({ args: ['--mute-audio'] });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  await page.setContent(`<style>body{margin:0}svg{display:block}</style>${favicon}`);
  const icon = page.locator('svg');
  for (const size of [16, 32, 48, 64, 128, 180]) {
    const path =
      { 64: `${web}/favicon.png`, 180: `${web}/apple-touch-icon.png` }[size] ??
      `${extension}/icon/${size}.png`;
    await icon.evaluate((node, width) => node.setAttribute('width', width), size);
    await icon.screenshot({ path, omitBackground: true });
  }

  await page.setContent(`<style>
    @font-face{font-family:Inter;src:url(data:font/woff2;base64,${inter});font-weight:100 900}
    body{margin:0}
    main{display:flex;align-items:center;justify-content:center;gap:32px;height:630px;
      background:#131713;
      color:#eeeae5;font:580 100px/1 Inter;letter-spacing:-6px}
    svg{display:block}
  </style>${svg}`);
  const logo = page.locator('svg');
  await logo.evaluate((node) => node.setAttribute('width', '512'));
  await logo.screenshot({ path: `${web}/logo.png`, omitBackground: true });
  await logo.evaluate((node) => {
    const main = document.createElement('main');
    node.setAttribute('width', '116');
    main.append(node, 'Typeover');
    document.body.append(main);
  });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${web}/og.png` });
} finally {
  await browser.close();
}
