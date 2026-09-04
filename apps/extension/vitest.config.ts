// SPDX-License-Identifier: GPL-3.0-or-later
// Vitest config for the extension app — mirrors packages/core's own
// (M0-12): `environment: 'node'` rather than `happy-dom` because almost
// nothing under test here touches the DOM (messaging/storage are pure
// `chrome.*` boundary code, mocked per-test — see src/test/chrome-mock.ts), a
// real v8 coverage threshold rather than a cosmetic one, and `perFile: false`
// so the gate is aggregate rather than exploding the moment one new file dips
// below 80% while the package-wide average stays healthy.
//
// The one exception is src/capture/execute.test.ts (M2-7), which needs a real
// `Document` to hand the capture engine. It opts in with a
// `// @vitest-environment happy-dom` docblock rather than flipping the
// default here, so the DOM cost is paid by the one file that needs it instead
// of by every `chrome.*` test in the package.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    watch: false,
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/**'],
      exclude: ['src/**/*.test.ts', 'src/**/*.d.ts', 'src/test/**'],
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
