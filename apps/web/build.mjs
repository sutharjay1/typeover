// SPDX-License-Identifier: GPL-3.0-or-later
// Minimal static-site build for Typeover's landing + legal pages.
//
// No generator, no dependencies — the whole site is a landing page plus
// three short Markdown documents, which does not earn a build tool. This
// script renders Markdown to static HTML with an inline stylesheet. The
// output needs no client-side JavaScript to be read.
//
// No hosting root is confirmed yet (private repo; a custom domain is only a
// "check availability" item in SPEC, and no CNAME exists). GitHub Pages may
// end up serving this as a project page under a subpath (e.g.
// /typeover/) rather than at a domain root, so every internal link below is
// relative — it must resolve correctly under both a domain root and a
// project subpath.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const contentDir = join(here, 'content');
const outDir = join(here, 'dist');

const REPO_URL = 'https://github.com/sutharjay1/typeover';

/** @type {{ slug: string, title: string, source: string }[]} */
const pages = [
  { slug: 'PRIVACY', title: 'Privacy', source: 'privacy.md' },
  { slug: 'FONT-LICENSING', title: 'Font Licensing', source: 'font-licensing.md' },
  { slug: 'SECURITY', title: 'Security', source: 'security.md' },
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

const style = `
  :root {
    color-scheme: light;
    --bg: #ffffff;
    --fg: #17181a;
    --fg-muted: #5b5f66;
    --border: #e6e6e6;
    --accent: #e8590c;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--fg);
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Inter, Roboto, Helvetica, Arial, sans-serif;
    line-height: 1.6;
  }
  main {
    max-width: 640px;
    margin: 0 auto;
    padding: 4rem 1.5rem 6rem;
  }
  h1 {
    font-size: 1.75rem;
    margin: 0 0 0.5rem;
    letter-spacing: -0.01em;
  }
  h2 {
    font-size: 1.15rem;
    margin: 2rem 0 0.5rem;
  }
  p { margin: 0 0 1rem; }
  ul { margin: 0 0 1rem; padding-left: 1.25rem; }
  li { margin: 0.25rem 0; }
  a {
    color: var(--accent);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  a:hover { text-decoration: none; }
  .lede {
    color: var(--fg-muted);
    font-size: 1.05rem;
    margin: 0 0 2rem;
  }
  nav.links {
    margin-top: 2.5rem;
    padding-top: 1.5rem;
    border-top: 1px solid var(--border);
    font-size: 0.9rem;
  }
  nav.links a { color: var(--fg-muted); margin-right: 1.25rem; }
  footer {
    margin-top: 3rem;
    padding-top: 1.5rem;
    border-top: 1px solid var(--border);
    font-size: 0.85rem;
    color: var(--fg-muted);
  }
`.trim();

function layout({ title, bodyHtml }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Typeover</title>
<style>${style}</style>
</head>
<body>
<main>
${bodyHtml}
<footer>
  <a href="${REPO_URL}">Source on GitHub</a>
</footer>
</main>
</body>
</html>
`;
}

// Each legal page is written to two locations at different depths relative
// to the site root — `PAGE.html` (depth 0, alongside index.html) and
// `PAGE/index.html` (depth 1) — so the URL is stable whether it's linked as
// `/PRIVACY` or `/PRIVACY.html`. Internal links must be relative (see the
// header comment), and relative paths differ by depth, so `depth` picks the
// right number of `../` hops back to the site root.
function siteLinks(depth) {
  const up = depth === 0 ? '' : '../';
  return {
    home: depth === 0 ? './' : '../',
    privacy: `${up}PRIVACY/`,
    fontLicensing: `${up}FONT-LICENSING/`,
    security: `${up}SECURITY/`,
  };
}

function legalPageHtml(page, contentHtml, depth) {
  const links = siteLinks(depth);
  const body = `${contentHtml}
<nav class="links">
  <a href="${links.home}">Home</a>
  <a href="${links.privacy}">Privacy</a>
  <a href="${links.fontLicensing}">Font Licensing</a>
  <a href="${links.security}">Security</a>
</nav>`;
  return layout({ title: page.title, bodyHtml: body });
}

// Always rendered at the site root (index.html and the 404.html fallback),
// so it always uses depth 0.
function indexHtml() {
  const links = siteLinks(0);
  const body = `<h1>Typeover</h1>
<p class="lede">Copy the typography from any website and try it on your own — live, in the browser.</p>
<nav class="links">
  <a href="${links.privacy}">Privacy</a>
  <a href="${links.fontLicensing}">Font Licensing</a>
  <a href="${links.security}">Security</a>
</nav>`;
  return layout({ title: 'Typeover', bodyHtml: body });
}

async function build() {
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  await writeFile(join(outDir, 'index.html'), indexHtml(), 'utf8');

  for (const page of pages) {
    const markdown = await readFile(join(contentDir, page.source), 'utf8');
    const contentHtml = markdownToHtml(markdown);
    // Written both as PAGE.html (direct link target) and PAGE/index.html
    // (clean-URL target), so the privacy URL is stable regardless of which
    // form the store listing and GitHub Pages end up serving. Rendered
    // separately per location (depth 0 vs depth 1) since their relative
    // links back to the site root differ.
    await writeFile(join(outDir, `${page.slug}.html`), legalPageHtml(page, contentHtml, 0), 'utf8');
    const pageDir = join(outDir, page.slug);
    await mkdir(pageDir, { recursive: true });
    await writeFile(join(pageDir, 'index.html'), legalPageHtml(page, contentHtml, 1), 'utf8');
  }

  // GitHub Pages 404 fallback: same as home so a stray path doesn't dead-end.
  await writeFile(join(outDir, '404.html'), indexHtml(), 'utf8');

  console.log(`built ${pages.length + 1} pages to ${outDir}`);
}

await build();
