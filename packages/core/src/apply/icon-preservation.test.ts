// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for target-side icon-font preservation (M4-3), design doc §7.3.
//
// ---------------------------------------------------------------------------
// What this file can and cannot prove
// ---------------------------------------------------------------------------
//
// It proves everything about WHICH SELECTORS ARE EMITTED and about the counting
// invariants. It proves NOTHING about the cascade and nothing about rendering,
// and it does not try to: stylesheet.test.ts and selectors.test.ts both
// document at length that happy-dom's CSS parser is not trustworthy (it does
// not distinguish (0,0,1) from (0,0,0), it takes the last matching rule, and it
// prefers an inherited `!important` over an element's own declaration), and
// "zero tofu glyphs" is a claim about painted pixels that no DOM emulator can
// answer at all. Both live in tests/e2e/icon-preservation.spec.ts, against a
// real Chromium and real font files with real glyph coverage.
//
// The division is deliberate rather than a concession: the selector derivation
// is the part of M4-3 with all the branches, and testing it against a real
// browser would be slow and would obscure which branch failed.
//
// ---------------------------------------------------------------------------
// The injected style reader, and why it is not happy-dom's
// ---------------------------------------------------------------------------
//
// Every test below injects its own `readStyle` keyed off `data-ff` / `data-fw`
// attributes in the fixture markup, rather than letting happy-dom resolve a
// `<style>` block. Three reasons, in order of importance:
//
//   1. `scanIconFonts` reads `::before`/`::after` `content`, and happy-dom's
//      pseudo-element computed style is not something this module's correctness
//      should rest on.
//   2. The reader IS the module's seam (the core-boundary rule injects it), so
//      driving it directly tests the contract that ships rather than a DOM
//      emulator's interpretation of a stylesheet.
//   3. It makes inheritance explicit: `readStyle` walks to the nearest ancestor
//      carrying `data-ff`, which is what a real computed style does, and is the
//      exact behaviour the "icon element with no class of its own" case turns
//      on.
//
// ---------------------------------------------------------------------------
// The standing rule: an absence assertion needs a presence control
// ---------------------------------------------------------------------------
//
// Three assertions here are absence claims, and each is paired:
//
//   - "a shared class token is not emitted" is paired with the same DOM minus
//     the sharing element, where it IS emitted.
//   - "an unusable class token is not emitted" is paired with an assertion that
//     the element was nonetheless SEEN as an icon element (it lands in
//     `unpreservedElements`), so the token was rejected rather than the element
//     missed.
//   - "a page with no icon fonts emits no rules" is paired with the same page
//     given an icon family, where rules appear.

import { beforeEach, describe, expect, it } from 'vitest';
import { ICON_FONT_DENYLIST } from '../capture/icon-fonts.js';
import {
  buildIconPreservation,
  type IconPreservationStyle,
  type IconPreservationStyleReader,
  isUsableClassToken,
  MAX_HOOK_CANDIDATES,
  MAX_HOOK_STYLE_READS,
  MAX_ICON_RESTORATION_RULES,
  parseComputedWeight,
  parseFontFamilyStack,
} from './icon-preservation.js';
import { buildStylesheet, isSafeSelector, MAX_SELECTOR_LENGTH } from './stylesheet.js';

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/**
 * A computed-style reader over `data-ff` (font-family), `data-fw`
 * (font-weight), `data-before` and `data-after` (pseudo `content`).
 *
 * `data-ff` and `data-fw` INHERIT: the value is taken from the nearest
 * ancestor-or-self that declares one, which is how a real computed style
 * behaves and is the property the "no class hook" cases depend on.
 */
function attributeStyleReader(): IconPreservationStyleReader {
  const inherited = (element: Element, attribute: string, fallback: string): string => {
    let node: Element | null = element;
    while (node !== null) {
      const value = node.getAttribute(attribute);
      if (value !== null) return value;
      node = node.parentElement;
    }
    return fallback;
  };

  return (element, pseudoElement): IconPreservationStyle => {
    const fontFamily = inherited(element, 'data-ff', 'system-ui, sans-serif');
    const fontWeight = inherited(element, 'data-fw', '400');
    if (pseudoElement === null) return { fontFamily, fontWeight, content: 'normal' };
    const attribute = pseudoElement === '::before' ? 'data-before' : 'data-after';
    const raw = element.getAttribute(attribute);
    return { fontFamily, fontWeight, content: raw === null ? 'none' : `"${raw}"` };
  };
}

function mount(html: string): Document {
  document.head.innerHTML = '';
  document.body.innerHTML = html;
  return document;
}

function preserve(html: string) {
  return buildIconPreservation(mount(html), attributeStyleReader());
}

/** The selectors of the emitted rules, in emission order. */
function selectorsOf(result: { rules: { selector: string }[] }): string[] {
  return result.rules.map((rule) => rule.selector);
}

/** A private-use glyph run — the shape the M2-5 heuristic looks for. */
function pua(codePoint: number): string {
  return String.fromCodePoint(codePoint);
}

/**
 * Twelve icon elements under a custom family, which is what it takes to clear
 * `MIN_ICON_GLYPH_RUN_ELEMENTS` (3) with room to spare and to keep the PUA
 * ratio at 1.0. Written as a helper because four tests need the same shape.
 */
function customIconToolbar(extra = ''): string {
  let markup = `<nav data-ff="Acme Glyphs, sans-serif">`;
  for (let index = 0; index < 12; index += 1) {
    markup += `<i class="acme-icon acme-i${index}">${pua(0xe900 + index)}</i>`;
  }
  return `${markup}${extra}</nav>`;
}

beforeEach(() => {
  document.head.innerHTML = '';
  document.body.innerHTML = '';
});

// ---------------------------------------------------------------------------
// Selector derivation
// ---------------------------------------------------------------------------

describe('selector derivation', () => {
  it('emits one class-hook rule for a Material-Symbols-shaped page', () => {
    const result = preserve(`
      <p>Ordinary prose that is not an icon.</p>
      <nav>
        <span class="material-symbols-outlined" data-ff="Material Symbols Outlined">home</span>
        <span class="material-symbols-outlined" data-ff="Material Symbols Outlined">search</span>
        <span class="material-symbols-outlined" data-ff="Material Symbols Outlined">settings</span>
      </nav>
    `);

    expect(selectorsOf(result)).toEqual(['.material-symbols-outlined']);
    expect(result.groups[0]?.stack).toEqual(['Material Symbols Outlined']);
    expect(result.groups[0]?.weight).toBe(400);
    expect(result.preservedElements).toBe(3);
    expect(result.unpreservedElements).toBe(0);
  });

  it('splits one family across two weights into two rules', () => {
    // Font Awesome Free's actual shape: one family name, solid at 900 and
    // regular at 400, with the solid icons present only in the 900 face. One
    // rule cannot carry both weights, so grouping is by the (family, weight)
    // pair.
    const result = preserve(`
      <i class="fa-solid fa-house" data-ff="Font Awesome 6 Free" data-fw="900">${pua(0xf015)}</i>
      <i class="fa-solid fa-floppy" data-ff="Font Awesome 6 Free" data-fw="900">${pua(0xf0c7)}</i>
      <i class="fa-regular fa-star" data-ff="Font Awesome 6 Free" data-fw="400">${pua(0xf005)}</i>
    `);

    expect(result.rules).toHaveLength(2);
    const weights = result.groups.map((group) => group.weight);
    expect(weights).toEqual([900, 400]);
    // `.fa-solid` already reaches both of its group's elements, so `.fa-house`
    // and `.fa-floppy` add no coverage and are not emitted — see the greedy
    // cover in `buildIconPreservation`. Same for `.fa-star` under `.fa-regular`.
    expect(selectorsOf(result)).toEqual(['.fa-solid', '.fa-regular']);
  });

  it('restores the whole declared stack, not just the icon family', () => {
    const result = preserve(customIconToolbar().replace(/<nav /, '<nav id="bar" '));
    // The EMITTED declaration, not `groups[0].stack`. Review found that
    // asserting only the diagnostic field let a mutant replacing the rule's
    // `value: stack` with `stack.slice(0, 1)` survive the entire suite — the
    // test's name described the emitted CSS while its assertion described a
    // report about it. The cost of that mutant is only lost fallbacks, but a
    // test that does not test what its name says is the failure mode this
    // project keeps shipping.
    expect(result.rules[0]?.declarations[0]).toEqual({
      property: 'font-family',
      value: ['Acme Glyphs', 'sans-serif'],
    });
    expect(buildStylesheet(result.rules)).toContain('"Acme Glyphs", sans-serif !important');
    expect(result.groups[0]?.stack).toEqual(['Acme Glyphs', 'sans-serif']);
  });

  it('finds a custom icon family that is on no denylist, via the PUA heuristic', () => {
    // The third acceptance criterion. Pinned against the denylist so that a
    // future denylist entry for this name cannot turn the test into a check of
    // layer 1 while its name still claims layer 2.
    expect(ICON_FONT_DENYLIST).not.toContain('acme glyphs');

    const result = preserve(customIconToolbar());
    expect(result.scan.families.map((family) => family.reason)).toEqual(['private-use-area']);
    // One token, not thirteen: `.acme-icon` covers all twelve elements, so the
    // per-icon modifier classes add nothing and are omitted. The long form was
    // what this emitted before the greedy cover, and it is a per-element
    // contribution to a string M4-5 persists under quota.
    expect(selectorsOf(result)).toEqual(['.acme-icon']);
    expect(result.preservedElements).toBe(12);
    expect(result.groups[0]?.droppedTokens).toEqual([]);
  });

  it('emits nothing for a page with no icon fonts, and rules for the same page with one', () => {
    const prose = `
      <p class="lede" data-ff="Inter, sans-serif">A paragraph of perfectly ordinary prose.</p>
      <span class="badge" data-ff="Inter, sans-serif">New</span>
    `;
    expect(preserve(prose).rules).toEqual([]);

    // The presence control: the SAME markup with a denylisted family emits.
    const withIcons = preserve(prose.replaceAll('Inter, sans-serif', 'Material Icons'));
    // Equal element counts, so the tie breaks lexicographically — the emitted
    // string has to be a pure function of the DOM, because M4-5 byte-compares it.
    expect(selectorsOf(withIcons)).toEqual(['.badge, .lede']);
  });
});

// ---------------------------------------------------------------------------
// Purity — the over-application guard
// ---------------------------------------------------------------------------

describe('class-token purity', () => {
  const shared = (extra: string) => `
    <i class="glyph icon-home" data-ff="Material Icons">${pua(0xe88a)}</i>
    <i class="glyph icon-search" data-ff="Material Icons">${pua(0xe8b6)}</i>
    <i class="glyph icon-settings" data-ff="Material Icons">${pua(0xe8b8)}</i>
    ${extra}
  `;

  it('drops a token that a non-icon element also carries', () => {
    const result = preserve(shared('<span class="glyph" data-ff="Inter">Sale</span>'));
    // `.glyph` is impure — a non-icon element carries it — so it is gone, and
    // the three specific tokens carry the repair instead.
    expect(selectorsOf(result)).toEqual(['.icon-home, .icon-search, .icon-settings']);
    expect(result.preservedElements).toBe(3);
  });

  it('emits that same token once nothing else carries it — the presence control', () => {
    const result = preserve(shared(''));
    expect(result.rules[0]?.selector).toContain('.glyph');
  });

  it('leaves an icon element unpreserved when its only token is impure', () => {
    const result = preserve(`
      <i class="glyph" data-ff="Material Icons">${pua(0xe88a)}</i>
      <i class="glyph" data-ff="Material Icons">${pua(0xe8b6)}</i>
      <i class="glyph" data-ff="Material Icons">${pua(0xe8b8)}</i>
      <span class="glyph" data-ff="Inter">Sale</span>
    `);
    expect(result.rules).toEqual([]);
    expect(result.iconElements).toBe(3);
    expect(result.unpreservedElements).toBe(3);
    expect(result.preservedElements).toBe(0);
  });

  it('drops a token shared between two icon groups but keeps each group own tokens', () => {
    const result = preserve(`
      <i class="icon fa-house" data-ff="Font Awesome 6 Free" data-fw="900">${pua(0xf015)}</i>
      <i class="icon ms-home" data-ff="Material Symbols Outlined" data-fw="400">home</i>
    `);
    for (const selector of selectorsOf(result)) expect(selector).not.toContain('.icon,');
    expect(selectorsOf(result)).toEqual(['.fa-house', '.ms-home']);
  });
});

// ---------------------------------------------------------------------------
// Elements with no usable hook
// ---------------------------------------------------------------------------

describe('elements with no usable hook', () => {
  it('counts an icon element with no class at all as unpreserved', () => {
    // The documented cost. An inline `style="font-family: …"` is not
    // addressable by any selector M4-1 permits, so this element WILL tofu, and
    // the number that says so has to be real.
    const result = preserve(`
      <i class="acme-icon" data-ff="Acme Glyphs">${pua(0xe900)}</i>
      <i class="acme-icon" data-ff="Acme Glyphs">${pua(0xe901)}</i>
      <i class="acme-icon" data-ff="Acme Glyphs">${pua(0xe902)}</i>
      <i data-ff="Acme Glyphs">${pua(0xe903)}</i>
    `);
    expect(result.iconElements).toBe(4);
    expect(result.preservedElements).toBe(3);
    expect(result.unpreservedElements).toBe(1);
  });

  it('sees an icon element whose only class token is unemittable, and counts it', () => {
    // The paired presence half: the element is NOT missed, its token is
    // rejected. A test that only asserted "no rule" could not tell the two
    // apart, and one of this project's shipped-vacuous tests was exactly that.
    const result = preserve(`
      <i class="2col" data-ff="Material Icons">${pua(0xe88a)}</i>
      <i class="has(x" data-ff="Material Icons">${pua(0xe8b6)}</i>
      <i class="a.b" data-ff="Material Icons">${pua(0xe8b8)}</i>
    `);
    expect(result.rules).toEqual([]);
    expect(result.iconElements).toBe(3);
    expect(result.unpreservedElements).toBe(3);
  });

  it('counts an icon element whose only token was rejected, even when its group emits', () => {
    // Found by mutation: replacing the "does this element carry an EMITTED
    // token" test with "does it carry any token at all" survived the whole
    // suite, because every earlier fixture either hooked all of a group's
    // elements or none. Here the group DOES emit a rule (through the two
    // specific tokens) while the third element's only token is impure, so the
    // two counts must disagree.
    const result = preserve(`
      <i class="glyph icon-a" data-ff="Material Icons">${pua(0xe88a)}</i>
      <i class="glyph icon-b" data-ff="Material Icons">${pua(0xe8b6)}</i>
      <i class="glyph" data-ff="Material Icons">${pua(0xe8b8)}</i>
      <span class="glyph" data-ff="Inter">Sale</span>
    `);
    expect(selectorsOf(result)).toEqual(['.icon-a, .icon-b']);
    expect(result.iconElements).toBe(3);
    expect(result.preservedElements).toBe(2);
    expect(result.unpreservedElements).toBe(1);
  });

  it('keeps preserved + unpreserved equal to the icon element count', () => {
    const result = preserve(`
      ${customIconToolbar('<span class="acme-icon label">Files</span>')}
      <i data-ff="Acme Glyphs">${pua(0xe905)}</i>
      <i class="2col" data-ff="Acme Glyphs">${pua(0xe906)}</i>
    `);
    expect(result.preservedElements + result.unpreservedElements).toBe(result.iconElements);
    expect(result.iconElements).toBeGreaterThan(12);
  });
});

// ---------------------------------------------------------------------------
// Safety of the emitted selectors
// ---------------------------------------------------------------------------

describe('emitted selectors are safe and above the specificity budget', () => {
  /**
   * A selector consisting only of comma-separated single class hooks. This is
   * the machine-checkable form of "specificity is (0,1,0) or above": one class
   * and nothing else in every compound, so the selector outranks M4-2's `*`
   * (0,0,0) and its bare tag lists (0,0,1) regardless of source order.
   */
  const CLASS_HOOK_LIST = /^\.-?[A-Za-z_][A-Za-z0-9_-]*(?:, \.-?[A-Za-z_][A-Za-z0-9_-]*)*$/;

  /**
   * Class attributes chosen to break a naive `.${token}` interpolation. The
   * unbalanced-paren entries are the sharp ones: M4-1's review found that one
   * unbalanced `(` opens a CSS block that consumes the rule's own `}` and every
   * rule after it, taking the whole stylesheet to zero rules — so an emitted
   * `.has(x` would not merely fail to repair an icon, it would delete M4-2's
   * output as well.
   */
  const HOSTILE_CLASSES = [
    'has(x',
    'a)b(',
    'x}.y{color:red',
    'a;b',
    'a"b',
    "a'b",
    'a\\b',
    'a[b]',
    'a b',
    '2col',
    '--custom',
    '-',
    '',
    'ok-token',
    'ünïcode',
    'a@b',
    'a*b',
    'a>b',
    'a:hover',
    'a,b',
    'a.b',
    'a{b',
    'a!b',
    'a#b',
  ];

  it('every selector emitted from a hostile class corpus is safe and is a class-hook list', () => {
    let emittedAtLeastOne = false;
    for (const hostile of HOSTILE_CLASSES) {
      const result = preserve(`
        <i class="${hostile.replaceAll('"', '&quot;')} " data-ff="Material Icons">${pua(0xe88a)}</i>
        <i class="ok-token" data-ff="Material Icons">${pua(0xe8b6)}</i>
      `);
      for (const selector of selectorsOf(result)) {
        expect(isSafeSelector(selector), `unsafe selector from class ${hostile}`).toBe(true);
        expect(selector, `not a class-hook list from class ${hostile}`).toMatch(CLASS_HOOK_LIST);
        expect(selector.length).toBeLessThanOrEqual(MAX_SELECTOR_LENGTH);
        emittedAtLeastOne = true;
      }
    }
    // Without this the loop above would pass against a module that emits
    // nothing at all.
    expect(emittedAtLeastOne).toBe(true);
  });

  it('never lets an unbalanced paren reach the stylesheet', () => {
    const result = preserve(`
      <i class="has(x" data-ff="Material Icons">${pua(0xe88a)}</i>
      <i class="safe-icon" data-ff="Material Icons">${pua(0xe8b6)}</i>
    `);
    const css = buildStylesheet(result.rules);
    expect(css).toContain('.safe-icon');
    expect(css).not.toContain('(');
    // The presence control for the assertion above: the whole stylesheet must
    // still be there, which is the thing an unbalanced paren destroys.
    expect(css.trim().split('\n')).toHaveLength(result.rules.length);
  });

  it('rejects and accepts class tokens exactly as documented', () => {
    for (const token of ['fa', 'fa-solid', '_x', '-fa', 'a1', 'A_b-2']) {
      expect(isUsableClassToken(token), token).toBe(true);
    }
    for (const token of ['', '2col', '--x', 'a b', 'a.b', 'has(x', 'ünïcode', 'a\\b']) {
      expect(isUsableClassToken(token), token).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// The emitted declarations
// ---------------------------------------------------------------------------

describe('emitted declarations', () => {
  it('carries !important on every declaration of every rule', () => {
    // THE ONE INSTRUCTION M4-3 MUST NOT GET WRONG (selectors.ts's header): a
    // normal-importance rule at (0,1,0) loses to M4-2's base `*` at
    // (0,0,0)-!important, because importance is a separate cascade band and
    // specificity is only compared within one. The cascade proof is in the e2e
    // suite against a real Chromium; this asserts the text that carries it.
    const result = preserve(`
      <i class="fa-house" data-ff="Font Awesome 6 Free" data-fw="900">${pua(0xf015)}</i>
    `);
    const css = buildStylesheet(result.rules);
    expect(css).toBe(
      '.fa-house { font-family: "Font Awesome 6 Free"; font-weight: 900 }\n'.replace(
        '; font-weight: 900 }',
        ' !important; font-weight: 900 !important }',
      ),
    );
  });

  it('emits font-family and font-weight and nothing else', () => {
    const result = preserve(customIconToolbar());
    for (const rule of result.rules) {
      expect(rule.declarations.map((declaration) => declaration.property)).toEqual([
        'font-family',
        'font-weight',
      ]);
    }
  });

  it('omits font-weight when the computed value is not a number', () => {
    const result = preserve(`
      <i class="acme-icon" data-ff="Acme Glyphs" data-fw="wobbly">${pua(0xe900)}</i>
      <i class="acme-icon" data-ff="Acme Glyphs" data-fw="wobbly">${pua(0xe901)}</i>
      <i class="acme-icon" data-ff="Acme Glyphs" data-fw="wobbly">${pua(0xe902)}</i>
    `);
    expect(result.groups[0]?.weight).toBeNull();
    expect(result.rules[0]?.declarations.map((d) => d.property)).toEqual(['font-family']);
  });

  it('parses a computed weight the way a browser reports it', () => {
    expect(parseComputedWeight('900')).toBe(900);
    expect(parseComputedWeight('normal')).toBe(400);
    expect(parseComputedWeight('bold')).toBe(700);
    expect(parseComputedWeight('lighter')).toBeNull();
    expect(parseComputedWeight('')).toBeNull();
  });

  it('splits a font-family stack without cutting a quoted name in half', () => {
    expect(parseFontFamilyStack('"Acme, Glyphs", sans-serif')).toEqual([
      'Acme, Glyphs',
      'sans-serif',
    ]);
    expect(parseFontFamilyStack("'Material Icons'")).toEqual(['Material Icons']);
    expect(parseFontFamilyStack('  Inter ,  , system-ui ')).toEqual(['Inter', 'system-ui']);
    expect(parseFontFamilyStack('')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Bounds and truncation
// ---------------------------------------------------------------------------

describe('bounds', () => {
  it('reports truncation and stops emitting past the rule cap', () => {
    let markup = '';
    for (let index = 0; index < MAX_ICON_RESTORATION_RULES + 4; index += 1) {
      // A distinct weight per element makes a distinct group per element, which
      // is the cheapest way to exceed the rule cap.
      markup += `<i class="g${index}" data-ff="Material Icons" data-fw="${100 + index}">${pua(0xe88a)}</i>`;
    }
    const result = preserve(markup);
    expect(result.rules).toHaveLength(MAX_ICON_RESTORATION_RULES);
    expect(result.truncated).toBe(true);
    expect(result.unpreservedElements).toBe(4);
  });

  it('keeps a selector under the length cap and reports the tokens it dropped', () => {
    const token = 'a'.repeat(60);
    let markup = '';
    for (let index = 0; index < 12; index += 1) {
      markup += `<i class="${token}${index}" data-ff="Material Icons">${pua(0xe88a)}</i>`;
    }
    const result = preserve(markup);
    const selector = result.rules[0]?.selector ?? '';
    expect(selector.length).toBeLessThanOrEqual(MAX_SELECTOR_LENGTH);
    expect(result.groups[0]?.droppedTokens.length).toBeGreaterThan(0);
    expect(result.truncated).toBe(true);
    expect(result.preservedElements + result.unpreservedElements).toBe(result.iconElements);
  });

  it('stops at its own candidate bound, which is aligned with the scan reach', () => {
    // This used to assert that the hook pass truncates INDEPENDENTLY of the
    // scan, and that is no longer achievable — deliberately. Raising
    // `MAX_HOOK_STYLE_READS` from 6,000 to 20,000 set this module's reach equal
    // to `MAX_ELEMENTS_VISITED` in icon-fonts.ts, so a page big enough to
    // truncate the hook pass is necessarily big enough to truncate the scan's
    // element walk too. The alignment is the property worth having (one
    // page-size limit to reason about, not two, and never a page where
    // preservation is cut short while detection is still complete), so the test
    // asserts the alignment rather than a separation that no longer exists.
    //
    // `elementsVisited` is what pins this module's own bound: `truncated` alone
    // would now also be true by way of `scan.truncated`.
    let markup = '';
    for (let index = 0; index < 3; index += 1) {
      markup += `<i class="fa-house" data-ff="Material Icons">${pua(0xe88a)}</i>`;
    }
    // Six deep per chain, so 3,500 chains is 21,000 elements — past this
    // module's 20,000 — against 3,500 scan reads, which is well inside M2-5's
    // 6,000. The counts are tied to the constants rather than written out, so
    // raising a bound again re-tunes the fixture instead of silently making the
    // test assert nothing.
    const chains = Math.ceil(MAX_HOOK_CANDIDATES / 6) + 100;
    markup += '<div><div><div><div><div><div>text</div></div></div></div></div></div>'.repeat(
      chains,
    );

    const result = preserve(markup);
    expect(result.elementsVisited).toBe(MAX_HOOK_CANDIDATES);
    expect(result.stylesRead).toBeLessThanOrEqual(MAX_HOOK_STYLE_READS);
    expect(result.truncated).toBe(true);
    // The presence control: the same shape one element under the bound
    // truncates nowhere, so the assertion above is about the bound and not
    // about the fixture merely being large.
    const under = preserve(
      '<div><div><div><div><div><div>text</div></div></div></div></div></div>'.repeat(
        Math.floor((MAX_HOOK_CANDIDATES - 10) / 6),
      ),
    );
    expect(under.truncated).toBe(false);
  });

  it('carries the scan own truncation flag through', () => {
    // Found by mutation: initialising `truncated` to `false` instead of
    // `scan.truncated` survived, because the only test on this flag used a page
    // that truncated nowhere and asserted `false` on both sides. Preservation
    // being best-effort under truncation is the whole reason the field exists,
    // so it needs a page where the SCAN truncates and this module does not.
    //
    // `MAX_STYLE_READS` is 6000 and an empty leaf costs two reads (::before and
    // ::after), so 3100 empty `<span>`s take the scan past its bound while
    // leaving this module's own 6000-read bound alone. The icon elements come
    // first in document order so the detection still happens before the cut.
    let markup = '';
    for (let index = 0; index < 3; index += 1) {
      markup += `<i class="fa-house" data-ff="Material Icons">${pua(0xe88a)}</i>`;
    }
    markup += `<span></span>`.repeat(3100);

    const result = preserve(markup);
    expect(result.scan.truncated, 'the fixture did not actually truncate the scan').toBe(true);
    expect(result.stylesRead).toBeLessThan(MAX_HOOK_STYLE_READS);
    expect(result.truncated).toBe(true);
    // The presence control: the same page without the filler truncates nowhere.
    expect(
      preserve(`<i class="fa-house" data-ff="Material Icons">${pua(0xe88a)}</i>`).truncated,
    ).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Non-negotiables
// ---------------------------------------------------------------------------

describe('non-negotiables', () => {
  it('writes nothing to the target DOM', () => {
    // M4-6 asserts exact computed-style equality before capture and after
    // revert, so a marker attribute this module forgot to remove is a P0-3
    // failure. Reading only makes that obligation vacuous, and this is the
    // assertion that keeps it true.
    const html = customIconToolbar('<span class="acme-icon label">Files</span>');
    const doc = mount(html);
    const before = doc.documentElement.outerHTML;
    buildIconPreservation(doc, attributeStyleReader());
    expect(doc.documentElement.outerHTML).toBe(before);
  });

  it('ignores elements outside the HTML namespace', () => {
    // An icon SPRITE is not an icon FONT and needs no preservation, and an SVG
    // element's `className` is an `SVGAnimatedString` rather than a string.
    // `scanIconFonts` refuses to walk `<svg>` subtrees for the same reason.
    const doc = mount(`
      <i class="acme-icon" data-ff="Acme Glyphs">${pua(0xe900)}</i>
      <i class="acme-icon" data-ff="Acme Glyphs">${pua(0xe901)}</i>
      <i class="acme-icon" data-ff="Acme Glyphs">${pua(0xe902)}</i>
      <svg><text class="acme-sprite" data-ff="Acme Glyphs">${pua(0xe903)}</text></svg>
    `);
    const result = buildIconPreservation(doc, attributeStyleReader());
    expect(result.iconElements).toBe(3);
    expect(result.preservedElements).toBe(3);
    expect(selectorsOf(result)).toEqual(['.acme-icon']);
  });

  it('fails closed when an SVG element shares a class token with the icon elements', () => {
    // Found by running the test above with the SVG element carrying the SAME
    // token. The hook pass never counts the SVG element (namespace), but
    // `getElementsByClassName` does, so the observed count is one short of the
    // document count and the token is rejected. The direction is right — a
    // missed hook, never a mis-applied rule — and it is pinned here rather than
    // left as an accident, because a future edit that "fixed" the count by
    // filtering the document count to HTML elements would be re-introducing the
    // over-application hazard on purpose.
    const doc = mount(`
      <i class="acme-icon" data-ff="Acme Glyphs">${pua(0xe900)}</i>
      <i class="acme-icon" data-ff="Acme Glyphs">${pua(0xe901)}</i>
      <i class="acme-icon" data-ff="Acme Glyphs">${pua(0xe902)}</i>
      <svg><text class="acme-icon" data-ff="Acme Glyphs">${pua(0xe903)}</text></svg>
    `);
    const result = buildIconPreservation(doc, attributeStyleReader());
    expect(result.iconElements).toBe(3);
    expect(result.unpreservedElements).toBe(3);
    expect(result.rules).toEqual([]);
  });

  it('treats a stack that only names an icon face as a fallback as an icon element', () => {
    // Pinned as a DECISION, not discovered as a surprise. `isIconFamilyInScan`
    // flags any entry in a stack, which errs toward preserving — the direction
    // icon-fonts.ts's "Which way to err" prescribes. The cost is that this
    // element keeps its own typeface instead of the captured one.
    const result = preserve(`
      <i class="acme-icon" data-ff="Acme Glyphs">${pua(0xe900)}</i>
      <i class="acme-icon" data-ff="Acme Glyphs">${pua(0xe901)}</i>
      <i class="acme-icon" data-ff="Acme Glyphs">${pua(0xe902)}</i>
      <p class="prose" data-ff="Inter, Acme Glyphs">Ordinary prose.</p>
    `);
    expect(selectorsOf(result)).toContain('.prose');
  });

  it('does not detect a custom LIGATURE icon font — the known M2-5 hole', () => {
    // Pinned because the third acceptance criterion ("a custom icon font absent
    // from the denylist is preserved via the PUA heuristic") does NOT cover
    // this shape and must not be read as if it did. A ligature icon font's
    // markup is plain ASCII — `<span class="acme">home</span>` — with not one
    // private-use codepoint in it, so layer 2 cannot see it and layer 1 does not
    // know the name. Material Symbols escapes this only because it is on the
    // denylist by name.
    const result = preserve(`
      <nav data-ff="Acme Ligatures">
        <span class="acme-lig">home</span>
        <span class="acme-lig">search</span>
        <span class="acme-lig">settings</span>
        <span class="acme-lig">account_circle</span>
      </nav>
    `);
    expect(result.scan.families).toEqual([]);
    expect(result.rules).toEqual([]);
  });
});
