// SPDX-License-Identifier: GPL-3.0-or-later
// Minimal static-site build for Typeover's landing + legal pages.
//
// Keep asset links relative so local previews also work under a project subpath.

import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const contentDir = join(here, 'content');
const outDir = join(here, 'dist');
const extensionDir = join(here, '../extension');
const releaseAssets = join(extensionDir, 'public');

const REPO_URL = 'https://github.com/sutharjay1/typeover';

/** @type {{ slug: string, title: string, source: string }[]} */
export const pages = [
  { slug: 'source', title: 'Source', source: 'source.html' },
  { slug: 'privacy', title: 'Privacy', source: 'privacy.md' },
  { slug: 'font-licensing', title: 'Font licensing', source: 'font-licensing.md' },
  { slug: 'security', title: 'Security', source: 'security.md' },
];

function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Inline Markdown: **bold**, *italic*, [text](url), all on already-escaped text. */
function renderInline(text) {
  let html = escapeHtml(text);
  html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_match, label, url) => {
    const safeUrl = escapeHtml(url);
    return `<a href="${safeUrl}">${label}</a>`;
  });
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  return html;
}

/** A tiny Markdown-to-HTML converter covering headings, paragraphs, and bullet lists. */
function markdownToHtml(markdown) {
  const blocks = markdown.trim().split(/\n{2,}/);
  const html = blocks.map((block) => {
    if (block.startsWith('## ')) {
      return `<h2>${renderInline(block.slice(3).trim())}</h2>`;
    }
    if (block.startsWith('# ')) {
      return `<h1>${renderInline(block.slice(2).trim())}</h1>`;
    }
    const lines = block.split('\n').map((line) => line.trim());
    if (lines.every((line) => line.startsWith('- '))) {
      const items = lines.map((line) => `<li>${renderInline(line.slice(2).trim())}</li>`).join('');
      return `<ul>${items}</ul>`;
    }
    return `<p>${renderInline(lines.join(' '))}</p>`;
  });
  return html.join('\n');
}

const template = await readFile(join(contentDir, 'layout.html'), 'utf8');
const logo = await readFile(join(here, 'public/logo.svg'), 'utf8');

function layout({ title, content, base = './', current, landing = false }) {
  const resources = pages.map(({ slug, title }) => {
    const active = slug === current ? ' aria-current="page"' : '';
    return `<a class="hit-area" href="${base}${slug}/"${active}>${escapeHtml(title)}</a>`;
  });
  const values = {
    logo,
    title: escapeHtml(title),
    description: landing
      ? 'Copy fonts, sizes, and spacing from one website and preview them on another with Typeover for Chrome and Firefox.'
      : escapeHtml(content.match(/<p>(.*?)<\/p>/s)?.[1].replace(/<[^>]*>/g, '') ?? title),
    base,
    home: landing ? '' : base,
    resources: resources.join('\n        '),
    demoAssets: landing
      ? `<link rel="preload" href="./fonts/barlow-condensed-600.woff2" as="font" type="font/woff2" crossorigin>
  <script defer src="./demo.js"></script>`
      : '',
    content: landing ? content : `<article class="resource">${content}</article>`,
  };
  return template.replace(/{{(\w+)}}/g, (_, key) => values[key]);
}

async function prepareDownloads() {
  if (!process.argv.includes('--downloads')) return [];
  const { version } = JSON.parse(await readFile(join(extensionDir, 'package.json'), 'utf8'));
  const target = join(outDir, 'downloads');
  await mkdir(target, { recursive: true });
  const downloads = [];
  for (const [browser, label] of [
    ['chrome', 'Chrome'],
    ['firefox', 'Firefox'],
    ['sources', 'Source'],
  ]) {
    const archive = `typeover-${version}-${browser}.zip`;
    await copyFile(join(extensionDir, '.output', archive), join(target, archive));
    downloads.push({ label, archive });
  }
  return downloads;
}

function downloadLink({ label, archive }, base) {
  return `<a class="button" href="${base}downloads/${escapeHtml(archive)}" download>Download ${label} ZIP</a>`;
}

async function landingPage(downloads) {
  const landing = await readFile(join(contentDir, 'landing.html'), 'utf8');
  const content = downloads.length
    ? landing
        .replace(
          '<!-- install-summary -->',
          'Download the unsigned ZIP for your browser. Unzip it first for Chrome.',
        )
        .replace(
          '<!-- release-downloads -->',
          `<div class="downloads">${downloads.map((item) => downloadLink(item, './')).join('')}</div>`,
        )
    : landing
        .replace(
          '<!-- install-summary -->',
          'Build both extension packages with <code>pnpm build</code>. Each browser uses a separate package.',
        )
        .replace(
          '<!-- build-guide -->',
          `<a class="text-link" href="${REPO_URL}/blob/main/docs/BUILD.md">Build guide <span aria-hidden="true">↗</span></a>`,
        );
  return layout({ title: 'Typeover — Copy typography across tabs', content, landing: true });
}

async function build() {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  await cp(join(here, 'public'), outDir, { recursive: true });
  const assets = join(outDir, 'assets');
  await mkdir(assets, { recursive: true });
  execSync('pnpm exec tailwindcss -i static/landing.css -o dist/assets/landing.css --minify', {
    cwd: here,
  });
  const downloads = await prepareDownloads();
  await Promise.all([
    writeFile(join(outDir, 'index.html'), await landingPage(downloads), 'utf8'),
    copyFile(join(releaseAssets, 'fonts/inter-latin.woff2'), join(assets, 'inter-latin.woff2')),
    copyFile(join(releaseAssets, 'fonts/Inter-OFL.txt'), join(assets, 'Inter-OFL.txt')),
    copyFile(join(releaseAssets, 'icon/32.png'), join(assets, 'typeover-32.png')),
  ]);

  const sourceZip = downloads.find(({ label }) => label === 'Source');
  for (const { slug, title, source } of pages) {
    const file = await readFile(join(contentDir, source), 'utf8');
    const body = source.endsWith('.md') ? markdownToHtml(file) : file;
    // Keep both clean URLs and the .html links used by store listings.
    const render = (base) =>
      layout({
        title: `${title} — Typeover`,
        current: slug,
        base,
        content: body
          .replaceAll('{{repo}}', REPO_URL)
          .replace('<!-- source-download -->', sourceZip ? downloadLink(sourceZip, base) : ''),
      });
    await mkdir(join(outDir, slug), { recursive: true });
    await writeFile(join(outDir, `${slug}.html`), render('./'), 'utf8');
    await writeFile(join(outDir, slug, 'index.html'), render('../'), 'utf8');

    // GitHub Pages is case-sensitive. Never overwrite the real pages on macOS.
    const legacy = slug.toUpperCase();
    if (!existsSync(join(outDir, legacy))) {
      const redirect = (base) =>
        `<!doctype html><title>${title}</title><script>location.replace("${base}${slug}/" + location.search + location.hash)</script><a href="${base}${slug}/">${title}</a>`;
      await mkdir(join(outDir, legacy));
      await writeFile(join(outDir, legacy, 'index.html'), redirect('../'));
      await writeFile(join(outDir, `${legacy}.html`), redirect('./'));
    }
  }

  await writeFile(
    join(outDir, '404.html'),
    layout({
      title: 'Page not found',
      content: '<h1>Page not found</h1><p><a href="./">Return to Typeover</a></p>',
    }),
    'utf8',
  );

  const studies = await readFile(join(contentDir, 'logo.html'), 'utf8');
  const renderStudies = (base) => studies.replaceAll('{{base}}', base).replace('{{logo}}', logo);
  await mkdir(join(outDir, 'logo'), { recursive: true });
  await writeFile(join(outDir, 'logo.html'), renderStudies('./'));
  await writeFile(join(outDir, 'logo/index.html'), renderStudies('../'));

  console.log(`built ${pages.length + 2} pages to ${outDir}`);
}

await build();
