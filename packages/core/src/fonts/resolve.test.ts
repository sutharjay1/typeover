// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for the fallback-chain resolver (M3-5) — SPEC §6.4's four rungs, in
// order.
//
// A chain resolver is unusually easy to test vacuously: `outcome.kind` alone
// cannot distinguish "rung 2 was tried and refused" from "rung 2 was never
// reached", and those are the two behaviours most worth pinning. Three things
// below are doing real work:
//
//   1. Every test asserts the RUNG TRACE as well as the outcome. A resolver
//      that returned `family-name-only` unconditionally, or that ran the
//      rungs in the wrong order, produces the right `kind` in several of
//      these cases and the wrong trace in all of them.
//   2. Every "this rung was skipped / failed" assertion is paired with an
//      input that differs in ONE field and reaches that rung. The commercial
//      skip is the sharpest: the same font, with bytes available, must give
//      rung 1 when free and rung 3 when commercial.
//   3. The composed rung-4 reason is asserted to contain the clause from
//      EVERY rung, not just the last. Dropping the earlier clauses is the
//      specific regression that would make the outcome technically correct
//      and the user-facing sentence misleading (P0-6).
import { describe, expect, it } from 'vitest';
import { describeTransferOutcome, type FontDescriptor } from '../types/capture.js';
import { resolveGoogleFontsFace } from './google.js';
import {
  type FontBytesAttempt,
  type ResolvableFont,
  resolveFontTransfer,
  type TransferResolution,
  usedRung,
} from './resolve.js';

const BYTES_OK: FontBytesAttempt = { kind: 'available' };
const CORS_REFUSED: FontBytesAttempt = {
  kind: 'unavailable',
  reason: 'the font file could not be retrieved from where the page loads it',
};

/** A free family Google Fonts serves. Rung 2's happy path. */
const GOOGLE_FAMILY = 'Inter';
/** Commercial, in SUBSTITUTION_TABLE, and NOT in the Google Fonts catalogue. */
const COMMERCIAL_FAMILY = 'Söhne';
/**
 * Commercial, in SUBSTITUTION_TABLE, and one of the families Google's CSS2
 * endpoint answers 200 for from its RESTRICTED delivery path (measured — see
 * google.ts). The most dangerous input in this file.
 */
const COMMERCIAL_BUT_GOOGLE_SERVES_IT = 'Helvetica';
/** Free (as far as anything here knows), unknown to both catalogues. Rung 4's path. */
const UNKNOWN_FAMILY = 'Nonexistent Grotesk Kowalski';

function font(overrides: Partial<ResolvableFont> = {}): ResolvableFont {
  return {
    family: GOOGLE_FAMILY,
    weight: 400,
    style: 'normal',
    origin: 'self-hosted',
    isIconFont: false,
    commercial: null,
    ...overrides,
  };
}

/** The rungs in the trace, as `1:used` style strings — the whole shape in one assertion. */
function trace(resolution: TransferResolution): string[] {
  return resolution.rungs.map((attempt) => `${attempt.rung}:${attempt.verdict}`);
}

describe('resolveFontTransfer — rung 1, the original bytes', () => {
  it('uses the bytes when rung 1 produced them, and stops there', () => {
    const result = resolveFontTransfer({ font: font(), bytes: BYTES_OK });
    expect(result.outcome).toEqual({ kind: 'bytes' });
    expect(trace(result)).toEqual(['1:used']);
    expect(usedRung(result)).toBe(1);
  });

  it('does not reach rung 2 while rung 1 is succeeding', () => {
    // THE PAIR for the test below. Same font, same catalogue membership — the
    // only difference is whether bytes arrived, so a resolver that always
    // returned `google-fonts` (or always `bytes`) fails one of the two.
    const withBytes = resolveFontTransfer({ font: font(), bytes: BYTES_OK });
    const withoutBytes = resolveFontTransfer({ font: font(), bytes: CORS_REFUSED });
    expect(withBytes.outcome.kind).toBe('bytes');
    expect(withoutBytes.outcome.kind).toBe('google-fonts');
    expect(trace(withBytes)).toEqual(['1:used']);
    expect(trace(withoutBytes)).toEqual(['1:failed', '2:used']);
  });
});

describe('resolveFontTransfer — rung 2, Google Fonts', () => {
  it('falls to Google Fonts when the bytes did not arrive, with the URL rung 2 built', () => {
    const result = resolveFontTransfer({ font: font(), bytes: CORS_REFUSED });
    expect(usedRung(result)).toBe(2);
    expect(result.outcome.kind).toBe('google-fonts');
    if (result.outcome.kind !== 'google-fonts') return;
    // Not "contains fonts.googleapis.com": the exact URL, and the same one
    // google.ts would produce for this face on its own — so the resolver is
    // not building a second, divergent URL of its own.
    const direct = resolveGoogleFontsFace({ family: GOOGLE_FAMILY, weight: 400, style: 'normal' });
    expect(direct.ok).toBe(true);
    if (!direct.ok) return;
    expect(result.outcome.url).toBe(direct.url);
    // Rung 1's failure is recorded rather than erased.
    expect(result.rungs[0]?.reason).toBe(CORS_REFUSED.reason);
  });

  it('passes the captured weight and style through to rung 2', () => {
    const bold = resolveFontTransfer({
      font: font({ weight: 700, style: 'italic' }),
      bytes: CORS_REFUSED,
    });
    expect(bold.outcome.kind).toBe('google-fonts');
    if (bold.outcome.kind !== 'google-fonts') return;
    expect(bold.outcome.url).toContain('wght@1,700');

    // THE CONTROL: a weight Google does not serve for that family must NOT
    // silently become a different weight. Lato has no 500, so this falls
    // past rung 2 entirely — proving the weight is genuinely consulted and
    // not decoration on a URL that would have been built anyway.
    const gappy = resolveFontTransfer({
      font: font({ family: 'Lato', weight: 500 }),
      bytes: CORS_REFUSED,
    });
    expect(gappy.outcome.kind).not.toBe('google-fonts');
    expect(trace(gappy)).toEqual(['1:failed', '2:failed', '3:failed', '4:used']);
    expect(gappy.rungs[1]?.reason).toContain('500');

    // ...and the same family at a weight it DOES have resolves, so the
    // fall-through above is the weight and not the family.
    const fine = resolveFontTransfer({
      font: font({ family: 'Lato', weight: 700 }),
      bytes: CORS_REFUSED,
    });
    expect(fine.outcome.kind).toBe('google-fonts');
  });
});

describe('resolveFontTransfer — rung 3, the metric substitute', () => {
  it('substitutes when rungs 1 and 2 both failed', () => {
    // Georgia: not in the Google Fonts catalogue, in SUBSTITUTION_TABLE with
    // Gelasio as its target. `origin: 'system'` is the interesting part — the
    // commercial mitigation exempts system fonts from PRE-EMPTIVE
    // substitution, so this font walks the chain normally and lands on rung 3
    // because rungs 1 and 2 genuinely failed.
    const result = resolveFontTransfer({
      font: font({ family: 'Georgia', origin: 'system' }),
      bytes: { kind: 'unavailable', reason: 'no @font-face rule declares this family' },
    });
    expect(trace(result)).toEqual(['1:failed', '2:failed', '3:used']);
    expect(result.outcome.kind).toBe('substitute');
    if (result.outcome.kind !== 'substitute') return;
    expect(result.outcome.substituteFamily).toBe('Gelasio');
  });

  it('runs rung 3 for free families too, not only for commercial ones', () => {
    // `shouldSubstituteByDefault` answers a question about ORDER, not a gate
    // on rung 3. The two inputs below differ only in `origin`, and the system
    // one must NOT be excluded from rung 3 once rungs 1 and 2 have failed.
    const selfHosted = resolveFontTransfer({
      font: font({ family: 'Georgia', origin: 'self-hosted' }),
      bytes: CORS_REFUSED,
    });
    const system = resolveFontTransfer({
      font: font({ family: 'Georgia', origin: 'system' }),
      bytes: CORS_REFUSED,
    });
    expect(selfHosted.outcome.kind).toBe('substitute');
    expect(system.outcome.kind).toBe('substitute');
    // They differ in HOW they got there, which is the point of the exemption:
    // the self-hosted copy is commercial and never had its bytes carried;
    // the system one tried and failed honestly.
    expect(trace(selfHosted)).toEqual(['1:skipped', '2:skipped', '3:used']);
    expect(trace(system)).toEqual(['1:failed', '2:failed', '3:used']);
  });
});

describe('resolveFontTransfer — the commercial mitigation skips rungs 1 and 2', () => {
  it('never carries a commercial family’s bytes, even when rung 1 succeeded', () => {
    // The sharpest pair in this file. Identical `bytes: available`; the only
    // difference is the family. A resolver that ran rung 1 first and only
    // substituted on failure would return `bytes` for both.
    const commercial = resolveFontTransfer({
      font: font({ family: COMMERCIAL_FAMILY }),
      bytes: BYTES_OK,
    });
    const free = resolveFontTransfer({ font: font({ family: GOOGLE_FAMILY }), bytes: BYTES_OK });

    expect(commercial.outcome.kind).toBe('substitute');
    expect(trace(commercial)).toEqual(['1:skipped', '2:skipped', '3:used']);
    expect(free.outcome.kind).toBe('bytes');
    expect(trace(free)).toEqual(['1:used']);
  });

  it('never routes a commercial family through Google Fonts, even one Google serves', () => {
    // Helvetica is the live danger: `css2?family=Helvetica` answers 200 and
    // serves Monotype's design from Google's restricted product-licensed
    // path. Two independent things must stop rung 2 taking it, and both are
    // asserted here rather than assumed.
    //
    // (a) The resolver skips rung 2 for a commercial family at all.
    const resolved = resolveFontTransfer({
      font: font({ family: COMMERCIAL_BUT_GOOGLE_SERVES_IT }),
      bytes: BYTES_OK,
    });
    expect(resolved.outcome.kind).toBe('substitute');
    expect(trace(resolved)).toEqual(['1:skipped', '2:skipped', '3:used']);
    expect(JSON.stringify(resolved.outcome)).not.toContain('googleapis');

    // (b) And rung 2 would refuse it anyway, because the curated catalogue
    // contains no commercial family. Either guard alone would be enough; a
    // regression has to defeat both.
    const direct = resolveGoogleFontsFace({
      family: COMMERCIAL_BUT_GOOGLE_SERVES_IT,
      weight: 400,
      style: 'normal',
    });
    expect(direct.ok).toBe(false);
  });

  it('honours an upstream commercial flag even when the table has no row', () => {
    // `FontDescriptor.commercial` is the second, independent source of "this
    // is commercial". A family with no substitution row still must not have
    // its bytes carried — it ends at rung 4, which is the correct outcome
    // (refusing to transfer matters more than having a substitute to offer).
    const flagged = resolveFontTransfer({
      font: font({
        family: UNKNOWN_FAMILY,
        commercial: { foundry: 'Some Foundry', purchaseUrl: 'https://example.invalid/buy' },
      }),
      bytes: BYTES_OK,
    });
    expect(flagged.outcome.kind).toBe('family-name-only');
    expect(trace(flagged)).toEqual(['1:skipped', '2:skipped', '3:failed', '4:used']);

    // THE CONTROL: the same unknown family WITHOUT the flag, and with bytes,
    // transfers. So the refusal above is the flag and nothing else.
    const unflagged = resolveFontTransfer({
      font: font({ family: UNKNOWN_FAMILY }),
      bytes: BYTES_OK,
    });
    expect(unflagged.outcome.kind).toBe('bytes');
  });
});

describe('resolveFontTransfer — rung 4 and its reason', () => {
  it('names every rung that was tried, not just the last one', () => {
    const result = resolveFontTransfer({
      font: font({ family: UNKNOWN_FAMILY }),
      bytes: CORS_REFUSED,
    });
    expect(trace(result)).toEqual(['1:failed', '2:failed', '3:failed', '4:used']);
    expect(result.outcome.kind).toBe('family-name-only');
    if (result.outcome.kind !== 'family-name-only') return;

    const reason = result.outcome.reason;
    // Rung 1's clause, verbatim — the one a resolver that took only the last
    // rung's reason would drop, and the one that actually answers "why is my
    // font not here".
    expect(reason).toContain(CORS_REFUSED.reason);
    // Rung 2's clause.
    expect(reason).toContain("Typeover's verified Google Fonts list");
    // Rung 3's clause.
    expect(reason).toContain('does not guess a match');
    // In chain order, which is what makes it read as a sequence of attempts.
    expect(reason.indexOf(CORS_REFUSED.reason)).toBeLessThan(reason.indexOf('verified Google'));
    expect(reason.indexOf('verified Google')).toBeLessThan(reason.indexOf('does not guess'));
  });

  it('renders through describeTransferOutcome without swallowing the reason', () => {
    // The reason is not an internal diagnostic: P0-6 requires it be shown.
    const result = resolveFontTransfer({
      font: font({ family: UNKNOWN_FAMILY }),
      bytes: CORS_REFUSED,
    });
    const sentence = describeTransferOutcome(result.outcome);
    expect(sentence).toContain(CORS_REFUSED.reason);
    expect(sentence).toContain("the target page's own fallback will render");
  });

  it('drops to rung 4 with a reason for the commercial-skip path too', () => {
    const result = resolveFontTransfer({
      font: font({
        family: UNKNOWN_FAMILY,
        commercial: { foundry: 'Some Foundry', purchaseUrl: 'https://example.invalid/buy' },
      }),
      bytes: BYTES_OK,
    });
    expect(result.outcome.kind).toBe('family-name-only');
    if (result.outcome.kind !== 'family-name-only') return;
    // The skip is stated as a CHOICE, not as a failure — a user whose own
    // site's licensed font was deliberately not copied deserves to be told
    // that, rather than that something broke.
    expect(result.outcome.reason).toContain('does not carry a commercially licensed font');
  });
});

describe('resolveFontTransfer — icon fonts never enter the chain', () => {
  it('refuses an icon font before any rung runs, even with bytes and a catalogue hit', () => {
    // The input is otherwise rung 1's happy path AND rung 2's: a family the
    // Google Fonts catalogue verifies, with bytes in hand. Only `isIconFont`
    // differs from the control below.
    const icon = resolveFontTransfer({
      font: font({ family: GOOGLE_FAMILY, isIconFont: true }),
      bytes: BYTES_OK,
    });
    expect(icon.outcome.kind).toBe('family-name-only');
    expect(trace(icon)).toEqual(['1:skipped', '2:skipped', '3:skipped', '4:used']);
    if (icon.outcome.kind !== 'family-name-only') return;
    expect(icon.outcome.reason).toContain('icon font');

    // THE CONTROL: flip the one flag and the same font transfers. So the
    // refusal is `isIconFont` and not a resolver that refuses this family.
    const notIcon = resolveFontTransfer({
      font: font({ family: GOOGLE_FAMILY, isIconFont: false }),
      bytes: BYTES_OK,
    });
    expect(notIcon.outcome.kind).toBe('bytes');
  });
});

describe('resolveFontTransfer — invariants over the whole input space', () => {
  const families = [
    GOOGLE_FAMILY,
    'Lato',
    'Georgia',
    COMMERCIAL_FAMILY,
    COMMERCIAL_BUT_GOOGLE_SERVES_IT,
    UNKNOWN_FAMILY,
  ];
  const weights = [400, 500];
  const styles = ['normal', 'italic'] as const;
  const origins = ['self-hosted', 'google', 'adobe', 'cdn', 'system'] as const;
  const attempts: FontBytesAttempt[] = [BYTES_OK, CORS_REFUSED];

  function everyResolution(): TransferResolution[] {
    const out: TransferResolution[] = [];
    for (const family of families) {
      for (const weight of weights) {
        for (const style of styles) {
          for (const origin of origins) {
            for (const isIconFont of [false, true]) {
              for (const commercial of [null, { foundry: 'F', purchaseUrl: 'https://x.invalid' }]) {
                for (const bytes of attempts) {
                  out.push(
                    resolveFontTransfer({
                      font: { family, weight, style, origin, isIconFont, commercial },
                      bytes,
                    }),
                  );
                }
              }
            }
          }
        }
      }
    }
    return out;
  }

  it('always produces exactly one used rung, in ascending non-repeating order', () => {
    const all = everyResolution();
    expect(all.length).toBe(
      families.length * weights.length * styles.length * origins.length * 2 * 2 * attempts.length,
    );
    for (const resolution of all) {
      const used = resolution.rungs.filter((attempt) => attempt.verdict === 'used');
      expect(used.length).toBe(1);
      expect(usedRung(resolution)).toBe(used[0]?.rung);
      const numbers = resolution.rungs.map((attempt) => attempt.rung);
      expect(new Set(numbers).size).toBe(numbers.length);
      expect([...numbers].sort((a, b) => a - b)).toEqual(numbers);
      // The used rung is always the last one attempted — the chain stops when
      // something works, and never records a rung after the one that did.
      expect(numbers[numbers.length - 1]).toBe(usedRung(resolution));
    }
  });

  it('always produces a non-empty reason for every outcome that carries one', () => {
    for (const resolution of everyResolution()) {
      const { outcome } = resolution;
      if (outcome.kind === 'family-name-only' || outcome.kind === 'substitute') {
        expect(outcome.reason.trim().length).toBeGreaterThan(0);
      }
      for (const attempt of resolution.rungs) {
        expect(attempt.reason.trim().length).toBeGreaterThan(0);
      }
      // Never throws, always renderable — the P0-6 surface.
      expect(describeTransferOutcome(outcome).length).toBeGreaterThan(0);
    }
  });

  it('never reaches rungs 1 or 2 for any font the commercial mitigation covers', () => {
    // Stated as a property over the whole matrix rather than as one example,
    // because this is the mitigation FONT-LICENSING.md's position rests on
    // and one example only proves one branch. The matrix contains inputs that
    // would otherwise use rung 1 (bytes available) and rung 2 (Helvetica,
    // which Google serves), so the property is not vacuously true.
    let covered = 0;
    for (const family of families) {
      for (const commercial of [null, { foundry: 'F', purchaseUrl: 'https://x.invalid' }]) {
        for (const origin of origins) {
          const resolution = resolveFontTransfer({
            font: { family, weight: 400, style: 'normal', origin, isIconFont: false, commercial },
            bytes: BYTES_OK,
          });
          const skipped = resolution.rungs.filter((a) => a.verdict === 'skipped');
          const isCommercialPath = skipped.some((a) => a.rung === 1);
          if (!isCommercialPath) continue;
          covered += 1;
          expect(resolution.outcome.kind).not.toBe('bytes');
          expect(resolution.outcome.kind).not.toBe('google-fonts');
        }
      }
    }
    // The matrix really does contain commercial-path inputs, so the loop
    // above is asserting on something.
    expect(covered).toBeGreaterThan(0);
  });
});

describe('resolveFontTransfer — FontDescriptor fits without an adapter', () => {
  it('accepts a real FontDescriptor as its font input', () => {
    // The seam M4's transfer driver will use. If `ResolvableFont` ever stops
    // being structurally satisfied by `FontDescriptor`, this fails to compile
    // rather than being discovered at the call site.
    const descriptor: FontDescriptor = {
      id: 'abc123',
      family: GOOGLE_FAMILY,
      weight: 400,
      style: 'normal',
      origin: 'cdn',
      sourceUrl: 'https://cdn.example.invalid/inter.woff2',
      format: 'woff2',
      isIconFont: false,
      commercial: null,
      transfer: { kind: 'family-name-only', reason: 'pending' },
    };
    const result = resolveFontTransfer({ font: descriptor, bytes: CORS_REFUSED });
    expect(result.outcome.kind).toBe('google-fonts');
  });
});
