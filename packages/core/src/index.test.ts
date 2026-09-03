// SPDX-License-Identifier: GPL-3.0-or-later
// Smoke test for the @typeover/core barrel. src/ is stub-only at M0 (no
// executable logic yet — see task-m0-12-report.md), so this test exists to
// exercise the Vitest + coverage machinery end-to-end rather than to assert
// meaningful behavior: it proves the barrel loads under the happy-dom test
// environment and that its exports are enumerable, so the moment real
// exports land in M2 this file (and the coverage gate) is already wired up.
import { describe, expect, it } from 'vitest';
import * as core from './index.js';

describe('@typeover/core barrel', () => {
  it('loads without throwing and exposes a module namespace', () => {
    expect(core).toBeTruthy();
    expect(typeof core).toBe('object');
  });
});
