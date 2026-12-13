// SPDX-License-Identifier: GPL-3.0-or-later
// Run with node scripts/render-brand.mjs after editing the vector or wordmark.
import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';

const web = 'apps/web/public';
const extension = 'apps/extension/public';
const svg = await readFile(`${web}/logo.svg`, 'utf8');
const inter = await readFile(`${extension}/fonts/inter-latin.woff2`, 'base64');
const browser = await chromium.launch({ args: ['--mute-audio'] });
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  await page.setContent(`<style>
    @font-face{font-family:Inter;src:url(data:font/woff2;base64,${inter});font-weight:100 900}
    body{margin:0}
    main{display:flex;align-items:center;justify-content:center;gap:32px;height:630px;
      background:radial-gradient(ellipse 43% 60%,#251b16,#181210);
      color:#e8e0d8;font:580 100px/1 Inter;letter-spacing:-6px}
    svg{display:block}
  </style>${svg}`);
  const logo = page.locator('svg');
  for (const size of [16, 32, 48, 64, 128, 180, 512]) {
    const path =
      { 64: `${web}/favicon.png`, 180: `${web}/apple-touch-icon.png`, 512: `${web}/logo.png` }[
        size
      ] ?? `${extension}/icon/${size}.png`;
    await logo.evaluate((node, width) => node.setAttribute('width', width), size);
    await logo.screenshot({ path, omitBackground: true });
  }
  await page.evaluate(() => {
    const main = document.createElement('main');
    const icon = document.querySelector('svg');
    icon.setAttribute('width', '116');
    main.append(icon, 'Typeover');
    document.body.append(main);
  });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: `${web}/og.png` });
} finally {
  await browser.close();
}
