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
    const { getComputedStyle, getBoundingRect } = stubs();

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

  it('keeps content scrolled far below the fold (legitimate, not a hiding technique)', () => {
    document.body.innerHTML = `<p>Footer copy, far down a long page</p>`;
    const { getComputedStyle, getBoundingRect, setRect } = stubs();
    // documentElement.scrollHeight is 0 in this bare happy-dom fixture, so
    // anything past the margin would normally read as "off-canvas" — pick a
    // position comfortably inside the OFFSCREEN_MARGIN_PX tolerance to model
    // "below the fold but not a -9999px trick".
    setRect(byTag(document, 'p'), rect({ top: 4000, bottom: 4040, left: 0, right: 200 }));

    const samples = sampleDocument(document, getComputedStyle, getBoundingRect);
    expect(samples).toHaveLength(1);
  });

  it('excludes an element parked at a classic off-canvas position (-9999px)', () => {
    document.body.innerHTML = `<p>Hidden via positioning</p>`;
    const { getComputedStyle, getBoundingRect, setRect } = stubs();
    setRect(byTag(document, 'p'), rect({ top: -9999, bottom: -9959, left: -9999, right: -9799 }));

    expect(sampleDocument(document, getComputedStyle, getBoundingRect)).toEqual([]);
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
