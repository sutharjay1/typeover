// SPDX-License-Identifier: GPL-3.0-or-later
// M3-5 end-to-end: rung 2 of SPEC §6.4, driven through the real content
// script in a real Chromium. `pnpm test:e2e -g "google fallback"` is this
// task's verification command, so every test title here contains the phrase.
//
// ---------------------------------------------------------------------------
// Why the real network is not used, and what replaces it
// ---------------------------------------------------------------------------
//
// tests/fixtures/google-fonts/index.html has carried a note since M0-13 that
// says it plainly: the e2e suite must stay deterministic and offline, so no
// test may let a live fonts.googleapis.com request decide an outcome. This
// file follows that instruction using the mechanism the note recommends —
// `page.route` — against the REAL production URLs, so the thing under test is
// the URL `@typeover/core` actually builds and not a test-only substitute.
//
// Two things had to be established before this could work, and both were
// measured rather than assumed:
//
//   1. `page.route` DOES intercept a fetch issued by the extension's CONTENT
//      SCRIPT, not only the page's own subresource loads. Verified with a
//      throwaway probe against M3-1's `font/fetch-request` before this file
//      was written: routing `http://127.0.0.1:4173/cdn-assets/…woff2` caught
//      both the page's `@font-face` load and the content script's later
//      re-fetch, and the content script received the fulfilled body.
//   2. The fulfilled responses must carry `access-control-allow-origin: *`,
//      because both hops are genuinely cross-origin from the fixture page.
//      That is what the real endpoints send (measured 2026-09-05), so the
//      stand-in is faithful on the axis that matters.
//
// The route handlers double as the REQUEST COUNTERS this task's second
// acceptance criterion needs ("the network log shows the request only after a
// user action"). A counter that only ever reads zero proves nothing, so every
// zero-assertion below is paired, in the same test, with an action that makes
// the same counter go up.
//
// ---------------------------------------------------------------------------
// What this file covers, and what covers the rest
// ---------------------------------------------------------------------------
//
// Here: that the extension fetches the right URL, only when asked, validates
// what comes back, and that the CSS it produces renders a real font.
//
// NOT here, deliberately:
//
//   - Whether that CSS survives a target page's CSP. It does not, on some
//     shapes, and does where rung 1 does not — measured across an eight-target
//     matrix in docs/spikes/2026-09-google-fonts-csp.md, which injects the
//     same CSS through the production `chrome.scripting.insertCSS` path. That
//     is a browser-behaviour question, not a code question, and it belongs in
//     a spike.
//   - The rung 1 -> 2 -> 3 -> 4 ordering, which is a pure function
//     (`resolveFontTransfer`) with no browser in it and is covered exhaustively
//     in packages/core/src/fonts/resolve.test.ts.
//
// A NOTE ON THE INJECTION BELOW. The extension does not inject: rung 2 returns
// validated CSS and stops, because injection is apply (M4) and, under the
// current permission posture, is not even possible — `chrome.scripting
// .insertCSS` on a tab this extension has no host permission for fails with
// "Cannot access contents of the page", measured, even for an origin in the
// content script's `matches`. So the "does it render" assertion injects the
// returned CSS with `page.addStyleTag`, which is the TEST's act and is
// labelled as such. What that proves is that the CSS this feature produces
// renders the font; what the spike proves is that the same CSS behaves
// identically through the production injection path.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page, Worker } from '@playwright/test';
import { expect, test } from './extension';

const here = fileURLToPath(new URL('.', import.meta.url));

/** The fixture font, served as the body of the stand-in gstatic response. */
const FONT_BYTES = readFileSync(`${here}../fixtures/assets/typeover-test-sans.woff2`);

/**
 * The family under test.
 *
 * `Gelasio` on purpose, and for two reasons. It is in `@typeover/core`'s
 * verified catalogue, so rung 2 will serve it. And it is one of
 * `FREE_SUBSTITUTE_TARGETS` — a family that exists only because Georgia is
 * commercial — so essentially nobody has it installed locally, which is what
 * makes the width comparison below attributable to the loaded font rather than
 * to a system copy. A common name like `Roboto` or `Inter` could be installed
 * on the machine running this and would render either way.
 */
const FAMILY = 'Gelasio';
const WEIGHT = 400;

/** The exact URL `resolveGoogleFontsFace` builds for that face. Written out
 * rather than imported so a change to core's URL shape fails HERE, loudly,
 * instead of being absorbed. */
const EXPECTED_CSS_URL =
  'https://fonts.googleapis.com/css2?family=Gelasio:ital,wght@0,400&display=swap';

/** Where the stand-in stylesheet points. A real `fonts.gstatic.com/s/…` shape. */
const STAND_IN_FONT_URL = 'https://fonts.gstatic.com/s/gelasio/v14/typeover-test-sans.woff2';

/** Shaped like a real CSS2 response: a comment, then a flat `@font-face` block. */
const STAND_IN_CSS = `/* latin */
@font-face {
  font-family: '${FAMILY}';
  font-style: normal;
  font-weight: ${WEIGHT};
  font-display: swap;
  src: url(${STAND_IN_FONT_URL}) format('woff2');
  unicode-range: U+0000-00FF;
}
`;

/** Identical bytes to the fixture font, served with NO CORS header — M3-1's
 * refusal case, reused here to establish "the bytes are unavailable" as a
 * demonstrated fact rather than a premise. */
const CORS_REFUSED_FONT = 'http://127.0.0.1:4173/assets/typeover-test-sans.woff2';

/**
 * The host `fonts.gstatic.com\.evil.example` resolves to once the CSS
 * tokenizer unescapes the backslash. `new URL()` reads the same string as host
 * `fonts.gstatic.com` — two parsers, two answers, and the browser's is the one
 * that ships.
 */
const ESCAPED_HOST = 'fonts.gstatic.com.evil.example';

/** A `src` whose host is split by a CSS escape. Written with an explicit
 * backslash so it is visible in the source rather than hidden in an escape of
 * this file's own. */
const ESCAPED_SRC_TOKEN = String.raw`url(https://fonts.gstatic.com\.evil.example/pwn.woff2)`;

const PROBE_TEXT = 'ABCABCABCABCABC';
/** Metrically far from the test font's fixed-width rectangle glyphs. NOT
 * `monospace` — the M1-1 spike's harness recorded a false negative from that
 * choice, because the two happen to have near-identical advance widths. */
const FALLBACK_STACK = "'Georgia', 'Liberation Serif', serif";

type Counters = { css: number; font: number; foreign: number; escapedHost: number };

/**
 * Install the stand-in endpoints and return their hit counters.
 *
 * Called BEFORE `page.goto` in every test, so a request fired by page load —
 * which is exactly what the "only after a user action" criterion forbids —
 * would be counted rather than missed.
 */
async function installGoogleRoutes(page: Page, options: { css?: string } = {}): Promise<Counters> {
  const counters: Counters = { css: 0, font: 0, foreign: 0, escapedHost: 0 };

  await page.route('https://fonts.googleapis.com/**', async (route) => {
    counters.css += 1;
    await route.fulfill({
      status: 200,
      contentType: 'text/css; charset=utf-8',
      // What the live endpoint sends. Without it the content script's
      // cross-origin fetch could not read the body at all.
      headers: { 'access-control-allow-origin': '*' },
      body: options.css ?? STAND_IN_CSS,
    });
  });

  await page.route('https://fonts.gstatic.com/**', async (route) => {
    counters.font += 1;
    await route.fulfill({
      status: 200,
      contentType: 'font/woff2',
      // Font loads are CORS-mode regardless of any `crossorigin` attribute;
      // real gstatic answers `*`.
      headers: { 'access-control-allow-origin': '*' },
      body: FONT_BYTES,
    });
  });

  // Nothing should ever reach here. It is routed anyway so that "the
  // sanitiser stopped it" is a MEASUREMENT rather than an inference from the
  // absence of an error.
  await page.route('http://evil.example.invalid/**', async (route) => {
    counters.foreign += 1;
    await route.fulfill({ status: 200, contentType: 'font/woff2', body: FONT_BYTES });
  });

  // The host a CSS escape resolves to. Note this is NOT matched by the
  // gstatic pattern above — that glob requires the `/` straight after
  // `.com` — so a hit here is unambiguously the escape being honoured.
  await page.route(`https://${ESCAPED_HOST}/**`, async (route) => {
    counters.escapedHost += 1;
    await route.fulfill({
      status: 200,
      contentType: 'font/woff2',
      headers: { 'access-control-allow-origin': '*' },
      body: FONT_BYTES,
    });
  });

  return counters;
}

type GoogleResponse =
  | {
      type: 'font/google-response';
      ok: true;
      stylesheet: { url: string; css: string; faceCount: number };
    }
  | {
      type: 'font/google-response';
      ok: false;
      failure: { kind: string; message: string; decidedLocally: boolean };
    }
  | { type: 'error'; error: { code: string; message: string } };

/**
 * Broadcast a message to every tab and return the answers.
 *
 * Broadcast rather than aimed at a tab id, for the reason capture.spec.ts and
 * font-fetch.spec.ts both record: without the `tabs` permission (which this
 * extension does not have and must not acquire for a test's convenience)
 * `chrome.tabs.query` does not populate `url`, so there is nothing to match
 * on. A tab with no content script rejects, which is the negative signal.
 *
 * The arrow body runs INSIDE the service worker, which is the point: the
 * worker asks a content script to do the fetch and cannot do it itself. That
 * is where the request would carry `Origin: chrome-extension://<id>` and
 * identify the installation to Google — see src/fonts/google.ts.
 */
async function sendToAllTabs(background: Worker, message: unknown): Promise<GoogleResponse[]> {
  return background.evaluate(async (payload) => {
    const tabs = await chrome.tabs.query({});
    const responses: unknown[] = [];
    for (const tab of tabs) {
      if (tab.id === undefined) continue;
      try {
        responses.push(await chrome.tabs.sendMessage(tab.id, payload));
      } catch {
        // No content script in this tab — expected for every tab but the
        // fixture one, and not a failure.
      }
    }
    return responses;
  }, message) as Promise<GoogleResponse[]>;
}

/** Ask the one content-script tab for a rung-2 stylesheet. Polls because the
 * content script registers at `document_idle`, which can very slightly follow
 * `goto` resolving on `load`. */
async function requestGoogleFont(
  background: Worker,
  face: { family: string; weight: number; style: 'normal' | 'italic' },
): Promise<GoogleResponse> {
  let responses: GoogleResponse[] = [];
  await expect
    .poll(
      async () => {
        responses = await sendToAllTabs(background, { type: 'font/google-request', ...face });
        return responses.length;
      },
      { message: `no tab answered a font/google-request for ${face.family}` },
    )
    .toBe(1);
  const [response] = responses;
  if (response === undefined) throw new Error('unreachable: poll asserted one response');
  return response;
}

/**
 * Inject `css` and measure whether the family actually painted.
 *
 * THE TEST'S OWN ACT, not the extension's — see the note in the file header.
 * Returns both widths so an assertion can show them, because "the widths
 * differ" is the only signal that cannot be satisfied by the family name
 * merely resolving to the page's fallback.
 */
async function measureRender(
  page: Page,
  css: string,
  family: string,
): Promise<{ target: number; fallback: number; check: boolean; status: string | null }> {
  await page.addStyleTag({
    content: `${css}
#typeover-e2e-target { font-family: '${family}', ${FALLBACK_STACK}; font-size: 40px; white-space: nowrap; position: absolute; top: -9999px; left: -9999px; }
#typeover-e2e-fallback { font-family: ${FALLBACK_STACK}; font-size: 40px; white-space: nowrap; position: absolute; top: -9999px; left: -9999px; }
`,
  });
  return page.evaluate(
    async ({ probeFamily, text }) => {
      for (const id of ['typeover-e2e-target', 'typeover-e2e-fallback']) {
        if (document.getElementById(id) !== null) continue;
        const el = document.createElement('div');
        el.id = id;
        el.textContent = text;
        document.body.appendChild(el);
      }
      await Promise.race([
        document.fonts.ready,
        new Promise((resolve) => {
          setTimeout(resolve, 3000);
        }),
      ]);
      const entry = Array.from(document.fonts).find(
        (face) => face.family.replace(/["']/g, '') === probeFamily,
      );
      const target = document.getElementById('typeover-e2e-target');
      const fallback = document.getElementById('typeover-e2e-fallback');
      return {
        target: target?.getBoundingClientRect().width ?? -1,
        fallback: fallback?.getBoundingClientRect().width ?? -1,
        check: document.fonts.check(`40px "${probeFamily}"`),
        status: entry?.status ?? null,
      };
    },
    { probeFamily: family, text: PROBE_TEXT },
  );
}

test('google fallback renders a Google-hosted family whose bytes could not be fetched', async ({
  page,
  background,
}) => {
  const counters = await installGoogleRoutes(page);
  await page.goto('/self-hosted-webfont/');

  // Step 1: establish that rung 1 really cannot produce bytes here, rather
  // than assuming it. The same 340 bytes are served at a URL with no CORS
  // header, which is M3-1's refusal case; the response is a typed failure and
  // explicitly NOT a rung-4 verdict.
  const bytes = await background.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      if (tab.id === undefined) continue;
      try {
        return await chrome.tabs.sendMessage(tab.id, { type: 'font/fetch-request', url });
      } catch {
        // No content script here.
      }
    }
    return null;
  }, CORS_REFUSED_FONT);
  expect(bytes, 'no tab answered the rung-1 fetch').not.toBeNull();
  expect((bytes as { ok: boolean }).ok, 'rung 1 unexpectedly produced bytes').toBe(false);

  // Step 2: rung 2, for a family that is on Google Fonts.
  const response = await requestGoogleFont(background, {
    family: FAMILY,
    weight: WEIGHT,
    style: 'normal',
  });
  expect(response.type).toBe('font/google-response');
  if (response.type !== 'font/google-response') return;
  if (!response.ok) {
    throw new Error(`rung 2 failed: ${response.failure.kind} — ${response.failure.message}`);
  }

  // The URL is core's, exactly — including the canonical capitalisation the
  // endpoint requires and the `ital,wght` axis form.
  expect(response.stylesheet.url).toBe(EXPECTED_CSS_URL);
  expect(counters.css).toBe(1);
  // The CSS came back through core's sanitiser: rebuilt from the blocks it
  // validated, so the comment in the stand-in response is gone.
  expect(response.stylesheet.faceCount).toBe(1);
  expect(response.stylesheet.css).toContain(STAND_IN_FONT_URL);
  expect(response.stylesheet.css).not.toContain('/* latin */');

  // Step 3: does it actually paint? Three signals, and the width comparison is
  // the one that cannot be satisfied by the family name silently resolving to
  // the page's own fallback.
  const measured = await measureRender(page, response.stylesheet.css, FAMILY);
  expect(measured.check, 'document.fonts.check says the family is not usable').toBe(true);
  expect(measured.status, 'the injected FontFace did not load').toBe('loaded');
  expect(
    Math.abs(measured.target - measured.fallback),
    `the probe rendered at the fallback's width (${measured.target} vs ${measured.fallback}), so the Google font never painted`,
  ).toBeGreaterThan(0.5);

  // And the font binary was fetched from the gstatic stand-in, which is what
  // "loaded from Google Fonts" has to mean.
  expect(counters.font).toBeGreaterThan(0);
  expect(counters.foreign).toBe(0);
});

test('google fallback fires no request until the user action, and one immediately after it', async ({
  page,
  background,
}) => {
  // THE ACCEPTANCE CRITERION, as a pair. The zero-assertion is worthless on
  // its own — it passes against a build with rung 2 deleted — so the same
  // counters are read again after the action in the same run.
  const counters = await installGoogleRoutes(page);

  // Everything a user does that is NOT "ask for the fallback": load the page,
  // let its own fonts settle, and run a full capture.
  await page.goto('/self-hosted-webfont/');
  await page.evaluate(() => document.fonts.ready);

  const captures = await sendToAllTabs(background, { type: 'capture/request' });
  expect(captures.length, 'the capture did not reach a content script').toBe(1);
  expect(
    JSON.stringify(captures[0]).slice(0, 40),
    'the capture itself failed, so this test proved nothing about what it does not request',
  ).toContain('capture/response');

  // Give anything that was going to fire a chance to fire.
  await page.waitForTimeout(500);

  expect(counters.css, 'a Google Fonts request fired without a user action').toBe(0);
  expect(counters.font, 'a gstatic request fired without a user action').toBe(0);

  // ...and now the action.
  const response = await requestGoogleFont(background, {
    family: FAMILY,
    weight: WEIGHT,
    style: 'normal',
  });
  expect(response.type).toBe('font/google-response');
  if (response.type !== 'font/google-response' || !response.ok) {
    throw new Error(`rung 2 failed: ${JSON.stringify(response)}`);
  }
  expect(counters.css, 'the user action did not produce the request').toBe(1);
});

test('google fallback makes no request at all for a family absent from Google Fonts', async ({
  page,
  background,
}) => {
  const counters = await installGoogleRoutes(page);
  await page.goto('/self-hosted-webfont/');

  // Söhne is commercial, is a row in `SUBSTITUTION_TABLE`, and is not in
  // core's Google Fonts catalogue. The verdict is reached locally, so the
  // family name never leaves the machine.
  const absent = await requestGoogleFont(background, {
    family: 'Söhne',
    weight: 400,
    style: 'normal',
  });
  expect(absent.type).toBe('font/google-response');
  if (absent.type !== 'font/google-response') return;
  expect(absent.ok).toBe(false);
  if (absent.ok) return;
  expect(absent.failure.kind).toBe('not-in-catalogue');
  expect(absent.failure.decidedLocally).toBe(true);
  expect(counters.css, 'a family name was sent to Google for a family we already knew about').toBe(
    0,
  );

  // "Falls through to rung 3 rather than erroring", in the three parts this
  // layer can actually show:
  //   - it is a `font/google-response`, not a `{ type: 'error' }` protocol
  //     failure and not a hang;
  //   - nothing in it is a rung-4 verdict, because that decision belongs to
  //     core's resolver only after rung 3 has been tried;
  //   - and rung 3's answer for this family, Inter, is itself deliverable —
  //     which is the interaction that makes rung 3 more than a label.
  // The ordering itself is a pure function and is covered exhaustively in
  // packages/core/src/fonts/resolve.test.ts.
  expect(JSON.stringify(absent)).not.toContain('family-name-only');

  const substituteTarget = await requestGoogleFont(background, {
    family: 'Inter',
    weight: 400,
    style: 'normal',
  });
  expect(substituteTarget.type).toBe('font/google-response');
  if (substituteTarget.type !== 'font/google-response') return;
  expect(substituteTarget.ok).toBe(true);

  // THE CONTROL for the zero above: the counter can go up, and did.
  expect(counters.css).toBe(1);
});

test('google fallback refuses a stylesheet that points anywhere but gstatic', async ({
  page,
  background,
}) => {
  const hostile = `@font-face { font-family: '${FAMILY}'; src: url(http://evil.example.invalid/x.woff2) format('woff2'); }`;
  const counters = await installGoogleRoutes(page, { css: hostile });
  await page.goto('/self-hosted-webfont/');

  const response = await requestGoogleFont(background, {
    family: FAMILY,
    weight: WEIGHT,
    style: 'normal',
  });
  expect(response.type).toBe('font/google-response');
  if (response.type !== 'font/google-response') return;
  expect(response.ok).toBe(false);
  if (response.ok) return;
  expect(response.failure.kind).toBe('stylesheet-rejected');
  // The verdict is about the RESPONSE, not the family — telling a user their
  // font is not on Google Fonts because a stylesheet came back wrong would be
  // false.
  expect(response.failure.decidedLocally).toBe(false);
  // The bounded ORIGIN is reported, deliberately — "Typeover refused a
  // stylesheet that pointed at X" is the diagnostic a user or a bug report
  // needs, and a hostname has no path, query or fragment to smuggle. What must
  // NOT come through is the rest of the token: the path the hostile body
  // named never appears anywhere in the response.
  expect(response.failure.message).toContain('http://evil.example.invalid');
  expect(JSON.stringify(response)).not.toContain('x.woff2');
  expect(JSON.stringify(response)).not.toContain('@font-face');

  // The stylesheet WAS fetched — so the refusal is the sanitiser and not a
  // request that never happened — and the host it named was never contacted.
  expect(counters.css).toBe(1);
  expect(counters.foreign, 'the extension fetched from the host the hostile CSS named').toBe(0);
  expect(counters.font).toBe(0);
});

test('google fallback refuses a CSS-escaped host, which the browser would otherwise fetch', async ({
  page,
  background,
}) => {
  // REGRESSION for a real bypass. `new URL('https://fonts.gstatic.com\.evil.example/x')`
  // reports host `fonts.gstatic.com` — the WHATWG parser reads `\` as a path
  // separator for a special scheme. The CSS tokenizer unescapes instead, so
  // the browser fetches `fonts.gstatic.com.evil.example`. The sanitiser
  // re-emits tokens verbatim, so the browser's reading is the one that ships,
  // and an origin check run on the URL parser's reading validated a string
  // nobody would ever request.
  //
  // This test is a pair, and the second half is what makes the first mean
  // anything: a "no request was made" assertion against a URL the browser
  // would never have requested proves nothing at all.
  const hostile = `@font-face { font-family: '${FAMILY}'; font-style: normal; font-weight: ${WEIGHT}; src: ${ESCAPED_SRC_TOKEN} format('woff2'); }`;
  const counters = await installGoogleRoutes(page, { css: hostile });
  await page.goto('/self-hosted-webfont/');

  // HALF ONE: the loader refuses, and nothing is requested from the escaped
  // host.
  const response = await requestGoogleFont(background, {
    family: FAMILY,
    weight: WEIGHT,
    style: 'normal',
  });
  expect(response.type).toBe('font/google-response');
  if (response.type !== 'font/google-response') return;
  expect(response.ok).toBe(false);
  if (response.ok) return;
  expect(response.failure.kind).toBe('stylesheet-rejected');
  // The copy does not name a host: the sanitiser declines to decode the
  // escape, so it does not know which host it is, and printing the one
  // `new URL()` reported would be printing the wrong answer confidently.
  expect(response.failure.message).not.toContain('gstatic');
  expect(counters.css).toBe(1);
  expect(counters.escapedHost, 'the extension fetched from the escaped host').toBe(0);

  // HALF TWO — THE CONTROL. Inject the very token the sanitiser refused,
  // straight into the page, and watch Chromium go and fetch it. Without this,
  // the zero above would also pass against a browser that silently ignores
  // the escape, against a route pattern that never matches, and against a
  // sanitiser that rejects for some unrelated reason.
  await page.addStyleTag({
    content: `${hostile}
#typeover-escape-probe { font-family: '${FAMILY}', ${FALLBACK_STACK}; font-size: 40px; }
`,
  });
  await page.evaluate(async (text) => {
    const el = document.createElement('div');
    el.id = 'typeover-escape-probe';
    el.textContent = text;
    document.body.appendChild(el);
    await Promise.race([
      document.fonts.ready,
      new Promise((resolve) => {
        setTimeout(resolve, 3000);
      }),
    ]);
  }, PROBE_TEXT);

  await expect
    .poll(() => counters.escapedHost, {
      message:
        'Chromium did not fetch the escaped host even when the token was injected directly — ' +
        'the negative assertion above is therefore vacuous and this test proves nothing',
    })
    .toBeGreaterThan(0);
});
