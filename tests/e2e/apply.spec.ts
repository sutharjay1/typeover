// SPDX-License-Identifier: GPL-3.0-or-later
// M4-4 end to end: `pnpm test:e2e -g "apply"` is this task's verification
// command, so every test title here contains that word.
//
// This is the first time the whole chain runs in a real browser — a capture out
// of `chrome.storage.local`, its font bytes out of `chrome.storage.session`, the
// target page's own icon faces out of a live scan, composed by `@typeover/core`
// and injected with `chrome.scripting.insertCSS`. Everything below drives the
// SHIPPED background worker through a real `apply/request`, sent from a real
// extension page, exactly as the popup will.
//
// ===========================================================================
// WHAT IS ASSERTED HERE THAT CANNOT BE ASSERTED ANYWHERE ELSE
// ===========================================================================
//
// stylesheet.test.ts and selectors.test.ts both establish that happy-dom's CSS
// parser does not distinguish (0,0,1) from (0,0,0) and resolves that pair by
// source order. The heading ladder's whole mechanism IS that pair. So a unit
// test of it would be measuring happy-dom's bug. Likewise:
//
//   - `insertCSS` called twice stacks two sheets (measured below). No unit test
//     of `runApply` can see that, because the stacking is Chrome's.
//   - Whether the injected sheet beats the page depends on the injected sheet's
//     sort position among the page's author sheets, which is a browser fact.
//   - "Visible text re-renders in ≤1s" (P0-2) is a wall-clock claim about a
//     real style recalculation and a real font load.
//
// ===========================================================================
// THE IDEMPOTENCY ORACLE, AND WHY IT IS THE ONE THAT CANNOT BE FAKED
// ===========================================================================
//
// "Applying twice is idempotent, not cumulative" has an obvious vacuous pass:
// an apply that does nothing satisfies it perfectly. Three assertions run
// together for every fixture, and only all three together mean anything:
//
//   1. APPLY CHANGED SOMETHING. The computed styles after apply differ from
//      pristine. This is the control; without it every other assertion below
//      passes against a no-op.
//   2. APPLY N == APPLY 1. Computed styles after the second and third applies
//      equal those after the first, and the persisted CSS string is
//      byte-identical.
//   3. ONE REMOVAL UNDOES ALL OF THEM. After N applies, a single `removeCSS`
//      of the persisted string returns every sampled property to its pristine
//      value.
//
// (3) is the load-bearing one. MEASURED, Chromium 151: `insertCSS` with the
// identical string twice inserts TWO sheets — one `removeCSS` afterwards leaves
// the page styled, and a second is needed. So under a cumulative
// implementation (1) and (2) both still pass — the styles look the same because
// the sheets are identical — and only (3) fails. It is exactly the assertion a
// do-nothing apply also cannot satisfy, because (1) has already forced the
// styles to have moved.

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Page, type Worker } from '@playwright/test';
import { ADVANCE_BODY, ADVANCE_MATERIAL } from '../../scripts/make-icon-test-fonts.mjs';
import {
  EXPECTED_MATCHES,
  EXPECTED_PERMISSIONS,
  EXTENSION_PATH,
  expect,
  FIXTURE_ORIGIN,
  test,
} from './apply-extension';

const here = fileURLToPath(new URL('.', import.meta.url));
const BODY_FACE_TTF = resolve(here, '../fixtures/assets/typeover-body-face.ttf');

// ---------------------------------------------------------------------------
// The capture every test applies
// ---------------------------------------------------------------------------

const FONT_ID = 'e2e-body-face';
const FAMILY = 'Typeover Body Face';

/**
 * A capture shaped to exercise every branch of the composer at once.
 *
 * `mono` IS DELIBERATELY ABSENT, so `buildApplyRules`'s monospace preservation
 * rule fires — the common case (`roles.ts` emits `mono` only if the source page
 * had monospace samples, and most sites do not), and the one whose absence
 * would silently break every code block on a documentation target.
 *
 * The SCALE is chosen so the ladder runs out of rungs before it runs out of
 * levels: with `display` at 48 as the ceiling and `body` at 17 as the floor, the
 * eight rungs below reduce to four candidates (36, 30, 24, 20) against five
 * levels (h2-h6). `h6` therefore gets no ladder rule, which is what makes the
 * `em` residual measurable — see `the heading ladder` tests.
 */
const SCALE = [12, 15, 17, 20, 24, 30, 36, 48].map((size) => ({
  size,
  lineHeight: 1.4,
  letterSpacing: 0,
}));

function token(role: string, size: number, lineHeight: number) {
  return {
    role,
    family: FAMILY,
    stack: [FAMILY, 'sans-serif'],
    weight: 400,
    size,
    lineHeight,
    letterSpacing: 0,
    sampleSelector: role,
  };
}

/** The ladder's expected assignment, derived from SCALE the way compose.ts does. */
const LADDER = { h2: 36, h3: 30, h4: 24, h5: 20 } as const;

function captureDocument(capturedAt: number) {
  return {
    version: 1,
    source: { origin: 'https://source.example.com', title: 'Source', capturedAt },
    tokens: {
      typography: [
        token('display', 48, 1.1),
        token('heading', 28, 1.2),
        token('body', 17, 1.6),
        token('ui', 14, 1.2),
      ],
    },
    fonts: [
      {
        id: FONT_ID,
        family: FAMILY,
        weight: 400,
        style: 'normal',
        origin: 'self-hosted',
        sourceUrl: 'https://source.example.com/body.ttf',
        format: 'ttf',
        isIconFont: false,
        commercial: null,
        transfer: { kind: 'bytes' },
      },
    ],
    scale: SCALE,
    assets: {},
  };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const LIBRARY_KEY = 'typeover.library';
const FONT_ASSET_KEY = `typeover.session.font.${FONT_ID}`;
const APPLIED_CSS_KEY = (tabId: number) => `typeover.session.appliedCss.${tabId}`;
const ENTRY_ID = 'e2e-entry';

/**
 * Seed the two storage areas the executor reads.
 *
 * Written through `chrome.storage.*` directly rather than through
 * `saveCapture`/`storeCaptureFonts`: those are the CAPTURE path's, they are
 * covered by their own e2e suites, and routing through them here would make an
 * apply failure indistinguishable from a capture-side one. The key shapes are
 * `storage/library.ts`'s and `storage/session.ts`'s own, and any drift shows up
 * immediately as `getCapture` returning null — which `apply: a missing library
 * entry is refused` proves is a distinguishable outcome.
 *
 * `withBytes: false` seeds the library WITHOUT the session font row, which is
 * the "bytes were evicted" path — the capture still applies, at rung 4.
 */
async function seed(background: Worker, options: { withBytes?: boolean } = {}): Promise<void> {
  const withBytes = options.withBytes !== false;
  const base64 = (await readFile(BODY_FACE_TTF)).toString('base64');
  await background.evaluate(
    async ([libraryKey, assetKey, entryId, capture, fontId, bytes, seedBytes]) => {
      const now = Date.now();
      await chrome.storage.local.set({
        [libraryKey as string]: {
          order: [entryId],
          entries: {
            [entryId as string]: {
              id: entryId,
              capture,
              savedAt: now,
              lastAccessedAt: now,
            },
          },
        },
      });
      if (seedBytes === true) {
        await chrome.storage.session.set({
          [assetKey as string]: { fontId, format: 'ttf', base64: bytes },
        });
      }
    },
    [
      LIBRARY_KEY,
      FONT_ASSET_KEY,
      ENTRY_ID,
      captureDocument(Date.now()),
      FONT_ID,
      base64,
      withBytes,
    ] as const,
  );
}

/** The tab id of the page serving `url`. Needs the host grant this harness adds. */
async function tabIdFor(background: Worker, url: string): Promise<number> {
  const id = await background.evaluate(
    (wanted) =>
      new Promise<number | null>((resolve) => {
        chrome.tabs.query({}, (tabs) =>
          resolve(tabs.find((tab) => tab.url === wanted)?.id ?? null),
        );
      }),
    url,
  );
  if (id === null) throw new Error(`no tab is showing ${url}`);
  return id;
}

type ApplyResult = {
  type: string;
  ok: boolean;
  tabId?: number;
  report?: Record<string, number | boolean>;
  error?: { code: string; message: string };
};

/**
 * Send a real `apply/request` from a real extension page.
 *
 * NOT `background.evaluate(() => chrome.runtime.sendMessage(...))`: a script's
 * own `chrome.runtime.sendMessage` calls are never delivered back to its own
 * `chrome.runtime.onMessage` listeners ("Could not establish connection.
 * Receiving end does not exist." — confirmed empirically here and recorded in
 * the M1-2 spike harness). The popup page is where this message comes from in
 * production, so it is where the test sends it from, which also means the
 * message travels the real transport and is validated by the real `guards.ts`
 * on arrival.
 */
async function sendApply(popup: Page, tabId: number): Promise<ApplyResult> {
  return popup.evaluate(
    ([entryId, target]) =>
      chrome.runtime.sendMessage({
        type: 'apply/request',
        libraryEntryId: entryId,
        targetTabId: target,
      }) as Promise<ApplyResult>,
    [ENTRY_ID, tabId] as const,
  );
}

/** The exact string the executor persisted for this tab, which M4-5 will byte-compare. */
async function persistedCss(background: Worker, tabId: number): Promise<string | null> {
  return background.evaluate(async (key) => {
    const result = await chrome.storage.session.get(key);
    const handle = result[key] as { css?: string } | undefined;
    return handle?.css ?? null;
  }, APPLIED_CSS_KEY(tabId));
}

/** One `removeCSS`, at the origin the executor injected with. */
async function removeOnce(background: Worker, tabId: number, css: string): Promise<void> {
  await background.evaluate(
    ([id, text]) =>
      chrome.scripting.removeCSS({
        target: { tabId: id as number },
        css: text as string,
        origin: 'AUTHOR',
      }),
    [tabId, css] as const,
  );
}

/**
 * The elements every idempotency and revert assertion compares.
 *
 * `body` and the bare tags are here so the set is NON-EMPTY AND NON-TRIVIAL on
 * every fixture, not just the purpose-built one: several fixtures are a heading
 * and a paragraph, and a sample that reduced to `h1` alone on them would make
 * "the styles are identical" a much weaker claim than it reads as. `snapshot`
 * skips a selector the page does not have, so a fixture with nothing matching
 * would produce `{}` — which the `not.toEqual(pristine)` control would then
 * fail, loudly, rather than pass vacuously.
 */
const SAMPLE_SELECTORS = [
  'body',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'p',
  'li',
  'code',
  'pre',
  'button',
  '#lede',
  '#code',
  '#control',
];

type StyleSnapshot = Record<string, Record<string, string>>;

async function snapshot(page: Page): Promise<StyleSnapshot> {
  return page.evaluate((selectors) => {
    const out: Record<string, Record<string, string>> = {};
    for (const selector of selectors) {
      const element = document.querySelector(selector);
      if (element === null) continue;
      const style = getComputedStyle(element);
      out[selector] = {
        fontFamily: style.fontFamily,
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        lineHeight: style.lineHeight,
        letterSpacing: style.letterSpacing,
      };
    }
    return out;
  }, SAMPLE_SELECTORS);
}

/** Per-character advance in em for one element — the face oracle M4-3's e2e established. */
async function advance(page: Page, selector: string): Promise<number> {
  return page.evaluate((target) => {
    const element = document.querySelector(target);
    if (element === null) throw new Error(`fixture is missing ${target}`);
    const size = Number.parseFloat(getComputedStyle(element).fontSize);
    const characters = Math.max(1, [...(element.textContent ?? '')].length);
    return element.getBoundingClientRect().width / size / characters;
  }, selector);
}

async function fontSizes(page: Page): Promise<Record<string, number>> {
  return page.evaluate(() => {
    const out: Record<string, number> = {};
    for (const tag of ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']) {
      const element = document.querySelector(tag);
      if (element !== null) out[tag] = Number.parseFloat(getComputedStyle(element).fontSize);
    }
    return out;
  });
}

/** Open the extension's own popup page in a tab, so it can send runtime messages. */
async function openPopup(context: import('@playwright/test').BrowserContext, extensionId: string) {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: 'load' });
  return popup;
}

// ---------------------------------------------------------------------------
// The permission posture this harness stands in for
// ---------------------------------------------------------------------------

test('apply: the shipped artifact cannot inject without a grant, which is what the harness adds', async () => {
  // Run against the UNMODIFIED build, not this file's fixture. Two things are
  // pinned at once: SPEC §6.6's posture is intact in the artifact, and the
  // harness's one added key is genuinely load-bearing rather than decorative.
  //
  // It also records a measurement worth having in the repo: a
  // `content_scripts.matches` entry does NOT grant `chrome.scripting` access to
  // those hosts, even though the content script is demonstrably running there.
  test.setTimeout(60_000);
  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
  });
  try {
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker');

    const page = await context.newPage();
    await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });

    // `tabs.query` cannot report a URL without the grant either, so the tab is
    // identified by index instead.
    const tabId = await worker.evaluate(
      () =>
        new Promise<number | null>((resolve) => {
          chrome.tabs.query({}, (tabs) => resolve(tabs.at(-1)?.id ?? null));
        }),
    );

    const outcome = await worker.evaluate(async (id) => {
      try {
        await chrome.scripting.insertCSS({
          target: { tabId: id as number },
          css: '* { font-family: "X" !important }',
          origin: 'AUTHOR',
        });
        return 'injected';
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }, tabId);

    expect(outcome).toContain('Cannot access contents of the page');
    // And the content script IS running on that page — so the refusal is about
    // the scripting API's host check and not about the page being unreachable.
    const scan = await worker.evaluate(
      (id) => chrome.tabs.sendMessage(id as number, { type: 'apply/scan-request' }),
      tabId,
    );
    expect(scan).toMatchObject({ type: 'apply/scan-response', ok: true });
  } finally {
    await context.close();
  }
});

test('apply: the harness grants exactly one host and nothing else', async ({ background }) => {
  // `grantedExtensionPath` throws if the shipped manifest's permissions,
  // host_permissions or matches have drifted; this asserts the resulting
  // runtime state so the guard is visible in the suite output too.
  const manifest = await background.evaluate(() => chrome.runtime.getManifest());
  // Sorted on both sides, matching `grantedExtensionPath`'s own `sameStrings`:
  // the property being guarded is MEMBERSHIP, and a manifest that lists the same
  // permissions in a different order is not a widened posture. Leaving this
  // order-sensitive while the harness guard was not would have put the two
  // checks on different rules.
  expect([...(manifest.permissions ?? [])].sort()).toEqual([...EXPECTED_PERMISSIONS].sort());
  expect(manifest.host_permissions).toEqual([`${FIXTURE_ORIGIN}/*`]);
  expect([...(manifest.content_scripts?.[0]?.matches ?? [])].sort()).toEqual(
    [...EXPECTED_MATCHES].sort(),
  );
});

// ---------------------------------------------------------------------------
// Per-fixture: timing, idempotency, scroll, layout
// ---------------------------------------------------------------------------

/**
 * The computed properties an apply must leave EXACTLY as it found them.
 *
 * SPEC §6.5: "Preserve everything that isn't type: no touching color, layout,
 * spacing." selectors.ts says the same from the other side — "Colour, layout and
 * spacing are excluded structurally, not by convention". This list is that
 * promise asserted rather than described, and every member of it was MEASURED
 * stable across all 283 elements of all 16 fixtures before being put here
 * (Chromium 151, 2026-09-05). Nothing is in this list on the strength of an
 * argument that it ought not to move.
 *
 * THREE PROPERTIES ARE DELIBERATELY ABSENT, and each exclusion is a measurement
 * rather than a hedge:
 *
 *   - `marginTop` / `marginBottom` — drifted on 103 of 283 elements, and
 *     legitimately: the UA stylesheet sizes heading and paragraph margins in
 *     `em`, so they re-anchor off the font-size a type transplant is SUPPOSED to
 *     change (`h1` 26.8px → 32.16px, `p` 16px → 17px). Asserting them would be
 *     asserting that applying a type system does nothing.
 *   - `width` — drifted on 16 elements, all of them shrink-to-fit boxes whose
 *     used width is a function of text metrics (`button` 116.9px → 114px, an
 *     inline `span` 40.03px → 42.53px). Same reason.
 *
 * WHAT THAT COSTS, stated plainly: a leak of `margin-top`, `margin-bottom` or
 * `width` specifically would be invisible to this fingerprint, because it is
 * indistinguishable from the legitimate movement above. `width` is covered by
 * the border-box check below; a vertical-margin leak is the one genuine gap and
 * is not papered over here.
 */
const PRESERVED_PROPERTIES = [
  // Colour — the SPEC-named category no geometric measurement can ever see.
  'color',
  'backgroundColor',
  // Box model. `paddingLeft` in particular is the blind spot of a border-box
  // width check: padding is INSIDE the border box, so a padding leak does not
  // move `getBoundingClientRect().width` at all.
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'marginLeft',
  'marginRight',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'boxSizing',
  // Layout and flow.
  'display',
  'position',
  'float',
  'visibility',
  'opacity',
  'overflowX',
  'overflowY',
  'verticalAlign',
  'listStyleType',
  // Text properties OUTSIDE M4-1's eight. `textTransform` is the sharpest of
  // these: a leak of it would change the letters on the page, not their shape.
  'textAlign',
  'textTransform',
  'whiteSpace',
  'textDecorationLine',
] as const;

/**
 * Every element's {@link PRESERVED_PROPERTIES}, keyed by document order and tag.
 *
 * Keying by INDEX AND TAG is load-bearing beyond identifying the row: comparing
 * two of these for deep equality also asserts that the element set itself is
 * unchanged — same count, same tags, same order. Apply must not mutate the
 * target DOM (M4-6 asserts computed-style equality before capture and after
 * revert, and `apply/scan.ts` writes nothing), and an inserted or removed
 * element would shift every key and fail loudly here.
 */
async function preservedStyles(page: Page): Promise<Record<string, Record<string, string>>> {
  return page.evaluate(
    (properties) => {
      const out: Record<string, Record<string, string>> = {};
      const elements = [...document.querySelectorAll('*')];
      elements.forEach((element, index) => {
        const style = getComputedStyle(element) as unknown as Record<string, string>;
        const record: Record<string, string> = {};
        for (const property of properties) record[property] = String(style[property]);
        out[`${index}:${element.tagName}`] = record;
      });
      return out;
    },
    PRESERVED_PROPERTIES as unknown as string[],
  );
}

/**
 * Every fixture the suite runs the P0-2 assertions against.
 *
 * Deliberately the whole corpus rather than a chosen subset: the CSP fixtures
 * are here because rung 1's `data:` font is blocked on three of them and the
 * one-second budget must hold ANYWAY — P0-2 is about visible text re-rendering,
 * which `font-display: swap` guarantees in the fallback whether or not the
 * transferred face ever loads. A suite that only ran the permissive fixtures
 * would be measuring the happy path and calling it a budget.
 */
const FIXTURES = [
  'apply-target',
  'apply-target-em',
  'self-hosted-webfont',
  'icon-fonts',
  'icon-preserve-material',
  'icon-preserve-fa',
  'icon-preserve-custom',
  'icon-preserve-large',
  'shadow-dom',
  'google-fonts',
  'permissive-csp',
  'strict-csp',
  'default-src-csp',
  'font-cdn-csp',
  'import-style-csp',
  'cdn-webfont',
] as const;

/** P0-2's budget. */
const BUDGET_MS = 1000;

/**
 * The viewport the scroll test runs in, and the fixtures it can run against.
 *
 * BOTH OF THESE EXIST BECAUSE THE FIRST VERSION OF THE SCROLL ASSERTION WAS
 * VACUOUS, and it was measured rather than reasoned about. It lived inside the
 * per-fixture test, scrolled to a hard-coded 240px and asserted the offset was
 * unchanged. At Playwright's default viewport, 14 of the 16 fixtures are
 * SHORTER THAN THE WINDOW — `scrollTo` clamps to 0 — so the assertion compared
 * 0 to 0 on all of them. It was exactly what this project's standing rule
 * forbids: an absence asserted without verifying it would have been present.
 *
 * Shrinking the viewport helps and does not rescue it. Measured at 200px
 * (Chromium 151), scrollable content per fixture:
 *
 *   apply-target 1426   apply-target-em 1486   icon-preserve-material 102
 *   icon-preserve-fa 82  icon-fonts 80          icon-preserve-custom 80
 *   icon-preserve-large 30   shadow-dom 9
 *   self-hosted-webfont, google-fonts, cdn-webfont and all four CSP fixtures: 0
 *
 * Seven fixtures are a heading and a paragraph and can never scroll at any
 * viewport size. So the scroll claim is its own test over the fixtures where it
 * is a claim at all, with `MIN_SCROLLABLE_PX` as a self-checking floor: if one
 * of these fixtures is ever trimmed below it, the test fails rather than
 * silently going hollow again.
 */
const SCROLL_VIEWPORT = { width: 900, height: 200 };

/** Fixtures with enough overflow for "the position was preserved" to mean something. */
const SCROLLABLE_FIXTURES = [
  'apply-target',
  'apply-target-em',
  'icon-preserve-material',
  'icon-preserve-fa',
  'icon-fonts',
  'icon-preserve-custom',
] as const;

/** The floor each of those must clear, asserted per fixture. See {@link SCROLL_VIEWPORT}. */
const MIN_SCROLLABLE_PX = 60;

/**
 * How far `window.scrollY` may drift across an apply, in CSS pixels.
 *
 * NOT zero, and the honest reason is measured rather than assumed. Chromium's
 * SCROLL ANCHORING adjusts the scroll offset when content above the viewport
 * changes size, and a type transplant changes a lot of it. Measured at the
 * halfway position on each scrollable fixture (Chromium 151, 2026-09-05):
 *
 *   fixture                   scrollY          document height     drift
 *   -----------------------------------------------------------------------
 *   apply-target              813 → 815        1626 → 1801         +2
 *   apply-target-em           843 → 843        1686 → 1806          0
 *   icon-preserve-material    102 → 102         302 →  405          0
 *   icon-preserve-fa           82 →  86         282 →  406         +4
 *   icon-fonts                 80 →  84         280 →  392         +4
 *   icon-preserve-custom       80 →  84         280 →  436         +4
 *
 * So the guarantee this suite makes is "the viewport does not jump", not "the
 * offset is bit-identical": a 4px anchoring correction against 100-175px of
 * content growth is the browser doing its job, and a bit-identical assertion
 * would be asserting that Chromium's scroll anchoring is switched off. 8 is the
 * measured maximum doubled — tight enough that a real jump (which would be a
 * reset toward 0, or a shift of the same order as the height change) cannot hide
 * under it, loose enough not to be flaky at the boundary.
 *
 * What is emphatically NOT tolerated, and is what a real jump would look like,
 * is a reset toward the top of the document — asserted separately below.
 */
const MAX_SCROLL_DRIFT_PX = 8;

for (const fixture of FIXTURES) {
  test(`apply: ${fixture} re-renders within the P0-2 budget and touches nothing but type`, async ({
    context,
    background,
    extensionId,
  }) => {
    test.setTimeout(60_000);
    await seed(background);
    const page = await context.newPage();
    const consoleErrors: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await page.goto(`${FIXTURE_ORIGIN}/${fixture}/`, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);

    const before = await page.evaluate(() => ({
      height: document.documentElement.scrollHeight,
      bodyWidth: document.body.getBoundingClientRect().width,
    }));
    const preservedBefore = await preservedStyles(page);

    const popup = await openPopup(context, extensionId);
    const tabId = await tabIdFor(background, page.url());

    // The measured window: from sending the request to the target's text having
    // actually re-rendered — the computed family changed AND font loading has
    // settled. Both halves are inside the clock on purpose; stopping at the
    // response would time the message round trip rather than the re-render.
    // Console errors are collected from HERE, so the assertion below is about
    // what APPLY caused and not about a fixture's own missing favicon. Page
    // errors are not reset: a fixture that already threw is a broken fixture and
    // should fail loudly rather than be forgiven by scoping.
    consoleErrors.length = 0;

    const started = Date.now();
    const response = await sendApply(popup, tabId);
    await page.evaluate(() => document.fonts.ready);
    const applied = await page.evaluate(() => getComputedStyle(document.body).fontFamily);
    const elapsed = Date.now() - started;

    expect(response.ok, `apply failed: ${JSON.stringify(response.error)}`).toBe(true);
    // THE CONTROL for every timing number below: the page actually changed.
    // Without it a zero-millisecond "re-render" of nothing would pass.
    expect(applied).toContain(FAMILY);
    // eslint-disable-next-line no-console -- the per-fixture numbers are the deliverable
    console.log(`[apply timing] ${fixture}: ${elapsed}ms`);
    expect(elapsed).toBeLessThan(BUDGET_MS);

    const after = await page.evaluate(() => ({
      height: document.documentElement.scrollHeight,
      bodyWidth: document.body.getBoundingClientRect().width,
    }));

    // NOTHING BUT TYPE MOVED — SPEC §6.5's "preserve everything that isn't type"
    // asserted rather than described.
    //
    // VERIFIED TO DISCRIMINATE, not assumed to. Seven non-type properties were
    // leaked all the way through M4-1 and M4-2 — added to
    // `WHITELISTED_PROPERTIES`, given a serialiser, put in
    // `declarationsForTypeToken` and in `BASE_PROPERTIES` so the leak lands on
    // the `*` rule — and every one turns this test red:
    //
    //   color  background-color  padding-left  margin-left  text-transform
    //   display   → this assertion
    //   width                                              → the bodyWidth check
    //
    // Each leak was first confirmed to REACH the emitted CSS before the verdict
    // was believed. That precondition is not ceremony: the first attempt used
    // `rgb(1, 2, 3)` for `color`, M4-1's `SAFE_DECLARATION_VALUE` rejected it for
    // containing parens, and the run reported the property as surviving when
    // nothing had ever been emitted for the test to catch.
    //
    // `after.height` is deliberately NOT compared — a typeface swap changes line
    // boxes, so the document height moving is the feature working.
    expect(await preservedStyles(page)).toEqual(preservedBefore);

    // The border-box width of `body`, which is the one check that catches a
    // `width` leak — `width` cannot be in PRESERVED_PROPERTIES because
    // shrink-to-fit boxes legitimately move, but `body` is a `width: auto` block
    // whose used width is its containing block's and does not depend on text
    // metrics. Blind to padding by construction (padding is inside the border
    // box), which is exactly the half PRESERVED_PROPERTIES covers.
    expect(after.bodyWidth).toBeCloseTo(before.bodyWidth, 2);

    // The page still lays out at all, and nothing threw.
    expect(after.height).toBeGreaterThan(0);
    expect(after.bodyWidth).toBeGreaterThan(0);
    expect(pageErrors).toEqual([]);
    // CSP violations ARE expected on the strict fixtures: a blocked `data:` font
    // is M1-1's measured behaviour, not a crash. Only Chromium's own CSP
    // violation vocabulary is excused ("… violates the following Content
    // Security Policy directive: …"), which is narrow enough that an ordinary
    // font-loading error still fails this assertion.
    //
    // WORTH RECORDING: these four fixtures produced NO console output at all
    // until the `format()` keyword defect was fixed — an unrecognised format
    // hint makes Chromium discard the source before it ever requests it, so
    // there was nothing for the CSP to block. The violations appearing here is
    // positive evidence that the transferred face is now genuinely attempted on
    // every fixture, including the ones where it is then refused.
    expect(consoleErrors.filter((text) => !text.includes('Content Security Policy'))).toEqual([]);
  });

  test(`apply: ${fixture} applying three times is idempotent, not cumulative`, async ({
    context,
    background,
    extensionId,
  }) => {
    test.setTimeout(60_000);
    await seed(background);
    const page = await context.newPage();
    await page.goto(`${FIXTURE_ORIGIN}/${fixture}/`, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);

    const pristine = await snapshot(page);
    const popup = await openPopup(context, extensionId);
    const tabId = await tabIdFor(background, page.url());

    const first = await sendApply(popup, tabId);
    expect(first.ok, `apply failed: ${JSON.stringify(first.error)}`).toBe(true);
    await page.evaluate(() => document.fonts.ready);
    const afterFirst = await snapshot(page);
    const cssFirst = await persistedCss(background, tabId);

    // (1) THE CONTROL. Apply changed something, so nothing below can pass by
    // virtue of the executor having done nothing.
    expect(afterFirst).not.toEqual(pristine);
    expect(first.report?.replacedPriorApply).toBe(false);

    const second = await sendApply(popup, tabId);
    const third = await sendApply(popup, tabId);
    expect(second.ok).toBe(true);
    expect(third.ok).toBe(true);
    expect(second.report?.replacedPriorApply).toBe(true);
    await page.evaluate(() => document.fonts.ready);

    // (2) APPLY N == APPLY 1, in computed styles and in the persisted bytes.
    expect(await snapshot(page)).toEqual(afterFirst);
    const cssThird = await persistedCss(background, tabId);
    expect(cssThird).toBe(cssFirst);
    expect((cssThird ?? '').length).toBeGreaterThan(100);

    // (3) THE LOAD-BEARING ONE. `insertCSS` twice with the identical string
    // inserts TWO sheets (measured, Chromium 151) — so under a cumulative
    // implementation this single removal would leave the page styled.
    await removeOnce(background, tabId, cssThird ?? '');
    await page.evaluate(() => document.fonts.ready);
    expect(await snapshot(page)).toEqual(pristine);
  });
}

// ---------------------------------------------------------------------------
// No scroll-position jump
// ---------------------------------------------------------------------------

for (const fixture of SCROLLABLE_FIXTURES) {
  test(`apply: ${fixture} keeps the reader's scroll position`, async ({
    context,
    background,
    extensionId,
  }) => {
    test.setTimeout(60_000);
    await seed(background);
    const page = await context.newPage();
    await page.setViewportSize(SCROLL_VIEWPORT);
    await page.goto(`${FIXTURE_ORIGIN}/${fixture}/`, { waitUntil: 'load' });
    await page.evaluate(() => document.fonts.ready);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollHeight - window.innerHeight,
    );
    // The self-check on SCROLLABLE_FIXTURES: a fixture trimmed below the floor
    // fails here rather than quietly making the assertion below hollow.
    expect(overflow).toBeGreaterThanOrEqual(MIN_SCROLLABLE_PX);

    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight / 2));
    const before = await page.evaluate(() => ({
      scrollY: window.scrollY,
      height: document.documentElement.scrollHeight,
    }));
    // THE CONTROL. Without it, a clamped scroll compares 0 to 0.
    expect(before.scrollY).toBeGreaterThan(0);

    const popup = await openPopup(context, extensionId);
    const tabId = await tabIdFor(background, page.url());
    expect((await sendApply(popup, tabId)).ok).toBe(true);
    await page.evaluate(() => document.fonts.ready);

    const after = await page.evaluate(() => ({
      scrollY: window.scrollY,
      height: document.documentElement.scrollHeight,
    }));
    // eslint-disable-next-line no-console -- the per-fixture numbers are the deliverable
    console.log(
      `[apply scroll] ${fixture}: ${before.scrollY} -> ${after.scrollY} (height ${before.height} -> ${after.height})`,
    );

    // THE SECOND CONTROL, and the one that makes "the position was preserved" a
    // claim rather than an observation: the document was genuinely re-laid out,
    // so there WAS an opportunity to jump. A type transplant that changed no
    // height could preserve the offset by doing nothing.
    expect(after.height).not.toBe(before.height);

    // See MAX_SCROLL_DRIFT_PX for why this is a tolerance rather than an
    // equality, and for the measurements behind the number.
    expect(Math.abs(after.scrollY - before.scrollY)).toBeLessThanOrEqual(MAX_SCROLL_DRIFT_PX);
    // And emphatically not a reset toward the top, which is what a real jump
    // looks like and which the tolerance alone would not distinguish from drift.
    expect(after.scrollY).toBeGreaterThan(before.scrollY / 2);
  });
}

// ---------------------------------------------------------------------------
// The heading ladder
// ---------------------------------------------------------------------------

test('apply: the heading ladder sizes h2-h5 from the capture scale and leaves h6 to the page', async ({
  context,
  background,
  extensionId,
}) => {
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  const before = await fontSizes(page);
  // The fixture's own outline, as a control that the sizes below are the
  // ladder's doing and not the page's.
  expect(before).toEqual({ h1: 40, h2: 32, h3: 26, h4: 21, h5: 18, h6: 15 });

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  const response = await sendApply(popup, tabId);
  expect(response.ok).toBe(true);
  expect(response.report?.ladderLevels).toBe(4);

  const after = await fontSizes(page);
  // h1 is the display rule's, not the ladder's.
  expect(after.h1).toBe(48);
  expect(after.h2).toBe(LADDER.h2);
  expect(after.h3).toBe(LADDER.h3);
  expect(after.h4).toBe(LADDER.h4);
  expect(after.h5).toBe(LADDER.h5);
  // h6 got no rung — the capture's scale ran out — so it keeps the page's own
  // absolute size. Emitting a made-up size to fill the gap was rejected; see
  // compose.ts.
  expect(after.h6).toBe(15);

  // The outline survives: strictly decreasing, h1 through h6.
  const ladder = [after.h1, after.h2, after.h3, after.h4, after.h5, after.h6];
  for (let index = 1; index < ladder.length; index += 1) {
    expect(ladder[index]).toBeLessThan(ladder[index - 1] as number);
  }
});

test('apply: the ladder closes the em re-anchoring for the levels it covers, and not for the rest', async ({
  context,
  background,
  extensionId,
}) => {
  // selectors.ts's measured trap: the body rule ships `body { font-size: 17px
  // !important }`, so an `em`-sized heading re-anchors off it. The two fixtures
  // are the same document in different units and compute identically before
  // apply, which is what makes this a controlled comparison.
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target-em/`, { waitUntil: 'load' });
  const before = await fontSizes(page);
  expect(before).toEqual({ h1: 40, h2: 32, h3: 26, h4: 21, h5: 18, h6: 15 });

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  expect((await sendApply(popup, tabId)).ok).toBe(true);

  const after = await fontSizes(page);
  // COVERED LEVELS: identical to the px fixture. A declared px size at
  // (0,0,1)-!important beats the page's `h2 { font-size: 2em }` outright, so the
  // re-anchoring does not happen at all for these.
  expect(after.h2).toBe(LADDER.h2);
  expect(after.h3).toBe(LADDER.h3);
  expect(after.h4).toBe(LADDER.h4);
  expect(after.h5).toBe(LADDER.h5);
  // THE UNCOVERED LEVEL, and the honest limit of the whole feature: `h6` has no
  // ladder rung, so `0.9375em` re-anchors off the body rule's 17px and lands at
  // 15.9375 instead of the page's own 15. On the px fixture the same level
  // stayed at exactly 15 — that difference IS the residual, measured rather
  // than described.
  expect(after.h6).toBeCloseTo(0.9375 * 17, 3);
  expect(after.h6).not.toBe(15);
});

// ---------------------------------------------------------------------------
// The transferred bytes
// ---------------------------------------------------------------------------

test('apply: the session font bytes are what actually paints, via a data: URI @font-face', async ({
  context,
  background,
  extensionId,
}) => {
  // A computed `font-family` proves the CSS won, which is strictly weaker than
  // proving the FACE painted — the family can be right and the bytes never have
  // loaded. The oracle is advance width: `typeover-body-face.ttf` is generated
  // by scripts/make-icon-test-fonts.mjs with a designed advance of 500/1000 em
  // for every ASCII glyph, a number no system fallback happens to have.
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const before = await advance(page, '#probe');

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  const response = await sendApply(popup, tabId);
  expect(response.ok).toBe(true);
  expect(response.report?.fontFaces).toBe(1);
  expect(response.report?.droppedFaces).toBe(0);
  await page.evaluate(() => document.fonts.ready);

  const after = await advance(page, '#probe');
  expect(after).toBeCloseTo(ADVANCE_BODY / 1000, 2);
  // The control: the page's own Georgia does NOT have that advance, so the
  // number above is the transferred face and not a coincidence.
  expect(before).not.toBeCloseTo(ADVANCE_BODY / 1000, 2);
});

test('apply: a capture whose bytes are gone still applies, at family-name-only', async ({
  context,
  background,
  extensionId,
}) => {
  // Session bytes are cache. `readFontAsset` returning null means "fall back
  // down the chain", not "fail" — the family name is still in every token's
  // stack, so the target renders SPEC §6.4 rung 4.
  test.setTimeout(60_000);
  await seed(background, { withBytes: false });
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());

  const response = await sendApply(popup, tabId);
  expect(response.ok).toBe(true);
  expect(response.report?.fontFaces).toBe(0);
  expect(await persistedCss(background, tabId)).not.toContain('@font-face');
  // The type system still transferred: sizes, weights and the family NAME.
  expect(await page.evaluate(() => getComputedStyle(document.body).fontFamily)).toContain(FAMILY);
  expect((await fontSizes(page)).h2).toBe(LADDER.h2);
});

// ---------------------------------------------------------------------------
// P0-4: the target's own icons survive
// ---------------------------------------------------------------------------

test('apply: a Material Icons target keeps painting its icons (P0-4)', async ({
  context,
  background,
  extensionId,
}) => {
  // The end-to-end version of M4-3's claim: the scan really does run in the
  // target, its rules really do reach the composer, and the composed sheet
  // really does repair the damage the base rule does. Measured by advance
  // width, not by computed family — see icon-preservation.spec.ts's header on
  // why a family check is not a rendering claim.
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/icon-preserve-material/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);

  const probes = await page.evaluate(() =>
    [...document.querySelectorAll('.material-icons')].map((element) => element.id).filter(Boolean),
  );
  expect(probes.length).toBeGreaterThan(0);
  const target = `#${probes[0]}`;
  const before = await advance(page, target);
  expect(before).toBeCloseTo(ADVANCE_MATERIAL / 1000, 2);

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  const response = await sendApply(popup, tabId);
  expect(response.ok).toBe(true);
  // The scan found icons and the composer emitted rules for them — the counts
  // are what distinguish "no icon fonts here" from "found them, hooked none".
  expect(response.report?.iconElements).toBeGreaterThan(0);
  expect(response.report?.iconRules).toBeGreaterThan(0);
  await page.evaluate(() => document.fonts.ready);

  expect(await advance(page, target)).toBeCloseTo(ADVANCE_MATERIAL / 1000, 2);
});

// ---------------------------------------------------------------------------
// The honest limits, pinned so a change to them is deliberate
// ---------------------------------------------------------------------------

test('apply: an author-origin sheet loses to a page !important at #id, by design', async ({
  context,
  background,
  extensionId,
}) => {
  // `origin: 'AUTHOR'` is a decision, not a default — see execute.ts's DECISION
  // 1. This is the cost of it, asserted rather than described, so that a future
  // switch to `origin: 'USER'` is a deliberate change that turns this test red
  // rather than a quiet widening of what the extension overrides.
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  expect((await sendApply(popup, tabId)).ok).toBe(true);

  const families = await page.evaluate(() => ({
    normal: getComputedStyle(document.querySelector('#lede') as Element).fontFamily,
    important: getComputedStyle(document.querySelector('#page-important') as Element).fontFamily,
  }));
  // We beat every NORMAL-importance page declaration at any specificity.
  expect(families.normal).toContain(FAMILY);
  // We lose to `#page-important { font-family: … !important }`.
  expect(families.important).toContain('Page Wins');
  expect(families.important).not.toContain(FAMILY);
});

test('apply: a capture with no mono token still leaves code blocks monospaced', async ({
  context,
  background,
  extensionId,
}) => {
  // M4-2's damage-control rule, end to end. Without it, `* { font-family: … }`
  // reaches `<pre>` and column alignment — the one thing a code block is for —
  // is gone.
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  expect((await sendApply(popup, tabId)).ok).toBe(true);

  const family = await page.evaluate(
    () => getComputedStyle(document.querySelector('#code') as Element).fontFamily,
  );
  expect(family).toBe('monospace');
  expect(family).not.toContain(FAMILY);
});

test('apply: an unreadable applied-CSS handle is refused, never injected on top', async ({
  context,
  background,
  extensionId,
}) => {
  // REVIEW FINDING (I1). `getAppliedCss` returned `null` for BOTH "no prior
  // apply" and "a prior apply whose handle would not parse", so `runApply`
  // skipped the removal and injected a SECOND sheet on top of one whose string
  // it no longer had. That is unrevertable — the page needs two removals and
  // only one string is persisted — and the report said
  // `replacedPriorApply: false`, which `protocol.ts` documents as "a prior
  // apply on this tab was removed first". It is the one fail-OPEN branch on a
  // path where every other decision aborts rather than risk stacking.
  //
  // A corrupted handle is unlikely today. Any future schema change to
  // `AppliedCssHandle` turns every live handle into this case at once, which is
  // why it is a refusal rather than a best effort.
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  await page.evaluate(() => document.fonts.ready);
  const pristine = await snapshot(page);

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  expect((await sendApply(popup, tabId)).ok).toBe(true);
  const styled = await snapshot(page);
  expect(styled).not.toEqual(pristine);
  const css = await persistedCss(background, tabId);

  // Corrupt exactly one field, the way a schema change would. The CSS is left
  // intact, so the sheet on the page is still removable — by someone who can
  // read the handle.
  await background.evaluate(
    async ([key, text]) => {
      await chrome.storage.session.set({
        [key as string]: { tabId: 'not-a-number', css: text, appliedAt: 'not-a-number' },
      });
    },
    [APPLIED_CSS_KEY(tabId), css] as const,
  );

  const second = await sendApply(popup, tabId);
  expect(second.ok).toBe(false);
  expect(second.error?.code).toBe('internal-error');

  // The page is untouched by the refused apply: still exactly one sheet, so one
  // removal returns it to pristine. Under the fail-open behaviour this was
  // false — a second sheet had been stacked and the page stayed styled.
  await removeOnce(background, tabId, css ?? '');
  await page.evaluate(() => document.fonts.ready);
  expect(await snapshot(page)).toEqual(pristine);
});

test('apply: a missing library entry is refused, and nothing is injected', async ({
  context,
  background,
  extensionId,
}) => {
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  const pristine = await snapshot(page);
  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());

  const response = (await popup.evaluate(
    (target) =>
      chrome.runtime.sendMessage({
        type: 'apply/request',
        libraryEntryId: 'no-such-entry',
        targetTabId: target,
      }),
    tabId,
  )) as ApplyResult;

  expect(response).toMatchObject({
    type: 'apply/response',
    ok: false,
    error: { code: 'invalid-message', path: 'message.libraryEntryId' },
  });
  expect(await snapshot(page)).toEqual(pristine);
  expect(await persistedCss(background, tabId)).toBeNull();
});
