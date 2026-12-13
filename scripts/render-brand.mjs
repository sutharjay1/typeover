// SPDX-License-Identifier: GPL-3.0-or-later
// Run with node scripts/render-brand.mjs after editing the icons, hover animation or wordmark.
// Pass --gif to also render the looping social card with FFmpeg.
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';

const web = 'apps/web/public';
const extension = 'apps/extension/public';
const svg = await readFile(`${web}/logo.svg`, 'utf8');
const favicon = await readFile(`${web}/favicon.svg`, 'utf8');
const inter = await readFile(`${extension}/fonts/inter-latin.woff2`, 'base64');
const theme = await readFile('apps/theme.css', 'utf8');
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

  await page.setContent(`<style>body{margin:0}svg{display:block;width:512px}</style>${svg}`);
  await page.locator('svg').screenshot({ path: `${web}/logo.png`, omitBackground: true });

  // Capture the site's settled hover pose with the eyes open.
  await page.clock.install({ time: 0 });
  await page.clock.pauseAt(1000);
  await page.setContent(`<style>
    ${theme.replace('@theme static', ':root')}
    @font-face{font-family:Inter;src:url(data:font/woff2;base64,${inter});font-weight:100 900}
    body{margin:0}
    main{display:flex;align-items:center;justify-content:center;gap:32px;height:630px;
      background:#131713;
      color:#eeeae5;font:580 100px/1 Inter;letter-spacing:-6px}
    svg{display:block;width:116px;overflow:visible}
  </style><main class="brand"><span class="brand-mark"></span>Typeover</main>`);
  await page.addScriptTag({ path: `${web}/brand.js` });
  await page.evaluate(() => document.fonts.ready);
  await page.locator('.brand').hover();
  await page.clock.runFor(1500);
  await page.screenshot({ path: `${web}/og.png` });
  if (process.argv.includes('--gif')) await renderGif(page);
} finally {
  await browser.close();
}

// Start on the settled pose so a still preview shows the full mark.
async function renderGif(page) {
  const frames = await mkdtemp(join(tmpdir(), 'typeover-og-'));
  try {
    const brand = page.locator('.brand');
    for (let i = 0; i < 80; i++) {
      if (i === 12) await brand.dispatchEvent('pointerleave');
      if (i === 47) await brand.dispatchEvent('pointerenter');
      await page.clock.runFor(40);
      // CSS animation time is independent of Playwright's JS clock.
      const wink = Math.max(0, 1 - Math.abs(i - 65) / 3);
      await page.locator('rect:last-child').evaluate((eye, amount) => {
        eye.style.transformBox = 'fill-box';
        eye.style.transformOrigin = 'center';
        eye.style.transform = `scaleY(${1 - 0.88 * amount})`;
      }, wink);
      await page.screenshot({ path: join(frames, `${i}.png`) });
    }
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-y',
      '-framerate',
      '25',
      '-i',
      join(frames, '%d.png'),
      '-filter_complex',
      'split[a][b];[a]palettegen[p];[b][p]paletteuse=dither=none:diff_mode=rectangle',
      '-loop',
      '0',
      `${web}/og.gif`,
    ]);
  } finally {
    await rm(frames, { recursive: true, force: true });
  }
}
