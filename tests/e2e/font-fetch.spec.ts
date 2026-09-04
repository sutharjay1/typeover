// SPDX-License-Identifier: GPL-3.0-or-later
// M3-1 end-to-end: drive the real font fetch, from a real content script, in a
// real Chromium, against a real HTTP server. `pnpm test:e2e -g "font fetch"` is
// this task's verification command, so every test title here contains the
// phrase.
//
// ---------------------------------------------------------------------------
// Why this has to be an e2e at all
// ---------------------------------------------------------------------------
//
// Every interesting property of M3-1 is a property of the BROWSER, not of the
// code: whether a cross-origin response is released to a page-origin request,
// what a CORS refusal looks like from script, whether a redirect keeps the
// grant, whether the second fetch of a font the page already loaded goes to
// the network. A unit test with a fake `Response` can assert none of those. It
// also cannot run in the right place: the fetch must happen in the content
// script's isolated world, which is the only context that inherits the page's
// CORS grant (SPEC §6.4) — `page.evaluate` runs in the main world and would be
// testing something else entirely.
//
// ---------------------------------------------------------------------------
// What makes these assertions non-vacuous
// ---------------------------------------------------------------------------
//
// The standing rule on this project, from the M2-7 review: when a test asserts
// something is ABSENT or FAILED, check that it would have been present or have
// succeeded otherwise. Two mechanisms carry that here.
//
//   1. Every success asserts the EXACT byte length of the fixture font, read
//      off disk at test time, and its `wOF2` magic number. A fetch that
//      returned zero bytes, an opaque response, or an HTML error page fails
//      all three. This is deliberate: an earlier e2e in this repo passed with
//      the feature it tested completely disabled.
//   2. The CORS-refusal test's control is the SAME FILE, byte for byte, at a
//      URL that differs only in the response header. `cdn-assets/` and
//      `assets/` hold identical copies of one 340-byte font; the server sends
//      `Access-Control-Allow-Origin: *` on the first and nothing on the
//      second. So "the refusal is the CORS header, not the file, the path, the
//      port or the extension being broken" is an experiment, not an assertion.
//
// Cross-origin is real, not simulated: `http://localhost:4173` and
// `http://127.0.0.1:4173` are different origins served by one
// `tests/server.mjs` process, and Chromium applies genuine CORS between them.
// The content script's `matches` list is untouched — it still covers only
// `*://*.example.com/*` and `http://localhost:4173/*` (SPEC §6.6 keeps
// `host_permissions` empty), which is precisely why the control fetch below
// runs FROM a localhost page rather than from a 127.0.0.1 one.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Worker } from '@playwright/test';
import { expect, test } from './extension';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The fixture font, read off disk so the length assertions cannot drift from it. */
const FONT_BYTES = readFileSync(`${here}../fixtures/assets/typeover-test-sans.woff2`);
const FONT_BYTE_LENGTH = FONT_BYTES.byteLength;
/** `wOF2`, in the lower-case space-separated form the report uses. */
const WOFF2_MAGIC = [...FONT_BYTES.subarray(0, 4)]
  .map((byte) => byte.toString(16).padStart(2, '0'))
  .join(' ');

const SAME_ORIGIN = 'http://localhost:4173';
/** A different origin, same process. Stands in for a font CDN. */
const CDN_ORIGIN = 'http://127.0.0.1:4173';

/** Served with `Access-Control-Allow-Origin: *` — the fonts.gstatic.com posture. */
const CORS_GRANTED_FONT = `${CDN_ORIGIN}/cdn-assets/typeover-test-sans.woff2`;
/** The identical bytes, served with no CORS header at all. */
const CORS_REFUSED_FONT = `${CDN_ORIGIN}/assets/typeover-test-sans.woff2`;
/** The identical bytes again, same-origin, where CORS is not in play. */
const SAME_ORIGIN_FONT = `${SAME_ORIGIN}/assets/typeover-test-sans.woff2`;

type FontFetchReport = {
  byteLength: number;
  finalUrl: string;
  redirected: boolean;
  leadingBytesHex: string;
};

type FontFetchResponse =
  | { type: 'font/fetch-response'; ok: true; report: FontFetchReport }
  | { type: 'font/fetch-response'; ok: false; failure: { kind: string; message: string } }
  | { type: 'error'; error: { code: string; message: string } };

/**
 * Ask every tab to fetch `url` and return the responses that came back.
 *
 * Broadcast rather than aimed at a tab id, for the reason capture.spec.ts
 * already records: without the `tabs` permission (which this extension does
 * not have and must not acquire for a test's convenience) `chrome.tabs.query`
 * does not populate `url`, so there is nothing to match on. A tab with no
 * content script rejects with "Could not establish connection", which is the
 * negative signal rather than an error.
 *
 * The arrow body is serialised and runs INSIDE the service worker — which is
 * the point of using it: the worker can only ask the content script to fetch,
 * it cannot fetch the font itself. Doing so is what SPEC §6.4 and
 * FONT-LICENSING.md forbid.
 */
async function fetchFromAllTabs(background: Worker, url: string): Promise<FontFetchResponse[]> {
  return background.evaluate(async (fontUrl) => {
    const tabs = await chrome.tabs.query({});
    const responses: unknown[] = [];
    for (const tab of tabs) {
      if (tab.id === undefined) continue;
      try {
        responses.push(
          await chrome.tabs.sendMessage(tab.id, { type: 'font/fetch-request', url: fontUrl }),
        );
      } catch {
        // No content script in this tab — expected for every tab but the
        // fixture one, and not a failure.
      }
    }
    return responses;
  }, url) as Promise<FontFetchResponse[]>;
}

async function fetchFont(background: Worker, url: string): Promise<FontFetchResponse> {
  // The content script registers its listener at `document_idle`; `goto`
  // resolving on `load` can very slightly precede that, so poll rather than
  // asking once and blaming the fetcher for a race in the harness.
  let responses: FontFetchResponse[] = [];
  await expect
    .poll(
      async () => {
        responses = await fetchFromAllTabs(background, url);
        return responses.length;
      },
      { message: `no tab answered a font/fetch-request for ${url}` },
    )
    .toBe(1);

  const [response] = responses;
  if (response === undefined) throw new Error('unreachable: poll asserted one response');
  return response;
}

/** Assert a response is a success carrying the fixture font's real bytes. */
function expectFixtureFont(response: FontFetchResponse, finalUrl: string): FontFetchReport {
  if (response.type !== 'font/fetch-response') {
    throw new Error(`expected a font/fetch-response, got ${JSON.stringify(response)}`);
  }
  if (!response.ok) {
    throw new Error(`font fetch failed: ${response.failure.kind} — ${response.failure.message}`);
  }
  // All three, every time. A zero-byte body, an opaque response and an HTML
  // error page each fail at least one of them, and any of those three is what
  // a silently broken fetcher would produce.
  expect(response.report.byteLength).toBe(FONT_BYTE_LENGTH);
  expect(response.report.leadingBytesHex).toBe(WOFF2_MAGIC);
  expect(response.report.finalUrl).toBe(finalUrl);
  return response.report;
}

test('font fetch retrieves a same-origin self-hosted webfont from the page that loads it', async ({
  page,
  background,
}) => {
  await page.goto('/self-hosted-webfont/');

  const response = await fetchFont(background, SAME_ORIGIN_FONT);

  const report = expectFixtureFont(response, SAME_ORIGIN_FONT);
  expect(report.redirected).toBe(false);
});

test('font fetch retrieves a cross-origin CDN webfont the page was granted', async ({
  page,
  background,
}) => {
  // The Google-Fonts-shaped case: the font file lives on a different origin
  // that answers `Access-Control-Allow-Origin: *`, exactly as fonts.gstatic.com
  // does. See tests/fixtures/cdn-webfont/index.html for what this stands in for
  // and, just as importantly, what it does not prove about Google specifically.
  await page.goto('/cdn-webfont/');
  // The page's own load first, so the fetch below genuinely reuses the grant
  // the page relied on rather than establishing a fresh, unrelated one.
  await page.evaluate(() => document.fonts.ready);
  expect(
    await page.evaluate(() => document.fonts.check('16px "Typeover CDN Sans"')),
    'the fixture page did not load its own cross-origin webfont; the fetch below would prove nothing about reusing its grant',
  ).toBe(true);

  const response = await fetchFont(background, CORS_GRANTED_FONT);

  const report = expectFixtureFont(response, CORS_GRANTED_FONT);
  expect(report.redirected).toBe(false);
});

test('font fetch degrades to a typed failure when a CDN refuses CORS, and does not throw', async ({
  page,
  background,
}) => {
  await page.goto('/cdn-webfont/');

  const refused = await fetchFont(background, CORS_REFUSED_FONT);

  // The acceptance criterion is "degrades to the next fallback rung, not an
  // error". Concretely that means: a `font/fetch-response`, not a
  // `{ type: 'error' }` protocol failure and not a hang; `ok: false` with a
  // kind from the closed set; and a sentence a user could be shown.
  expect(refused.type).toBe('font/fetch-response');
  if (refused.type !== 'font/fetch-response') return;
  expect(refused.ok).toBe(false);
  if (refused.ok) return;
  expect(refused.failure.kind).toBe('network-or-cors');
  expect(refused.failure.message.length).toBeGreaterThan(0);
  // The reason must not be a rung-4 verdict dressed up as one: nothing in this
  // response says "family name only". That decision belongs to the transfer
  // driver after rungs 2 and 3 have been tried.
  expect(JSON.stringify(refused)).not.toContain('family-name-only');

  // THE CONTROL, and the reason this test is not vacuous. The refusal above
  // must be the missing CORS header and nothing else — not a typo in the path,
  // not the wrong port, not a fetcher that fails on everything. The same 340
  // bytes are served at a URL that differs only by that header, and they come
  // back intact.
  const granted = await fetchFont(background, CORS_GRANTED_FONT);
  expectFixtureFont(granted, CORS_GRANTED_FONT);

  // And the identical file is fetchable same-origin too, which rules out
  // "127.0.0.1 is simply unreachable from this browser".
  const sameOrigin = await fetchFont(background, SAME_ORIGIN_FONT);
  expectFixtureFont(sameOrigin, SAME_ORIGIN_FONT);
});

test('font fetch follows a redirect and reports where the bytes actually came from', async ({
  page,
  background,
}) => {
  await page.goto('/cdn-webfont/');

  const sameOriginHop = await fetchFont(
    background,
    `${SAME_ORIGIN}/redirect-assets/typeover-test-sans.woff2`,
  );
  const sameOriginReport = expectFixtureFont(sameOriginHop, SAME_ORIGIN_FONT);
  // `redirected` and `finalUrl` are what stop a caller from recording the
  // requested URL as the source of bytes that came from somewhere else.
  expect(sameOriginReport.redirected).toBe(true);

  // The interesting hop: same-origin request, cross-origin destination. The
  // CORS check applies to the FINAL response, so this succeeds only because
  // the CDN stand-in grants it — following a redirect cannot smuggle us past a
  // grant, which is the property that makes `redirect: 'follow'` safe to keep.
  const crossOriginHop = await fetchFont(
    background,
    `${SAME_ORIGIN}/redirect-assets/cross-origin.woff2`,
  );
  const crossOriginReport = expectFixtureFont(crossOriginHop, CORS_GRANTED_FONT);
  expect(crossOriginReport.redirected).toBe(true);
});

test('font fetch reports a 404 and an empty body as typed failures, not as bytes', async ({
  page,
  background,
}) => {
  await page.goto('/cdn-webfont/');

  const missing = await fetchFont(background, `${SAME_ORIGIN}/assets/nothing-here.woff2`);
  expect(missing.type).toBe('font/fetch-response');
  if (missing.type !== 'font/fetch-response' || missing.ok) {
    throw new Error(`expected a failure, got ${JSON.stringify(missing)}`);
  }
  expect(missing.failure.kind).toBe('http-status');
  expect(missing.failure.message).toContain('404');

  // Same 404, cross-origin, on a server that sends no CORS header on its error
  // responses — and it comes back as `network-or-cors`, NOT `http-status`.
  // That is correct and worth pinning rather than filing as a defect: the
  // browser never releases a cross-origin response the CORS check rejected, so
  // script cannot see its status at all. The status is only readable when the
  // grant exists, and a fetcher that claimed otherwise would be inventing
  // information. This is also why `network-or-cors` cannot be split into
  // "refused" and "unreachable" — see fonts/fetch.ts.
  const missingCrossOrigin = await fetchFont(background, `${CDN_ORIGIN}/assets/nothing-here.woff2`);
  if (missingCrossOrigin.type !== 'font/fetch-response' || missingCrossOrigin.ok) {
    throw new Error(`expected a failure, got ${JSON.stringify(missingCrossOrigin)}`);
  }
  expect(missingCrossOrigin.failure.kind).toBe('network-or-cors');

  // A 200 with nothing in it. Refused rather than passed on as a zero-byte
  // success, because a zero-byte success is indistinguishable from a blocked
  // response at every layer above the fetcher.
  const empty = await fetchFont(background, `${CDN_ORIGIN}/cdn-assets/empty.woff2`);
  if (empty.type !== 'font/fetch-response' || empty.ok) {
    throw new Error(`expected a failure, got ${JSON.stringify(empty)}`);
  }
  expect(empty.failure.kind).toBe('empty-body');
});

test('font fetch of a font the page already loaded is served from the cache, not the network', async ({
  page,
  request,
  background,
}) => {
  // SPEC §6.4: "Re-fetching from that same page context hits the browser cache
  // and succeeds under the same rules the page itself relied on." A cache hit
  // is invisible from the client — the response looks identical either way —
  // so the only honest way to assert it is to ask the server whether it saw a
  // second request. tests/server.mjs counts requests per path.
  //
  // This fixture page and this font file are used by no other test, so the
  // delta below cannot be raced by a parallel worker, and a delta (rather than
  // an absolute count) survives a CI retry.
  const fontUrl = `${CDN_ORIGIN}/cdn-assets/cached.woff2`;
  const countRequests = async (): Promise<number> => {
    const response = await request.get(
      `${SAME_ORIGIN}/__requests?path=${encodeURIComponent('/cdn-assets/cached.woff2')}`,
    );
    return ((await response.json()) as { count: number }).count;
  };

  await page.goto('/cdn-webfont/cached.html');
  await page.evaluate(() => document.fonts.ready);
  expect(
    await page.evaluate(() => document.fonts.check('16px "Typeover Cached CDN Sans"')),
    'the fixture page did not load its own webfont, so there is nothing cached to hit',
  ).toBe(true);

  const before = await countRequests();
  expect(before, 'the page should have fetched the font exactly once').toBeGreaterThan(0);

  const response = await fetchFont(background, fontUrl);

  // Both halves are load-bearing. Real bytes came back AND the server saw no
  // additional request, which together mean they came from the cache. Either
  // one alone would be satisfiable by a fetcher that did nothing.
  expectFixtureFont(response, fontUrl);
  expect(
    await countRequests(),
    'the content script re-fetch reached the network instead of the cache',
  ).toBe(before);
});
