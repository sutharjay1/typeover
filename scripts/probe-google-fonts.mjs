#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Re-verify GOOGLE_FONTS_CATALOGUE against the live Google Fonts endpoint
// (M3-5). Run with `pnpm spike:catalogue`.
//
// ---------------------------------------------------------------------------
// Why this exists
// ---------------------------------------------------------------------------
//
// `packages/core/src/fonts/google.ts` answers "is this family on Google
// Fonts, at this weight, in this style" from a CURATED catalogue rather than
// a live probe, because a probe is the wrong oracle for that question — see
// that file's header and docs/spikes/2026-09-google-fonts-csp.md for the
// measurements behind it, the decisive one being that the endpoint answers
// 200 for several COMMERCIAL families from Google's restricted
// product-licensed delivery path.
//
// A curated table's known weakness is staleness, and the M3-5 report conceded
// that "nothing detects it". This script is that detector. It is deliberately
// NOT part of `pnpm test` or CI: it makes ~800 live requests to a third party
// and would make the suite depend on Google's uptime. It is a maintenance
// tool, run by a human before touching the catalogue, and its output is
// committed so a reader can see when the table was last known-good.
//
// ---------------------------------------------------------------------------
// What it checks, per family
// ---------------------------------------------------------------------------
//
//   1. MEMBERSHIP + CANONICAL SPELLING. `css2?family=<exact spelling>` must
//      be a 200. The endpoint is case-sensitive (`family=inter` is a 400), so
//      this also pins the spelling the URL builder emits.
//   2. THE OPEN CATALOGUE, NOT THE RESTRICTED ONE. The body must contain
//      `fonts.gstatic.com/s/` URLs and ZERO `fonts.gstatic.com/l/font?kit=`
//      URLs. THIS IS THE CHECK WITH A LICENSING CLAIM ATTACHED, and the one a
//      contributor is most likely to skip: a 200 alone is not evidence a
//      family is freely licensed.
//   3. NO BACKSLASHES, NO WHITESPACE INSIDE `url()`. The sanitiser refuses
//      both (`escaped-url` / `malformed-url`, see google.ts). Those refusals
//      are only free if Google never emits them, so that premise is measured
//      rather than assumed.
//   4. EVERY DECLARED WEIGHT, individually. `css2?family=X:wght@<w>` must be
//      a 200 for each recorded weight — a weight a family does not ship is a
//      400, and a false "yes" here is a rung-2 URL that fails behind a
//      "Loaded from Google Fonts" label.
//   5. THE ITALIC FLAG, both ways. `ital,wght@1,<w>` must be a 200 when
//      `italic: true` and a 400 when `italic: false`.
//
// It also re-measures the restricted-path families named in
// FONT-LICENSING.md, so that claim has a committed artifact of its own rather
// than living only in prose.
//
// Exits non-zero on any disagreement, and writes every observation to
// docs/spikes/evidence/2026-09-google-fonts-catalogue.json.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(scriptDir, '..');
const EVIDENCE_PATH = join(repoRoot, 'docs/spikes/evidence/2026-09-google-fonts-catalogue.json');

/**
 * The endpoint is UA-conditional and serves woff2 (and the modern `/s/` URL
 * shape) only to modern browsers. Node's default UA gets a different, older
 * response, which would make every check below measure the wrong thing.
 */
const CHROME_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const CSS2 = 'https://fonts.googleapis.com/css2';
const OPEN_PATH = 'fonts.gstatic.com/s/';
const RESTRICTED_PATH = 'fonts.gstatic.com/l/font?kit=';

/**
 * Commercial families measured for the restricted-path finding. Seven are
 * rows in `SUBSTITUTION_TABLE`; Verdana is not, and is here because it is a
 * commonly self-hosted commercial face worth knowing about. The controls are
 * open-catalogue families, present so a run where EVERYTHING looked
 * restricted would be visibly wrong rather than quietly alarming.
 */
const RESTRICTED_PROBE = [
  'Helvetica',
  'Helvetica Neue',
  'Proxima Nova',
  'Times New Roman',
  'Georgia',
  'Verdana',
  'Avenir',
  'Consolas',
];
const RESTRICTED_CONTROLS = ['Inter', 'Roboto', 'Lato'];
/** Commercial families the endpoint refuses outright — the other control:
 * "restricted" is a specific list, not "Google serves everything". */
const ABSENT_CONTROLS = ['Circular', 'Gotham', 'Graphik', 'GT America', 'Söhne', 'Selawik'];

const CONCURRENCY = 12;

/** @param {string} query */
function url(query) {
  return `${CSS2}?family=${query}`;
}

/** @param {string} family */
function enc(family) {
  return encodeURIComponent(family);
}

/**
 * @param {string} target
 * @returns {Promise<{ status: number, body: string }>}
 */
async function get(target) {
  const res = await fetch(target, { headers: { 'User-Agent': CHROME_UA } });
  // The 400 carries no CORS header, but this is Node, not a browser, so the
  // status and body are both readable here — which is precisely the asymmetry
  // that makes this a maintenance script and not something the extension
  // could do at runtime. See google.ts's header.
  return { status: res.status, body: await res.text() };
}

/** Run `worker` over `items`, at most CONCURRENCY at a time. */
async function mapLimit(items, worker) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= items.length) return;
        results[index] = await worker(items[index]);
      }
    }),
  );
  return results;
}

/** @type {string[]} */
const problems = [];

function fail(message) {
  problems.push(message);
}

async function checkFamily(entry) {
  const { family, weights, italic } = entry;
  /** @type {Record<string, unknown>} */
  const observed = { family, weights, italic };

  const base = await get(url(enc(family)));
  observed.status = base.status;
  if (base.status !== 200) {
    fail(`${family}: css2 answered ${base.status}, expected 200 (spelling is case-sensitive)`);
    return observed;
  }

  const openCount = base.body.split(OPEN_PATH).length - 1;
  const restrictedCount = base.body.split(RESTRICTED_PATH).length - 1;
  observed.openPathUrls = openCount;
  observed.restrictedPathUrls = restrictedCount;
  if (restrictedCount > 0) {
    fail(
      `${family}: LICENSING — served from Google's restricted path (${restrictedCount} url(s)). It must not be in the catalogue.`,
    );
  }
  if (openCount === 0) fail(`${family}: no open-catalogue (/s/) URLs in the response`);

  observed.backslashes = base.body.split('\\').length - 1;
  if (observed.backslashes > 0) {
    fail(
      `${family}: response contains a backslash — the sanitiser refuses escaped url() tokens, so this would break rung 2`,
    );
  }
  const spacedUrls = (base.body.match(/url\([^)]* [^)]*\)/g) ?? []).length;
  observed.urlTokensContainingSpace = spacedUrls;
  if (spacedUrls > 0) fail(`${family}: a url() token contains whitespace`);

  const weightResults = await mapLimit(weights, async (weight) => {
    const res = await get(url(`${enc(family)}:wght@${weight}`));
    if (res.status !== 200) fail(`${family}: declared weight ${weight} answered ${res.status}`);
    return { weight, status: res.status };
  });
  observed.weightChecks = weightResults;

  const italWeight = weights[0];
  const italRes = await get(url(`${enc(family)}:ital,wght@1,${italWeight}`));
  observed.italicCheck = { weight: italWeight, status: italRes.status, declared: italic };
  const italServed = italRes.status === 200;
  if (italServed !== italic) {
    fail(
      `${family}: italic declared ${italic} but the endpoint answered ${italRes.status} for ital,wght@1,${italWeight}`,
    );
  }
  return observed;
}

async function main() {
  let googleModule;
  try {
    googleModule = await import('../packages/core/dist/fonts/google.js');
  } catch {
    console.error(
      'probe-google-fonts: could not import packages/core/dist — run `pnpm build` first.',
    );
    process.exit(2);
  }
  const catalogue = googleModule.GOOGLE_FONTS_CATALOGUE;

  console.log(
    `probe-google-fonts: checking ${catalogue.length} catalogue families against the live endpoint...`,
  );
  const families = await mapLimit(catalogue, checkFamily);

  console.log('probe-google-fonts: re-measuring the restricted-delivery-path finding...');
  const restricted = await mapLimit(
    [...RESTRICTED_PROBE, ...RESTRICTED_CONTROLS, ...ABSENT_CONTROLS],
    async (family) => {
      const res = await get(url(enc(family)));
      const open = res.body.split(OPEN_PATH).length - 1;
      const rest = res.body.split(RESTRICTED_PATH).length - 1;
      const expectedKind = ABSENT_CONTROLS.includes(family)
        ? 'absent'
        : RESTRICTED_CONTROLS.includes(family)
          ? 'open'
          : 'restricted';
      const actualKind = res.status !== 200 ? 'absent' : rest > 0 ? 'restricted' : 'open';
      if (actualKind !== expectedKind) {
        fail(
          `restricted-path probe: ${family} expected "${expectedKind}", observed "${actualKind}" (status ${res.status}, open=${open}, restricted=${rest})`,
        );
      }
      // One sample URL, so the artifact SHOWS the two path shapes rather than
      // only counting them. Truncated: these are long and the shape is the
      // point.
      const sample = (res.body.match(/https:\/\/fonts\.gstatic\.com\/[^)'"\s]+/) ?? [null])[0];
      return {
        family,
        status: res.status,
        expectedKind,
        actualKind,
        openPathUrls: open,
        restrictedPathUrls: rest,
        sampleUrl:
          sample === null ? null : `${sample.slice(0, 110)}${sample.length > 110 ? '…' : ''}`,
      };
    },
  );

  const evidence = {
    measuredAt: new Date().toISOString(),
    userAgent: CHROME_UA,
    node: process.version,
    catalogueSize: catalogue.length,
    checksPerFamily:
      'css2 200 + open-path-only + no-backslash + no-space-in-url() + every declared weight + the italic flag both ways',
    problems,
    families,
    restrictedDeliveryPathProbe: restricted,
  };
  mkdirSync(dirname(EVIDENCE_PATH), { recursive: true });
  writeFileSync(EVIDENCE_PATH, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');

  const requestCount =
    families.reduce((n, f) => n + 1 + (f.weightChecks?.length ?? 0) + 1, 0) + restricted.length;
  console.log(
    `probe-google-fonts: ${requestCount} requests, evidence written to ${EVIDENCE_PATH.replace(`${repoRoot}/`, '')}`,
  );
  if (problems.length > 0) {
    console.error(`\nprobe-google-fonts: FAILED — ${problems.length} disagreement(s):`);
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error(
      '\nThe catalogue in packages/core/src/fonts/google.ts is out of date with the live endpoint.',
    );
    process.exit(1);
  }
  console.log(
    `probe-google-fonts: OK — all ${catalogue.length} families verified on the OPEN catalogue, every declared weight and italic flag correct, and the restricted-path finding reproduced.`,
  );
}

await main();
