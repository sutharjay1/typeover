// SPDX-License-Identifier: GPL-3.0-or-later
// Vitest config for @typeover/core — the engine package. Runs against
// happy-dom (the engine's capture/apply modules operate on a `Document`)
// with v8 coverage enabled and an 80% threshold on `src/**`.
//
// Threshold behavior (see task-m0-12-report.md for the full explanation):
// `src/**` is currently stub modules (`export {}`) with no executable
// statements, so v8 reports them at 100% and the aggregate threshold passes
// vacuously today. `perFile: false` keeps the check aggregate rather than
// per-file, so the gate doesn't explode the moment one new file starts below
// 80% while the package-wide average is still healthy. The threshold is real,
// not cosmetic: the moment a src file gains executable logic that isn't
// exercised by a test, the aggregate line/statement/branch/function coverage
// drops below 80% and `pnpm test` fails. See the M0-12 report for a
// reproduced failure.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'happy-dom',
    watch: false,
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**'],
      exclude: ['src/**/*.test.ts', 'src/**/*.d.ts'],
      thresholds: {
        perFile: false,
        lines: 80,
        functions: 80,
        branches: 80,
        statements: 80,
      },
    },
  },
});
