// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for icon-font detection (M2-5).
//
// Two halves, tested differently for the same reason sample.test.ts splits
// its fakes:
//   - `isDenylistedIconFamily`/`normalizeIconFamilyStem` are pure string
//     functions and are tested directly, with no DOM in sight.
//   - `scanIconFonts` walks a real happy-dom `document` (ordinary DOM
//     traversal, which happy-dom implements correctly) but takes an INJECTED
//     style reader. happy-dom runs no cascade, so its own `getComputedStyle`
//     would report neither the authored `font-family` nor any
//     `::before`/`::after` `content` — testing against it would test
//     happy-dom's gaps rather than this module's logic. `attributeStyleReader`
//     below fakes the cascade with data attributes on the fixture:
//       data-family        -> the element's own computed font-family
//       data-before/after  -> the pseudo-element's computed `content`, quoted
//                             exactly as a real browser serialises it
//       data-before-family -> the pseudo's font-family, when it differs
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ICON_FONT_DENYLIST,
  type IconFontStyleReader,
  isDenylistedIconFamily,
  isGenericFamilyKeyword,
  isIconFamilyInScan,
  isPrivateUseCodepoint,
  MAX_STYLE_READS,
  MIN_ICON_GLYPH_RUN_ELEMENTS,
  normalizeIconFamilyStem,
  scanIconFonts,
} from './icon-fonts.js';

// A representative codepoint from each of the three Private Use Areas.
const PUA_BMP = '\u{e900}';
const PUA_APPLE_LOGO = '\u{f8ff}';
const PUA_PLANE_15 = '\u{f0100}';
const PUA_PLANE_16 = '\u{100001}';
// Non-PUA astral characters, both of which are surrogate pairs in UTF-16 —
// the pair that would trip a `charCodeAt`-based implementation in either
// direction.
const EMOJI = '\u{1f600}';
const VARIATION_SELECTOR = '\u{e0100}';

const attributeStyleReader: IconFontStyleReader = (element, pseudo) => {
  if (pseudo === null) {
    return { fontFamily: element.getAttribute('data-family') ?? 'sans-serif', content: 'normal' };
  }
  const key = pseudo === '::before' ? 'before' : 'after';
  return {
    fontFamily:
      element.getAttribute(`data-${key}-family`) ??
      element.getAttribute('data-family') ??
      'sans-serif',
    content: element.getAttribute(`data-${key}`) ?? 'none',
  };
};

/** A computed `::before` `content` value, quoted the way a browser serialises it. */
function content(glyph: string): string {
  return `data-before='"${glyph}"'`;
}

/** The same for `::after`. */
function afterContent(glyph: string): string {
  return `data-after='"${glyph}"'`;
}

function scan(html: string) {
  document.body.innerHTML = html;
  return scanIconFonts(document, attributeStyleReader);
}

function detectedFamilies(result: ReturnType<typeof scanIconFonts>): string[] {
  return result.families.map((f) => f.family).sort();
}

beforeEach(() => {
  document.body.innerHTML = '';
});

// ---------------------------------------------------------------------------
// Layer 1: name normalisation and the denylist
// ---------------------------------------------------------------------------

describe('icon-fonts: normalizeIconFamilyStem', () => {
  it('folds every real-world spelling of one family onto one stem', () => {
    expect(normalizeIconFamilyStem('Font Awesome 6 Free')).toBe('font awesome');
    expect(normalizeIconFamilyStem('FontAwesome')).toBe('font awesome');
    expect(normalizeIconFamilyStem('font awesome 5 pro')).toBe('font awesome');
    expect(normalizeIconFamilyStem('FontAwesome5Free-Solid')).toBe('font awesome');
    expect(normalizeIconFamilyStem('"Font Awesome 6 Brands"')).toBe('font awesome');
    expect(normalizeIconFamilyStem('fa-solid-900')).toBe('fa');
  });

  it('drops style qualifiers and version numbers, not identifying words', () => {
    expect(normalizeIconFamilyStem('Material Icons Outlined')).toBe('material icons');
    expect(normalizeIconFamilyStem('Material Icons Two Tone')).toBe('material icons');
    expect(normalizeIconFamilyStem('Material Symbols Rounded')).toBe('material symbols');
    // "icons"/"symbols"/"material" are load-bearing and must survive.
    expect(normalizeIconFamilyStem('Material Symbols Sharp')).toBe('material symbols');
  });

  it('collapses quoting, case, hyphens, underscores and whitespace runs', () => {
    expect(normalizeIconFamilyStem("  'Bootstrap-Icons'  ")).toBe('bootstrap icons');
    expect(normalizeIconFamilyStem('BOOTSTRAP_ICONS')).toBe('bootstrap icons');
    expect(normalizeIconFamilyStem('bootstrap   icons')).toBe('bootstrap icons');
  });

  it('keeps the raw tokens when every token would be dropped', () => {
    // A face genuinely named "Regular" must not normalise to the empty string,
    // which would compare equal to every other all-qualifier name.
    expect(normalizeIconFamilyStem('Regular')).toBe('regular');
    expect(normalizeIconFamilyStem('Light')).toBe('light');
  });
});

describe('icon-fonts: isDenylistedIconFamily — every denylist entry, any case or spacing', () => {
  it('detects each entry across case, quoting, hyphen, underscore and compact spellings', () => {
    for (const stem of ICON_FONT_DENYLIST) {
      const variants = [
        stem,
        stem.toUpperCase(),
        `"${stem}"`,
        `  ${stem}  `,
        stem.replace(/ /g, '-'),
        stem.replace(/ /g, '_'),
        stem.replace(/ /g, ''),
        stem.replace(/ /g, '   '),
      ];
      for (const variant of variants) {
        expect(isDenylistedIconFamily(variant), `${stem} as "${variant}"`).toBe(true);
      }
    }
  });

  it('detects the real shipped family names of every set design §7.3 enumerates', () => {
    const realNames = [
      'FontAwesome', // FA4
      'Font Awesome 5 Free',
      'Font Awesome 6 Pro',
      'Font Awesome 6 Brands',
      'fa-brands-400',
      'Material Icons',
      'Material Icons Round',
      'Material Symbols Outlined',
      'remixicon',
      'RemixIcon',
      'Phosphor',
      'Phosphor-Fill',
      'Phosphor-Duotone',
      'Phosphor-Thin',
      'bootstrap-icons',
      'Ionicons',
      'feather',
      'octicons',
      'Octicons Regular',
      'lucide',
      'Lucide Icons',
      'Glyphicons Halflings',
      'Glyphicons Halflings Regular',
      'typicons',
      'dashicons',
    ];
    for (const name of realNames) {
      expect(isDenylistedIconFamily(name), name).toBe(true);
    }
  });
});

describe('icon-fonts: isDenylistedIconFamily — the near misses (why matching is anchored)', () => {
  it('does not flag text faces that merely contain or resemble a stem', () => {
    const textFaces = [
      'Lucida', // vs. lucide
      'Lucida Grande',
      'Lucida Console',
      'Phosphorus', // vs. phosphor
      'Feather Script', // vs. feather
      'Featherly',
      'Symbols', // "Symbols"/"Icons" as bare substrings
      'Symbola',
      'Icons',
      'Iconic Slab',
      'Ionic', // vs. ionicons
      'Awesome Serif', // vs. font awesome
      'Fanwood', // vs. fa
      'Dash', // vs. dashicons
      'Typewriter', // vs. typicons
      'Octagon', // vs. octicons
      'Material', // vs. material icons / material symbols
      'Bootstrap', // vs. bootstrap icons
      'Halflings', // vs. glyphicons halflings
      'Inter',
      'Helvetica Neue',
      'Georgia',
    ];
    for (const name of textFaces) {
      expect(isDenylistedIconFamily(name), name).toBe(false);
    }
  });

  it('pins the known false positive: a display face whose name is a stem plus a weight word', () => {
    // Documented tradeoff, not an oversight — `light`/`thin` are dropped as
    // qualifiers because Phosphor really ships `Phosphor-Light` and
    // `Phosphor-Thin`, and missing those on a target page is tofu. The cost
    // is that a display face called "Feather Light" is flagged too.
    expect(isDenylistedIconFamily('Feather Light')).toBe(true);
    expect(isDenylistedIconFamily('Feather')).toBe(true);
    // But a non-qualifier second word still saves it.
    expect(isDenylistedIconFamily('Feather Script')).toBe(false);
  });

  it('answers false for an empty or punctuation-only name rather than matching everything', () => {
    expect(isDenylistedIconFamily('')).toBe(false);
    expect(isDenylistedIconFamily('   ')).toBe(false);
    expect(isDenylistedIconFamily('""')).toBe(false);
  });

  it('accepts a whole font-family stack, not only a single name', () => {
    // The parameter is a CSS `font-family` VALUE — a caller holding a computed
    // style (or `TypeToken.stack.join(', ')`) must not silently get `false`.
    expect(isDenylistedIconFamily('"Font Awesome 5 Free", sans-serif')).toBe(true);
    expect(isDenylistedIconFamily("'Material Icons', 'Helvetica Neue', sans-serif")).toBe(true);
    // A denylisted family anywhere in the stack counts — erring toward
    // detection, per the module's stated asymmetry.
    expect(isDenylistedIconFamily('Inter, dashicons')).toBe(true);
    expect(isDenylistedIconFamily('Inter, "Helvetica Neue", sans-serif')).toBe(false);
    // Generic keywords and empty entries never match on their own.
    expect(isDenylistedIconFamily('sans-serif')).toBe(false);
    expect(isDenylistedIconFamily(', ,  , Inter')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Layer 2: the Private Use Area ranges
// ---------------------------------------------------------------------------

describe('icon-fonts: isPrivateUseCodepoint', () => {
  it('covers the BMP area and both supplementary planes, and stops at their edges', () => {
    expect(isPrivateUseCodepoint(0xe000)).toBe(true);
    expect(isPrivateUseCodepoint(0xf8ff)).toBe(true);
    expect(isPrivateUseCodepoint(0xdfff)).toBe(false); // last surrogate, just below
    expect(isPrivateUseCodepoint(0xf900)).toBe(false); // CJK compatibility, just above

    expect(isPrivateUseCodepoint(0xf0000)).toBe(true);
    expect(isPrivateUseCodepoint(0xffffd)).toBe(true);
    expect(isPrivateUseCodepoint(0xffffe)).toBe(false); // noncharacter
    expect(isPrivateUseCodepoint(0xeffff)).toBe(false); // plane 14, just below

    expect(isPrivateUseCodepoint(0x100000)).toBe(true);
    expect(isPrivateUseCodepoint(0x10fffd)).toBe(true);
    expect(isPrivateUseCodepoint(0x10fffe)).toBe(false); // noncharacter
  });
});

// ---------------------------------------------------------------------------
// scanIconFonts — the acceptance criteria
// ---------------------------------------------------------------------------

describe('icon-fonts: scanIconFonts — a custom icon font absent from the denylist', () => {
  it('catches an empty-<i> icon font whose glyph lives in ::before content', () => {
    const result = scan(
      `<i data-family="AcmeGlyphs" ${content(PUA_BMP)}></i>`.repeat(6) +
        '<p data-family="Inter">Ordinary body copy that has nothing to do with icons.</p>',
    );
    expect(detectedFamilies(result)).toEqual(['AcmeGlyphs']);
    const acme = result.families[0];
    expect(acme?.reason).toBe('private-use-area');
    expect(acme?.glyphRunElements).toBe(6);
    expect(acme?.privateUseCodepoints).toBe(6);
    expect(acme?.codepoints).toBe(6);
  });

  it('catches an icon font whose glyphs are direct text content', () => {
    const result = scan(`<span data-family="AcmeGlyphs">${PUA_BMP}</span>`.repeat(5));
    expect(detectedFamilies(result)).toEqual(['AcmeGlyphs']);
    expect(result.families[0]?.reason).toBe('private-use-area');
  });

  it('still catches an icon family that also renders a few short labels', () => {
    // 12 icons + 2 six-character labels in the same family: ratio 12/24 = 0.50,
    // exactly the threshold. A stricter ratio (0.9) would tofu this page.
    const result = scan(
      `<i data-family="AcmeGlyphs">${PUA_BMP}</i>`.repeat(12) +
        '<span data-family="AcmeGlyphs">Labels</span>'.repeat(2),
    );
    expect(detectedFamilies(result)).toEqual(['AcmeGlyphs']);
    expect(result.families[0]?.codepoints).toBe(24);
    expect(result.families[0]?.privateUseCodepoints).toBe(12);
  });

  it('needs more than one glyph-run element (the sample floor)', () => {
    const belowFloor = MIN_ICON_GLYPH_RUN_ELEMENTS - 1;
    const result = scan(`<span data-family="MysteryFace">${PUA_BMP}</span>`.repeat(belowFloor));
    expect(result.families).toEqual([]);
  });

  it('detects at exactly the floor', () => {
    const result = scan(
      `<span data-family="MysteryFace">${PUA_BMP}</span>`.repeat(MIN_ICON_GLYPH_RUN_ELEMENTS),
    );
    expect(detectedFamilies(result)).toEqual(['MysteryFace']);
  });

  it('treats a whitespace-separated pair of icon codepoints as one glyph run', () => {
    // `<i class="acme">&#xe900; &#xe900;</i>` — two stacked icons with an
    // interior space. Requiring every codepoint including the space to be PUA
    // scores this 2-of-3 and finds no glyph run at all, so a page whose only
    // icon markup is this shape is missed completely (tofu on apply).
    const result = scan(`<i data-family="AcmeGlyphs">${PUA_BMP} ${PUA_BMP}</i>`.repeat(4));
    expect(detectedFamilies(result)).toEqual(['AcmeGlyphs']);
    expect(result.families[0]?.glyphRunElements).toBe(4);
  });

  it('keeps the whitespace handling that already worked (trim, nbsp, pretty-printing)', () => {
    const result = scan(
      `<i data-family="AcmeGlyphs">${PUA_BMP} </i>` +
        `<i data-family="AcmeGlyphs">\n      ${PUA_BMP}\n    </i>` +
        `<i data-family="AcmeGlyphs">${PUA_BMP}&nbsp;${PUA_BMP}</i>`,
    );
    expect(detectedFamilies(result)).toEqual(['AcmeGlyphs']);
    expect(result.families[0]?.glyphRunElements).toBe(3);
  });

  it('counts one element with icons on both pseudo-elements once toward the floor', () => {
    // The floor is documented as three independent ELEMENTS. Two elements each
    // carrying a ::before AND an ::after glyph are four pseudo contributions
    // but only two elements, and must stay below the floor.
    const twoDoublePseudoElements =
      `<i data-family="AcmeGlyphs" ${content(PUA_BMP)} ${afterContent(PUA_BMP)}></i>`.repeat(2);
    expect(scan(twoDoublePseudoElements).families).toEqual([]);

    const three =
      `<i data-family="AcmeGlyphs" ${content(PUA_BMP)} ${afterContent(PUA_BMP)}></i>`.repeat(3);
    const result = scan(three);
    expect(detectedFamilies(result)).toEqual(['AcmeGlyphs']);
    expect(result.families[0]?.glyphRunElements).toBe(3);
    expect(result.families[0]?.textElements).toBe(3);
    expect(result.families[0]?.codepoints).toBe(6);
  });
});

describe('icon-fonts: scanIconFonts — the false-positive requirement', () => {
  it('does not flag a body face that renders occasional PUA codepoints', () => {
    // The acceptance case: a text face used for thousands of characters of
    // prose that also renders the Apple logo (U+F8FF) in three one-character
    // spans. Those three clear the glyph-run floor — only the ratio saves it.
    const prose = 'The quick brown fox jumps over the lazy dog, repeatedly and at length. '; // 70 chars
    const result = scan(
      `<p data-family="Helvetica Neue">${prose.repeat(3)}</p>`.repeat(20) +
        `<span data-family="Helvetica Neue">${PUA_APPLE_LOGO}</span>`.repeat(3),
    );
    expect(result.families).toEqual([]);
    expect(isIconFamilyInScan(result, 'Helvetica Neue')).toBe(false);
  });

  it('does not flag a legacy PUA-encoded text face (long all-PUA runs)', () => {
    // An academic/pre-standardisation face whose whole alphabet lives in the
    // PUA: the ratio is 1.00, so the ratio alone would flag it. Its text comes
    // in sentence-length runs, so no element is a glyph run.
    const sentence = PUA_BMP.repeat(40);
    const result = scan(`<p data-family="Old Sinhala PUA">${sentence}</p>`.repeat(5));
    expect(result.families).toEqual([]);
  });

  it('does not flag PUA-encoded text that is broken into short words by spaces', () => {
    // The realistic shape of the case above, and the one that would break if
    // whitespace-stripping had been implemented as "split into tokens and ask
    // whether each is a short all-PUA run": every word here is 3 PUA
    // codepoints. The glyph-run test is per ELEMENT, so this is one 27-
    // codepoint run, not nine 3-codepoint icons.
    const word = PUA_BMP.repeat(3);
    const sentence = Array.from({ length: 9 }, () => word).join(' ');
    const result = scan(`<p data-family="Old Sinhala PUA">${sentence}</p>`.repeat(5));
    expect(result.families).toEqual([]);
  });

  it('does not credit a wrapper with its descendants icon glyphs', () => {
    // `<button>Save <span></span></button>`: only direct child text nodes
    // count, so the button's own family is credited with "Save" and never with
    // the nested icon codepoint.
    const result = scan(
      `<button data-family="Inter">Save <span data-family="AcmeGlyphs">${PUA_BMP}</span></button>`.repeat(
        4,
      ),
    );
    expect(detectedFamilies(result)).toEqual(['AcmeGlyphs']);
    expect(isIconFamilyInScan(result, 'Inter')).toBe(false);
  });

  it('attributes nothing to a stack that resolves to a generic keyword', () => {
    const result = scan(`<span data-family="sans-serif">${PUA_BMP}</span>`.repeat(8));
    expect(result.families).toEqual([]);
  });
});

describe('icon-fonts: scanIconFonts — supplementary-plane codepoints (surrogate pairs)', () => {
  it('detects a plane-15 icon font, which a charCodeAt loop would miss', () => {
    const result = scan(`<i data-family="PlaneFifteen" ${content(PUA_PLANE_15)}></i>`.repeat(5));
    expect(detectedFamilies(result)).toEqual(['PlaneFifteen']);
    // One codepoint per element, not the two UTF-16 units it occupies.
    expect(result.families[0]?.codepoints).toBe(5);
    expect(result.families[0]?.privateUseCodepoints).toBe(5);
  });

  it('detects a plane-16 icon font', () => {
    const result = scan(`<span data-family="PlaneSixteen">${PUA_PLANE_16}</span>`.repeat(5));
    expect(detectedFamilies(result)).toEqual(['PlaneSixteen']);
    expect(result.families[0]?.codepoints).toBe(5);
  });

  it('does not treat non-PUA astral characters as private-use', () => {
    const result = scan(
      `<span data-family="EmojiFace">${EMOJI}</span>`.repeat(6) +
        `<span data-family="SelectorFace">${VARIATION_SELECTOR}</span>`.repeat(6),
    );
    expect(result.families).toEqual([]);
  });
});

describe('icon-fonts: scanIconFonts — the denylist layer, inside a live page', () => {
  it('flags a denylisted family even when it renders no PUA at all (ligature icons)', () => {
    // Material Icons' documented markup is a plain ASCII ligature — zero PUA
    // codepoints. Only the denylist can catch this shape.
    const result = scan('<span data-family="Material Icons">home</span>'.repeat(3));
    expect(detectedFamilies(result)).toEqual(['Material Icons']);
    expect(result.families[0]?.reason).toBe('denylist');
    expect(result.families[0]?.privateUseCodepoints).toBe(0);
    expect(result.families[0]?.textElements).toBe(3);
  });

  it('reports a denylisted family seen with no sampled text as zero text elements', () => {
    // An empty <div> inheriting a denylisted family is a real sighting worth
    // preserving on apply, but it is not textual evidence — the counters must
    // say so rather than implying an element rendered something.
    const result = scan('<div data-family="dashicons"></div>');
    expect(detectedFamilies(result)).toEqual(['dashicons']);
    expect(result.families[0]?.reason).toBe('denylist');
    expect(result.families[0]?.textElements).toBe(0);
    expect(result.families[0]?.codepoints).toBe(0);
  });

  it('flags a denylisted family seen only through a pseudo-element font-family', () => {
    // Bootstrap Icons sets the family on `.bi::before`, not on the element.
    const result = scan(
      `<i data-family="inherit" data-before-family="bootstrap-icons" ${content(PUA_BMP)}></i>`.repeat(
        2,
      ),
    );
    expect(detectedFamilies(result)).toEqual(['bootstrap-icons']);
    expect(result.families[0]?.reason).toBe('denylist');
  });

  it('reports both a denylisted family and a heuristic-detected one from one page', () => {
    const result = scan(
      '<span data-family="Material Icons">home</span>'.repeat(2) +
        `<i data-family="AcmeGlyphs">${PUA_BMP}</i>`.repeat(4) +
        '<p data-family="Inter">Body copy.</p>',
    );
    expect(detectedFamilies(result)).toEqual(['AcmeGlyphs', 'Material Icons']);
  });
});

describe('icon-fonts: scanIconFonts — what is deliberately not probed', () => {
  it('does not probe pseudo-elements on replaced/void tags, which generate no boxes', () => {
    const result = scan(`<img data-family="AcmeGlyphs" ${content(PUA_BMP)}>`.repeat(6));
    expect(result.families).toEqual([]);
    expect(result.stylesRead).toBe(0);
  });

  it('does not descend into <script>, <style>, <svg> or <template> subtrees', () => {
    const result = scan(
      `<svg><text data-family="AcmeGlyphs">${PUA_BMP}</text></svg>`.repeat(6) +
        `<script data-family="AcmeGlyphs">${PUA_BMP}</script>`,
    );
    expect(result.families).toEqual([]);
  });

  it('reads a single-quoted computed content value as well as a double-quoted one', () => {
    document.body.innerHTML = `<i data-family="AcmeGlyphs" data-before="'${PUA_BMP}'"></i>`.repeat(
      4,
    );
    const result = scanIconFonts(document, attributeStyleReader);
    expect(detectedFamilies(result)).toEqual(['AcmeGlyphs']);
  });

  it('ignores an empty text node instead of counting it as an element', () => {
    const paragraph = document.createElement('p');
    paragraph.setAttribute('data-family', 'AcmeGlyphs');
    paragraph.appendChild(document.createTextNode(''));
    document.body.appendChild(paragraph);
    const result = scanIconFonts(document, attributeStyleReader);
    expect(result.families).toEqual([]);
    // No direct text means no style read for the element itself; it is an
    // empty leaf, so only its two pseudo-elements are probed.
    expect(result.stylesRead).toBe(2);
  });

  it('falls back to the document element when there is no <body>', () => {
    document.body.innerHTML = `<i data-family="AcmeGlyphs">${PUA_BMP}</i>`.repeat(4);
    const bodyless = document.cloneNode(true) as Document;
    bodyless.body.remove();
    expect(bodyless.body).toBeNull();
    // The icons went with the body; what matters is that the scan walks the
    // documentElement instead of returning early.
    expect(scanIconFonts(bodyless, attributeStyleReader).elementsVisited).toBeGreaterThan(0);
  });

  it('ignores computed content values that render no glyph', () => {
    const result = scan(
      '<i data-family="AcmeGlyphs" data-before="none"></i>' +
        '<i data-family="AcmeGlyphs" data-before="url(&quot;/icon.svg&quot;)"></i>' +
        '<i data-family="AcmeGlyphs" data-before="attr(data-x)"></i>' +
        '<i data-family="AcmeGlyphs" data-before="counter(step)"></i>',
    );
    expect(result.families).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Bounds
// ---------------------------------------------------------------------------

describe('icon-fonts: scanIconFonts — bounds', () => {
  it('reports an untruncated scan for an ordinary page', () => {
    const result = scan('<p data-family="Inter">Body copy.</p>'.repeat(50));
    expect(result.truncated).toBe(false);
    expect(result.stylesRead).toBe(50);
  });

  it('stops reading styles at MAX_STYLE_READS and says so', () => {
    // Each empty <i> costs two style reads (::before and ::after), so 3,500 of
    // them overruns the 6,000-read budget. The check happens before an
    // element is processed, so one element's pair can land past the line.
    const result = scan('<i data-family="Inter"></i>'.repeat(3500));
    expect(result.truncated).toBe(true);
    expect(result.stylesRead).toBeLessThanOrEqual(MAX_STYLE_READS + 2);
    expect(result.stylesRead).toBeGreaterThanOrEqual(MAX_STYLE_READS);
  });

  it('still detects an icon family that appears before the budget runs out', () => {
    // The bound truncates in document order — a family evidenced early is
    // unaffected, which is the case the cost bound must not break.
    const result = scan(
      `<i data-family="AcmeGlyphs" ${content(PUA_BMP)}></i>`.repeat(5) +
        '<i data-family="Inter"></i>'.repeat(3500),
    );
    expect(result.truncated).toBe(true);
    expect(detectedFamilies(result)).toEqual(['AcmeGlyphs']);
  });

  it('counts a long element in full, so the ratio reflects the real page', () => {
    // Three one-codepoint glyph runs plus one 2,000-codepoint all-PUA element
    // in the same family. Every codepoint of the long element is counted.
    const result = scan(
      `<span data-family="AcmeGlyphs">${PUA_BMP}</span>`.repeat(3) +
        `<span data-family="AcmeGlyphs">${PUA_BMP.repeat(2000)}</span>`,
    );
    expect(detectedFamilies(result)).toEqual(['AcmeGlyphs']);
    expect(result.families[0]?.codepoints).toBe(2003);
    expect(result.families[0]?.privateUseCodepoints).toBe(2003);
    // The long element is not a glyph run: a 2,000-codepoint run is
    // PUA-encoded text, not an icon.
    expect(result.families[0]?.glyphRunElements).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Review fix round 1 — the per-element counting truncations.
//
// The shipped version counted only the first 512 codepoints of an element
// (`MAX_CODEPOINTS_PER_ELEMENT`) and concatenated only the first 1,024 UTF-16
// units of its direct text nodes. Both were documented as cost bounds, and the
// first was documented as unable to flip a verdict. Neither claim held: the
// cap truncates the ratio's NUMERATOR as well as its denominator whenever PUA
// sits in the discarded tail, which moves a verdict in both directions. These
// are the reviewer's two reproductions plus the text-node variant.
// ---------------------------------------------------------------------------

describe('icon-fonts: scanIconFonts — per-element counting is not truncated', () => {
  it('detects an icon family whose PUA sits past the first few hundred codepoints', () => {
    // True ratio 2003/2515 = 0.80 with three clean glyph runs. Counting only
    // the first 512 codepoints of the <p> sees 512 ASCII and no PUA at all,
    // scoring 3/515 = 0.006 and missing the family entirely — a false
    // NEGATIVE, i.e. tofu on apply.
    const result = scan(
      `<p data-family="AcmeGlyphs">${'a'.repeat(512)}${PUA_BMP.repeat(2000)}</p>` +
        `<span data-family="AcmeGlyphs">${PUA_BMP}</span>`.repeat(3),
    );
    expect(detectedFamilies(result)).toEqual(['AcmeGlyphs']);
    expect(result.families[0]?.codepoints).toBe(2515);
    expect(result.families[0]?.privateUseCodepoints).toBe(2003);
  });

  it('does not flag a prose family whose PUA sits in the tail of a long element', () => {
    // True ratio 403/5403 = 0.075 — plainly a text face. Counting only the
    // first 512 codepoints of the <p> sees 512 PUA-free... no: it sees the
    // first 512 of 5,400 characters, discarding 400 PUA and 4,088 ASCII, and
    // the three glyph-run spans then dominate the ratio — a false POSITIVE.
    const result = scan(
      `<p data-family="Bodoni">${'a'.repeat(100)}${PUA_BMP.repeat(400)}${'a'.repeat(4900)}</p>` +
        `<span data-family="Bodoni">${PUA_BMP}</span>`.repeat(3),
    );
    expect(result.families).toEqual([]);
  });

  it('counts every direct text node, not only the first kilobyte of them', () => {
    // A comment node splits the text into two text nodes. The shipped version
    // stopped concatenating at 1,024 UTF-16 units, discarding the whole second
    // node — a second, entirely undocumented truncation.
    const result = scan(
      `<p data-family="AcmeGlyphs">${'a'.repeat(1024)}<!-- x -->${PUA_BMP.repeat(2000)}</p>` +
        `<span data-family="AcmeGlyphs">${PUA_BMP}</span>`.repeat(3),
    );
    expect(detectedFamilies(result)).toEqual(['AcmeGlyphs']);
    expect(result.families[0]?.codepoints).toBe(3027);
    expect(result.families[0]?.privateUseCodepoints).toBe(2003);
  });
});

// ---------------------------------------------------------------------------
// The combined predicate both consumers use
// ---------------------------------------------------------------------------

describe('icon-fonts: isIconFamilyInScan', () => {
  it('answers true for a denylisted family whether or not the scan saw it', () => {
    const empty = scan('<p data-family="Inter">Body copy.</p>');
    expect(isIconFamilyInScan(empty, 'Font Awesome 6 Free')).toBe(true);
    expect(isIconFamilyInScan(empty, 'Inter')).toBe(false);
  });

  it('answers true for a heuristic-detected family regardless of how it is spelled', () => {
    const result = scan(`<span data-family="Acme-Glyphs">${PUA_BMP}</span>`.repeat(4));
    expect(isIconFamilyInScan(result, 'Acme-Glyphs')).toBe(true);
    expect(isIconFamilyInScan(result, '"acme glyphs"')).toBe(true);
    expect(isIconFamilyInScan(result, 'Acme Sans')).toBe(false);
  });
});

describe('icon-fonts: scanIconFonts — degenerate input', () => {
  it('returns an empty scan for an empty document', () => {
    const result = scan('');
    expect(result.families).toEqual([]);
    expect(result.normalizedFamilies.size).toBe(0);
    expect(result.stylesRead).toBe(0);
    expect(result.truncated).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Normaliser symmetry (M2-6 review round 1, C2)
// ---------------------------------------------------------------------------

describe('icon-fonts: isIconFamilyInScan compares match keys on both branches', () => {
  it('matches a detected family however its spelling folds', () => {
    // `splitCompoundSpelling` runs before lowercasing, so `AcmeGlyphs` stems to
    // `acme glyphs` while `acmeglyphs` — the same family, and identity-equal
    // under fonts/classify.ts's `normalizeFamilyName` — stems to `acmeglyphs`.
    // Comparing bare stems let the second spelling through the scan layer
    // entirely, and M2-6 carried it into a capture's tokens and type scale.
    const result = scan(
      `<i data-family="AcmeGlyphs" ${content(PUA_BMP)}></i>`.repeat(MIN_ICON_GLYPH_RUN_ELEMENTS),
    );

    expect(result.normalizedFamilies.has('acme glyphs')).toBe(true);
    expect(isIconFamilyInScan(result, 'AcmeGlyphs')).toBe(true);
    expect(isIconFamilyInScan(result, 'acmeglyphs')).toBe(true);
    expect(isIconFamilyInScan(result, 'ACMEGLYPHS')).toBe(true);
    expect(isIconFamilyInScan(result, 'acme-glyphs')).toBe(true);
    expect(isIconFamilyInScan(result, '"acmeglyphs", sans-serif')).toBe(true);
  });

  it('still refuses a different family that merely looks similar', () => {
    const result = scan(
      `<i data-family="AcmeGlyphs" ${content(PUA_BMP)}></i>`.repeat(MIN_ICON_GLYPH_RUN_ELEMENTS),
    );

    expect(isIconFamilyInScan(result, 'Acme Sans')).toBe(false);
    expect(isIconFamilyInScan(result, 'Glyphs')).toBe(false);
    expect(isIconFamilyInScan(result, 'Inter')).toBe(false);
  });
});

describe('icon-fonts: isGenericFamilyKeyword', () => {
  it('recognises the CSS generics and global values, quoted or not', () => {
    expect(isGenericFamilyKeyword('sans-serif')).toBe(true);
    expect(isGenericFamilyKeyword('  SERIF ')).toBe(true);
    expect(isGenericFamilyKeyword('"system-ui"')).toBe(true);
    expect(isGenericFamilyKeyword('ui-monospace')).toBe(true);
    expect(isGenericFamilyKeyword('inherit')).toBe(true);
  });

  it('does not flag a real face whose name resembles one', () => {
    expect(isGenericFamilyKeyword('Inter')).toBe(false);
    expect(isGenericFamilyKeyword('Serif Display')).toBe(false);
    expect(isGenericFamilyKeyword('Font Awesome 6 Free')).toBe(false);
  });
});
