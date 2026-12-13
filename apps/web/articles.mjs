// SPDX-License-Identifier: GPL-3.0-or-later
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { escapeHtml as esc, library } from './search.mjs';

const slugPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Shared date for the launch collection. New entries can override it with their own timestamp.
const published = '2026-12-13T22:45:00+05:30';

export async function loadArticles(dir) {
  const articles = [];
  const seen = new Set();
  for (const name of ['fonts', 'design', 'css']) {
    const entries = JSON.parse(await readFile(join(dir, `${name}.json`), 'utf8'));
    for (const entry of entries) {
      const { slug, body, before, after, font, url } = entry;
      if (
        !slugPattern.test(slug) ||
        seen.has(slug) ||
        !url.startsWith('https://') ||
        body.length !== 3 ||
        !before ||
        !after ||
        before === after ||
        /[{}<>@]|url\s*\(/i.test(before + after)
      ) {
        throw new Error(`Invalid or duplicate article: ${slug}`);
      }
      seen.add(slug);
      if (name === 'fonts' || font) {
        if (!font || !slugPattern.test(font)) throw new Error(`Missing font for ${slug}`);
        for (const ext of ['woff2', 'txt'])
          await access(join(dir, '../public/specimens', `${font}.${ext}`));
      }
      articles.push({ published, ...entry });
    }
  }
  return articles.sort((a, b) => b.published.localeCompare(a.published));
}

const arrow =
  '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" aria-hidden="true"><path d="M2 8h11m-5-5 5 5-5 5"/></svg>';

function row(article, base) {
  const glyph =
    article.font && base === './'
      ? `<span class="type-preview" aria-hidden="true" data-font="${article.font}"></span>`
      : '';
  return `<li><a href="${base}${article.slug}/">${glyph}<span>${esc(article.title)}</span>${arrow}</a></li>`;
}

export function renderIndex(articles) {
  const groups = Object.entries(Object.groupBy(articles, (a) => a.topic));
  const sections = groups.map(
    ([topic, entries]) => `<section data-topic="${esc(topic)}">
    <h2>${esc(topic)}<span>${entries.length}</span></h2>
    <ul>${entries.map((a) => row(a, './')).join('')}</ul>
  </section>`,
  );
  return `<div class="journal directory">
    <header>
      <div class="heading"><h1>${library}</h1>
      <a href="../rss.xml" aria-label="RSS feed"><svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="3" cy="13" r="1" fill="currentColor"/><path d="M2 7a7 7 0 0 1 7 7M2 2a12 12 0 0 1 12 12"/></svg>RSS</a></div>
      <p>Choose a typeface, fine-tune spacing or test a CSS rule. Every article lets you compare styles on your own text.</p>
      <div class="filters" role="search" hidden>
        <label><svg width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><circle cx="7" cy="7" r="5"/><path d="m11 11 4 4"/></svg>
        <input type="search" placeholder="Search ${articles.length} articles" aria-label="Search articles"></label>
        <select aria-label="Filter by topic"><option value="">All topics</option>
        ${groups.map(([topic]) => `<option>${esc(topic)}</option>`).join('')}</select>
      </div>
      <div class="results" hidden><span role="status"></span><button type="button">Clear filters</button></div>
    </header>
    ${sections.join('\n')}
  </div>`;
}

function specimen(article) {
  const { font, sample, before, after } = article;
  const family = after.match(/font-family:\s*["']?([^"',;]+)/i)?.[1].trim();
  if (font && !/^[A-Za-z0-9 -]+$/.test(family ?? ''))
    throw new Error(`Invalid font family ${article.slug}`);
  const code = `${after.trim().replace(/;$/, '').split(/;\s*/).join(';\n')};`;
  return `${font ? `<style>@font-face{font-family:"${family}";src:url("../../specimens/${font}.woff2") format("woff2");font-weight:400;font-display:swap}</style>` : ''}
  <figure class="specimen" aria-label="Compare styles">
    <div class="sample"><span>Before</span><div style="${esc(before)}">${esc(sample)}</div></div>
    <div class="sample"><span>${font ? esc(family) : 'After'}</span><div style="${esc(after)}">${esc(sample)}</div></div>
    <div class="try-type" hidden>
      <input aria-label="Try your own text" maxlength="160" placeholder="Try your own text" autocomplete="off" spellcheck="false">
      <button type="button" disabled>Reset</button>
    </div>
  </figure>
  <details class="recipe"><summary>View CSS</summary>
    <pre><code>${esc(code)}</code></pre><button type="button" aria-live="polite" hidden>Copy CSS</button>
    ${font ? `<p>Load the font before using this rule. This sample uses the Latin subset at weight 400. <a href="../../specimens/${font}.txt">Font license</a></p>` : ''}
  </details>`;
}

export function renderArticle(article, articles) {
  const { title, summary, topic, body, tip, source, url, published } = article;
  const siblings = articles.filter((a) => a.topic === topic);
  const i = siblings.indexOf(article);
  const related = [...siblings.slice(i + 1), ...siblings.slice(0, i)].slice(0, 3);
  const date = new Date(published).toLocaleDateString('en-US', {
    dateStyle: 'medium',
    timeZone: 'Asia/Kolkata',
  });
  return `<article class="journal guide">
    <header>
      <div class="byline"><a href="../">Articles</a><span aria-hidden="true">/</span>${esc(topic)}<time datetime="${published}">${date}</time></div>
      <h1>${esc(title)}</h1>
      <p>${esc(summary)}</p>
    </header>
    ${specimen(article)}
    <div class="copy">
      ${body.map((text) => `<p>${esc(text)}</p>`).join('')}
      <aside><h2>Try this</h2><p>${esc(tip)}</p></aside>
      <p class="reference">Further reading · <a href="${esc(url)}">${esc(source)} ↗</a></p>
    </div>
    <section><h2>More on ${esc(topic.toLowerCase().replace('css', 'CSS'))}</h2>
    <ul>${related.map((a) => row(a, '../')).join('')}</ul></section>
    <div class="end-links"><a href="../">All articles</a><a href="../../#playground">Try Typeover ${arrow}</a></div>
  </article>`;
}
