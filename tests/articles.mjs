// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { loadArticles } from '../apps/web/articles.mjs';
import { articlePath, escapeHtml, site } from '../apps/web/search.mjs';

const dist = new URL('../apps/web/dist/', import.meta.url);
const read = (path) => readFile(new URL(path, dist), 'utf8');
const articles = await loadArticles(fileURLToPath(new URL('../content/', dist)));

test('Each published article has one static page, canonical URL, RSS item and sitemap entry', async () => {
  const index = await read('articles/index.html');
  const rss = await read('rss.xml');
  const sitemap = await read('sitemap.xml');
  const llms = await read('llms.txt');
  const full = await read('llms-full.txt');
  assert.ok((await read('robots.txt')).includes(`Sitemap: ${site}/sitemap.xml`));
  assert.match(await read('404.html'), /content="noindex, follow"/);
  assert.ok(articles.length >= 150);
  for (const key of ['title', 'slug', 'summary', 'sample']) {
    assert.equal(new Set(articles.map((a) => a[key])).size, articles.length, key);
  }
  const urls = articles.map((a) => site + articlePath(a));
  const links = (html, tag) =>
    [...html.matchAll(new RegExp(`<${tag}>(.*?)</${tag}>`, 'g'))].map((m) => m[1]);
  assert.deepEqual(links(rss, 'guid'), urls);
  assert.deepEqual(
    links(sitemap, 'loc').sort(),
    [
      ...urls,
      ...['/', '/privacy/', '/security/', '/font-licensing/', '/articles/'].map(
        (path) => site + path,
      ),
    ].sort(),
  );
  for (const article of articles) {
    const url = site + articlePath(article);
    const html = await read(`articles/${article.slug}/index.html`);
    assert.ok(index.includes(`href="./${article.slug}/"`), url);
    assert.ok(llms.includes(url) && full.includes(url), url);
    assert.ok(html.includes(`<link rel="canonical" href="${url}">`), url);
    assert.ok(html.includes(`<meta property="og:url" content="${url}">`), url);
    assert.ok(html.includes(`<h1>${escapeHtml(article.title)}</h1>`), url);
    assert.doesNotMatch(html, /noindex|\{\{\w+\}\}/);
    for (const p of article.body) assert.ok(html.includes(escapeHtml(p)), url);
    const data = JSON.parse(html.match(/<script type="application\/ld\+json">(.*?)<\/script>/)[1]);
    const post = data['@graph'].find((node) => node['@type'] === 'BlogPosting');
    assert.equal(post.url, url);
    assert.equal(post.headline, article.title);
    assert.equal(post.description, article.summary);
    assert.ok(Number.isFinite(Date.parse(post.datePublished)));
  }
});

test('A reader can filter, clear, compare and reset on mobile and desktop', async (t) => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const width of [320, 1280]) {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    await page.goto(new URL('articles/index.html', dist).href);
    const search = page.getByRole('searchbox');
    const rows = page.locator('li:visible');
    await page.locator('.type-preview').first().getByText('Aa').waitFor({ timeout: 4000 });
    await search.fill('no such font xxx');
    assert.equal(await rows.count(), 0);
    await page.getByRole('button', { name: 'Clear filters' }).click();
    assert.equal(await rows.count(), articles.length);
    const article = articles.find((a) => a.font === 'work-sans');
    await page.getByRole('combobox').selectOption({ label: article.topic });
    await search.fill(article.title);
    assert.equal(await rows.count(), 1);
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    );
    await page.goto(new URL(`articles/${article.slug}/index.html`, dist).href);
    await page.evaluate(() => document.fonts.ready);
    const samples = page.locator('.sample div');
    const input = page.getByRole('textbox', { name: 'Try your own text' });
    const custom = 'Look <here> & compare 123';
    await input.fill(custom);
    assert.deepEqual(await samples.allTextContents(), [custom, custom]);
    await page.getByRole('button', { name: 'Reset' }).click();
    assert.deepEqual(await samples.allTextContents(), [article.sample, article.sample]);
    await page.locator('summary').click();
    assert.match(await page.locator('.recipe code').textContent(), /Work Sans/);
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
      ),
    );
    assert.equal(await page.locator('.articles-link .nav-dot').count(), 1);
    await page.close();
  }
});
