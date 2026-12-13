// SPDX-License-Identifier: GPL-3.0-or-later
// Minimal static-site build for Typeover's landing page, articles and resources.
//
// Keep asset links relative so local previews also work under a project subpath.

import { execSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadArticles, renderArticle, renderIndex } from './articles.mjs';
import { articlePath, description, discovery, escapeHtml, head, library } from './search.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const contentDir = join(here, 'content');
const outDir = join(here, 'dist');
const extensionDir = join(here, '../extension');
const releaseAssets = join(extensionDir, 'public');

const REPO_URL = 'https://github.com/sutharjay1/typeover';

/** @type {{ slug: string, title: string, source: string }[]} */
export const pages = [
  { slug: 'privacy', title: 'Privacy', source: 'privacy.md' },
  { slug: 'font-licensing', title: 'Font licensing', source: 'font-licensing.md' },
  { slug: 'security', title: 'Security', source: 'security.md' },
];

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

function layout({ title, content, base = './', current, landing = false, article, summary }) {
  const journal = current === 'articles';
  const path = landing ? '/' : article ? articlePath(article) : current ? `/${current}/` : null;
  const excerpt = summary ?? (landing ? description : title);
  const resources = pages.map(({ slug, title }) => {
    const active = slug === current ? ' aria-current="page"' : '';
    return `<a class="hit-area" href="${base}${slug}/"${active}>${escapeHtml(title)}</a>`;
  });
  const values = {
    logo,
    title: escapeHtml(title),
    description: escapeHtml(excerpt),
    head: head({ path, title, description: excerpt, article }),
    articleLink: `<a class="hit-area articles-link" href="${base}articles/"${journal ? ' aria-current="page"' : ''}>Articles</a>`,
    journalAssets: journal
      ? `<link rel="stylesheet" href="${base}assets/articles.css">
  <script defer src="${base}articles.js"></script>`
      : '',
    base,
    home: landing ? '' : base,
    resources: resources.join('\n        '),
    demoAssets: landing
      ? `<link rel="preload" href="./fonts/barlow-condensed-600.woff2" as="font" type="font/woff2" crossorigin>
  <script defer src="./demo.js"></script>`
      : '',
    content: landing || journal ? content : `<article class="resource">${content}</article>`,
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

function downloadLink({ label, archive }) {
  return `<a class="button" href="./downloads/${escapeHtml(archive)}" download>Download ${label} ZIP</a>`;
}

async function landingPage(downloads) {
  const landing = await readFile(join(contentDir, 'landing.html'), 'utf8');
  const content = downloads.length
    ? landing
        .replace(
          '<!-- install-summary -->',
          'Download and unzip the unsigned ZIP for your browser.',
        )
        .replace(
          '<!-- release-downloads -->',
          `<div class="downloads">${downloads.map(downloadLink).join('')}</div>`,
        )
    : landing
        .replace(
          '<!-- install-summary -->',
          'Run <code>pnpm build</code> to create separate folders for Chrome and Firefox.',
        )
        .replace(
          '<!-- build-guide -->',
          `<a class="text-link" href="${REPO_URL}/blob/main/docs/BUILD.md">Build guide <span aria-hidden="true">↗</span></a>`,
        );
  return layout({ title: 'Typeover · Copy typography across tabs', content, landing: true });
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
  await copyFile(join(here, 'static/articles.css'), join(assets, 'articles.css'));
  const downloads = await prepareDownloads();
  await Promise.all([
    writeFile(join(outDir, 'index.html'), await landingPage(downloads), 'utf8'),
    copyFile(join(releaseAssets, 'fonts/inter-latin.woff2'), join(assets, 'inter-latin.woff2')),
    copyFile(join(releaseAssets, 'fonts/Inter-OFL.txt'), join(assets, 'Inter-OFL.txt')),
  ]);

  for (const { slug, title, source } of pages) {
    const markdown = await readFile(join(contentDir, source), 'utf8');
    const content = markdownToHtml(markdown);
    // Keep both clean URLs and the .html links used by store listings.
    const render = (base) =>
      layout({
        title: `${title} — Typeover`,
        current: slug,
        summary: markdown.split(/\n{2,}/)[1].trim(),
        base,
        content,
      });
    await mkdir(join(outDir, slug), { recursive: true });
    await writeFile(join(outDir, `${slug}.html`), render('./'), 'utf8');
    await writeFile(join(outDir, slug, 'index.html'), render('../'), 'utf8');

    // Write legacy redirects only on case-sensitive filesystems.
    const legacy = slug.toUpperCase();
    if (!existsSync(join(outDir, legacy))) {
      const redirect = (base) =>
        `<!doctype html><title>${title}</title><script>location.replace("${base}${slug}/" + location.search + location.hash)</script><a href="${base}${slug}/">${title}</a>`;
      await mkdir(join(outDir, legacy));
      await writeFile(join(outDir, legacy, 'index.html'), redirect('../'));
      await writeFile(join(outDir, `${legacy}.html`), redirect('./'));
    }
  }

  const articles = await loadArticles(contentDir);
  const journal = join(outDir, 'articles');
  await mkdir(journal);
  await writeFile(
    join(journal, 'index.html'),
    layout({
      title: `${library} — Typeover`,
      summary:
        'Compare typefaces, try CSS on your own text and solve everyday typography problems with live examples.',
      base: '../',
      current: 'articles',
      content: renderIndex(articles),
    }),
  );
  for (const article of articles) {
    const dir = join(journal, article.slug);
    await mkdir(dir);
    await writeFile(
      join(dir, 'index.html'),
      layout({
        title: `${article.title} — Typeover`,
        summary: article.summary,
        article,
        base: '../../',
        current: 'articles',
        content: renderArticle(article, articles),
      }),
    );
  }
  for (const [name, data] of Object.entries(discovery(pages, articles))) {
    await writeFile(join(outDir, name), data);
  }
  await writeFile(
    join(outDir, '404.html'),
    layout({
      title: 'Page not found',
      base: '/',
      content: '<h1>Page not found</h1><p><a href="/">Return to Typeover</a></p>',
    }),
    'utf8',
  );

  console.log(`built ${pages.length + articles.length + 2} pages to ${outDir}`);
}

await build();
