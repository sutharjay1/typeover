// SPDX-License-Identifier: GPL-3.0-or-later
//
// M1-1 SPIKE — throwaway-but-committed. Answers SPEC §6.4/§13's blocking
// question: does a target page's `Content-Security-Policy: font-src ...`
// block a `data:font/woff2;base64,...` @font-face that an *extension*
// injects via `chrome.scripting.insertCSS`, the same way it would block one
// injected by the page itself? Extension-injected stylesheets are exempt
// from a page's `style-src`; whether the FONT FETCH that @font-face
// triggers is likewise exempt from `font-src` is the open question — Chrome
// does not document this explicitly, so it has to be measured.
//
// NOT wired into `pnpm test:e2e` (see playwright.config.ts's `testDir`:
// './tests/e2e' — this file lives under tests/spikes and is invisible to
// that config). Run it explicitly via `pnpm spike:csp`
// (playwright.spike.config.ts). Two of its four targets (github.com,
// stripe.com) hit the live network and are a one-off investigation, not
// part of the deterministic suite.
//
// Method, per target:
//  1. Record the target's actual CSP response header with a plain Node
//     `fetch()` (independent of the browser) so the finding states what CSP
//     was really in force on the test date.
//  2. Load the target in the real MV3 spike extension's persistent context
//     (see ./extension.ts) and inject two probe elements via page-side DOM
//     APIs (NOT a <style> tag — that would be the page-injection code path
//     this spike deliberately avoids).
//  3. Call `chrome.scripting.insertCSS` from the extension's background
//     service worker (via Playwright's `worker.evaluate`) with an
//     `@font-face` whose `src` is `data:font/woff2;base64,...` (the exact
//     bytes of tests/fixtures/assets/typeover-test-sans.woff2), applied to
//     one probe element; the other probe element stays on the `monospace`
//     fallback for comparison.
//  4. Wait for `document.fonts.ready`, then check three independent
//     signals: `document.fonts.check()`, the `FontFace.status` of the
//     injected face (`'loaded'` vs `'error'`), and a getBoundingClientRect
//     width comparison between the two probe elements (identical widths
//     mean the target element silently fell back to `monospace`, same as
//     the control element — proof the custom glyphs never rendered, not
//     just that the family name matched).
//  5. Listen for `securitypolicyviolation` DOM events and relevant console
//     messages for the clearest direct signal of a CSP-caused block.
//
// See docs/spikes/2026-09-font-src-csp.md for the write-up of results.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from './extension';

const here = fileURLToPath(new URL('.', import.meta.url));
const FONT_PATH = resolve(here, '../../fixtures/assets/typeover-test-sans.woff2');
const FONT_BASE64 = readFileSync(FONT_PATH).toString('base64');

const PROBE_FAMILY = 'TypeoverSpikeProbe';
const PROBE_TEXT = 'ABCABCABCABCABC';
// Deliberately NOT `monospace`: the tiny test font's rectangle glyphs turned
// out (empirically, in the control run) to have near-identical advance
// widths to the platform's default monospace font, which made a
// monospace-vs-monospace width comparison useless as a discriminator. A
// serif fallback's proportional metrics are far enough from the custom
// font's fixed-width rectangle glyphs to produce a real, measurable delta
// when the custom font actually loads.
const FALLBACK_FAMILY = "'Georgia', serif";

type Target = {
  /** Short id used in output and the written results file. */
  id: string;
  /** Human label for the finding doc. */
  label: string;
  url: string;
  /** True for the two fixture targets served by tests/server.mjs. */
  local: boolean;
};

const LOCAL_BASE = 'http://localhost:4173';

const TARGETS: Target[] = [
  {
    id: 'control-no-csp',
    label: 'Control: self-hosted-webfont fixture (no restrictive CSP)',
    url: `${LOCAL_BASE}/self-hosted-webfont/`,
    local: true,
  },
  {
    id: 'strict-csp-fixture',
    label: "M0-13 fixture: font-src 'self'",
    url: `${LOCAL_BASE}/strict-csp/`,
    local: true,
  },
  {
    id: 'github-com',
    label: 'github.com (live network)',
    url: 'https://github.com/',
    local: false,
  },
  {
    id: 'stripe-com',
    label: 'stripe.com (live network)',
    url: 'https://stripe.com/',
    local: false,
  },
];

type CspViolation = { violatedDirective: string; blockedURI: string; effectiveDirective?: string };
type FontFaceEntry = { family: string; status: string };

type ProbeMeasurement = {
  fontsCheck: boolean;
  entries: FontFaceEntry[];
  widthTarget: number | null;
  widthFallback: number | null;
  cspViolations: CspViolation[];
};

for (const target of TARGETS) {
  test(`font-src CSP probe: ${target.id}`, async ({ page, context, extensionId }) => {
    test.setTimeout(90_000);
    void extensionId; // not needed directly; context/worker below is what matters

    // --- Step 1: the real CSP header, fetched independently of the browser ---
    let cspHeader: string | null = null;
    let fetchError: string | null = null;
    try {
      const res = await fetch(target.url, { redirect: 'follow' });
      cspHeader = res.headers.get('content-security-policy');
    } catch (err) {
      fetchError = String(err instanceof Error ? err.message : err);
    }

    // --- Step 2: console + navigation ---
    const consoleMessages: string[] = [];
    page.on('console', (msg) => {
      const text = msg.text();
      if (/content security policy|csp|font-src|blocked/i.test(text)) {
        consoleMessages.push(`[${msg.type()}] ${text}`);
      }
    });

    await page.goto(target.url, { waitUntil: 'load' });
    const currentUrl = page.url();

    // Install the violation listener and the two probe elements from the
    // page's own JS context (plain DOM APIs — not a <style> tag).
    await page.evaluate(
      ({ family, text }) => {
        (window as unknown as { __cspViolations: CspViolation[] }).__cspViolations = [];
        document.addEventListener('securitypolicyviolation', (event) => {
          (window as unknown as { __cspViolations: CspViolation[] }).__cspViolations.push({
            violatedDirective: event.violatedDirective,
            blockedURI: event.blockedURI,
            effectiveDirective: event.effectiveDirective,
          });
        });
        const target_ = document.createElement('div');
        target_.id = 'typeover-spike-probe-target';
        target_.textContent = text;
        const fallback = document.createElement('div');
        fallback.id = 'typeover-spike-probe-fallback';
        fallback.textContent = text;
        document.documentElement.appendChild(target_);
        document.documentElement.appendChild(fallback);
        void family;
      },
      { family: PROBE_FAMILY, text: PROBE_TEXT },
    );

    // --- Step 3: chrome.scripting.insertCSS from the real background SW ---
    let [worker] = context.serviceWorkers();
    if (!worker) worker = await context.waitForEvent('serviceworker');

    const css = `
@font-face {
  font-family: '${PROBE_FAMILY}';
  src: url('data:font/woff2;base64,${FONT_BASE64}') format('woff2');
  font-weight: 400;
  font-style: normal;
  font-display: block;
}
#typeover-spike-probe-target { font-family: '${PROBE_FAMILY}', ${FALLBACK_FAMILY}; font-size: 40px; white-space: nowrap; position: absolute; top: -9999px; left: -9999px; }
#typeover-spike-probe-fallback { font-family: ${FALLBACK_FAMILY}; font-size: 40px; white-space: nowrap; position: absolute; top: -9999px; left: -9999px; }
`;

    const insertResult = await worker.evaluate(
      async ({ url, cssText }) => {
        const tabs = await chrome.tabs.query({});
        const tab = tabs.find((t) => t.url === url);
        if (!tab || tab.id === undefined) {
          return {
            ok: false,
            error: `no matching tab for url ${url}; saw: ${tabs.map((t) => t.url).join(', ')}`,
          };
        }
        try {
          await chrome.scripting.insertCSS({ target: { tabId: tab.id }, css: cssText });
          return { ok: true, tabId: tab.id };
        } catch (err) {
          return { ok: false, error: String(err instanceof Error ? err.message : err) };
        }
      },
      { url: currentUrl, cssText: css },
    );

    // --- Step 4/5: wait for fonts to settle, measure, collect violations ---
    const measurement = await page.evaluate(
      async ({ family }) => {
        await Promise.race([
          document.fonts.ready,
          new Promise((resolve) => setTimeout(resolve, 3000)),
        ]);
        // One more tick: FontFace status can settle a beat after `ready`.
        await new Promise((resolve) => setTimeout(resolve, 250));

        const fontsCheck = document.fonts.check(`40px "${family}"`);
        const entries: FontFaceEntry[] = Array.from(document.fonts).map((f) => ({
          family: f.family,
          status: f.status,
        }));

        const targetEl = document.getElementById('typeover-spike-probe-target');
        const fallbackEl = document.getElementById('typeover-spike-probe-fallback');

        return {
          fontsCheck,
          entries,
          widthTarget: targetEl ? targetEl.getBoundingClientRect().width : null,
          widthFallback: fallbackEl ? fallbackEl.getBoundingClientRect().width : null,
          cspViolations:
            (window as unknown as { __cspViolations?: CspViolation[] }).__cspViolations ?? [],
        } satisfies ProbeMeasurement;
      },
      { family: PROBE_FAMILY },
    );

    const probeEntry = measurement.entries.find(
      (e) => e.family.replace(/["']/g, '') === PROBE_FAMILY,
    );
    const widthsDiffer =
      measurement.widthTarget !== null &&
      measurement.widthFallback !== null &&
      Math.abs(measurement.widthTarget - measurement.widthFallback) > 0.5;
    const rendered =
      measurement.fontsCheck === true && probeEntry?.status === 'loaded' && widthsDiffer;

    const dataUriViolations = measurement.cspViolations.filter(
      (v) => v.blockedURI === 'data' || v.blockedURI?.startsWith('data:'),
    );

    const result = {
      id: target.id,
      label: target.label,
      url: target.url,
      cspHeaderObserved: cspHeader,
      cspHeaderFetchError: fetchError,
      insertCssResult: insertResult,
      fontsCheck: measurement.fontsCheck,
      probeFontFaceStatus: probeEntry?.status ?? '(no matching FontFace entry)',
      allFontFaceEntries: measurement.entries,
      widthTargetPx: measurement.widthTarget,
      widthFallbackPx: measurement.widthFallback,
      widthsDiffer,
      rendered,
      verdict: rendered ? 'RENDERED (not blocked)' : 'DID NOT RENDER (blocked or failed)',
      cspViolationEvents: measurement.cspViolations,
      fontSrcRelatedCspViolations: dataUriViolations,
      relevantConsoleMessages: consoleMessages,
    };

    // Print as a clearly delimited JSON block so `pnpm spike:csp` output can
    // be pasted directly into the finding doc's evidence section.
    console.log(`\n===== SPIKE RESULT: ${target.id} =====`);
    console.log(JSON.stringify(result, null, 2));
    console.log(`===== END SPIKE RESULT: ${target.id} =====\n`);

    // Sanity assertions so a broken harness fails loudly instead of
    // silently reporting a false verdict — NOT assertions about the CSP
    // question itself (this file only records evidence; docs/spikes/... is
    // where the verdict is stated).
    expect(insertResult.ok, `insertCSS should not throw: ${JSON.stringify(insertResult)}`).toBe(
      true,
    );
    expect(measurement.widthTarget, 'probe-target element must be measurable').not.toBeNull();
    expect(measurement.widthFallback, 'probe-fallback element must be measurable').not.toBeNull();
  });
}
