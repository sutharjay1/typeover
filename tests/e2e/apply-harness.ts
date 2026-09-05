// SPDX-License-Identifier: GPL-3.0-or-later
// The shared harness behind `pnpm test:e2e -g "apply"` and `-g "revert"`.
//
// Everything here was written for M4-4's apply suite and is used unchanged by
// M4-5's revert suite, which is the reason it moved out of apply.spec.ts rather
// than being copied into a second file. Two of these values in particular are
// MEASUREMENTS with their measurements written down — `PRESERVED_PROPERTIES`
// (every member checked stable across all 283 elements of all 16 fixtures) and
// `SAMPLE_SELECTORS` (chosen so the sample is non-trivial on every fixture) —
// and a copy of a measured list is a copy that drifts from the measurement.
//
// Nothing here asserts anything. The specs own their claims; this file owns the
// seeding, the messaging, and the two style fingerprints both suites compare.

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Page, Worker } from '@playwright/test';

const here = fileURLToPath(new URL('.', import.meta.url));
const BODY_FACE_TTF = resolve(here, '../fixtures/assets/typeover-body-face.ttf');

// ---------------------------------------------------------------------------
// The capture every test applies
// ---------------------------------------------------------------------------

export const FONT_ID = 'e2e-body-face';
export const FAMILY = 'Typeover Body Face';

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
export const SCALE = [12, 15, 17, 20, 24, 30, 36, 48].map((size) => ({
  size,
  lineHeight: 1.4,
  letterSpacing: 0,
}));

export function token(role: string, size: number, lineHeight: number) {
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
export const LADDER = { h2: 36, h3: 30, h4: 24, h5: 20 } as const;

export function captureDocument(capturedAt: number) {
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

export const LIBRARY_KEY = 'typeover.library';
export const FONT_ASSET_KEY = `typeover.session.font.${FONT_ID}`;
export const APPLIED_CSS_KEY = (tabId: number) => `typeover.session.appliedCss.${tabId}`;
export const ENTRY_ID = 'e2e-entry';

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
export async function seed(
  background: Worker,
  options: { withBytes?: boolean } = {},
): Promise<void> {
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
export async function tabIdFor(background: Worker, url: string): Promise<number> {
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

export type ApplyResult = {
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
export async function sendApply(popup: Page, tabId: number): Promise<ApplyResult> {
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

export type RevertResult = {
  type: string;
  ok: boolean;
  tabId?: number;
  error?: { code: string; message: string };
};

/**
 * Send a real `revert/request` from a real extension page.
 *
 * NOT `background.evaluate(() => chrome.runtime.sendMessage(...))`, for the
 * reason {@link sendApply} gives: a script's own `sendMessage` is never
 * delivered back to its own `onMessage` listeners. Sending from the popup also
 * means the message travels the real transport and is validated by the real
 * `guards.ts` on arrival — and, critically for revert.spec.ts's `revert after
 * eviction`, that it is capable of WAKING a worker that is not running.
 *
 * Lives here rather than in revert.spec.ts (M4-5 wrote it there) because M4-6's
 * suite needs the same real message path, and a second copy of it would be a
 * second thing to keep in step with `guards.ts`.
 */
export async function sendRevert(popup: Page, tabId: number): Promise<RevertResult> {
  return popup.evaluate(
    (target) =>
      chrome.runtime.sendMessage({
        type: 'revert/request',
        tabId: target,
      }) as Promise<RevertResult>,
    tabId,
  );
}

/** The exact string the executor persisted for this tab, which M4-5 will byte-compare. */
export async function persistedCss(background: Worker, tabId: number): Promise<string | null> {
  return background.evaluate(async (key) => {
    const result = await chrome.storage.session.get(key);
    const handle = result[key] as { css?: string } | undefined;
    return handle?.css ?? null;
  }, APPLIED_CSS_KEY(tabId));
}

/** One `removeCSS`, at the origin the executor injected with. */
export async function removeOnce(background: Worker, tabId: number, css: string): Promise<void> {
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
export const SAMPLE_SELECTORS = [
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

export type StyleSnapshot = Record<string, Record<string, string>>;

export async function snapshot(page: Page): Promise<StyleSnapshot> {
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
export async function advance(page: Page, selector: string): Promise<number> {
  return page.evaluate((target) => {
    const element = document.querySelector(target);
    if (element === null) throw new Error(`fixture is missing ${target}`);
    const size = Number.parseFloat(getComputedStyle(element).fontSize);
    const characters = Math.max(1, [...(element.textContent ?? '')].length);
    return element.getBoundingClientRect().width / size / characters;
  }, selector);
}

export async function fontSizes(page: Page): Promise<Record<string, number>> {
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
export async function openPopup(context: BrowserContext, extensionId: string) {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`, { waitUntil: 'load' });
  return popup;
}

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
export const PRESERVED_PROPERTIES = [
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
export async function preservedStyles(page: Page): Promise<Record<string, Record<string, string>>> {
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
export const FIXTURES = [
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
export const BUDGET_MS = 1000;
