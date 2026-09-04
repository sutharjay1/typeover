// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for the Google Fonts rung (M3-5) — rung 2 of SPEC §6.4.
//
// The standing rule on this project, from the M2-7 review: WHEN A TEST
// ASSERTS SOMETHING IS ABSENT, FAILED OR FELL THROUGH, VERIFY IT WOULD HAVE
// BEEN PRESENT, SUCCEEDED OR MATCHED OTHERWISE. Almost everything this module
// does is a refusal, so nearly every test below is written as a PAIR: the
// refusal, and a control that differs in exactly the one field the refusal is
// supposed to turn on.
//
// Concretely, the failures these pairs are designed to catch:
//
//   - `resolveGoogleFontsFace` returning `{ ok: false }` unconditionally would
//     satisfy every refusal assertion on its own. Each refusal test therefore
//     also drives a resolution that must succeed.
//   - `findGoogleFontsEntry` returning `null` unconditionally would make the
//     "no commercial family is in the catalogue" test — the one with a legal
//     claim behind it — pass while proving nothing. It is paired with a lookup
//     that must hit.
//   - The catalogue counts are pinned as literals SEPARATELY from the arrays
//     they describe, so a deletion cannot shrink both sides at once.
import { describe, expect, it } from 'vitest';
import { normalizeFamilyName } from './classify.js';
import {
  describeGoogleFontsRefusal,
  describeGoogleFontsStylesheetRejection,
  findGoogleFontsEntry,
  GOOGLE_FONTS_ASSET_ORIGIN,
  GOOGLE_FONTS_CATALOGUE,
  GOOGLE_FONTS_CSS_ORIGIN,
  type GoogleFontsRefusal,
  type GoogleFontsStylesheetRejection,
  isGoogleFontsFamily,
  MAX_GOOGLE_FONTS_FACES,
  MAX_GOOGLE_FONTS_STYLESHEET_LENGTH,
  resolveGoogleFontsFace,
  sanitizeGoogleFontsStylesheet,
} from './google.js';
import {
  FREE_SUBSTITUTE_TARGETS,
  type FreeSubstituteFamily,
  SUBSTITUTION_TABLE,
} from './substitute.js';

/**
 * Pinned separately from `GOOGLE_FONTS_CATALOGUE.length` so a row deleted by
 * accident fails here rather than quietly shrinking both sides of an
 * assertion — the same guard substitute.test.ts puts on its target table.
 */
const CATALOGUE_SIZE = 76;

/** In the catalogue, variable, with an italic cut. The general-purpose control. */
const KNOWN_FAMILY = 'Inter';
/** In the catalogue and STATIC: 100/300/400/700/900, so 500 and 600 are real misses. */
const GAPPY_WEIGHTS_FAMILY = 'Lato';
/** In the catalogue with a single weight and no italic. */
const SINGLE_CUT_FAMILY = 'Anton';
/** Published by no foundry, so it can never drift into the catalogue. */
const UNKNOWN_FAMILY = 'Nonexistent Grotesk Kowalski';

describe('GOOGLE_FONTS_CATALOGUE — table integrity', () => {
  it('has the pinned number of rows', () => {
    expect(GOOGLE_FONTS_CATALOGUE.length).toBe(CATALOGUE_SIZE);
  });

  it('has no duplicate families under the identity fold', () => {
    // A duplicate key would silently drop a row from the lookup map built at
    // module load — the same failure substitute.ts guards against, and the
    // same reason it is caught here rather than by throwing at import time.
    const keys = GOOGLE_FONTS_CATALOGUE.map((entry) => normalizeFamilyName(entry.family));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('records at least one weight per family, ascending, with no duplicates', () => {
    for (const entry of GOOGLE_FONTS_CATALOGUE) {
      expect(entry.weights.length, entry.family).toBeGreaterThan(0);
      expect(
        [...entry.weights].sort((a, b) => a - b),
        entry.family,
      ).toEqual([...entry.weights]);
      expect(new Set(entry.weights).size, entry.family).toBe(entry.weights.length);
    }
  });

  it('records only whole CSS weights in 100..900', () => {
    // Not pedantry: `wght@450` is a 400 from the endpoint for every static
    // family, and a fractional or out-of-range value here would build a URL
    // that fails while `TransferOutcome` claimed the font loaded.
    for (const entry of GOOGLE_FONTS_CATALOGUE) {
      for (const weight of entry.weights) {
        expect(Number.isInteger(weight), `${entry.family} ${weight}`).toBe(true);
        expect(weight, `${entry.family} ${weight}`).toBeGreaterThanOrEqual(100);
        expect(weight, `${entry.family} ${weight}`).toBeLessThanOrEqual(900);
        expect(weight % 100, `${entry.family} ${weight}`).toBe(0);
      }
    }
  });

  it('spells every family without surrounding quotes or padding', () => {
    // The family string is put into the URL verbatim, so a stray quote or
    // space would be percent-encoded into the request and 400.
    for (const entry of GOOGLE_FONTS_CATALOGUE) {
      expect(entry.family, entry.family).toBe(entry.family.trim());
      expect(entry.family, entry.family).not.toMatch(/["']/);
      expect(entry.family.length, entry.family).toBeGreaterThan(0);
    }
  });
});

describe('GOOGLE_FONTS_CATALOGUE — the two claims other modules depend on', () => {
  it('contains every FREE_SUBSTITUTE_TARGETS family, so rung 3 has a delivery route', () => {
    // substitute.ts's `onGoogleFonts` asserts a delivery route exists for
    // every rung-3 target. This is that route. If the two ever disagree, a
    // substitute is announced to the user and then silently fails to arrive
    // — rung 4 wearing rung 3's label, which is the confident-and-wrong
    // outcome P0-6 exists to prevent.
    const targets = Object.keys(FREE_SUBSTITUTE_TARGETS) as FreeSubstituteFamily[];
    expect(targets.length).toBeGreaterThan(0);
    for (const target of targets) {
      expect(FREE_SUBSTITUTE_TARGETS[target].onGoogleFonts, target).toBe(true);
      expect(findGoogleFontsEntry(target), target).not.toBeNull();
    }
  });

  it('contains no family from SUBSTITUTION_TABLE — the legal invariant', () => {
    // Every row of SUBSTITUTION_TABLE is a COMMERCIAL family. Google's CSS2
    // endpoint will serve several of them (Helvetica, Helvetica Neue, Proxima
    // Nova, Times New Roman, Georgia, Verdana, Avenir, Consolas — measured,
    // see google.ts's header) from its restricted product-licensed delivery
    // path. If one crept into this catalogue, rung 2 would fetch Google's
    // licensed copy onto a third-party page and skip the substitute-by-default
    // mitigation FONT-LICENSING.md commits to.
    for (const entry of SUBSTITUTION_TABLE) {
      for (const spelling of [entry.family, ...entry.aliases]) {
        expect(findGoogleFontsEntry(spelling), spelling).toBeNull();
      }
    }
  });

  it('pins which of the restricted-path families are substitution rows', () => {
    // A published licensing claim, turned into an assertion.
    // docs/spikes/2026-09-google-fonts-csp.md records eight commercial
    // families that Google's CSS2 endpoint serves from its RESTRICTED
    // product-licensed path. FONT-LICENSING.md, google.ts and substitute.ts
    // all repeat the list, and an earlier revision of all three said "eight of
    // the commercial families in the substitution table" — which was false:
    // Verdana is measured but has no row and never had one. A wrong count in a
    // legal document is a defect even when the mitigation it describes is
    // sound, so the relationship is pinned here rather than left to prose.
    const tableFamilies = new Set(SUBSTITUTION_TABLE.map((entry) => entry.family));
    const rows = [
      'Helvetica',
      'Helvetica Neue',
      'Proxima Nova',
      'Times New Roman',
      'Georgia',
      'Avenir',
      'Consolas',
    ];
    for (const family of rows) {
      expect(tableFamilies.has(family), `${family} should be a SUBSTITUTION_TABLE row`).toBe(true);
    }
    expect(rows.length, 'the docs say SEVEN of the eight measured families are rows').toBe(7);
    // The eighth. If someone adds a Verdana row later, this fails and the
    // prose gets updated with it rather than silently drifting again.
    expect(
      tableFamilies.has('Verdana'),
      'Verdana gained a substitution row — update the "seven of eight" claim in FONT-LICENSING.md, google.ts, substitute.ts and the M3-5 spike',
    ).toBe(false);
    // And none of the eight is in the Google Fonts catalogue, which is the
    // invariant the count is describing the stakes of.
    for (const family of [...rows, 'Verdana']) {
      expect(findGoogleFontsEntry(family), family).toBeNull();
    }
  });

  it('the absence above is a real absence, not a lookup that never matches', () => {
    // THE CONTROL for the two tests above. `findGoogleFontsEntry` returning
    // null unconditionally would make the legal invariant pass while proving
    // nothing at all, and would also make the rung-3 delivery test fail —
    // so this pins the one direction that test does not.
    expect(findGoogleFontsEntry(KNOWN_FAMILY)).not.toBeNull();
    expect(SUBSTITUTION_TABLE.length).toBeGreaterThan(0);
    // And the families the invariant is about really are in the table under
    // the spellings checked, so the loop above is iterating over something.
    const tableFamilies = SUBSTITUTION_TABLE.map((entry) => entry.family);
    expect(tableFamilies).toContain('Helvetica');
    expect(tableFamilies).toContain('Georgia');
  });
});

describe('findGoogleFontsEntry / isGoogleFontsFamily — matching', () => {
  it('matches on the identity fold: case, quotes and whitespace runs', () => {
    for (const spelling of ['Inter', 'inter', 'INTER', '"Inter"', "'Inter'", '  Inter  ']) {
      expect(isGoogleFontsFamily(spelling), spelling).toBe(true);
    }
    // Two-word family, to exercise the whitespace collapse rather than only
    // the trim.
    expect(isGoogleFontsFamily('"open   sans"')).toBe(true);
  });

  it('never matches a prefix, a suffix or a stem', () => {
    // `Roboto Condensed`, `Roboto Serif` and `Roboto Flex` are all separate
    // Google Fonts families with their own URLs and their own metrics.
    // Substring matching would point a capture of one at another's bytes.
    for (const spelling of ['Roboto Condensed', 'Roboto Serif', 'Robot', 'Inter Display']) {
      expect(isGoogleFontsFamily(spelling), spelling).toBe(false);
    }
    // The control: the stems those names are built on DO match, so the
    // failures above are the matching rule and not a broken lookup.
    expect(isGoogleFontsFamily('Roboto')).toBe(true);
    expect(isGoogleFontsFamily('Inter')).toBe(true);
  });

  it('does not match an unpublished family', () => {
    expect(isGoogleFontsFamily(UNKNOWN_FAMILY)).toBe(false);
    expect(isGoogleFontsFamily('')).toBe(false);
  });
});

describe('resolveGoogleFontsFace — the URL', () => {
  it('builds the exact CSS2 URL for a face the catalogue verified', () => {
    const result = resolveGoogleFontsFace({ family: 'Inter', weight: 700, style: 'normal' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The whole string, not a fragment. Every part of it was checked against
    // the live endpoint (see google.ts's verification commands), so a change
    // to any of it is a change that needs re-checking.
    expect(result.url).toBe(
      'https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,700&display=swap',
    );
    expect(result.outcome).toEqual({ kind: 'google-fonts', url: result.url });
  });

  it('uses the ital axis for an italic face', () => {
    const result = resolveGoogleFontsFace({ family: 'Inter', weight: 400, style: 'italic' });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.url).toBe(
      'https://fonts.googleapis.com/css2?family=Inter:ital,wght@1,400&display=swap',
    );
  });

  it("requests the CATALOGUE's spelling, not the caller's", () => {
    // The endpoint is case-sensitive: `css2?family=inter` and
    // `css2?family=INTER` are both 400s while `css2?family=Inter` is a 200
    // (measured — see google.ts). A URL built from the caller's spelling
    // would fail on a large share of real page CSS while the outcome claimed
    // the font had loaded.
    const lower = resolveGoogleFontsFace({ family: 'inter', weight: 400, style: 'normal' });
    const upper = resolveGoogleFontsFace({
      family: '  "OPEN SANS"  ',
      weight: 400,
      style: 'normal',
    });
    expect(lower.ok).toBe(true);
    expect(upper.ok).toBe(true);
    if (!lower.ok || !upper.ok) return;
    expect(lower.url).toContain('family=Inter:');
    expect(lower.url).not.toContain('family=inter:');
    expect(upper.url).toContain('family=Open%20Sans:');
  });

  it('percent-encodes every family so no URL carries a raw space', () => {
    for (const entry of GOOGLE_FONTS_CATALOGUE) {
      const result = resolveGoogleFontsFace({
        family: entry.family,
        // `weights[0]` is `number | undefined` under noUncheckedIndexedAccess;
        // the integrity test above pins that every row has at least one.
        weight: entry.weights[0] ?? 400,
        style: 'normal',
      });
      expect(result.ok, entry.family).toBe(true);
      if (!result.ok) continue;
      expect(result.url, entry.family).not.toMatch(/\s/);
      expect(result.url.startsWith(`${GOOGLE_FONTS_CSS_ORIGIN}/css2?family=`), entry.family).toBe(
        true,
      );
      // The URL must survive a round trip through the URL parser unchanged in
      // its host — a malformed family could otherwise change the origin.
      expect(new URL(result.url).origin, entry.family).toBe(GOOGLE_FONTS_CSS_ORIGIN);
    }
  });

  it('names https origins and never a scheme-relative or http one', () => {
    expect(GOOGLE_FONTS_CSS_ORIGIN).toBe('https://fonts.googleapis.com');
    expect(GOOGLE_FONTS_ASSET_ORIGIN).toBe('https://fonts.gstatic.com');
  });
});

describe('resolveGoogleFontsFace — refusals, each with its control', () => {
  it('refuses a family the catalogue does not verify', () => {
    const refused = resolveGoogleFontsFace({
      family: UNKNOWN_FAMILY,
      weight: 400,
      style: 'normal',
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.refusal.kind).toBe('not-in-catalogue');

    // THE CONTROL: the identical call for a verified family succeeds, so the
    // refusal is the family and not a resolver that refuses everything.
    const allowed = resolveGoogleFontsFace({
      family: KNOWN_FAMILY,
      weight: 400,
      style: 'normal',
    });
    expect(allowed.ok).toBe(true);
  });

  it('refuses a weight the family does not have, and names the ones it does', () => {
    // Lato ships 100/300/400/700/900. `css2?family=Lato:wght@500` is a 400
    // from the live endpoint — measured — so building that URL would promise
    // a load that cannot happen.
    const refused = resolveGoogleFontsFace({
      family: GAPPY_WEIGHTS_FAMILY,
      weight: 500,
      style: 'normal',
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.refusal.kind).toBe('weight-unavailable');
    if (refused.refusal.kind !== 'weight-unavailable') return;
    expect(refused.refusal.weight).toBe(500);
    expect(refused.refusal.available).toEqual([100, 300, 400, 700, 900]);

    // THE CONTROL, and it is the same family — so the refusal is the WEIGHT
    // and not the family, the style, or a resolver that fails on Lato.
    const allowed = resolveGoogleFontsFace({
      family: GAPPY_WEIGHTS_FAMILY,
      weight: 700,
      style: 'normal',
    });
    expect(allowed.ok).toBe(true);
    if (!allowed.ok) return;
    expect(allowed.url).toContain('wght@0,700');
  });

  it('refuses an italic face of a family with no italic cut', () => {
    const refused = resolveGoogleFontsFace({
      family: SINGLE_CUT_FAMILY,
      weight: 400,
      style: 'italic',
    });
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.refusal.kind).toBe('italic-unavailable');

    // TWO controls, isolating both variables. Same family upright: succeeds,
    // so the refusal is the style. Different family italic: succeeds, so it
    // is not "italic is never resolved".
    expect(
      resolveGoogleFontsFace({ family: SINGLE_CUT_FAMILY, weight: 400, style: 'normal' }).ok,
    ).toBe(true);
    expect(resolveGoogleFontsFace({ family: KNOWN_FAMILY, weight: 400, style: 'italic' }).ok).toBe(
      true,
    );
  });

  it('checks the family before the weight, so an unknown family is not blamed on its weight', () => {
    // Order matters for the sentence a user is shown: "we do not know that
    // family" is actionable, "that family has no 500 weight" about a family
    // we have never heard of is a fabrication.
    const result = resolveGoogleFontsFace({ family: UNKNOWN_FAMILY, weight: 450, style: 'italic' });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.refusal.kind).toBe('not-in-catalogue');
  });
});

describe('describeGoogleFontsRefusal', () => {
  const cases: GoogleFontsRefusal[] = [
    { kind: 'not-in-catalogue' },
    { kind: 'weight-unavailable', weight: 500, available: [400, 700] },
    { kind: 'italic-unavailable' },
  ];

  it('produces a non-empty sentence naming the family for every variant', () => {
    for (const refusal of cases) {
      const sentence = describeGoogleFontsRefusal(refusal, ' "Lato" ');
      expect(sentence.length, refusal.kind).toBeGreaterThan(0);
      expect(sentence, refusal.kind).toContain('Lato');
    }
  });

  it('never claims a family is absent from Google Fonts', () => {
    // The strongest claim this project can make without the API key SPEC §8.3
    // forbids is "not in OUR verified list". Saying "not on Google Fonts"
    // would be a confident assertion about a catalogue of >1000 families that
    // this code has never seen — exactly the labelling P0-6 rules out.
    for (const refusal of cases) {
      const sentence = describeGoogleFontsRefusal(refusal, 'Lato').toLowerCase();
      expect(sentence, refusal.kind).not.toContain('not on google fonts');
      expect(sentence, refusal.kind).not.toContain('does not exist');
    }
    // The control: the sentence for the membership case DOES say something,
    // and says whose list it is talking about.
    expect(describeGoogleFontsRefusal({ kind: 'not-in-catalogue' }, 'Lato')).toContain('Typeover');
  });

  it('lists the available weights so the miss is checkable by the reader', () => {
    const sentence = describeGoogleFontsRefusal(
      { kind: 'weight-unavailable', weight: 500, available: [100, 300, 400, 700, 900] },
      'Lato',
    );
    expect(sentence).toContain('500');
    expect(sentence).toContain('100, 300, 400, 700, 900');
  });
});

describe('sanitizeGoogleFontsStylesheet — the gate on remote CSS', () => {
  /**
   * A response shaped exactly like the live endpoint's: comments naming each
   * `unicode-range` subset, then a flat `@font-face` block per subset, every
   * `src` a `fonts.gstatic.com/s/…` URL. Reproduced from a real
   * `css2?family=Inter:ital,wght@0,400&display=swap` body (2026-09-05), with
   * the URLs shortened.
   */
  const REAL_SHAPED_CSS = `/* cyrillic */
@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 400;
  font-display: swap;
  src: url(https://fonts.gstatic.com/s/inter/v20/aaa.woff2) format('woff2');
  unicode-range: U+0301, U+0400-045F;
}
/* latin */
@font-face {
  font-family: 'Inter';
  font-style: normal;
  font-weight: 400;
  font-display: swap;
  src: url(https://fonts.gstatic.com/s/inter/v20/bbb.woff2) format('woff2');
  unicode-range: U+0000-00FF;
}
`;

  it('accepts a real-shaped response and reports its face count', () => {
    const result = sanitizeGoogleFontsStylesheet(REAL_SHAPED_CSS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.faceCount).toBe(2);
    expect(result.css).toContain('https://fonts.gstatic.com/s/inter/v20/aaa.woff2');
    expect(result.css).toContain('https://fonts.gstatic.com/s/inter/v20/bbb.woff2');
  });

  it('returns CSS rebuilt from what it validated, carrying no comments through', () => {
    // "What is validated is what is injected" — the property that stops a
    // comment, a stray byte or anything else the scanner skipped from riding
    // into a stranger's page.
    const result = sanitizeGoogleFontsStylesheet(REAL_SHAPED_CSS);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.css).not.toContain('/*');
    expect(result.css).not.toContain('cyrillic');
    // Two blocks out, two blocks in — nothing dropped either.
    expect(result.css.split('@font-face').length - 1).toBe(2);
  });

  it('refuses anything that is not a run of @font-face blocks', () => {
    // The realistic case is the endpoint's own `400: Font family not found`
    // page, which is HTML. A cross-origin caller cannot read that response's
    // STATUS (the 400 carries no access-control-allow-origin — measured), so
    // this content check is the only place that failure can be caught.
    const html = '<!DOCTYPE html><html><head><title>400: Font family not found</title>';
    const result = sanitizeGoogleFontsStylesheet(html);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection.kind).toBe('not-font-faces');

    // THE CONTROL: the same function accepts the real shape, so the refusal
    // is the content and not a sanitiser that refuses everything.
    expect(sanitizeGoogleFontsStylesheet(REAL_SHAPED_CSS).ok).toBe(true);
  });

  it('refuses a rule that is not @font-face, even alongside valid ones', () => {
    // This is the rule that matters. Without it, whatever the host returns
    // becomes arbitrary CSS applied to a third-party page.
    for (const injected of [
      'body { display: none !important; }',
      '@import url("https://evil.example.invalid/x.css");',
      '@media screen { @font-face { font-family: x; } }',
      'html { background: url(https://evil.example.invalid/beacon.png); }',
    ]) {
      const result = sanitizeGoogleFontsStylesheet(`${REAL_SHAPED_CSS}\n${injected}`);
      expect(result.ok, injected).toBe(false);
      if (result.ok) continue;
      expect(result.rejection.kind, injected).toBe('not-font-faces');
    }
  });

  it('refuses a url() pointing anywhere but fonts.gstatic.com', () => {
    const foreign = [
      // A lookalike host. Compared by parsed ORIGIN, so a prefix test would
      // have let this through — which is the whole point of the check.
      'https://fonts.gstatic.com.evil.example.invalid/x.woff2',
      'https://evil.example.invalid/x.woff2',
      // Different scheme, same host.
      'http://fonts.gstatic.com/s/x.woff2',
      'data:font/woff2;base64,d09GMg==',
      // Relative. Refused rather than resolved: there is no base URL to
      // resolve against that would be correct here — the CSS is injected into
      // a page whose own base it would silently pick up.
      '/s/inter/v20/x.woff2',
      'x.woff2',
    ];
    for (const url of foreign) {
      const css = `@font-face { font-family: 'X'; src: url(${url}) format('woff2'); }`;
      const result = sanitizeGoogleFontsStylesheet(css);
      expect(result.ok, url).toBe(false);
      if (result.ok) continue;
      expect(result.rejection.kind, url).toBe('unexpected-source');
    }

    // THE CONTROL: the identical block with the right host is accepted, so
    // the refusals above are the ORIGIN and not the block shape, the quoting,
    // or the missing descriptors.
    const allowed = sanitizeGoogleFontsStylesheet(
      "@font-face { font-family: 'X'; src: url(https://fonts.gstatic.com/s/x.woff2) format('woff2'); }",
    );
    expect(allowed.ok).toBe(true);
  });

  it('refuses a url() token carrying a CSS escape, without trying to decode it', () => {
    // REGRESSION, and the sharpest test in this file. The earlier
    // implementation handed the raw token to `new URL()` and compared
    // origins. The WHATWG URL parser treats `\` as a path separator for a
    // special scheme, so it read `https://fonts.gstatic.com\.evil.example/x`
    // as host `fonts.gstatic.com` and passed it. The browser's CSS tokenizer
    // UNESCAPES instead — `\.` and `\2e ` both become `.` — so what actually
    // got fetched was `fonts.gstatic.com.evil.example`. The sanitiser re-emits
    // the token verbatim, so the browser's reading is the one that ships:
    // two parsers, two answers, and the attacker picks which one runs.
    //
    // Every shape below was confirmed ACCEPTED by the old code and confirmed
    // to produce a real cross-origin request when its accepted output was
    // injected into Chromium.
    const escaped = [
      String.raw`url(https://fonts.gstatic.com\2e evil.example/x.woff2)`,
      String.raw`url("https://fonts.gstatic.com\2e evil.example/x.woff2")`,
      String.raw`url("https://fonts.gstatic.com\.evil.example/x.woff2")`,
      String.raw`url(https://fonts.gstatic.com\.evil.example/x.woff2)`,
      String.raw`url('https://fonts.gstatic.com\.evil.example/x.woff2')`,
      // Function names are ASCII case-insensitive in CSS.
      String.raw`URL("https://fonts.gstatic.com\.evil.example/x.woff2")`,
    ];
    for (const token of escaped) {
      const result = sanitizeGoogleFontsStylesheet(`@font-face { src: ${token}; }`);
      expect(result.ok, token).toBe(false);
      if (result.ok) continue;
      expect(result.rejection.kind, token).toBe('escaped-url');
    }

    // THE CONTROL, in three forms, so the refusals above are the BACKSLASH
    // and not the quoting, the case of `url(`, or a sanitiser that now
    // refuses everything.
    for (const token of [
      'url(https://fonts.gstatic.com/s/x.woff2)',
      'url("https://fonts.gstatic.com/s/x.woff2")',
      'URL(https://fonts.gstatic.com/s/x.woff2)',
    ]) {
      expect(sanitizeGoogleFontsStylesheet(`@font-face { src: ${token}; }`).ok, token).toBe(true);
    }
  });

  it('refuses a url( it cannot read as a complete token, rather than skipping it', () => {
    // The structural half of the same bug. The old pattern required an
    // unquoted token to be whitespace-free, so `url(https://…\2e evil/x)`
    // did not match it AT ALL — and "no match" was treated as "nothing to
    // check". Absence of evidence read as evidence of absence, in the one
    // function whose whole job is to find the thing that should not be there.
    //
    // So an unreadable `url(` is now a refusal. Every case below is
    // unreadable in a different way.
    const unreadable = [
      // Unquoted with whitespace: not a legal CSS url token.
      'url(https://fonts.gstatic.com /x.woff2)',
      // Never closed.
      'url("https://fonts.gstatic.com/s/x.woff2',
      'url(https://fonts.gstatic.com/s/x.woff2',
      // Junk between the closing quote and the paren.
      'url("https://fonts.gstatic.com/s/x.woff2" junk)',
    ];
    for (const token of unreadable) {
      const result = sanitizeGoogleFontsStylesheet(`@font-face { src: ${token}; }`);
      expect(result.ok, token).toBe(false);
      if (result.ok) continue;
      expect(result.rejection.kind, token).toBe('malformed-url');
    }

    // THE CONTROL: the same URL, in a token that CAN be read, is accepted.
    expect(
      sanitizeGoogleFontsStylesheet(
        '@font-face { src: url("https://fonts.gstatic.com/s/x.woff2"); }',
      ).ok,
    ).toBe(true);
  });

  it('checks EVERY url() in a block, including ones after a valid first', () => {
    // The scanner advances past each token it validated. A scanner that
    // stopped after the first, or that lost its place on the second, would
    // let this through.
    const css = `@font-face { src: url(https://fonts.gstatic.com/s/a.woff2) format('woff2'), url("https://fonts.gstatic.com/s/b.woff2") format('woff2'), url(https://fonts.gstatic.com\\.evil.example/c.woff2) format('woff2'); }`;
    const result = sanitizeGoogleFontsStylesheet(css);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection.kind).toBe('escaped-url');

    // THE CONTROL: the same three-entry list with the third token clean is
    // accepted, so the refusal is the THIRD TOKEN and not the list length.
    const clean = css.replace('fonts.gstatic.com\\.evil.example', 'fonts.gstatic.com');
    expect(sanitizeGoogleFontsStylesheet(clean).ok).toBe(true);
  });

  it('refuses an at-rule smuggled into a @font-face body', () => {
    // Defence in depth, and previously undefended: the `body.includes('@')`
    // guard had zero test coverage, so deleting it left the whole suite
    // green. Chromium does not honour an `@import` nested inside a
    // `@font-face`, so this is not a live exploit — it is a control on a
    // security-relevant function that must not be removable in silence.
    for (const body of [
      "src: url(https://fonts.gstatic.com/s/x.woff2); @import url('https://evil.example.invalid/a.css');",
      '@media screen; src: url(https://fonts.gstatic.com/s/x.woff2);',
      'src: url(https://fonts.gstatic.com/s/x.woff2); @charset "utf-8";',
    ]) {
      const result = sanitizeGoogleFontsStylesheet(`@font-face { ${body} }`);
      expect(result.ok, body).toBe(false);
      if (result.ok) continue;
      expect(result.rejection.kind, body).toBe('not-font-faces');
    }

    // THE CONTROL: the identical body without the at-rule is accepted, so the
    // refusal is the `@` and not the declaration list around it.
    expect(
      sanitizeGoogleFontsStylesheet('@font-face { src: url(https://fonts.gstatic.com/s/x.woff2); }')
        .ok,
    ).toBe(true);
  });

  it('refuses a foreign url() hidden behind a valid one in the same block', () => {
    // A `src` list is legal CSS and a scanner that stopped at the first match
    // would miss the second entry entirely.
    const css =
      "@font-face { font-family: 'X'; src: url(https://fonts.gstatic.com/s/x.woff2) format('woff2'), url(https://evil.example.invalid/y.woff2) format('woff'); }";
    const result = sanitizeGoogleFontsStylesheet(css);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection.kind).toBe('unexpected-source');
    if (result.rejection.kind !== 'unexpected-source') return;
    expect(result.rejection.origin).toBe('https://evil.example.invalid');
  });

  it('reports an unparseable url() as an inert placeholder, not verbatim', () => {
    // The token is remote content headed for user-facing copy (P0-6), so it
    // is not echoed. Same reasoning as `FontRejection.leadingBytesHex`.
    const result = sanitizeGoogleFontsStylesheet('@font-face { src: url(../../etc/passwd); }');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection.kind).toBe('unexpected-source');
    if (result.rejection.kind !== 'unexpected-source') return;
    expect(result.rejection.origin).toBe('(unparseable)');
    expect(result.rejection.origin).not.toContain('passwd');
  });

  it('accepts quoted and unquoted url() tokens alike', () => {
    // The live endpoint emits unquoted; a change to quoted must not break
    // rung 2 wholesale, and both must still be origin-checked.
    for (const token of [
      'url(https://fonts.gstatic.com/s/x.woff2)',
      'url("https://fonts.gstatic.com/s/x.woff2")',
      "url('https://fonts.gstatic.com/s/x.woff2')",
    ]) {
      const result = sanitizeGoogleFontsStylesheet(`@font-face { src: ${token}; }`);
      expect(result.ok, token).toBe(true);
    }
    for (const token of [
      'url("https://evil.example.invalid/x.woff2")',
      "url('https://evil.example.invalid/x.woff2')",
    ]) {
      expect(sanitizeGoogleFontsStylesheet(`@font-face { src: ${token}; }`).ok, token).toBe(false);
    }
  });

  it('refuses an empty or whitespace-only response, and one with no faces', () => {
    for (const body of ['', '   \n\t  ']) {
      const result = sanitizeGoogleFontsStylesheet(body);
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(result.rejection.kind).toBe('empty');
    }
    // Comments only: parses cleanly, declares nothing. A different answer
    // from `empty`, because "the response arrived and was well-formed" is a
    // different fact from "nothing arrived".
    const commentsOnly = sanitizeGoogleFontsStylesheet('/* latin */\n/* cyrillic */\n');
    expect(commentsOnly.ok).toBe(false);
    if (commentsOnly.ok) return;
    expect(commentsOnly.rejection.kind).toBe('no-font-face');
  });

  it('refuses an over-long response before parsing it', () => {
    const huge = `${'/* pad */'.repeat(MAX_GOOGLE_FONTS_STYLESHEET_LENGTH)}`;
    const result = sanitizeGoogleFontsStylesheet(huge);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.rejection.kind).toBe('too-large');

    // THE CONTROL: a response just under the cap with valid content is
    // accepted, so the refusal is the LENGTH and not the padding content.
    const face = '@font-face { src: url(https://fonts.gstatic.com/s/x.woff2); }\n';
    const padding = ' '.repeat(MAX_GOOGLE_FONTS_STYLESHEET_LENGTH - face.length - 1);
    const nearLimit = sanitizeGoogleFontsStylesheet(padding + face);
    expect(nearLimit.ok).toBe(true);
  });

  it('refuses more faces than the cap, and accepts exactly the cap', () => {
    const face = '@font-face { src: url(https://fonts.gstatic.com/s/x.woff2); }\n';
    const atCap = sanitizeGoogleFontsStylesheet(face.repeat(MAX_GOOGLE_FONTS_FACES));
    expect(atCap.ok).toBe(true);
    if (atCap.ok) expect(atCap.faceCount).toBe(MAX_GOOGLE_FONTS_FACES);

    const overCap = sanitizeGoogleFontsStylesheet(face.repeat(MAX_GOOGLE_FONTS_FACES + 1));
    expect(overCap.ok).toBe(false);
    if (overCap.ok) return;
    expect(overCap.rejection.kind).toBe('too-many-faces');
  });

  it('treats an unterminated comment the way CSS does, without hanging', () => {
    const result = sanitizeGoogleFontsStylesheet(`${REAL_SHAPED_CSS}/* never closed`);
    // The trailing comment swallows the rest of the input, so the two valid
    // faces ahead of it still parse.
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.faceCount).toBe(2);

    // ...and a comment that swallows everything leaves nothing.
    const swallowed = sanitizeGoogleFontsStylesheet('/* @font-face { src: url(x) }');
    expect(swallowed.ok).toBe(false);
    if (swallowed.ok) return;
    expect(swallowed.rejection.kind).toBe('no-font-face');
  });

  it('refuses a block that is never opened or never closed', () => {
    // Both are malformed rather than hostile, but they are the two ways the
    // block scanner can run off the end of the input, and an unterminated
    // block in particular must not be treated as an empty valid one.
    const noBrace = sanitizeGoogleFontsStylesheet('@font-face src: url(x);');
    expect(noBrace.ok).toBe(false);
    if (!noBrace.ok) expect(noBrace.rejection.kind).toBe('not-font-faces');

    const noClose = sanitizeGoogleFontsStylesheet(
      '@font-face { src: url(https://fonts.gstatic.com/s/x.woff2);',
    );
    expect(noClose.ok).toBe(false);
    if (!noClose.ok) expect(noClose.rejection.kind).toBe('not-font-faces');

    // THE CONTROL: the same content, closed, is accepted — so the refusals
    // are the missing brace and nothing else.
    expect(
      sanitizeGoogleFontsStylesheet('@font-face { src: url(https://fonts.gstatic.com/s/x.woff2); }')
        .ok,
    ).toBe(true);
  });

  it('refuses a nested block rather than mis-scanning past its inner brace', () => {
    // The scanner takes the FIRST `}`, so a nested block would leave the tail
    // of the outer one to be read as top level — where `}` alone is not a
    // valid start and the whole thing would be refused anyway, but for the
    // wrong reason and only by luck.
    const nested = sanitizeGoogleFontsStylesheet(
      '@font-face { src: url(https://fonts.gstatic.com/s/x.woff2); a { b: c; } }',
    );
    expect(nested.ok).toBe(false);
    if (!nested.ok) expect(nested.rejection.kind).toBe('not-font-faces');
  });

  it('matches the at-rule case-insensitively, as CSS does', () => {
    const result = sanitizeGoogleFontsStylesheet(
      '@FONT-FACE { src: url(https://fonts.gstatic.com/s/x.woff2); }',
    );
    expect(result.ok).toBe(true);
  });
});

describe('describeGoogleFontsStylesheetRejection', () => {
  const cases: GoogleFontsStylesheetRejection[] = [
    { kind: 'empty' },
    { kind: 'too-large', length: 999_999, maxLength: MAX_GOOGLE_FONTS_STYLESHEET_LENGTH },
    { kind: 'not-font-faces', atOffset: 12 },
    { kind: 'no-font-face' },
    { kind: 'too-many-faces', count: 100, maxCount: MAX_GOOGLE_FONTS_FACES },
    { kind: 'unexpected-source', origin: 'https://evil.example.invalid' },
    { kind: 'escaped-url' },
    { kind: 'malformed-url' },
  ];

  it('produces a non-empty sentence for every variant', () => {
    for (const rejection of cases) {
      expect(
        describeGoogleFontsStylesheetRejection(rejection).length,
        rejection.kind,
      ).toBeGreaterThan(0);
    }
  });

  it('never blames the family for a bad response', () => {
    // None of these is evidence the family is unavailable. A user told "your
    // font is not on Google Fonts" because a stylesheet arrived truncated has
    // been told something false.
    for (const rejection of cases) {
      const sentence = describeGoogleFontsStylesheetRejection(rejection).toLowerCase();
      expect(sentence, rejection.kind).not.toContain('not in typeover');
      expect(sentence, rejection.kind).not.toContain('no italic');
      expect(sentence, rejection.kind).toContain('google fonts');
    }
  });
});
