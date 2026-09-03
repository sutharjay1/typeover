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
// (playwright.spike.config.ts). Two of its six targets (github.com,
// stripe.com) hit the live network and are a one-off investigation, not
// part of the deterministic suite; the other four are offline fixtures
// served by tests/server.mjs and are what `pnpm spike:csp` asserts on as a
// regression guard (fix round 1, finding I3).
//
// Method, per target:
//  1. Record the target's actual CSP response header with a plain Node
//     `fetch()` (independent of the browser) so the finding states what CSP
//     was really in force on the test date. Also inspect the page's own
//     markup for a `<meta http-equiv="Content-Security-Policy">` tag
//     (fix round 1, finding I7) — the finding doc's claim that live targets
//     deliver CSP as a header only, with no matching <meta>, is measured
//     here rather than asserted from memory.
//  2. Load the target in the real MV3 spike extension's persistent context
//     (see ./extension.ts) and inject two probe elements via page-side DOM
//     APIs (NOT a <style> tag — that would be the page-injection code path
//     this spike deliberately avoids), using a uniquely-named global
//     (`__typeoverSpikeCspViolations`) so a fixture's own CSP-violation
//     listener, if any, can never collide with this harness's signal
//     (fix round 1, finding I2).
//  3. Call `chrome.scripting.insertCSS` from the extension's background
//     service worker (via Playwright's `worker.evaluate`) with an
//     `@font-face` whose `src` is `data:font/woff2;base64,...` (the exact
//     bytes of tests/fixtures/assets/typeover-test-sans.woff2), applied to
//     one probe element; the other probe element stays on a dedicated,
//     metrically-distant fallback family for comparison (see
//     FALLBACK_FAMILY below — deliberately NOT `monospace`).
//  4. Wait for `document.fonts.ready`, then check three independent
//     signals: `document.fonts.check()`, the `FontFace.status` of the
//     injected face (`'loaded'` vs `'error'`), and a getBoundingClientRect
//     width comparison between the two probe elements (identical widths
//     mean the target element silently fell back to FALLBACK_FAMILY, same
//     as the control element — proof the custom glyphs never rendered, not
//     just that the family name matched).
//  5. Listen for `securitypolicyviolation` DOM events (recording both
//     `violatedDirective` and `effectiveDirective` — fix round 1, finding
//     I4a) and relevant console messages for the clearest direct signal of
//     a CSP-caused block.
//  6. Print a structured JSON block per target AND append it (with base64
//     font payloads elided) to the committed evidence artifact at
//     docs/spikes/evidence/2026-09-font-src-csp.json (fix round 1, finding
//     I1) — that file, not hand-transcribed prose, is the primary evidence
//     artifact.
//  7. On the offline fixture targets, assert the expected rendered outcome
//     so a future Chrome regression (or accidental revert of this harness)
//     fails `pnpm spike:csp` loudly instead of silently (fix round 1,
//     finding I3). Live-network targets stay non-asserting on the verdict
//     (their CSP can drift independently of this repo) and can be skipped
//     entirely offline via SPIKE_OFFLINE=1.
//
// See docs/spikes/2026-09-font-src-csp.md for the write-up of results.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from './extension';

const here = fileURLToPath(new URL('.', import.meta.url));
const FONT_PATH = resolve(here, '../../fixtures/assets/typeover-test-sans.woff2');
const FONT_BASE64 = readFileSync(FONT_PATH).toString('base64');

const EVIDENCE_PATH = resolve(here, '../../../docs/spikes/evidence/2026-09-font-src-csp.json');

const PROBE_FAMILY = 'TypeoverSpikeProbe';
const PROBE_TEXT = 'ABCABCABCABCABC';
// Deliberately NOT `monospace`: the tiny test font's rectangle glyphs turned
// out (empirically, in the control run) to have near-identical advance
// widths to the platform's default monospace font, which made a
// monospace-vs-monospace width comparison useless as a discriminator (an
// earlier draft of this harness's header comment claimed the probe "stays
// on the monospace fallback" — that was stale/wrong even at the time and is
// corrected here in fix round 1). A proportional serif fallback's metrics
// are far enough from the custom font's fixed-width rectangle glyphs to
// produce a real, measurable delta when the custom font actually loads.
// `'Georgia'` alone is platform-dependent (not installed on most Linux
// distros, which fall back to a generic serif there too) — listing
// `'Liberation Serif'` (the common Linux metric-compatible substitute)
// ahead of the generic `serif` keyword keeps the comparison meaningful
// cross-platform without depending on Georgia specifically being present.
const FALLBACK_FAMILY = "'Georgia', 'Liberation Serif', serif";

type Target = {
  /** Short id used in output and the written results file. */
  id: string;
  /** Human label for the finding doc. */
  label: string;
  url: string;
  /** True for fixture targets served by tests/server.mjs. */
  local: boolean;
  /**
   * Expected `rendered` outcome for this target, asserted when non-null.
   * `null` means "don't assert the verdict" — reserved for the live-network
   * targets, whose CSP can change independent of this repository (fix
   * round 1, finding I3: assertions belong on the durable offline fixtures).
   */
  expectedRendered: boolean | null;
};

const LOCAL_BASE = 'http://localhost:4173';

const TARGETS: Target[] = [
  {
    id: 'control-no-csp',
    label: 'Control: self-hosted-webfont fixture (no restrictive CSP)',
    url: `${LOCAL_BASE}/self-hosted-webfont/`,
    local: true,
    expectedRendered: true,
  },
  {
    id: 'strict-csp-fixture',
    label: "M0-13 fixture: font-src 'self'",
    url: `${LOCAL_BASE}/strict-csp/`,
    local: true,
    expectedRendered: false,
  },
  {
    id: 'default-src-csp-fixture',
    label: "default-src 'self' only, no explicit font-src (fix round 1, I4a)",
    url: `${LOCAL_BASE}/default-src-csp/`,
    local: true,
    // The `default-src` fallback covers font-src when font-src is absent
    // (CSP fallback-list semantics), so this is expected to block the same
    // as an explicit restrictive font-src. Asserted (not just observed)
    // because that expectation is itself part of what this fix round set
    // out to confirm empirically — see the finding doc for the measured
    // violatedDirective/effectiveDirective values this produced.
    expectedRendered: false,
  },
  {
    id: 'permissive-csp-fixture',
    label: "font-src 'self' data: (fix round 1, I4b)",
    url: `${LOCAL_BASE}/permissive-csp/`,
    local: true,
    expectedRendered: true,
  },
  {
    id: 'github-com',
    label: 'github.com (live network)',
    url: 'https://github.com/',
    local: false,
    expectedRendered: null,
  },
  {
    id: 'stripe-com',
    label: 'stripe.com (live network)',
    url: 'https://stripe.com/',
    local: false,
    expectedRendered: null,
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
  metaCspTags: string[];
};

/**
 * Elide base64 font payloads from a string before it's written to the
 * committed evidence artifact or printed — the finding is about CSP
 * enforcement behavior, not about carrying a font's bytes around in
 * version control twice over (fix round 1, finding I1).
 */
function redactBase64Fonts<T>(value: T): T {
  const json = JSON.stringify(value, (_key, v) => {
    if (typeof v === 'string') {
      return v.replace(/(data:font\/woff2;base64,)[A-Za-z0-9+/=]+/g, '$1<ELIDED>');
    }
    return v;
  });
  return JSON.parse(json) as T;
}

/** Append/replace this target's entry in the committed evidence file. */
function writeEvidence(id: string, result: unknown): void {
  mkdirSync(dirname(EVIDENCE_PATH), { recursive: true });
  let existing: Record<string, unknown> = {};
  try {
    existing = JSON.parse(readFileSync(EVIDENCE_PATH, 'utf8'));
  } catch {
    existing = {};
  }
  existing[id] = redactBase64Fonts(result);
  // Tests run serially (playwright.spike.config.ts: fullyParallel: false,
  // workers: 1), so this read-modify-write has no concurrent-writer race.
  writeFileSync(EVIDENCE_PATH, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
}

for (const target of TARGETS) {
  test(`font-src CSP probe: ${target.id}`, async ({ page, context, extensionId }) => {
    test.setTimeout(90_000);
    void extensionId; // not needed directly; context/worker below is what matters

    // Fix round 1, finding I3: keep the guard runnable fully offline.
    test.skip(
      !target.local && process.env.SPIKE_OFFLINE === '1',
      'live network target skipped (SPIKE_OFFLINE=1)',
    );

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
    // page's own JS context (plain DOM APIs — not a <style> tag). Uses a
    // uniquely-named global (`__typeoverSpikeCspViolations`, not the more
    // generic `__cspViolations` a fixture might also define) so this
    // harness's signal can never collide with a fixture's own listener
    // (fix round 1, finding I2).
    await page.evaluate(
      ({ family, text }) => {
        (
          window as unknown as { __typeoverSpikeCspViolations: CspViolation[] }
        ).__typeoverSpikeCspViolations = [];
        document.addEventListener('securitypolicyviolation', (event) => {
          (
            window as unknown as { __typeoverSpikeCspViolations: CspViolation[] }
          ).__typeoverSpikeCspViolations.push({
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

        // Fix round 1, finding I7: measure whether this page carries a
        // <meta http-equiv="Content-Security-Policy"> tag, rather than
        // asserting from memory that live targets never do.
        const metaCspTags = Array.from(
          document.querySelectorAll('meta[http-equiv="Content-Security-Policy" i]'),
        ).map((el) => el.getAttribute('content') ?? '');

        return {
          fontsCheck,
          entries,
          widthTarget: targetEl ? targetEl.getBoundingClientRect().width : null,
          widthFallback: fallbackEl ? fallbackEl.getBoundingClientRect().width : null,
          cspViolations:
            (window as unknown as { __typeoverSpikeCspViolations?: CspViolation[] })
              .__typeoverSpikeCspViolations ?? [],
          metaCspTags,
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
    // NOTE: `rendered` is a conjunction of all three signals, which biases
    // it toward reporting "blocked" — any one signal failing to line up
    // (e.g. a slow-settling FontFace.status, or a font whose fallback
    // happens to be metrically close) flips this to false even if the font
    // in fact loaded. Treat this flag as a convenience summary only; the
    // finding doc's verdict rests on the three signals agreeing
    // individually, not on this flag (fix round 1, minor item).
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
      metaCspTagsObserved: measurement.metaCspTags,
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

    // Print as a clearly delimited JSON block (base64 elided) so
    // `pnpm spike:csp` output can be pasted directly into the finding doc's
    // evidence section.
    const printable = redactBase64Fonts(result);
    console.log(`\n===== SPIKE RESULT: ${target.id} =====`);
    console.log(JSON.stringify(printable, null, 2));
    console.log(`===== END SPIKE RESULT: ${target.id} =====\n`);

    // Fix round 1, finding I1: the raw per-target result, not just a hand
    // transcription, is the committed evidence artifact.
    writeEvidence(target.id, result);

    // Sanity assertions so a broken harness fails loudly instead of
    // silently reporting a false verdict.
    expect(insertResult.ok, `insertCSS should not throw: ${JSON.stringify(insertResult)}`).toBe(
      true,
    );
    expect(measurement.widthTarget, 'probe-target element must be measurable').not.toBeNull();
    expect(measurement.widthFallback, 'probe-fallback element must be measurable').not.toBeNull();

    // Fix round 1, finding I3: verdict assertions on the durable offline
    // fixtures, so `pnpm spike:csp` FAILS if this behavior ever regresses
    // (e.g. a future Chromium version exempting insertCSS from font-src, or
    // someone accidentally weakening a fixture's CSP). Live-network targets
    // are deliberately left non-asserting (expectedRendered === null) since
    // their CSP is outside this repo's control.
    if (target.expectedRendered !== null) {
      expect(
        rendered,
        `expected rendered=${target.expectedRendered} for ${target.id}, got ${rendered}. ` +
          `If this genuinely flipped, that's a real finding — update ` +
          `docs/spikes/2026-09-font-src-csp.md's verdict, don't just adjust this assertion.`,
      ).toBe(target.expectedRendered);
    }
  });
}
