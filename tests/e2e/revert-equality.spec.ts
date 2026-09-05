// SPDX-License-Identifier: GPL-3.0-or-later
// M4-6 — P0-3 proved rather than trusted. `pnpm test:e2e -g "revert equality"`.
//
// Design doc §7.4, closing line: "The acceptance test snapshots computed styles
// across a sampled element set before apply and asserts exact equality after
// revert, rather than trusting the teardown by inspection." SPEC §6.5: "Revert
// must be perfect; if a user reverts and the page looks different, trust is
// gone."
//
// ===========================================================================
// WHAT THIS ADDS THAT apply.spec.ts AND revert.spec.ts DO NOT ALREADY HAVE
// ===========================================================================
//
// Two comparisons already exist, and both are deliberately PARTIAL:
//
//   - apply.spec.ts / `preservedStyles` compares 24 NON-TYPE properties on every
//     element, before and after APPLY. Its property set is a measurement, and
//     `marginTop`, `marginBottom` and `width` are excluded from it because a
//     type transplant legitimately moves them (the UA stylesheet sizes heading
//     margins in `em`; shrink-to-fit widths are a function of text metrics).
//   - revert.spec.ts adds `documentElement.outerHTML` byte-identity and a node
//     count, before apply and after revert.
//
// Both are assertions that things apply MUST NOT TOUCH were not touched. Nothing
// yet asserts the other half, which is the whole of P0-3: after REVERT, the
// properties apply DELIBERATELY CHANGED must have come back too — and come back
// exactly, not approximately. `snapshot`'s five type properties on fifteen
// selectors is the closest existing thing, and it is a thin slice of that claim.
//
// So this suite's comparison is over the FULL COMPUTED STYLE — every longhand
// Chromium enumerates, on every element, plus nine pseudo-element contexts each
// — with NO property exclusions at all. That is a strictly stronger claim than
// either existing fingerprint, and it is the acceptance criterion read
// literally: "the test fails if a single property differs".
//
// ===========================================================================
// THE SAMPLE, AND WHAT IT COST TO TAKE
// ===========================================================================
//
// The plan says "a sampled element set". The sample is EVERYTHING, because it
// was measured affordable rather than assumed to be (Chromium 151, 2026-09-06,
// this machine):
//
//   elements    every element reachable from `document.documentElement`,
//               pre-order, INCLUDING the contents of open shadow roots (and of
//               the shadow-dom fixture's closed root, via the hook that fixture
//               documents for exactly this purpose). 285 elements across the 16
//               fixtures — the two more than apply.spec.ts's 283 are the two
//               shadow-root paragraphs, which `document.querySelectorAll('*')`
//               cannot see. Shadow content matters here specifically because
//               inherited properties DO cross the boundary, so an injected
//               `font-family` on `:root` reaches inside and must come back out.
//   contexts    the element itself plus {@link PSEUDO_ELEMENTS} — nine. Not
//               decoration: on apply-target, including them takes the count of
//               values apply MOVES from 40 to 240 for `font-family` alone. And
//               one fixture rule is observable ONLY through a pseudo row —
//               tests/fixtures/icon-preserve-fa/index.html's `.fa-legacy::before
//               { font-family: 'Font Awesome 6 Free' }`. (The other four icon
//               fixtures use ligature TEXT NODES, not `::before` `content`; an
//               earlier version of this comment said they all used `::before`.)
//   properties  all 475 longhands `getComputedStyle` enumerates, read by index
//               rather than from a list, so a Chromium that grows a property
//               grows this test. Shorthands are not enumerated (`font`,
//               `margin`, `border` are absent); custom properties WOULD be, and
//               the diff below compares the union of both sides' keys, so a
//               property that appears or disappears is a difference rather than
//               an invisible one.
//
// COST, measured: 99ms for the largest fixture's capture (apply-target: 410
// rows x 475 = 194,750 values), 17-64ms for the rest. FOUR captures per fixture
// — `pristine`, `control`, `styled`, `reverted`. That is why the sample is not
// sampled.
//
// ===========================================================================
// WHY THE SNAPSHOTS STAY IN THE PAGE
// ===========================================================================
//
// A full snapshot is 5.3MB of JSON for apply-target. Shipping three of those per
// fixture over CDP would add minutes to the suite for no assertion strength, so
// the snapshots are held in a `window` slot and DIFFED IN THE PAGE; only the
// list of differences crosses to Node, where the assertion is made.
//
// Stated plainly, because it is the obvious objection: the collection and the
// comparison run inside the environment under test. What answers it is the
// positive control below — `revert equality: a single leftover declaration is
// detected` re-runs the identical machinery against a page that has ONE extra
// declaration on it, and requires the diff to name exactly that one property.
// The machinery is therefore not trusted by inspection either.
//
// ===========================================================================
// WHY THERE ARE NO EXCLUDED PROPERTIES
// ===========================================================================
//
// The instruction was to exclude individually and with a measurement if any
// property proved inherently unstable between reads. NONE DID. Every fixture
// test below captures the page TWICE BACK TO BACK with nothing happening in
// between and requires that difference to be empty — the measurement kept as a
// live assertion rather than written down as a note — and it is empty on all 16
// fixtures, including the properties that would be the
// obvious suspects, `transform-origin` and `perspective-origin`, which are
// resolved against the element's used size and DO move under apply. They move
// back. `width`/`inline-size`, excluded from apply.spec.ts's fingerprint because
// shrink-to-fit is a function of text metrics, are asserted here: after revert
// the text metrics are the original ones again, so the used width is too.
//
// There is consequently no analogue here of apply.spec.ts's honest note about
// what its exclusions cost. Nothing is excluded, so nothing is invisible for
// that reason.
//
// ===========================================================================
// WHAT THIS DOES NOT CATCH — measured, not guessed
// ===========================================================================
//
// Computed style read AT REST is the whole of this suite's evidence, and three
// plausible-sounding imperfections were injected into `runRevert` to find out
// what that misses. All three left every test in this file GREEN (Chromium 151,
// 2026-09-06):
//
//   - a leak confined to a STATE context — `body:hover, body *:hover {
//     letter-spacing: 5px !important }` surviving the teardown;
//   - a leak confined to another MEDIUM — `@media print { body { font-family:
//     Ghost !important } }`;
//   - an orphaned `@font-face` with no rule referencing it, which registers a
//     face in `document.fonts` and changes no computed value anywhere.
//
// Nothing in the suite forces a pseudo-state, emulates print, or inspects the
// font set, so none of those is visible. Two things bound the exposure and
// neither is an excuse: compose.ts, stylesheet.ts, selectors.ts and
// icon-preservation.ts between them emit no `@media`, no `@supports`, no
// `:hover`/`:focus`/`:active` and no `::` selector at all — selectors.ts
// re-derives its targeting from tag names and never puts a captured
// `sampleSelector` against the page — and `removeCSS` is ALL OR NOTHING on the
// persisted string — revert either takes the whole sheet or none of it, so a
// partially-surviving sheet is not a state today's code can reach. IF REVERT
// EVER BECOMES SELECTIVE, these three become live and this suite will not say
// so.
//
// Two more, for completeness. The session RECORD is not asserted here — a revert
// that restored the page but left `typeover.session.appliedCss.<tabId>` behind
// passes this file (revert.spec.ts asserts it, which is why it is not repeated).
// And scroll offset, selection and caret are not computed style, so a revert
// that moved any of them would be invisible to every test in the repo.
//
// ===========================================================================
// SYNCHRONISATION
// ===========================================================================
//
// Webfonts load asynchronously, and a snapshot taken before they settle compared
// against one taken after differs for reasons that are not revert's fault. Every
// capture is preceded by `document.fonts.ready` — and by a rendered frame, so
// that style recalc has run for whatever `fonts.ready` just resolved on.
// `getComputedStyle` forces layout itself, which is why the back-to-back control
// is clean.
//
// Nothing here reads scroll offset, viewport geometry or `getBoundingClientRect`,
// so M4-4's scroll-anchoring measurement does not apply: computed style is
// resolved from the box tree, not from where the box happens to be scrolled to.

import type { Page } from '@playwright/test';
import { expect, FIXTURE_ORIGIN, test } from './apply-extension';
import {
  FIXTURES,
  openPopup,
  persistedCss,
  seed,
  sendApply,
  sendRevert,
  tabIdFor,
} from './apply-harness';

// ---------------------------------------------------------------------------
// The snapshot
// ---------------------------------------------------------------------------

/**
 * The pseudo-element contexts sampled alongside every element.
 *
 * `''` is the element itself. The rest are THE ONES CHOSEN — not an exhaustive
 * set, and the first version of this comment wrongly said it was: review found
 * Chromium 151 resolves a full 475-property style for at least eleven more
 * (`::target-text`, `::spelling-error`, `::grammar-error`, `::details-content`,
 * `::cue`, `::search-text`, `::scroll-marker`, `::column`, `::checkmark`,
 * `::picker-icon`, `::view-transition`). None of them is generatable by the
 * fixtures or reachable by the composed sheet, so the omission costs no coverage
 * — but "the ones Chromium resolves a style for" was false.
 *
 * Each of the nine returns the same 475 properties whether or not the pseudo
 * actually generates a box, so an absent `::before` contributes a row of
 * `content: none` rather than nothing, and the row set is a pure function of the
 * element set.
 *
 * The counts these produce are pinned as LITERALS at both use sites, never as
 * `PSEUDO_ELEMENTS.length` — see the note in `a single leftover declaration is
 * detected`.
 */
const PSEUDO_ELEMENTS = [
  '',
  '::before',
  '::after',
  '::marker',
  '::first-line',
  '::first-letter',
  '::placeholder',
  '::selection',
  '::backdrop',
  '::file-selector-button',
] as const;

/** Where a snapshot is parked in the page between captures. */
type Slot = 'pristine' | 'styled' | 'reverted' | 'control';

type CaptureStats = {
  /** element-and-pseudo rows. */
  rows: number;
  /** individual computed property values. */
  values: number;
  elapsedMs: number;
};

type Difference = { row: string; property: string; before: string; after: string };

/** The differences, capped so a real failure prints something a human can read. */
type Diff = { total: number; shown: Difference[] };

const SHOWN_LIMIT = 25;

/**
 * Let the page reach the state the next capture is supposed to measure.
 *
 * `fonts.ready` first — it is the one that can be pending for a second — then a
 * rendered frame, so the style recalc triggered by whatever just finished
 * loading has actually run before anything is read.
 */
async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  });
}

/**
 * Capture the full computed style of every element and pseudo-element into
 * `slot`, and report what it cost.
 *
 * Properties are read by index (`item(i)` / `getPropertyValue`) rather than from
 * a fixed list, so the set is whatever the browser supports on the day.
 */
async function capture(page: Page, slot: Slot): Promise<CaptureStats> {
  return page.evaluate(
    ([key, pseudos]) => {
      const started = performance.now();
      const elements: Element[] = [];
      const walk = (element: Element): void => {
        elements.push(element);
        // Open roots are reachable through `shadowRoot`. The one CLOSED root in
        // the corpus is reachable only through the hook tests/fixtures/shadow-dom
        // parks on its host and documents as being for exactly this: there is no
        // general way in, and reading it here is the fixture's own affordance
        // rather than a new one.
        const host = element as Element & { __closedShadowRootForTesting?: ShadowRoot };
        const root = element.shadowRoot ?? host.__closedShadowRootForTesting;
        if (root != null) for (const child of root.children) walk(child);
        for (const child of element.children) walk(child);
      };
      walk(document.documentElement);

      const table: Record<string, Record<string, string>> = {};
      let values = 0;
      elements.forEach((element, index) => {
        for (const pseudo of pseudos as readonly string[]) {
          const style = getComputedStyle(element, pseudo === '' ? undefined : pseudo);
          const record: Record<string, string> = {};
          for (let i = 0; i < style.length; i++) {
            const property = style.item(i);
            record[property] = style.getPropertyValue(property);
          }
          values += style.length;
          // Keyed by document order AND tag, exactly as apply.spec.ts keys its
          // fingerprint: comparing two of these for equality then also asserts
          // the element set is unchanged in count, tags and order, because an
          // inserted or removed element shifts every key after it.
          table[`${index}:${element.tagName}${pseudo}`] = record;
        }
      });

      const holder = window as unknown as { __typeoverStyleSlots?: Record<string, unknown> };
      holder.__typeoverStyleSlots ??= {};
      holder.__typeoverStyleSlots[key as string] = table;
      return {
        rows: Object.keys(table).length,
        values,
        elapsedMs: Math.round(performance.now() - started),
      };
    },
    [slot, PSEUDO_ELEMENTS] as const,
  );
}

/**
 * Every value that differs between two captured slots.
 *
 * The union of both sides' row keys and of both rows' property keys, so a row or
 * a property that exists on only one side is a DIFFERENCE rather than something
 * the comparison quietly skips.
 */
async function diff(page: Page, before: Slot, after: Slot): Promise<Diff> {
  return page.evaluate(
    ([beforeKey, afterKey, limit]) => {
      const holder = window as unknown as {
        __typeoverStyleSlots?: Record<string, Record<string, Record<string, string>>>;
      };
      const slots = holder.__typeoverStyleSlots ?? {};
      const left = slots[beforeKey as string];
      const right = slots[afterKey as string];
      if (left === undefined || right === undefined) {
        throw new Error(`missing snapshot slot: ${beforeKey} or ${afterKey}`);
      }
      const shown: { row: string; property: string; before: string; after: string }[] = [];
      let total = 0;
      const rows = new Set([...Object.keys(left), ...Object.keys(right)]);
      for (const row of [...rows].sort()) {
        const leftRow = left[row];
        const rightRow = right[row];
        if (leftRow === undefined || rightRow === undefined) {
          total += 1;
          if (shown.length < (limit as number)) {
            shown.push({
              row,
              property: '<row present on one side only>',
              before: leftRow === undefined ? '<absent>' : '<present>',
              after: rightRow === undefined ? '<absent>' : '<present>',
            });
          }
          continue;
        }
        const properties = new Set([...Object.keys(leftRow), ...Object.keys(rightRow)]);
        for (const property of [...properties].sort()) {
          const was = leftRow[property] ?? '<absent>';
          const now = rightRow[property] ?? '<absent>';
          if (was === now) continue;
          total += 1;
          if (shown.length < (limit as number))
            shown.push({ row, property, before: was, after: now });
        }
      }
      return { total, shown };
    },
    [before, after, SHOWN_LIMIT] as const,
  );
}

/** The distinct property names in a diff — the readable half of a control. */
function properties(result: Diff): string[] {
  return [...new Set(result.shown.map((entry) => entry.property))].sort();
}

// ---------------------------------------------------------------------------
// P0-3, on every fixture
// ---------------------------------------------------------------------------

for (const fixture of FIXTURES) {
  test(`revert equality: ${fixture} returns every computed property exactly`, async ({
    context,
    background,
    extensionId,
  }) => {
    test.setTimeout(60_000);
    await seed(background);
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));

    await page.goto(`${FIXTURE_ORIGIN}/${fixture}/`, { waitUntil: 'load' });
    await settle(page);
    const cost = await capture(page, 'pristine');
    expect(cost.rows, 'the sample must not be empty').toBeGreaterThan(0);
    // Every row carries the same, full property set. NOT pinned to the measured
    // 475: the properties are read by index precisely so that a Chromium which
    // grows one grows this test, and pinning the count would turn that into a
    // red suite on a version bump. What is pinned is that the enumeration did
    // not COLLAPSE — a `getComputedStyle` that started returning a handful of
    // properties would make every equality assertion below nearly vacuous, and
    // that is the failure this catches.
    // Both of these read the SUM, so neither proves per-row uniformity — they
    // say the total divides evenly into a plausible per-row average. Uniformity
    // does hold (475 on every row, zero mismatches, measured), and this pair is
    // what catches the collapse shapes that matter: a shrunken enumeration, or
    // pseudo rows silently returning fewer properties than element rows.
    expect(cost.values % cost.rows, 'total is not a whole multiple of the row count').toBe(0);
    expect(
      cost.values / cost.rows,
      'average properties per row; 475 on Chromium 151',
    ).toBeGreaterThan(400);

    // THE BACK-TO-BACK CONTROL, on this page in this run: two captures with
    // nothing between them. This is what licenses reading a later difference as
    // "revert is imperfect" rather than "computed style is noisy" — and it is a
    // measurement kept as an assertion rather than a note, so a Chromium that
    // grows a genuinely unstable property fails HERE, where the diagnosis is
    // obvious, instead of in the equality assertion below where it is not.
    await capture(page, 'control');
    const noise = await diff(page, 'pristine', 'control');
    expect(noise.shown, `computed style was not stable between two reads`).toEqual([]);
    expect(noise.total).toBe(0);

    const popup = await openPopup(context, extensionId);
    const tabId = await tabIdFor(background, page.url());

    const applied = await sendApply(popup, tabId);
    expect(applied.ok, `apply failed: ${JSON.stringify(applied.error)}`).toBe(true);
    await settle(page);
    await capture(page, 'styled');

    // THE STANDING RULE. Equality after revert proves nothing unless apply
    // genuinely moved something first, so the proof is here, in this run, on
    // this page — and it is not merely "something moved": the properties a type
    // transplant is FOR have to be among them, on this fixture.
    const moved = await diff(page, 'pristine', 'styled');
    expect(moved.total, 'apply changed nothing, so the equality below is vacuous').toBeGreaterThan(
      0,
    );
    expect(properties(moved)).toContain('font-family');
    expect(await persistedCss(background, tabId)).not.toBeNull();

    const reverted = await sendRevert(popup, tabId);
    expect(reverted, `revert failed: ${JSON.stringify(reverted.error)}`).toMatchObject({
      type: 'revert/response',
      ok: true,
      tabId,
    });
    await settle(page);
    await capture(page, 'reverted');

    // P0-3. Every property, every element, every pseudo-element, exact.
    const residue = await diff(page, 'pristine', 'reverted');
    expect(residue.shown, `${residue.total} computed values did not come back`).toEqual([]);
    expect(residue.total).toBe(0);
    expect(pageErrors).toEqual([]);
  });
}

// ---------------------------------------------------------------------------
// The comparison's own positive control
// ---------------------------------------------------------------------------

/**
 * The acceptance criterion is "fails if a SINGLE property differs", and an
 * equality assertion that has only ever been seen to pass is not evidence of
 * that. This test breaks the page by exactly one declaration after a successful
 * revert and requires the comparison to name it — which is the same thing the
 * source-mutation runs did (see the task report's mutation table), except that
 * it stays in the suite rather than being a claim about a run nobody can repeat.
 *
 * `insertCSS` at the extension's own origin, not `page.addStyleTag`: a stray
 * author sheet from the extension is precisely the shape of the imperfection
 * this is standing in for, and `addStyleTag` would also add a DOM node, which is
 * a different (and already-covered) failure.
 */
test('revert equality: a single leftover declaration is detected', async ({
  context,
  background,
  extensionId,
}) => {
  test.setTimeout(60_000);
  await seed(background);
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/apply-target/`, { waitUntil: 'load' });
  await settle(page);
  await capture(page, 'pristine');

  const popup = await openPopup(context, extensionId);
  const tabId = await tabIdFor(background, page.url());
  expect((await sendApply(popup, tabId)).ok).toBe(true);
  await settle(page);
  expect((await sendRevert(popup, tabId)).ok).toBe(true);
  await settle(page);

  // Clean first, so the difference below is unambiguously the injection's.
  await capture(page, 'reverted');
  expect((await diff(page, 'pristine', 'reverted')).total).toBe(0);

  // One declaration, on one element, changing one property by a hundredth of a
  // pixel — smaller than anything a person could see, and far smaller than any
  // plausible real leak.
  const leftover = '#lede { letter-spacing: 0.01px; }';
  await background.evaluate(
    ([id, css]) =>
      chrome.scripting.insertCSS({
        target: { tabId: id as number },
        css: css as string,
        origin: 'AUTHOR',
      }),
    [tabId, leftover] as const,
  );
  await settle(page);
  await capture(page, 'styled');

  const detected = await diff(page, 'pristine', 'styled');
  expect(detected.total, 'a one-declaration leak was invisible to the comparison').toBeGreaterThan(
    0,
  );
  // ONE declaration on ONE element surfaces as TEN differences, one per
  // pseudo-element context, because `letter-spacing` is inherited and every
  // context resolves it. That number is the pseudo sampling paying for itself.
  //
  // WRITTEN AS LITERALS, DELIBERATELY. Review found the first version of these
  // three lines pinned against `PSEUDO_ELEMENTS` itself — the very constant a
  // refactor would be editing — and proved the guard was circular: trimming the
  // constant to three contexts left all 18 tests GREEN, and only `::before` and
  // `::marker` were really held, by the two literal counts in the sample-shape
  // test below. Comparing observed rows to a hand-written list is what makes
  // deleting a context fail here.
  expect(detected.total).toBe(10);
  expect(properties(detected)).toEqual(['letter-spacing']);
  const rows = detected.shown.map((entry) => entry.row);
  // All ten rows are the same element, and they are that element's ten contexts.
  expect(new Set(rows.map((row) => row.replace(/::.*$/, ''))).size).toBe(1);
  expect(rows.map((row) => row.replace(/^\d+:[A-Z]+/, '')).sort()).toEqual([
    '',
    '::after',
    '::backdrop',
    '::before',
    '::file-selector-button',
    '::first-letter',
    '::first-line',
    '::marker',
    '::placeholder',
    '::selection',
  ]);
  for (const entry of detected.shown) {
    expect(entry.before).toBe('normal');
    expect(entry.after).toBe('0.01px');
  }

  // And removing it restores equality, so the detection above was the injection
  // and not drift that happened to coincide with it.
  await background.evaluate(
    ([id, css]) =>
      chrome.scripting.removeCSS({
        target: { tabId: id as number },
        css: css as string,
        origin: 'AUTHOR',
      }),
    [tabId, leftover] as const,
  );
  await settle(page);
  await capture(page, 'control');
  expect((await diff(page, 'pristine', 'control')).shown).toEqual([]);
});

/**
 * The sample's shape, asserted rather than assumed.
 *
 * Everything above compares a snapshot to a snapshot, so a refactor that
 * silently stopped walking shadow roots, or dropped the pseudo-element
 * contexts, would still pass every equality assertion in this file — both sides
 * would shrink together. This is the assertion that the sample is the sample the
 * header claims it is.
 */
test('revert equality: the sample reaches pseudo-elements and shadow content', async ({
  context,
}) => {
  const page = await context.newPage();
  await page.goto(`${FIXTURE_ORIGIN}/shadow-dom/`, { waitUntil: 'load' });
  await settle(page);
  const cost = await capture(page, 'pristine');

  const rows = await page.evaluate(() => {
    const holder = window as unknown as {
      __typeoverStyleSlots: Record<string, Record<string, Record<string, string>>>;
    };
    return Object.keys(holder.__typeoverStyleSlots.pristine);
  });

  // 13 elements: 11 in the light DOM plus the two shadow-root paragraphs, which
  // `document.querySelectorAll('*')` — apply.spec.ts's walk — cannot see. Times
  // ten contexts. A LITERAL 130, for the reason the positive control above gives
  // at length: `13 * PSEUDO_ELEMENTS.length` moved with the constant and held
  // nothing.
  expect(cost.rows).toBe(130);
  for (const pseudo of [
    '::after',
    '::backdrop',
    '::before',
    '::file-selector-button',
    '::first-letter',
    '::first-line',
    '::marker',
    '::placeholder',
    '::selection',
  ]) {
    expect(rows.filter((row) => row.endsWith(pseudo)).length, `${pseudo} rows`).toBe(13);
  }
  // The open root's paragraph and the closed root's, both reached, and both
  // between their host and the host's next sibling in document order.
  expect(rows.filter((row) => /^\d+:P$/.test(row)).length).toBe(3);

  // And the shadow content really is downstream of the document's own styles,
  // which is why sampling it is not ceremony: `font-family` set on `body`
  // reaches the paragraph inside the open root by inheritance.
  const inherited = await page.evaluate(() => {
    const host = document.querySelector('#open-host');
    const inner = host?.shadowRoot?.querySelector('p');
    if (inner == null) throw new Error('shadow-dom fixture changed shape');
    const before = getComputedStyle(inner).fontFamily;
    document.body.style.fontFamily = 'Courier';
    const after = getComputedStyle(inner).fontFamily;
    document.body.style.removeProperty('font-family');
    return { before, after };
  });
  expect(inherited.after).not.toBe(inherited.before);
  expect(inherited.after).toBe('Courier');
});
