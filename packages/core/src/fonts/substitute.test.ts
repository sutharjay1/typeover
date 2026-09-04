// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for metric-similarity substitution (M3-6) — rung 3 of SPEC §6.4.
//
// Three things here are doing real work rather than restating the table:
//
//   1. The fall-through tests never assert only that an unknown family
//      produces rung 4. Every one of them ALSO drives a known family through
//      the identical call and asserts rung 3 — the "would otherwise
//      substitute" control. Without it, a `substituteFontFamily` that returned
//      `family-name-only` unconditionally would pass, and the test would prove
//      only that the function returns something.
//   2. `checkPairing` is tested against deliberately broken synthetic entries,
//      not only against the real table. A checker that returned `[]` for
//      everything would make the whole-table test green while enforcing
//      nothing, which is exactly the failure mode this project has hit before.
//   3. The licence test reads the real FONT-LICENSING.md off disk. The claim
//      "every table target's licence is recorded in FONT-LICENSING.md" is a
//      legal one, so it is checked against the published document rather than
//      against a copy of the table.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  describeTransferOutcome,
  type FontDescriptor,
  type TransferOutcome,
} from '../types/capture.js';
import { normalizeFamilyName } from './classify.js';
import {
  checkPairing,
  FREE_SUBSTITUTE_TARGETS,
  type FreeSubstituteFamily,
  findSubstitutionEntry,
  MAX_X_HEIGHT_DELTA,
  SUBSTITUTION_TABLE,
  type SubstitutionCandidate,
  type SubstitutionEntry,
  shouldSubstituteByDefault,
  substituteFontFamily,
} from './substitute.js';

/** A family no foundry has ever shipped, used as the unknown-family probe. */
const UNKNOWN_FAMILY = 'Nonexistent Grotesk Kowalski';

/** A family that IS in the table, used as the control in every fall-through test. */
const KNOWN_FAMILY = 'Helvetica';

const LICENSING_DOC = join(import.meta.dirname, '../../../../FONT-LICENSING.md');
const SUBSTITUTION_SECTION_HEADING = '## The substitution table';

function targetNames(): FreeSubstituteFamily[] {
  return Object.keys(FREE_SUBSTITUTE_TARGETS) as FreeSubstituteFamily[];
}

/** Pinned separately from `targetNames()` so a deletion cannot shrink both sides at once. */
const SUBSTITUTION_TARGET_COUNT = 9;

/**
 * The substitution-target table in FONT-LICENSING.md, as family -> licence.
 *
 * Scoped to the "## The substitution table" section rather than to the whole
 * document, because the mitigations table near the top of the file also has
 * bold first cells and would otherwise be parsed as targets. Cells are matched
 * EXACTLY — `**Inter**` is not `**Inter Tight**`.
 */
function licensingDocTargetRows(): Map<string, string> {
  const doc = readFileSync(LICENSING_DOC, 'utf8');
  const start = doc.indexOf(SUBSTITUTION_SECTION_HEADING);
  expect(
    start,
    `${SUBSTITUTION_SECTION_HEADING} is missing from FONT-LICENSING.md`,
  ).toBeGreaterThan(-1);
  const rest = doc.slice(start + SUBSTITUTION_SECTION_HEADING.length);
  const end = rest.indexOf('\n## ');
  const section = end < 0 ? rest : rest.slice(0, end);

  const rows = new Map<string, string>();
  for (const line of section.split('\n')) {
    const match = /^\|\s*\*\*([^*|]+)\*\*\s*\|\s*([^|]+?)\s*\|/.exec(line);
    if (match === null) continue;
    const [, family, licence] = match;
    if (family === undefined || licence === undefined) continue;
    rows.set(family, licence);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Every table entry resolves to its target
// ---------------------------------------------------------------------------

describe('substituteFontFamily — the table', () => {
  it.each(SUBSTITUTION_TABLE.map((entry) => [entry.family, entry] as const))(
    'substitutes %s',
    (_family, entry: SubstitutionEntry) => {
      const outcome = substituteFontFamily(entry.family);
      expect(outcome.kind).toBe('substitute');
      if (outcome.kind !== 'substitute') return;
      expect(outcome.substituteFamily).toBe(FREE_SUBSTITUTE_TARGETS[entry.target].family);
      // P0-6: the reason has to say something specific enough for a user to
      // check it, not just "substituted".
      expect(outcome.reason).toContain(entry.foundry);
      expect(outcome.reason).toContain(FREE_SUBSTITUTE_TARGETS[entry.target].licence);
    },
  );

  it('resolves every alias to the same entry as its canonical family', () => {
    for (const entry of SUBSTITUTION_TABLE) {
      for (const alias of entry.aliases) {
        expect(findSubstitutionEntry(alias), `alias ${alias}`).toBe(entry);
      }
    }
  });

  it('never maps two rows onto the same name', () => {
    const keys = SUBSTITUTION_TABLE.flatMap((entry) =>
      [entry.family, ...entry.aliases].map((name) => normalizeFamilyName(name)),
    );
    const duplicates = keys.filter((key, index) => keys.indexOf(key) !== index);
    expect(duplicates).toEqual([]);
  });

  it('returns an outcome the rest of the pipeline already knows how to consume', () => {
    // Not decoration: the point of returning a `TransferOutcome` variant
    // rather than a bare string is that it drops into
    // `FontDescriptor.transfer` and through `describeTransferOutcome`'s
    // exhaustive switch with no adapter. If it ever stopped doing so this
    // would fail to typecheck.
    const outcome: TransferOutcome = substituteFontFamily(KNOWN_FAMILY);
    expect(describeTransferOutcome(outcome)).toContain('Inter');

    const descriptor: FontDescriptor = {
      id: 'test',
      family: KNOWN_FAMILY,
      weight: 400,
      style: 'normal',
      origin: 'self-hosted',
      sourceUrl: 'https://example.com/helvetica.woff2',
      format: 'woff2',
      isIconFont: false,
      commercial: null,
      transfer: outcome,
    };
    expect(descriptor.transfer.kind).toBe('substitute');
  });
});

// ---------------------------------------------------------------------------
// Spelling and case variants
// ---------------------------------------------------------------------------

describe('substituteFontFamily — family-name matching', () => {
  it.each([
    ['HELVETICA', 'Inter'],
    ['helvetica', 'Inter'],
    ['  Helvetica  ', 'Inter'],
    ['"Helvetica"', 'Inter'],
    ["'Helvetica'", 'Inter'],
    ['Helvetica   Neue', 'Inter'],
    ['HelveticaNeue', 'Inter'],
    ['neue haas grotesk', 'Inter'],
    ['proxima-nova', 'Montserrat'],
    ['PROXIMANOVA', 'Montserrat'],
    ['Circular Std', 'Montserrat'],
    ['soehne', 'Inter'],
    ['SÖHNE', 'Inter'],
    ['ArialMT', 'Arimo'],
    ['futura-pt', 'Jost'],
    ['"Times New Roman"', 'Tinos'],
  ])('matches %s', (spelling, expected) => {
    const outcome = substituteFontFamily(spelling);
    expect(outcome.kind).toBe('substitute');
    if (outcome.kind !== 'substitute') return;
    expect(outcome.substituteFamily).toBe(expected);
  });

  it('matches on identity, never on substrings', () => {
    // A different design that merely contains a known name. Paired with the
    // control below so this proves the matcher is strict rather than broken.
    expect(substituteFontFamily('Helvetica Rounded').kind).toBe('family-name-only');
    expect(substituteFontFamily('Neue Montreal').kind).toBe('family-name-only');
    expect(substituteFontFamily(KNOWN_FAMILY).kind).toBe('substitute');
  });

  it('does not fold an optical-size cut onto its text sibling', () => {
    // `Neue Haas Grotesk Display` is a DISPLAY cut: display cuts are drawn
    // with materially smaller x-heights than their text siblings, so the
    // Helvetica row's 0.52 is not its figure and pairing it against Inter's
    // 0.55 on that borrowed number could exceed MAX_X_HEIGHT_DELTA without
    // the table noticing. This module's own family-matching rule rejects the
    // qualifier fold for exactly this reason; aliasing the Display cut in
    // contradicted it. Rung 4 until someone measures the cut and gives it a
    // row.
    expect(substituteFontFamily('Neue Haas Grotesk Display').kind).toBe('family-name-only');
    // Controls: the text cut and the bare design name still substitute, so
    // this pins a decision about the Display cut rather than a broken alias
    // table.
    expect(substituteFontFamily('Neue Haas Grotesk Text').kind).toBe('substitute');
    expect(substituteFontFamily('Neue Haas Grotesk').kind).toBe('substitute');
  });

  it('does not fold a decomposed spelling onto its composed form (a known limitation)', () => {
    // `normalizeFamilyName` does not NFC-normalise, so a family name written
    // with a combining diaeresis (U+0053 U+006F U+0308 …) does not match the
    // precomposed `Söhne` row. Safe direction — rung 4, not a wrong match —
    // and pinned so it is a known limitation rather than a surprise.
    expect(substituteFontFamily('So\u0308hne').kind).toBe('family-name-only');
    // Control: the precomposed spelling the table actually carries.
    expect(substituteFontFamily('S\u00f6hne').kind).toBe('substitute');
  });

  it('does not match weight- or style-suffixed spellings (a known limitation)', () => {
    // Pinned as a decision rather than left as a surprise: the stem fold that
    // would strip `-Light` is the lossy one this module deliberately rejects.
    expect(substituteFontFamily('HelveticaNeue-Light').kind).toBe('family-name-only');
    // Control: the same harness, same call, on the unsuffixed spelling.
    expect(substituteFontFamily('HelveticaNeue').kind).toBe('substitute');
  });
});

// ---------------------------------------------------------------------------
// Fall-through to rung 4 — each with its "would otherwise substitute" control
// ---------------------------------------------------------------------------

describe('substituteFontFamily — unknown families fall through to rung 4', () => {
  it('returns family-name-only for an unknown family, while a known one substitutes', () => {
    const unknown = substituteFontFamily(UNKNOWN_FAMILY);
    expect(unknown.kind).toBe('family-name-only');

    // The control. If `substituteFontFamily` were broken in the direction that
    // matters least — always falling through — the assertion above would still
    // pass and this one would fail.
    const known = substituteFontFamily(KNOWN_FAMILY);
    expect(known.kind).toBe('substitute');
  });

  it('does not leak a guessed family name into the rung 4 reason', () => {
    const outcome = substituteFontFamily(UNKNOWN_FAMILY);
    if (outcome.kind !== 'family-name-only') throw new Error('expected rung 4');
    expect(outcome.reason).toContain(UNKNOWN_FAMILY);
    // No target family may appear in the message — a user reading "…Inter…"
    // in a fall-through explanation would reasonably conclude Inter was
    // applied.
    for (const name of targetNames()) {
      expect(outcome.reason).not.toContain(name);
    }
  });

  it('falls through for a commercial family the table does not cover', () => {
    // Tiempos is genuinely commercial and genuinely absent — absence from the
    // table is not a claim that a family is free.
    expect(substituteFontFamily('Tiempos Text').kind).toBe('family-name-only');
    expect(substituteFontFamily('Founders Grotesk').kind).toBe('family-name-only');
    // Control.
    expect(substituteFontFamily(KNOWN_FAMILY).kind).toBe('substitute');
  });

  it.each(['', '   ', '""'])('falls through for the empty-ish family %j', (family) => {
    expect(substituteFontFamily(family).kind).toBe('family-name-only');
    expect(substituteFontFamily(KNOWN_FAMILY).kind).toBe('substitute');
  });
});

// ---------------------------------------------------------------------------
// Substitute-by-default
// ---------------------------------------------------------------------------

function candidate(overrides: Partial<SubstitutionCandidate> = {}): SubstitutionCandidate {
  return {
    family: KNOWN_FAMILY,
    origin: 'self-hosted',
    commercial: null,
    ...overrides,
  };
}

describe('shouldSubstituteByDefault', () => {
  it('substitutes every table family without being asked', () => {
    for (const entry of SUBSTITUTION_TABLE) {
      expect(shouldSubstituteByDefault(candidate({ family: entry.family })), entry.family).toBe(
        true,
      );
    }
  });

  it('does not substitute a family it has no reason to think is commercial', () => {
    expect(shouldSubstituteByDefault(candidate({ family: UNKNOWN_FAMILY }))).toBe(false);
    expect(shouldSubstituteByDefault(candidate({ family: 'Inter' }))).toBe(false);
    // Control: the same call shape does return true for a commercial family,
    // so this is a decision about the input rather than a stuck `false`.
    expect(shouldSubstituteByDefault(candidate())).toBe(true);
  });

  it('honours upstream commercial data even when the table has no row', () => {
    const font = candidate({
      family: UNKNOWN_FAMILY,
      commercial: { foundry: 'Some Foundry', purchaseUrl: 'https://example.com/buy' },
    });
    expect(shouldSubstituteByDefault(font)).toBe(true);
    // …and the honest consequence: bytes are refused, and there is no curated
    // match, so it ends at rung 4 rather than at a guess.
    expect(substituteFontFamily(font.family).kind).toBe('family-name-only');
  });

  it('exempts system fonts, which are already licensed on the target machine', () => {
    expect(shouldSubstituteByDefault(candidate({ family: 'Arial', origin: 'system' }))).toBe(false);
    // Control: the same family, self-hosted as a webfont, does substitute.
    expect(shouldSubstituteByDefault(candidate({ family: 'Arial', origin: 'self-hosted' }))).toBe(
      true,
    );
  });

  it('accepts a real FontDescriptor structurally', () => {
    const descriptor: FontDescriptor = {
      id: 'test',
      family: 'Söhne',
      weight: 400,
      style: 'normal',
      origin: 'cdn',
      sourceUrl: 'https://cdn.example.com/soehne.woff2',
      format: 'woff2',
      isIconFont: false,
      commercial: null,
      transfer: { kind: 'bytes' },
    };
    expect(shouldSubstituteByDefault(descriptor)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The metric rules
// ---------------------------------------------------------------------------

const OK_METRICS = {
  xHeightRatio: 0.55,
  width: 'normal',
  contrast: 'low',
  terminals: 'horizontal',
} as const;

function syntheticEntry(overrides: Partial<SubstitutionEntry> = {}): SubstitutionEntry {
  return {
    family: 'Synthetic',
    aliases: [],
    foundry: 'Nobody',
    metrics: { ...OK_METRICS },
    target: 'Inter',
    note: 'synthetic fixture',
    ...overrides,
  };
}

describe('checkPairing', () => {
  it('accepts every pairing in the real table', () => {
    for (const entry of SUBSTITUTION_TABLE) {
      expect(checkPairing(entry), `${entry.family} -> ${entry.target}`).toEqual([]);
    }
  });

  // The check that keeps the test above from being vacuous: a `checkPairing`
  // that always returned `[]` would pass it while enforcing nothing.
  it('rejects an x-height gap beyond the budget', () => {
    const target = FREE_SUBSTITUTE_TARGETS.Inter.metrics.xHeightRatio;
    const entry = syntheticEntry({
      metrics: { ...OK_METRICS, xHeightRatio: target - (MAX_X_HEIGHT_DELTA + 0.01) },
    });
    expect(checkPairing(entry).map((v) => v.rule)).toEqual(['x-height']);
  });

  it('accepts an x-height gap exactly at the budget', () => {
    const target = FREE_SUBSTITUTE_TARGETS.Inter.metrics.xHeightRatio;
    const entry = syntheticEntry({
      metrics: { ...OK_METRICS, xHeightRatio: target - MAX_X_HEIGHT_DELTA },
    });
    expect(checkPairing(entry)).toEqual([]);
  });

  it('rejects a width-class mismatch with no tolerance', () => {
    const entry = syntheticEntry({ metrics: { ...OK_METRICS, width: 'condensed' } });
    expect(checkPairing(entry).map((v) => v.rule)).toEqual(['width']);
  });

  it('allows one step of contrast difference but not two', () => {
    expect(
      checkPairing(syntheticEntry({ metrics: { ...OK_METRICS, contrast: 'moderate' } })),
    ).toEqual([]);
    expect(
      checkPairing(syntheticEntry({ metrics: { ...OK_METRICS, contrast: 'high' } })).map(
        (v) => v.rule,
      ),
    ).toEqual(['contrast']);
  });

  it('rejects a terminal-style mismatch', () => {
    const entry = syntheticEntry({ metrics: { ...OK_METRICS, terminals: 'bracketed-serif' } });
    expect(checkPairing(entry).map((v) => v.rule)).toEqual(['terminals']);
  });

  it('reports every broken rule at once, with the numbers that broke it', () => {
    const entry = syntheticEntry({
      metrics: {
        xHeightRatio: 0.3,
        width: 'extended',
        contrast: 'high',
        terminals: 'slab-serif',
      },
    });
    const violations = checkPairing(entry);
    expect(violations.map((v) => v.rule).sort()).toEqual([
      'contrast',
      'terminals',
      'width',
      'x-height',
    ]);
    for (const violation of violations) {
      expect(violation.detail).toContain('Inter');
    }
  });
});

// ---------------------------------------------------------------------------
// The legal claim
// ---------------------------------------------------------------------------

describe('FREE_SUBSTITUTE_TARGETS — the licensing claim', () => {
  it('records a licence and provenance for every target', () => {
    for (const name of targetNames()) {
      const target = FREE_SUBSTITUTE_TARGETS[name];
      expect(target.family, name).toBe(name);
      expect(target.licence.length, name).toBeGreaterThan(0);
      // Provenance has to actually say something — a blank string would let a
      // target in with no evidence trail behind it.
      expect(target.provenance.length, name).toBeGreaterThan(30);
    }
  });

  it('only names targets that can actually be delivered', () => {
    for (const name of targetNames()) {
      expect(FREE_SUBSTITUTE_TARGETS[name].onGoogleFonts, name).toBe(true);
    }
  });

  it('has no unused targets', () => {
    // An unused target is an unreviewed licensing claim sitting in the
    // codebase with nothing pointing at it.
    const used = new Set(SUBSTITUTION_TABLE.map((entry) => entry.target));
    for (const name of targetNames()) {
      expect(used.has(name), `${name} is in the catalogue but no entry uses it`).toBe(true);
    }
  });

  it("records exactly the code's targets in FONT-LICENSING.md, with matching licences", () => {
    // Substring matching was not enough, and that is not hypothetical: with
    // the document's `**Inter**` row renamed to `**Inter Tight**` (a real,
    // different family) and an orphan `**Selawik**` row added, the previous
    // version of this test stayed green. Both mutations are caught here —
    // the first by set equality in the code -> doc direction, the second in
    // the doc -> code direction.
    //
    // The doc -> code direction is the one that matters legally: a row for a
    // family dropped from the code BECAUSE its licence turned out doubtful
    // would otherwise sit in a published document indefinitely, still
    // asserting that licence.
    const rows = licensingDocTargetRows();
    expect(new Set(rows.keys())).toEqual(new Set(targetNames()));
    for (const name of targetNames()) {
      expect(rows.get(name), `${name}'s licence cell in FONT-LICENSING.md`).toBe(
        FREE_SUBSTITUTE_TARGETS[name].licence,
      );
    }
  });

  it('parses the document rather than trusting an empty match', () => {
    // The set-equality assertion above is only meaningful if the parser
    // actually finds rows: a regex that matched nothing would produce two
    // empty sets in a codebase with no targets. It cannot here (the code
    // always has targets), but pinning the count makes the parser's own
    // failure loud rather than latent.
    const rows = licensingDocTargetRows();
    expect(rows.size).toBe(SUBSTITUTION_TARGET_COUNT);
  });
});
