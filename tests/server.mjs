#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Tiny, zero-dependency static file server for the Playwright e2e fixture
// pages (M0-13). Serves tests/fixtures/ over http://localhost:<port> (not
// file://) so CSP enforcement and webfont loading behave the way they would
// on a real site. Playwright's `webServer` config starts this automatically
// before the e2e suite runs (see playwright.config.ts) and reuses it if one
// is already listening on the port.
//
// Uses only Node built-ins (node:http, node:fs, node:path) - no runtime
// dependency is added anywhere by this file.

import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const FIXTURES_ROOT = resolve(here, 'fixtures');
const PORT = Number(process.env.PORT ?? 4173);

/** @type {Record<string, string>} */
const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  // M4-3: the icon-preservation fixtures need fonts with real glyph coverage
  // at real icon codepoints, and those are generated as bare TrueType by
  // scripts/make-icon-test-fonts.mjs (see that file for why they are
  // synthesised rather than vendored, and why the format is TTF).
  '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

// Fixtures that need response headers beyond the content type, keyed by
// their top-level fixture directory name. The strict-csp fixture is the one
// the brief calls out explicitly: it must be a real HTTP response header
// (not just a <meta http-equiv>) so the browser enforces it the way it
// would on a real site.
/** @type {Record<string, Record<string, string>>} */
const EXTRA_HEADERS = {
  'strict-csp': {
    'Content-Security-Policy': "font-src 'self'",
  },
  // M1-1 spike fix round 1 (finding I4a): the most common real-world CSP
  // shape — a `default-src` catch-all with no explicit `font-src` — was
  // untested by the original spike. See tests/fixtures/default-src-csp/.
  'default-src-csp': {
    'Content-Security-Policy': "default-src 'self'",
  },
  // M1-1 spike fix round 1 (finding I4b): isolates "font-src present but
  // missing data:" from "a CSP is present at all" by allowing data: fonts
  // explicitly. See tests/fixtures/permissive-csp/.
  'permissive-csp': {
    'Content-Security-Policy': "font-src 'self' data:",
  },
  // M3-5: the shape every site that itself uses a third-party font CDN sends
  // (`font-src 'self' https://fonts.gstatic.com`), with the local
  // cross-origin stand-in in gstatic's place. `data:` is absent, so rung 1 is
  // blocked here while rung 2 is allowed — the mirror image of
  // `permissive-csp` above, and the case that shows the two rungs fail
  // independently rather than together. See tests/fixtures/font-cdn-csp/.
  'font-cdn-csp': {
    'Content-Security-Policy': "font-src 'self' http://127.0.0.1:4173",
  },
  // M3-5: same font-src allowance, but `default-src 'self'` now covers
  // style-src, so a cross-origin STYLESHEET is blocked while the font file it
  // would have named is not. Isolates rung 2's first CSP hurdle (fetching
  // fonts.googleapis.com's CSS) from its second (fetching gstatic's binary),
  // which rung 1 does not have at all. See tests/fixtures/import-style-csp/.
  'import-style-csp': {
    'Content-Security-Policy': "default-src 'self'; font-src 'self' http://127.0.0.1:4173",
  },
  // M3-1: the CORS-PERMITTING font CDN. Stands in for fonts.gstatic.com,
  // which answers `access-control-allow-origin: *` on its font files — that
  // header, and nothing else, is what makes a cross-origin webfont loadable
  // by a page and re-fetchable by a content script running in it.
  //
  // Cross-origin is real here, not simulated: `http://127.0.0.1:4173` and
  // `http://localhost:4173` are different origins served by this one process,
  // so a fixture page on `localhost` fetching from `127.0.0.1` is a genuine
  // cross-origin request that Chromium subjects to real CORS.
  //
  // The `Cache-Control` overrides the `no-store` default below (this object is
  // spread last) so that a font the fixture page has already loaded is
  // actually in the HTTP cache when the content script re-fetches it — the
  // property SPEC §6.4 relies on, and something the default would make
  // untestable.
  'cdn-assets': {
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'public, max-age=300',
  },
};

// M3-1: redirect routes, for the "a font URL 302s somewhere else" case that
// real CDNs produce constantly. Keyed by exact request pathname.
/** @type {Record<string, string>} */
const REDIRECTS = {
  // Same-origin hop.
  '/redirect-assets/typeover-test-sans.woff2': '/assets/typeover-test-sans.woff2',
  // Cross-origin hop, to the CORS-permitting stand-in CDN. `fetch` applies the
  // CORS check at EVERY hop, so this only succeeds because the final response
  // carries the header — which is exactly the property under test.
  '/redirect-assets/cross-origin.woff2':
    'http://127.0.0.1:4173/cdn-assets/typeover-test-sans.woff2',
};

// M3-1: how many times each pathname has been served, readable at
// `/__requests?path=...`. A cache HIT is invisible from the client side — the
// response looks identical whether it came from the network or the disk cache
// — so the only honest way to assert "the re-fetch did not go to the network"
// is to ask the server whether it saw a second request.
/** @type {Map<string, number>} */
const requestCounts = new Map();

/**
 * @param {string} path
 * @returns {string}
 */
function contentTypeFor(path) {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

export const server = createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error(err);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('Internal server error');
  });
});

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
async function handleRequest(req, res) {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  let pathname = decodeURIComponent(url.pathname);

  // Read-only introspection, before anything is counted, so asking the
  // question never changes the answer.
  if (pathname === '/__requests') {
    const path = url.searchParams.get('path') ?? '';
    res
      .writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        // Same-process, different-origin reads (127.0.0.1 vs localhost) have
        // to be allowed for a test to ask about either origin's traffic.
        'Access-Control-Allow-Origin': '*',
      })
      .end(JSON.stringify({ path, count: requestCounts.get(path) ?? 0 }));
    return;
  }

  // M4-5: a navigation that is STARTED and never replaces the document. A 204
  // is the cleanest way to produce one — the browser begins the navigation and
  // then keeps the current page, exactly as a link to a download does.
  //
  // WHAT IT IS EVIDENCE FOR, stated carefully because the first version of this
  // comment got it backwards. It is NOT the reason the applied-CSS cleanup
  // listens for `status: 'complete'` rather than `status: 'loading'` — a
  // transition that fires NO events cannot be a reason to prefer one event name
  // over another, and `apply/revert.ts` DECISION 3 says so explicitly after the
  // measurement contradicted an earlier draft that claimed exactly this.
  //
  // What it actually pins is that Chromium emits no `tabs.onUpdated` events at
  // all for an aborted navigation, so the transition that would be the most
  // dangerous for any event-shape cleanup rule never reaches the listener. That
  // is only a claim if there is a real aborted navigation to measure, which is
  // why this route exists; `tests/e2e/revert.spec.ts` asserts it.
  if (pathname === '/__no-content') {
    res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
    return;
  }

  requestCounts.set(pathname, (requestCounts.get(pathname) ?? 0) + 1);

  const redirectTo = REDIRECTS[pathname];
  if (redirectTo !== undefined) {
    res
      .writeHead(302, {
        Location: redirectTo,
        'Cache-Control': 'no-store',
        // The redirect response itself is subject to CORS when the request is
        // cross-origin, so it needs the header too — a CDN that redirects
        // sends one on both hops.
        'Access-Control-Allow-Origin': '*',
      })
      .end();
    return;
  }

  if (pathname.endsWith('/')) pathname += 'index.html';

  const filePath = normalize(join(FIXTURES_ROOT, pathname));
  if (!filePath.startsWith(FIXTURES_ROOT)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' }).end('Forbidden');
    return;
  }

  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
    return;
  }

  const [firstSegment] = pathname.split('/').filter(Boolean);
  const extraHeaders = (firstSegment && EXTRA_HEADERS[firstSegment]) ?? {};

  const body = await readFile(filePath);
  res.writeHead(200, {
    'Content-Type': contentTypeFor(filePath),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

// Only listen when run directly (`node tests/server.mjs`), not when
// imported - keeps this reusable from a test file if ever needed.
if (import.meta.url === `file://${process.argv[1]}`) {
  server.listen(PORT, () => {
    console.log(`fixture server listening on http://localhost:${PORT}`);
  });
}
