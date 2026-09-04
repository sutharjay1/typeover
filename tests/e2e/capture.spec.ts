// SPDX-License-Identifier: GPL-3.0-or-later
// M2-7 end-to-end: drive the real capture path in a real Chromium against the
// real fixture pages. `pnpm test:e2e -g "capture"` is this task's verification
// command, so every test title here contains the word.
//
// ---------------------------------------------------------------------------
// How a test reaches the content script at all
// ---------------------------------------------------------------------------
//
// `page.evaluate` runs in the page's MAIN world, which has no `chrome.*`; the
// content script runs in an isolated world Playwright cannot execute in. So a
// `capture/request` has to originate from a privileged extension context, and
// the `background` fixture (tests/e2e/extension.ts) is that context.
//
// The request is broadcast to every open tab rather than aimed at a tab id
// looked up by URL, for a reason the M1-2 spike already recorded: without the
// `tabs` permission (which this extension does not have and should not
// acquire for a test's convenience) `chrome.tabs.query` does not populate
// `url`, so there is nothing to match on. Sending to all tabs and keeping the
// ones that answer needs no permission at all — a tab with no content script
// rejects with "Could not establish connection", which is the negative signal
// rather than an error. `expectSingleCapture` then asserts EXACTLY one tab
// answered, so a stray second injection would fail the test loudly rather
// than being silently picked over the intended one.
//
// ---------------------------------------------------------------------------
// What these tests assert, and why it is not "a message came back"
// ---------------------------------------------------------------------------
//
// A round-trip assertion (`ok === true`) passes just as happily against an
// empty capture, which is exactly the shape of test this project has shipped
// before and had caught in review. Both tests below therefore assert on
// CONTENT that only a working engine running against that specific fixture
// could produce: the self-hosted fixture's own `@font-face` family resolved
// with a `self-hosted` origin, and the icon fixture's exact role/family pairs
// plus an empty `capture.fonts`.
//
// "Assert on content" is necessary and was not sufficient. The M2-7 review
// mutated the engine's icon-exclusion predicate away entirely and this file's
// icon test still passed, because the fixture's icon elements were three
// single-glyph inline spans that roles.ts would never have elected into a
// token anyway — obscurity, not exclusion, was keeping them out. The fixture
// now carries a twelve-element ligature toolbar and an `@font-face` under a
// denylisted family, so removing the exclusion moves the `body` role's family
// and adds a descriptor, and both assertions fail. The standing rule this
// leaves behind: when a test asserts something is ABSENT, check that it would
// have been present.

import type { Worker } from '@playwright/test';
import { expect, test } from './extension';

type CaptureToken = {
  role: string;
  family: string;
  stack: string[];
  weight: number;
  size: number;
};

type CaptureFont = {
  family: string;
  weight: number;
  origin: string;
  sourceUrl: string | null;
  isIconFont: boolean;
};

type Capture = {
  version: number;
  source: { origin: string; title: string; capturedAt: number };
  tokens: { typography: CaptureToken[] };
  fonts: CaptureFont[];
  scale: { size: number }[];
  assets: Record<string, never>;
};

type CaptureResponse =
  | { type: 'capture/response'; ok: true; capture: Capture }
  | {
      type: 'capture/response';
      ok: false;
      error: { code: string; message: string; path?: string };
    };

/**
 * Ask every tab for a capture and return the responses that came back. Runs
 * inside the service worker, so the arrow body below is serialised and
 * executed there, not here — it can only use globals that exist in that
 * context.
 */
async function captureFromAllTabs(background: Worker): Promise<CaptureResponse[]> {
  return background.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    const responses: unknown[] = [];
    for (const tab of tabs) {
      if (tab.id === undefined) continue;
      try {
        responses.push(await chrome.tabs.sendMessage(tab.id, { type: 'capture/request' }));
      } catch {
        // No content script in this tab — the expected outcome for every tab
        // but the fixture one, and not a failure.
      }
    }
    return responses;
  }) as Promise<CaptureResponse[]>;
}

async function expectSingleCapture(background: Worker): Promise<Capture> {
  // The content script registers its listener at `document_idle`; `goto`
  // resolving on `load` can very slightly precede that, so poll rather than
  // asking once and blaming the engine for a race in the harness.
  let responses: CaptureResponse[] = [];
  await expect
    .poll(
      async () => {
        responses = await captureFromAllTabs(background);
        return responses.length;
      },
      { message: 'no tab answered a capture/request' },
    )
    .toBe(1);

  const [response] = responses;
  if (response === undefined) throw new Error('unreachable: poll asserted one response');
  if (!response.ok) {
    throw new Error(`capture failed: ${response.error.code} ${response.error.message}`);
  }
  return response.capture;
}

test('capture resolves a self-hosted webfont from a real page', async ({ page, background }) => {
  await page.goto('/self-hosted-webfont/');
  const capture = await expectSingleCapture(background);

  expect(capture.version).toBe(1);
  expect(capture.source.origin).toBe('http://localhost:4173');
  expect(capture.source.title).toBe('Self-hosted webfont fixture');
  // `capturedAt` must be `Date.now()`, not `performance.now()`. The latter
  // counts from document creation, so it is a small number `parseCapture`
  // accepts happily and that renders as a 1970 date; anything past 2020 rules
  // that confusion out.
  expect(capture.source.capturedAt).toBeGreaterThan(Date.parse('2020-01-01T00:00:00Z'));

  // Asserted exactly rather than as "at least one", so a capture that
  // regressed to a single token or to the wrong element fails here.
  expect(capture.tokens.typography.map((token) => [token.role, token.family, token.size])).toEqual([
    ['heading', 'system-ui', 32],
    ['body', 'Typeover Test Sans', 16],
  ]);

  // The fixture's own `@font-face`, resolved through the CSSOM walk: same
  // origin as the page, so classify.ts must call it self-hosted rather than a
  // CDN, and its relative `src` must have been resolved against the document
  // base into an absolute URL.
  expect(capture.fonts).toHaveLength(1);
  const [face] = capture.fonts;
  expect(face?.family).toBe('Typeover Test Sans');
  expect(face?.origin).toBe('self-hosted');
  expect(face?.sourceUrl).toBe('http://localhost:4173/assets/typeover-test-sans.woff2');
  expect(face?.isIconFont).toBe(false);

  // Two steps, not three: this fixture declares exactly two type sizes, so
  // P0-1's three-step baseline is not met here and is not asserted here. The
  // honest options were to assert what the page actually has or to pad the
  // fixture until the number looked right; the second writes fiction into a
  // fixture to make a test pass. P0-1 is a claim about a normal page and
  // belongs against a page-shaped fixture, which this harness does not have
  // yet — see this task's report.
  expect(capture.scale.map((step) => step.size)).toEqual([16, 32]);
  // P0-5: font bytes never travel inside a capture.
  expect(capture.assets).toEqual({});
});

test('capture excludes icon families from a real page', async ({ page, background }) => {
  await page.goto('/icon-fonts/');

  // Guard against this test going vacuous — the failure mode the M2-7 review
  // caught, where every assertion below held because the icon elements were
  // too obscure to become tokens in the first place rather than because the
  // exclusion removed them. The fixture now carries a twelve-element ligature
  // toolbar in a denylisted family, which OUT-NUMBERS this page's four
  // paragraphs, so with the exclusion disabled that family wins the `body`
  // role and gets a `FontDescriptor` from the fixture's `@font-face`. Both
  // then fail here. This preflight pins the two properties that make that
  // true — the toolbar's size, and that its elements really do compute the
  // icon family — so a fixture edit that reverts the test to a tautology
  // fails loudly instead of silently.
  const iconElements = await page.evaluate(() => {
    const describe = (element: Element | null) => {
      const rect = element?.getBoundingClientRect();
      return {
        family:
          element === null
            ? null
            : (getComputedStyle(element).fontFamily.split(',')[0]?.replace(/"/g, '') ?? null),
        width: rect?.width ?? 0,
        height: rect?.height ?? 0,
      };
    };
    return {
      glyphs: ['#fa-home', '#material-settings', '#material-symbols-search'].map((selector) => ({
        selector,
        ...describe(document.querySelector(selector)),
      })),
      toolbarItems: [...document.querySelectorAll('#icon-toolbar > span')].map(
        (element, index) => ({
          selector: `#icon-toolbar > span:nth-child(${index + 1})`,
          ...describe(element),
        }),
      ),
      paragraphCount: document.querySelectorAll('p').length,
    };
  });

  expect(iconElements.toolbarItems.length).toBeGreaterThan(iconElements.paragraphCount);
  for (const element of [...iconElements.glyphs, ...iconElements.toolbarItems]) {
    expect(element.width, `${element.selector} is zero-width; nothing to exclude`).toBeGreaterThan(
      0,
    );
    expect(element.height, `${element.selector} is zero-height`).toBeGreaterThan(0);
  }
  expect(iconElements.glyphs.map((element) => element.family)).toEqual([
    'Font Awesome 6 Free',
    'Material Icons',
    'Material Symbols Outlined',
  ]);
  expect(new Set(iconElements.toolbarItems.map((element) => element.family))).toEqual(
    new Set(['Material Symbols Outlined']),
  );

  const capture = await expectSingleCapture(background);
  const iconFamilies = ['Font Awesome 6 Free', 'Material Icons', 'Material Symbols Outlined'];

  // The page's ordinary text must still produce tokens, so "no icon families"
  // cannot be satisfied by an empty capture — and `body` must be the
  // paragraphs' family, which is the assertion the toolbar makes load-bearing.
  expect(capture.tokens.typography.map((token) => [token.role, token.family])).toEqual([
    ['heading', 'system-ui'],
    ['body', 'system-ui'],
  ]);

  // Empty, not merely icon-free: the fixture registers a real `@font-face`
  // under a denylisted family, so the only way a descriptor appears is if that
  // family reached the tokens.
  expect(capture.fonts).toEqual([]);

  for (const icon of iconFamilies) {
    expect(
      capture.tokens.typography.map((token) => token.family),
      `${icon} leaked into the token families`,
    ).not.toContain(icon);
    // The stacks matter separately: excluding a token whose PRIMARY family is
    // an icon font still leaves an icon font sitting in another token's
    // fallback chain, which apply would happily re-declare on the target.
    for (const token of capture.tokens.typography) {
      expect(token.stack, `${icon} leaked into ${token.role}'s fallback stack`).not.toContain(icon);
    }
  }
});
