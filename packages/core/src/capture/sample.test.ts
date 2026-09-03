// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for the DOM sampler (M2-1).
//
// Two different fake styles of `getComputedStyle`/`getBoundingClientRect`
// are used deliberately, for two different jobs:
//
//   - `stubStyle`/`stubRect` below (a per-element lookup table) drive
//     essentially every test. happy-dom's own `getComputedStyle` does not
//     run a real cascade/layout engine — a quick spike against it (see the
//     M2-1 report) showed it returns `fontWeight: "normal"` (a keyword,
//     never the resolved number a real browser always reports),
//     `letterSpacing: ""` instead of `"normal"`, and `fontFamily: "Times New
//     Roman"` regardless of what CSS actually declared. Its
//     `getBoundingClientRect()` is unconditionally all-zero for every
//     element (no layout engine at all). Testing against that would mean
//     testing happy-dom's gaps, not this module's normalisation logic — so
//     these tests inject full control instead, exactly the pattern
//     `ComputedStyleReader`/`BoundingRectReader` exist to enable.
//   - real happy-dom `document` + real DOM structure (`innerHTML`,
//     `querySelectorAll`, attributes, text nodes) drives the *discovery*
//     tests (representative-tag walk, supplemental text-bearing walk,
//     dedup, subtree pruning) — none of that depends on CSS resolution,
//     only on ordinary DOM traversal, which happy-dom implements correctly.
import { beforeEach, describe, expect, it } from 'vitest';
import {
  type ComputedTextStyle,
  type ElementRect,
  sampleDocument,
  type TypeSample,
} from './sample.js';

const VISIBLE_STYLE: ComputedTextStyle = {
  display: 'block',
  visibility: 'visible',
  opacity: '1',
  overflow: 'visible',
  fontFamily: 'Inter, "Helvetica Neue", sans-serif',
  fontWeight: '400',
  fontSize: '16px',
  lineHeight: '1.5',
  letterSpacing: 'normal',
  fontStyle: 'normal',
};

const VISIBLE_RECT: ElementRect = {
  top: 0,
  left: 0,
  right: 200,
  bottom: 40,
  width: 200,
  height: 40,
};

function style(overrides: Partial<ComputedTextStyle> = {}): ComputedTextStyle {
  return { ...VISIBLE_STYLE, ...overrides };
}

function rect(overrides: Partial<ElementRect> = {}): ElementRect {
  return { ...VISIBLE_RECT, ...overrides };
}

/** Build a `getComputedStyle`/`getBoundingRect` pair backed by a `Map<Element, ...>`. */
function stubs() {
  const styles = new Map<Element, ComputedTextStyle>();
  const rects = new Map<Element, ElementRect>();
  const getComputedStyle = (element: Element): ComputedTextStyle => styles.get(element) ?? style();
  const getBoundingRect = (element: Element): ElementRect => rects.get(element) ?? rect();
  return {
    getComputedStyle,
    getBoundingRect,
    setStyle: (element: Element, value: ComputedTextStyle) => styles.set(element, value),
    setRect: (element: Element, value: ElementRect) => rects.set(element, value),
  };
}

function byTag(document: Document, tag: string): Element {
  const element = document.querySelector(tag);
  if (!element) throw new Error(`fixture is missing a <${tag}> element`);
  return element;
}

describe('sampleDocument — element discovery', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('samples the representative tag set with computed (not declared) style', () => {
    document.body.innerHTML = `
      <h1 class="hero">Headline</h1>
      <p>Body copy.</p>
      <li>List item</li>
      <button>Click me</button>
      <a href="#">Link</a>
      <code>const x = 1;</code>
      <input value="typed value" />
    `;
    const { getComputedStyle, getBoundingRect, setStyle } = stubs();
    // Give each tag a distinct font-size. All 7 elements would otherwise
    // share the exact same default `style()` and collapse onto ONE style
    // signature — which would trip the redundancy quota
    // (SIGNATURE_REPEAT_QUOTA) added for Important-2 and drop 2 of the 7
    // tags, a false failure unrelated to what this test is actually
    // checking (that every representative tag is discovered at all).
    ['h1', 'p', 'li', 'button', 'a', 'code', 'input'].forEach((tag, index) => {
      setStyle(byTag(document, tag), style({ fontSize: `${16 + index}px` }));
    });

    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);
    const tags = samples.map((s) => s.tagName).sort();

    expect(tags).toEqual(['a', 'button', 'code', 'h1', 'input', 'li', 'p']);
  });

  it('catches a <div> styled as a heading — the whole point of the supplemental walk', () => {
    document.body.innerHTML = `<div class="hero-title">Big Headline</div>`;
    const { getComputedStyle, getBoundingRect } = stubs();

    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);

    expect(samples).toHaveLength(1);
    expect(samples[0]?.tagName).toBe('div');
    expect(samples[0]?.selector).toBe('div.hero-title');
  });

  it('does not sample the same element twice when covered by both passes', () => {
    document.body.innerHTML = `<p id="only">Once</p>`;
    const { getComputedStyle, getBoundingRect } = stubs();

    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);

    expect(samples).toHaveLength(1);
  });

  it('does not descend into <script>/<style>/<svg> subtrees looking for text', () => {
    document.body.innerHTML = `
      <script>document.write("not real text");</script>
      <style>.x { color: red; } /* not real text */</style>
      <svg><text>icon glyph</text></svg>
      <p>Real paragraph.</p>
    `;
    const { getComputedStyle, getBoundingRect } = stubs();

    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);

    expect(samples.map((s) => s.tagName)).toEqual(['p']);
  });

  it('does not sample a wrapper element whose text lives only in a descendant', () => {
    // The wrapper's own childNodes have no direct text — only the nested
    // <span> does — so only the <span> should be picked up as an "extra".
    document.body.innerHTML = `<div class="wrapper"><span class="label">Nested text</span></div>`;
    const { getComputedStyle, getBoundingRect } = stubs();

    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);

    expect(samples).toHaveLength(1);
    expect(samples[0]?.tagName).toBe('span');
  });

  it('caps the number of extra (non-representative-tag) samples collected', () => {
    const divs = Array.from(
      { length: 310 },
      (_, i) => `<div class="extra-${i}">text ${i}</div>`,
    ).join('');
    document.body.innerHTML = divs;
    const { getComputedStyle, getBoundingRect } = stubs();

    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);

    expect(samples.length).toBe(300);
  });
});

describe('sampleDocument — representative-tag pass is cost-bounded (Important-2)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('does not let a flood of identical-style paragraphs starve distinct styles that appear later', () => {
    // 950 identical <p> ("body text" flood) followed by 10 <p> each with its
    // own distinct font-size. Before this fix, an uncapped pass would keep
    // all 960; a naive "first N in document order" cap would keep 300
    // consecutive flood copies and never reach the 10 distinct ones at all.
    const flood = Array.from(
      { length: 950 },
      (_, i) => `<p class="flood-${i}">Body copy.</p>`,
    ).join('');
    const distinctSizes = [30, 31, 32, 33, 34, 35, 36, 37, 38, 39];
    const distinct = distinctSizes
      .map((size) => `<p class="distinct-${size}">Heading-ish, size ${size}</p>`)
      .join('');
    document.body.innerHTML = flood + distinct;

    const { getComputedStyle, getBoundingRect, setStyle } = stubs();
    for (const size of distinctSizes) {
      setStyle(byTag(document, `.distinct-${size}`), style({ fontSize: `${size}px` }));
    }

    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);

    // The flood shares one style signature — SIGNATURE_REPEAT_QUOTA caps it
    // at 5 kept samples, not 950 and not the pass's 300-sample ceiling.
    const floodSamples = samples.filter((s) => s.fontSize === 16);
    expect(floodSamples.length).toBe(5);
    // Fix round 2: cost stays capped at 5 KEPT samples, but the TRUE count of
    // 950 real elements is not lost — it's folded into `occurrences` so a
    // downstream consumer (roles.ts) still sees the real volume, not just 5.
    expect(floodSamples.reduce((sum, s) => sum + s.occurrences, 0)).toBe(950);

    // All 10 distinct trailing styles are still present, despite coming
    // after 950 identical elements in document order.
    const distinctKept = samples
      .filter((s) => s.fontSize >= 30)
      .map((s) => s.fontSize)
      .sort((a, b) => a - b);
    expect(distinctKept).toEqual(distinctSizes);
    // Each distinct style appeared exactly once — occurrences reflects that.
    for (const s of samples.filter((sample) => sample.fontSize >= 30)) {
      expect(s.occurrences).toBe(1);
    }

    expect(samples.length).toBe(15);
  });

  it('enforces a hard ceiling on kept samples when styles are genuinely diverse (backstop)', () => {
    // 400 <p> elements, each a DISTINCT style (no redundancy for the quota
    // to filter) — this exercises MAX_REPRESENTATIVE_SAMPLES itself, not the
    // per-signature quota.
    document.body.innerHTML = Array.from(
      { length: 400 },
      (_, i) => `<p class="p-${i}">text ${i}</p>`,
    ).join('');
    const { getComputedStyle, getBoundingRect, setStyle } = stubs();
    for (let i = 0; i < 400; i++) {
      setStyle(byTag(document, `.p-${i}`), style({ fontSize: `${10 + i}px` }));
    }

    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);

    expect(samples.length).toBe(300);
  });

  it('bounds how many candidates it will even call getComputedStyle on', () => {
    // 2000 <p> sharing ONE style signature: the redundancy quota caps kept
    // samples at 5 almost immediately, so if the pass had no separate
    // candidate ceiling it would still walk (and call getComputedStyle on)
    // all 2000 elements just to keep discovering "yes, still redundant".
    // MAX_REPRESENTATIVE_CANDIDATES stops that early.
    document.body.innerHTML = Array.from({ length: 2000 }, (_, i) => `<p>text ${i}</p>`).join('');
    const { getComputedStyle: baseGetComputedStyle, getBoundingRect } = stubs();
    let calls = 0;
    const getComputedStyle = (element: Element): ComputedTextStyle => {
      calls++;
      return baseGetComputedStyle(element);
    };

    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);

    expect(samples.length).toBe(5);
    // 1500 candidates + a handful of cached ancestor-opacity reads (the
    // shared <body> parent), never anywhere near the full 2000 elements.
    expect(calls).toBeGreaterThan(1000);
    expect(calls).toBeLessThanOrEqual(1510);
  });
});

describe('sampleDocument — visibility rules', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('excludes display:none', () => {
    document.body.innerHTML = `<p>Hidden</p>`;
    const { getComputedStyle, getBoundingRect, setStyle } = stubs();
    setStyle(byTag(document, 'p'), style({ display: 'none' }));

    expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
  });

  it('excludes visibility:hidden', () => {
    document.body.innerHTML = `<p>Hidden</p>`;
    const { getComputedStyle, getBoundingRect, setStyle } = stubs();
    setStyle(byTag(document, 'p'), style({ visibility: 'hidden' }));

    expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
  });

  it('excludes opacity:0', () => {
    document.body.innerHTML = `<p>Hidden</p>`;
    const { getComputedStyle, getBoundingRect, setStyle } = stubs();
    setStyle(byTag(document, 'p'), style({ opacity: '0' }));

    expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
  });

  it('excludes zero-size elements', () => {
    document.body.innerHTML = `<p>Collapsed</p>`;
    const { getComputedStyle, getBoundingRect, setRect } = stubs();
    setRect(byTag(document, 'p'), rect({ width: 0, height: 0, right: 0, bottom: 0 }));

    expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
  });

  it('excludes an element with no non-whitespace text', () => {
    document.body.innerHTML = `<p>   </p>`;
    const { getComputedStyle, getBoundingRect } = stubs();

    expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
  });

  it('excludes an <input type="hidden"> even with a value', () => {
    document.body.innerHTML = `<input type="hidden" value="secret" />`;
    const { getComputedStyle, getBoundingRect } = stubs();

    expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
  });

  it('includes an <input> with only a placeholder (no value)', () => {
    document.body.innerHTML = `<input placeholder="Type here" />`;
    const { getComputedStyle, getBoundingRect } = stubs();

    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);
    expect(samples).toHaveLength(1);
  });

  it('excludes an <input> with neither value nor placeholder', () => {
    document.body.innerHTML = `<input />`;
    const { getComputedStyle, getBoundingRect } = stubs();

    expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
  });

  describe('off-screen judgement (Important-3: genuinely exercises scrollWidth/scrollHeight)', () => {
    // happy-dom always reports documentElement.scrollWidth/scrollHeight as 0,
    // so a rect merely inside OFFSCREEN_MARGIN_PX (5000) of the origin would
    // pass regardless of whether isHiddenOffscreen ever consulted
    // scrollWidth/scrollHeight at all — that was the bug: the previous test
    // used a position (top: 4000) inside the flat margin and never actually
    // stubbed the document's scrollable extent, so it couldn't tell the
    // scrollWidth/scrollHeight logic apart from no logic at all. These tests
    // stub documentElement.scrollHeight to a realistic tall-page value and
    // pick a position that is only "below the fold" once that stub is
    // honoured — deleting the scrollWidth/scrollHeight logic (falling back
    // to treating the document as 0-tall) would flip the first assertion
    // below from included to excluded. That was verified directly: see the
    // M2-1 "Fix round 1" report for the reproduced failing run with the
    // logic commented out.
    function stubTallPage(scrollHeight: number): void {
      Object.defineProperty(document.documentElement, 'scrollHeight', {
        value: scrollHeight,
        configurable: true,
      });
    }

    // `document.documentElement` is the SAME object across tests in this
    // file (only `body.innerHTML` is reset in the outer `beforeEach`) — reset
    // the stub explicitly each time so one test's tall-page stub can't leak
    // into the next and mask what's actually being exercised.
    beforeEach(() => {
      stubTallPage(0);
    });

    it('keeps content within a tall page real scrollable extent, below the fold', () => {
      document.body.innerHTML = `<p>Footer copy, far down a long page</p>`;
      stubTallPage(20000);
      const { getComputedStyle, getBoundingRect, setRect } = stubs();
      // 15000 is far past the flat OFFSCREEN_MARGIN_PX (5000) tolerance from
      // the origin, but comfortably within the stubbed 20000 scrollHeight
      // (+ margin) — a real "below the fold on a long page" position.
      setRect(byTag(document, 'p'), rect({ top: 15000, bottom: 15040, left: 0, right: 200 }));

      const samples = sampleDocument(document, getComputedStyle, getBoundingRect);
      expect(samples).toHaveLength(1);
    });

    it('control: the SAME far-below-fold position is excluded without the tall-page scrollHeight', () => {
      // Same rect as above, but documentElement.scrollHeight is explicitly
      // 0 (happy-dom's own default) — proving the previous test's
      // "included" result actually depends on the scrollHeight stub, not
      // just on landing inside the flat margin.
      stubTallPage(0);
      document.body.innerHTML = `<p>Footer copy, far down a long page</p>`;
      const { getComputedStyle, getBoundingRect, setRect } = stubs();
      setRect(byTag(document, 'p'), rect({ top: 15000, bottom: 15040, left: 0, right: 200 }));

      expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
    });

    it('excludes content beyond even a tall page own scrollable extent plus margin', () => {
      document.body.innerHTML = `<p>Way past the end of the page</p>`;
      stubTallPage(20000);
      const { getComputedStyle, getBoundingRect, setRect } = stubs();
      // 20000 (stubbed scrollHeight) + 5000 (margin) = 25000 is the cutoff;
      // 30000 is past it even on this tall page.
      setRect(byTag(document, 'p'), rect({ top: 30000, bottom: 30040, left: 0, right: 200 }));

      expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
    });

    it('excludes an element parked at a classic off-canvas position (-9999px), even on a tall page', () => {
      document.body.innerHTML = `<p>Hidden via positioning</p>`;
      stubTallPage(20000);
      const { getComputedStyle, getBoundingRect, setRect } = stubs();
      setRect(byTag(document, 'p'), rect({ top: -9999, bottom: -9959, left: -9999, right: -9799 }));

      expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
    });
  });
});

describe('sampleDocument — ancestor opacity (Important-1: opacity is not inherited)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('excludes text nested inside an opacity:0 ancestor, even though its own computed opacity is 1', () => {
    document.body.innerHTML = `
      <div class="wrapper">
        <p>Faded out</p>
      </div>
    `;
    const { getComputedStyle, getBoundingRect, setStyle } = stubs();
    // The <p> itself is never given an override — it reports its OWN
    // computed opacity as the default 1, exactly like a real browser would
    // for a child of an opacity:0 ancestor (opacity is not inherited).
    setStyle(byTag(document, 'div'), style({ opacity: '0' }));

    expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
  });

  it('control: the same nested text IS sampled when the ancestor opacity is 1', () => {
    document.body.innerHTML = `
      <div class="wrapper">
        <p>Visible</p>
      </div>
    `;
    const { getComputedStyle, getBoundingRect, setStyle } = stubs();
    setStyle(byTag(document, 'div'), style({ opacity: '1' }));

    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);
    expect(samples).toHaveLength(1);
    expect(samples[0]?.tagName).toBe('p');
  });

  it('excludes text several levels below an opacity:0 ancestor', () => {
    document.body.innerHTML = `
      <section class="outer">
        <div class="middle">
          <span class="inner"><p>Deeply faded</p></span>
        </div>
      </section>
    `;
    const { getComputedStyle, getBoundingRect, setStyle } = stubs();
    setStyle(byTag(document, 'section'), style({ opacity: '0' }));

    expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
  });
});

describe('sampleDocument — sr-only clip pattern (Minor-5)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('excludes the standard sr-only pattern (1x1 + overflow:hidden)', () => {
    document.body.innerHTML = `<p>Screen reader only text</p>`;
    const { getComputedStyle, getBoundingRect, setStyle, setRect } = stubs();
    setStyle(byTag(document, 'p'), style({ overflow: 'hidden' }));
    setRect(byTag(document, 'p'), rect({ width: 1, height: 1, right: 1, bottom: 1 }));

    expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
  });

  it('does not exclude a 1x1 element whose overflow is not hidden', () => {
    document.body.innerHTML = `<p>Tiny but not sr-only</p>`;
    const { getComputedStyle, getBoundingRect, setRect } = stubs();
    setRect(byTag(document, 'p'), rect({ width: 1, height: 1, right: 1, bottom: 1 }));

    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);
    expect(samples).toHaveLength(1);
  });
});

describe('sampleDocument — value normalisation', () => {
  beforeEach(() => {
    document.body.innerHTML = '<p>Sample text</p>';
  });

  function sampleWith(styleOverrides: Partial<ComputedTextStyle>): TypeSample {
    const { getComputedStyle, getBoundingRect, setStyle } = stubs();
    setStyle(byTag(document, 'p'), style(styleOverrides));
    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);
    const sample = samples[0];
    if (!sample) throw new Error('expected exactly one sample');
    return sample;
  }

  it('splits and unquotes the font-family stack, and takes the first as the effective family', () => {
    const sample = sampleWith({ fontFamily: '"Helvetica Neue", Arial, sans-serif' });
    expect(sample.fontFamilyStack).toEqual(['Helvetica Neue', 'Arial', 'sans-serif']);
    expect(sample.fontFamily).toBe('Helvetica Neue');
  });

  it('parses a numeric font-weight', () => {
    expect(sampleWith({ fontWeight: '700' }).fontWeight).toBe(700);
  });

  it('normalises the font-weight keyword "normal" to 400', () => {
    expect(sampleWith({ fontWeight: 'normal' }).fontWeight).toBe(400);
  });

  it('normalises the font-weight keyword "bold" to 700', () => {
    expect(sampleWith({ fontWeight: 'bold' }).fontWeight).toBe(700);
  });

  it('normalises the font-weight keyword "bolder" to 700 and "lighter" to 100', () => {
    expect(sampleWith({ fontWeight: 'bolder' }).fontWeight).toBe(700);
    expect(sampleWith({ fontWeight: 'lighter' }).fontWeight).toBe(100);
  });

  it('falls back to 400 for an unparseable font-weight', () => {
    expect(sampleWith({ fontWeight: 'garbage' }).fontWeight).toBe(400);
  });

  it('treats a unitless line-height as an already-computed ratio', () => {
    expect(sampleWith({ fontSize: '20px', lineHeight: '1.5' }).lineHeight).toBe(1.5);
  });

  it('converts a px line-height into a ratio of font-size', () => {
    expect(sampleWith({ fontSize: '20px', lineHeight: '30px' }).lineHeight).toBe(1.5);
  });

  it('approximates the line-height keyword "normal" as 1.2', () => {
    expect(sampleWith({ lineHeight: 'normal' }).lineHeight).toBe(1.2);
  });

  it('treats letter-spacing "normal" as 0em', () => {
    expect(sampleWith({ letterSpacing: 'normal' }).letterSpacing).toBe(0);
  });

  it('treats happy-dom\'s empty-string letter-spacing as 0em, same as "normal"', () => {
    expect(sampleWith({ letterSpacing: '' }).letterSpacing).toBe(0);
  });

  it('converts a px letter-spacing into em relative to font-size', () => {
    expect(sampleWith({ fontSize: '16px', letterSpacing: '0.8px' }).letterSpacing).toBe(0.05);
  });

  it('handles a bare unitless letter-spacing defensively, though real engines never emit one', () => {
    // Computed `letter-spacing` is always `normal` or a resolved px length
    // per the CSSOM spec — never a bare number. This exercises the
    // defensive fallback branch rather than a case expected on real pages.
    expect(sampleWith({ fontSize: '16px', letterSpacing: '2' }).letterSpacing).toBe(0.125);
  });

  it('normalises font-style "italic" and "oblique 10deg"', () => {
    expect(sampleWith({ fontStyle: 'italic' }).fontStyle).toBe('italic');
    expect(sampleWith({ fontStyle: 'oblique 10deg' }).fontStyle).toBe('oblique');
  });

  it('defaults font-style to "normal"', () => {
    expect(sampleWith({ fontStyle: 'normal' }).fontStyle).toBe('normal');
  });

  it('falls back to 16px when font-size is unparseable', () => {
    expect(sampleWith({ fontSize: 'garbage' }).fontSize).toBe(16);
  });
});

describe('sampleDocument — selector hints', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('prefers an id when present', () => {
    document.body.innerHTML = `<p id="lead" class="ignored">Text</p>`;
    const { getComputedStyle, getBoundingRect } = stubs();
    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);
    expect(samples[0]?.selector).toBe('p#lead');
  });

  it('falls back to up to two classes when there is no id', () => {
    document.body.innerHTML = `<p class="a b c">Text</p>`;
    const { getComputedStyle, getBoundingRect } = stubs();
    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);
    expect(samples[0]?.selector).toBe('p.a.b');
  });

  it('falls back to a bare tag name when there is neither id nor class', () => {
    document.body.innerHTML = `<p>Text</p>`;
    const { getComputedStyle, getBoundingRect } = stubs();
    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);
    expect(samples[0]?.selector).toBe('p');
  });
});

describe('sampleDocument — default getBoundingRect', () => {
  it('uses element.getBoundingClientRect() when no rect reader is injected', () => {
    document.body.innerHTML = `<p>Text</p>`;
    const { getComputedStyle } = stubs();

    // No third argument: exercises the real default parameter, calling the
    // element's own getBoundingClientRect(). happy-dom returns an all-zero
    // rect for it (no real layout engine — see the file header), so this
    // element is correctly excluded as zero-size via the *real* default
    // path, proving the default is wired up rather than merely declared.
    const samples = sampleDocument(document, getComputedStyle);
    expect(samples).toEqual([]);
  });
});
