// SPDX-License-Identifier: GPL-3.0-or-later
export const site = 'https://typeover.sutharjay.com';
export const description =
  'Copy fonts, sizes, and spacing from one tab and preview them in another. Typeover is a browser extension for Chrome and Firefox.';
export const library = 'Typography articles';
export const articlePath = ({ slug }) => `/articles/${slug}/`;
const image = `${site}/og.png?v=isometric`;
const publisher = { '@type': 'Organization', name: 'Typeover', url: `${site}/` };

export function escapeHtml(text) {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function head({ path, title, description, article }) {
  if (!path) return '<meta name="robots" content="noindex, follow">';
  const url = site + path;
  const graph = [];
  if (path === '/') {
    graph.push(
      { '@type': 'WebSite', name: 'Typeover', url, description, publisher },
      {
        '@type': 'SoftwareApplication',
        name: 'Typeover',
        url,
        description,
        image,
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Windows, macOS, Linux',
        softwareRequirements: 'Chrome or Firefox',
        offers: { '@type': 'Offer', price: '0', priceCurrency: 'USD' },
        creator: { '@type': 'Person', name: 'Jay Suthar', url: 'https://x.com/sutharjay0' },
      },
    );
  } else {
    const trail = [['Typeover', `${site}/`]];
    if (article) trail.push([library, `${site}/articles/`]);
    trail.push([article?.title ?? title.split(' — ')[0], url]);
    graph.push({
      '@type': 'BreadcrumbList',
      itemListElement: trail.map(([name, item], i) => ({
        '@type': 'ListItem',
        position: i + 1,
        name,
        item,
      })),
    });
    if (article) {
      graph.push({
        '@type': 'BlogPosting',
        url,
        mainEntityOfPage: url,
        headline: article.title,
        description,
        articleSection: article.topic,
        datePublished: article.published,
        author: publisher,
        publisher,
        image,
        inLanguage: 'en',
        citation: article.url,
      });
    } else {
      graph.push({
        '@type': path === '/articles/' ? 'CollectionPage' : 'WebPage',
        name: title,
        url,
        description,
        publisher,
      });
    }
  }
  const json = JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }).replaceAll(
    '<',
    '\\u003c',
  );
  return `<link rel="canonical" href="${url}">
  <meta name="robots" content="index, follow, max-image-preview:large">
  <meta property="og:url" content="${url}">
  <meta property="og:type" content="${article ? 'article' : 'website'}">
  ${article ? `<meta property="article:published_time" content="${article.published}">` : ''}
  <script type="application/ld+json">${json}</script>`;
}

function rss(articles) {
  const items = articles.map((article) => {
    const url = site + articlePath(article);
    return `<item>
      <title>${escapeHtml(article.title)}</title>
      <link>${url}</link>
      <guid>${url}</guid>
      <pubDate>${new Date(article.published).toUTCString()}</pubDate>
      <category>${escapeHtml(article.topic)}</category>
      <description>${escapeHtml(article.summary)}</description>
    </item>`;
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Typeover — ${library}</title>
    <link>${site}/articles/</link>
    <atom:link href="${site}/rss.xml" rel="self" type="application/rss+xml"/>
    <description>Practical guides to choosing fonts, typesetting interfaces and writing CSS.</description>
    <language>en</language>
    ${items.join('\n    ')}
  </channel>
</rss>
`;
}

export function discovery(pages, articles) {
  const paths = [
    '/',
    ...pages.map((page) => `/${page.slug}/`),
    '/articles/',
    ...articles.map(articlePath),
  ];
  const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${paths.map((path) => `  <url><loc>${site}${path}</loc></url>`).join('\n')}
</urlset>
`;
  const robots = `User-agent: *
User-agent: Googlebot
User-agent: Bingbot
User-agent: OAI-SearchBot
User-agent: Claude-SearchBot
User-agent: PerplexityBot
Allow: /

Sitemap: ${site}/sitemap.xml
`;
  const intro = `# Typeover

> ${description}

[Try the demo](${site}/#playground) or [get Typeover for Chrome or Firefox](${site}/#install).
The preview is temporary. Revert restores the original styles. Font availability and licensing can affect the result.

## Project

- [Source and build instructions](https://github.com/sutharjay1/typeover)
${pages.map((page) => `- [${page.title}](${site}/${page.slug}/)`).join('\n')}
- [${library}](${site}/articles/)
- [RSS](${site}/rss.xml)
- [Sitemap](${site}/sitemap.xml)
- [Full text of all guides](${site}/llms-full.txt)
`;
  const topics = Object.entries(Object.groupBy(articles, (a) => a.topic));
  const index = topics
    .map(
      ([topic, group]) =>
        `## ${topic}\n\n${group.map((a) => `- [${a.title}](${site}${articlePath(a)})`).join('\n')}`,
    )
    .join('\n\n');
  const full = articles
    .map(
      (a) => `## [${a.title}](${site}${articlePath(a)})

${a.summary}

${a.body.join('\n\n')}

Example: ${a.sample}
Before: ${a.before}
After: ${a.after}

${a.tip}

[${a.source}](${a.url})`,
    )
    .join('\n\n');
  return {
    'robots.txt': robots,
    'sitemap.xml': sitemap,
    'rss.xml': rss(articles),
    'llms.txt': `${intro}\n${index}\n`,
    'llms-full.txt': `${intro}\n${full}\n`,
  };
}
