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
};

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
