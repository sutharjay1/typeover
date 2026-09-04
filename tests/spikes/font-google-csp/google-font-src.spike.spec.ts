// SPDX-License-Identifier: GPL-3.0-or-later
//
// M3-5 SPIKE — throwaway-but-committed. Answers the question the M3-5 brief
// raises before any rung-2 code can be trusted: DOES RUNG 2 DIE TO THE SAME
// CSP THAT KILLS RUNG 1?
//
// The M1-1 spike (docs/spikes/2026-09-font-src-csp.md) established that a
// strict `font-src` blocks an extension-injected `data:` font — rung 1 —
// including on any page with a bare `default-src` and no explicit `font-src`.
// `font-src 'self'` blocks `https://fonts.gstatic.com` for exactly the same
// reason it blocks `data:`, so the obvious hypothesis is that rungs 1 and 2
// share a single point of failure and that on a strict-CSP page only rungs 3
// and 4 survive. That hypothesis is measured here rather than assumed, and it
// turns out to be HALF right in a way that matters — see
// docs/spikes/2026-09-google-fonts-csp.md for the write-up.
//
// NOT wired into `pnpm test:e2e` (playwright.config.ts's `testDir` is
// './tests/e2e'; this lives under tests/spikes and is invisible to it). Run it
// explicitly via `pnpm spike:google` (playwright.spike.config.ts). Two of its
// targets hit the live network and are a one-off investigation, not part of
// the deterministic suite; they can be skipped with `SPIKE_OFFLINE=1`.
//
// ---------------------------------------------------------------------------
// The three probes, and why rung 2 needs two of them
// ---------------------------------------------------------------------------
//
// Rung 1 is one fetch: an `@font-face` whose `src` is a `data:` URI, governed
// by `font-src` alone. Rung 2 is not so simple, because Google Fonts splits
// its delivery — `fonts.googleapis.com` serves a stylesheet and
// `fonts.gstatic.com` serves the binaries that stylesheet names — so HOW the
// stylesheet is obtained decides which directives are in play. Two candidate
// deliveries are measured against rung 1 as the reference:
//
//   - `rung1-data`   — the M1-1 probe, re-run here as the reference column.
//                      `@font-face { src: url(data:font/woff2;base64,…) }`.
//                      Governed by `font-src`.
//   - `rung2-import` — the delivery written FIRST: `@import url(<css2 url>)`
//                      at the top of the injected stylesheet, letting the
//                      browser fetch Google's CSS and then the font. In
//                      principle governed by `style-src` (the import) AND
//                      `font-src` (the font). IT DOES NOT WORK AT ALL —
//                      Chromium does not resolve an `@import` inside a
//                      stylesheet injected through `insertCSS`, silently,
//                      even with no CSP present. Kept as a probe rather than
//                      deleted: a silent no-op is exactly the finding that
//                      gets rediscovered if it only lives in prose, and this
//                      pins it so a future Chromium change shows up.
//   - `rung2-inline` — the delivery that SHIPPED, once the above was measured:
//                      the extension fetches the CSS2 stylesheet itself and
//                      injects its TEXT, so the only fetch the page makes is
//                      the font. Governed by `font-src` only — the same
//                      single directive rung 1 answers to.
//
// That the shipped delivery has no `style-src` exposure is not an assumption
// either: `import-style-csp` is a fixture whose `default-src 'self'` blocks
// any cross-origin stylesheet the page itself could fetch, while its
// `font-src` names the font CDN. `rung2-inline` rendering there is the proof.
//
// ---------------------------------------------------------------------------
// Method (deliberately the M1-1 harness's, so the two are comparable)
// ---------------------------------------------------------------------------
//
//  1. Record the target's real CSP response header with a plain Node `fetch()`
//     — independent of the browser, so the write-up states what was actually
//     in force rather than what a fixture is believed to send.
//  2. Navigate, then install a `securitypolicyviolation` listener and two
//     probe elements from the page's own JS context via plain DOM APIs — NOT
//     a `<style>` tag, which would be the page-injection code path this spike
//     is testing against. The listener's global is uniquely named so a
//     fixture's own listener cannot collide with it (M1-1 fix round 1, I2).
//  3. Call `chrome.scripting.insertCSS` from the real MV3 background service
//     worker with ONE probe's CSS. One probe per test, so a violation event is
//     attributable to it by construction rather than by elimination.
//  4. Await `document.fonts.ready` (raced against a timeout), then read three
//     independent signals: `document.fonts.check`, the injected `FontFace`'s
//     `.status`, and a width comparison against a fallback element pinned to a
//     metrically distant family this harness controls.
//  5. Record violations and console messages, print a delimited JSON block,
//     and append the same result to the committed evidence artifact.
//  6. Assert the expected outcome on the offline fixtures so a regression
//     fails loudly. Live targets stay non-asserting — their CSP is outside
//     this repository's control.
//
// A NOTE ON THE FALLBACK FAMILY, inherited from M1-1 and load-bearing: the
// comparison element is pinned to a proportional serif stack, NOT to
// `monospace`. The tiny test font's rectangle glyphs have advance widths close
// enough to the platform monospace default that a monospace comparison
// produced a false negative on the control target. Do not "simplify" it back.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from './extension';

const here = fileURLToPath(new URL('.', import.meta.url));
const FONT_PATH = resolve(here, '../../fixtures/assets/typeover-test-sans.woff2');
const FONT_BASE64 = readFileSync(FONT_PATH).toString('base64');

const EVIDENCE_PATH = resolve(here, '../../../docs/spikes/evidence/2026-09-google-fonts-csp.json');

const LOCAL_BASE = 'http://localhost:4173';
/** A genuinely different origin, same server process. Stands in for the font CDN. */
const CDN_BASE = 'http://127.0.0.1:4173';
const CDN_CSS_URL = `${CDN_BASE}/cdn-assets/google-fonts-css2.css`;

/** The real endpoint, used only by the live-network targets. Built the way
 * `packages/core/src/fonts/google.ts` builds it, so the spike measures the
 * string the product would actually inject. */
const GOOGLE_CSS_URL =
  'https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,400&display=swap';

// See the note at the end of the file header.
const FALLBACK_FAMILY = "'Georgia', 'Liberation Serif', serif";
const PROBE_TEXT = 'ABCABCABCABCABC';

type ProbeId = 'rung1-data' | 'rung2-import' | 'rung2-inline';

const PROBE_IDS: readonly ProbeId[] = ['rung1-data', 'rung2-import', 'rung2-inline'];

type Probe = {
  id: ProbeId;
  /** SPEC §6.4 rung this probe stands for. */
  rung: 1 | 2;
  /** Which CSP directives govern it — the whole reason there are three probes. */
  governedBy: string;
  /** The family the probe element asks for. */
  family: string;
  /** The injected CSS. `@import`, where present, must come FIRST or the browser drops it. */
  css: string;
};

/** Rung 1's reference probe, identical for every target. */
const RUNG1_PROBE: Probe = {
  id: 'rung1-data',
  rung: 1,
  governedBy: 'font-src',
  family: 'TypeoverRung1Data',
  css: `@font-face { font-family: 'TypeoverRung1Data'; src: url('data:font/woff2;base64,${FONT_BASE64}') format('woff2'); font-weight: 400; font-style: normal; font-display: block; }`,
};

const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

/**
 * Fetch a stylesheet's text from Node, the way the extension's rung-2 loader
 * fetches it from the content script.
 *
 * The UA header matters for the live endpoint: `fonts.googleapis.com/css2` is
 * UA-conditional and serves woff2 only to modern browsers, so Node's default
 * UA would get a different, older-format response than the one the product
 * would actually inject.
 */
async function fetchStylesheet(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': CHROME_UA } });
  if (!res.ok) throw new Error(`stylesheet fetch for ${url} answered ${res.status}`);
  return res.text();
}

async function probesFor(target: Target): Promise<Probe[]> {
  const cssUrl = target.local ? CDN_CSS_URL : GOOGLE_CSS_URL;
  // `Typeover Imported CDN Sans` is what
  // tests/fixtures/cdn-assets/google-fonts-css2.css declares; `Inter` is what
  // the live CSS2 response declares.
  const family = target.local ? 'Typeover Imported CDN Sans' : 'Inter';
  const stylesheet = await fetchStylesheet(cssUrl);
  return [
    RUNG1_PROBE,
    {
      id: 'rung2-import',
      rung: 2,
      governedBy: 'style-src (the import) + font-src (the font)',
      family,
      // The delivery that was written first and does not work — kept as a
      // probe because a silent no-op is exactly the kind of finding that gets
      // re-discovered if it is only written down in prose. `@import` is only
      // valid at the START of a stylesheet, so it is placed first below.
      css: `@import url("${cssUrl}");`,
    },
    {
      id: 'rung2-inline',
      rung: 2,
      governedBy: 'font-src (only — the stylesheet was fetched by us, not by the page)',
      family,
      // THE SHIPPED DESIGN: the stylesheet's text, fetched by the extension
      // and injected verbatim, so the only fetch the page makes is the font
      // itself. In production the text passes through core's
      // `sanitizeGoogleFontsStylesheet` first; that gate is a content check
      // and cannot change the CSP behaviour this spike measures, so it is
      // deliberately not in the loop here — this harness stays a pure browser
      // measurement with no dependency on `packages/core`.
      css: stylesheet,
    },
  ];
}

type Target = {
  id: string;
  label: string;
  url: string;
  local: boolean;
  /**
   * Expected `rendered` per probe. `null` means "record, do not assert" —
   * reserved for the live-network targets, whose CSP can change independently
   * of this repository.
   */
  expected: Record<ProbeId, boolean> | null;
};

const TARGETS: Target[] = [
  {
    id: 'control-no-csp',
    label: 'Control: self-hosted-webfont fixture (no CSP at all)',
    url: `${LOCAL_BASE}/self-hosted-webfont/`,
    local: true,
    // The harness control, and the row that carries this spike's first
    // finding. Rung 1 and the shipped rung-2 delivery MUST render here or
    // nothing below is interpretable — a blocked cell elsewhere would be
    // indistinguishable from a probe that never worked.
    //
    // `rung2-import` is expected FALSE, on a page with no CSP at all. That is
    // the finding, not a broken control: Chromium does not resolve an
    // `@import` inside a stylesheet injected through `chrome.scripting
    // .insertCSS`, silently — no violation event, no console message. It is
    // pinned here so that if a future Chromium starts honouring it, this
    // spike says so.
    expected: { 'rung1-data': true, 'rung2-import': false, 'rung2-inline': true },
  },
  {
    id: 'permissive-csp',
    label: "font-src 'self' data: — allows rung 1, names no CDN",
    url: `${LOCAL_BASE}/permissive-csp/`,
    local: true,
    expected: { 'rung1-data': true, 'rung2-import': false, 'rung2-inline': false },
  },
  {
    id: 'strict-csp',
    label: "font-src 'self' — the M0-13 fixture",
    url: `${LOCAL_BASE}/strict-csp/`,
    local: true,
    expected: { 'rung1-data': false, 'rung2-import': false, 'rung2-inline': false },
  },
  {
    id: 'default-src-csp',
    label: "default-src 'self' only, no explicit font-src",
    url: `${LOCAL_BASE}/default-src-csp/`,
    local: true,
    expected: { 'rung1-data': false, 'rung2-import': false, 'rung2-inline': false },
  },
  {
    id: 'font-cdn-csp',
    label: "font-src 'self' <cdn> — what a site that uses a font CDN sends",
    url: `${LOCAL_BASE}/font-cdn-csp/`,
    local: true,
    // The interesting row: rung 1 blocked, rung 2 allowed. The mirror image of
    // `permissive-csp`, and the reason rung 2 is worth building at all.
    expected: { 'rung1-data': false, 'rung2-import': false, 'rung2-inline': true },
  },
  {
    id: 'import-style-csp',
    label: "default-src 'self'; font-src 'self' <cdn> — font allowed, stylesheet not",
    url: `${LOCAL_BASE}/import-style-csp/`,
    local: true,
    // This fixture was built to ask whether the `style-src` exemption
    // extension-injected stylesheets enjoy extends to what they IMPORT. The
    // `@import` finding above makes that question moot — nothing is imported
    // — and turns the fixture into something more useful: proof that the
    // shipped fetch-and-inline delivery has no `style-src` exposure at all.
    // `default-src 'self'` here blocks any cross-origin stylesheet the PAGE
    // could fetch, and `rung2-inline` still renders, because the only fetch
    // the page makes is the font, and `font-src` names the CDN.
    expected: { 'rung1-data': false, 'rung2-import': false, 'rung2-inline': true },
  },
  {
    id: 'example-com',
    label: 'example.com (live network, no CSP) — the real Google Fonts control',
    url: 'https://example.com/',
    local: false,
    expected: null,
  },
  {
    id: 'github-com',
    label: 'github.com (live network, font-src github.githubassets.com)',
    url: 'https://github.com/',
    local: false,
    expected: null,
  },
];

type CspViolation = { violatedDirective: string; blockedURI: string; effectiveDirective?: string };
type FontFaceEntry = { family: string; status: string };

/** Elide base64 font payloads before printing or committing — this finding is
 * about CSP enforcement, not about carrying a font's bytes into version
 * control twice over (M1-1 fix round 1, finding I1). */
function redactBase64Fonts<T>(value: T): T {
  const json = JSON.stringify(value, (_key, v) => {
    if (typeof v === 'string') {
      return v.replace(/(data:font\/woff2;base64,)[A-Za-z0-9+/=]+/g, '$1<ELIDED>');
    }
    return v;
  });
  return JSON.parse(json) as T;
}

function writeEvidence(key: string, result: unknown): void {
  mkdirSync(dirname(EVIDENCE_PATH), { recursive: true });
  let existing: Record<string, unknown> = {};
  try {
    existing = JSON.parse(readFileSync(EVIDENCE_PATH, 'utf8'));
  } catch {
    existing = {};
  }
  existing[key] = redactBase64Fonts(result);
  // Serial by config (playwright.spike.config.ts: workers: 1), so this
  // read-modify-write has no concurrent-writer race.
  writeFileSync(EVIDENCE_PATH, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
}

for (const target of TARGETS) {
  for (const probeId of PROBE_IDS) {
    test(`google fonts CSP probe: ${target.id} / ${probeId}`, async ({ page, context }) => {
      test.setTimeout(90_000);
      test.skip(
        !target.local && process.env.SPIKE_OFFLINE === '1',
        'live network target skipped (SPIKE_OFFLINE=1)',
      );

      const probes = await probesFor(target);
      const probe = probes.find((candidate) => candidate.id === probeId);
      if (probe === undefined) throw new Error(`unreachable: no probe ${probeId}`);

      // --- The real CSP header, read independently of the browser ---------
      let cspHeader: string | null = null;
      let fetchError: string | null = null;
      try {
        const res = await fetch(target.url, { redirect: 'follow' });
        cspHeader = res.headers.get('content-security-policy');
      } catch (err) {
        fetchError = String(err instanceof Error ? err.message : err);
      }

      const consoleMessages: string[] = [];
      page.on('console', (msg) => {
        const text = msg.text();
        if (/content security policy|csp|font-src|style-src|blocked/i.test(text)) {
          consoleMessages.push(`[${msg.type()}] ${text}`);
        }
      });

      await page.goto(target.url, { waitUntil: 'load' });
      const currentUrl = page.url();

      await page.evaluate((text) => {
        (
          window as unknown as { __typeoverGoogleSpikeCsp: CspViolation[] }
        ).__typeoverGoogleSpikeCsp = [];
        document.addEventListener('securitypolicyviolation', (event) => {
          (
            window as unknown as { __typeoverGoogleSpikeCsp: CspViolation[] }
          ).__typeoverGoogleSpikeCsp.push({
            violatedDirective: event.violatedDirective,
            blockedURI: event.blockedURI,
            effectiveDirective: event.effectiveDirective,
          });
        });
        for (const id of ['typeover-google-probe-target', 'typeover-google-probe-fallback']) {
          const el = document.createElement('div');
          el.id = id;
          el.textContent = text;
          document.documentElement.appendChild(el);
        }
      }, PROBE_TEXT);

      // --- insertCSS from the real background service worker --------------
      let [worker] = context.serviceWorkers();
      if (!worker) worker = await context.waitForEvent('serviceworker');

      // `@import` is only honoured at the START of a stylesheet, so the
      // probe's own CSS comes first and the two element rules follow. This is
      // exactly the constraint `googleFontsImportCss` documents for M4.
      const css = `${probe.css}
#typeover-google-probe-target { font-family: '${probe.family}', ${FALLBACK_FAMILY}; font-size: 40px; white-space: nowrap; position: absolute; top: -9999px; left: -9999px; }
#typeover-google-probe-fallback { font-family: ${FALLBACK_FAMILY}; font-size: 40px; white-space: nowrap; position: absolute; top: -9999px; left: -9999px; }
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

      // --- Measure --------------------------------------------------------
      const measurement = await page.evaluate(async (family) => {
        await Promise.race([
          document.fonts.ready,
          new Promise((r) => {
            setTimeout(r, 3000);
          }),
        ]);
        // One more tick: FontFace status can settle a beat after `ready`, and
        // an @import adds a stylesheet fetch ahead of the font fetch.
        await new Promise((r) => {
          setTimeout(r, 500);
        });

        const entries: FontFaceEntry[] = Array.from(document.fonts).map((f) => ({
          family: f.family,
          status: f.status,
        }));
        const targetEl = document.getElementById('typeover-google-probe-target');
        const fallbackEl = document.getElementById('typeover-google-probe-fallback');
        return {
          fontsCheck: document.fonts.check(`40px "${family}"`),
          entries,
          widthTarget: targetEl ? targetEl.getBoundingClientRect().width : null,
          widthFallback: fallbackEl ? fallbackEl.getBoundingClientRect().width : null,
          cspViolations:
            (window as unknown as { __typeoverGoogleSpikeCsp?: CspViolation[] })
              .__typeoverGoogleSpikeCsp ?? [],
        };
      }, probe.family);

      const probeEntry = measurement.entries.find(
        (entry) => entry.family.replace(/["']/g, '') === probe.family,
      );
      const widthsDiffer =
        measurement.widthTarget !== null &&
        measurement.widthFallback !== null &&
        Math.abs(measurement.widthTarget - measurement.widthFallback) > 0.5;

      // Two POSITIVE signals must agree, and the FontFace status must not
      // contradict them. `probeEntry` is allowed to be missing rather than
      // treated as failure: M1-1's conjunction required it, but a face
      // reached through an `@import` is not guaranteed to be enumerated in
      // `document.fonts` the way a directly injected one is, and requiring it
      // would report "blocked" for a font that visibly painted. The width
      // comparison is the signal that cannot be faked by a family-name match,
      // so the pair is still stronger than any single check.
      const rendered =
        measurement.fontsCheck === true && widthsDiffer && probeEntry?.status !== 'error';

      const result = {
        target: target.id,
        label: target.label,
        url: target.url,
        // Recorded per cell rather than stated once in the write-up, so the
        // evidence file is self-describing and a stale doc cannot outlive the
        // run that produced it.
        chromiumVersion: page.context().browser()?.version() ?? '(unknown)',
        measuredAt: new Date().toISOString(),
        probe: probe.id,
        rung: probe.rung,
        governedBy: probe.governedBy,
        probeFamily: probe.family,
        injectedCss: css,
        cspHeaderObserved: cspHeader,
        cspHeaderFetchError: fetchError,
        insertCssResult: insertResult,
        fontsCheck: measurement.fontsCheck,
        probeFontFaceStatus: probeEntry?.status ?? '(no matching FontFace entry)',
        // The WHOLE face list, not just the one entry `find` happened to
        // match. The write-up's claim that `FontFace.status` is per-subset —
        // which is the stated reason `rendered` accepts `status !== 'error'`
        // rather than requiring `'loaded'` — was inference from a single
        // matched entry until this was recorded. A load-bearing claim has to
        // be readable from the artifact.
        allFontFaceEntries: measurement.entries,
        matchedFontFaceCount: measurement.entries.filter(
          (entry) => entry.family.replace(/["']/g, '') === probe.family,
        ).length,
        widthTargetPx: measurement.widthTarget,
        widthFallbackPx: measurement.widthFallback,
        widthsDiffer,
        rendered,
        verdict: rendered ? 'RENDERED (not blocked)' : 'DID NOT RENDER (blocked or failed)',
        cspViolationEvents: measurement.cspViolations,
        relevantConsoleMessages: consoleMessages,
      };

      const key = `${target.id}/${probe.id}`;
      const printable = redactBase64Fonts(result);
      console.log(`\n===== SPIKE RESULT: ${key} =====`);
      console.log(JSON.stringify(printable, null, 2));
      console.log(`===== END SPIKE RESULT: ${key} =====\n`);
      writeEvidence(key, result);

      expect(insertResult.ok, `insertCSS should not throw: ${JSON.stringify(insertResult)}`).toBe(
        true,
      );
      expect(measurement.widthTarget, 'probe-target element must be measurable').not.toBeNull();
      expect(measurement.widthFallback, 'probe-fallback element must be measurable').not.toBeNull();

      if (target.expected !== null) {
        const want = target.expected[probe.id];
        expect(
          rendered,
          `expected rendered=${want} for ${key}, got ${rendered}. If this genuinely ` +
            `flipped, that is a real finding — update docs/spikes/2026-09-google-fonts-csp.md's ` +
            `verdict, do not just adjust this assertion.`,
        ).toBe(want);
      }
    });
  }
}
