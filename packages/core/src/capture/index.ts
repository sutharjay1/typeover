// SPDX-License-Identifier: GPL-3.0-or-later
// capture: reads the DOM/CSSOM of a page and produces a serializable snapshot
// of its visual state (layout, computed styles, text).
//
// M2-1 (sample.ts) is landed: the DOM sampler that reads computed rather
// than declared style. M2-2 (roles.ts) and M2-3 (scale.ts) are landed: pure
// transforms over `TypeSample[]` that bucket samples into `TypeToken` roles
// and derive an ordered `ScaleStep[]`. M2-4 (faces.ts) is landed: the
// CSSOM walk resolving `@font-face` rules and their sources. M2-5
// (icon-fonts.ts) is landed: icon-family detection, exported for use by
// BOTH capture (exclude icon families from the token set) and apply
// (preserve the target page's own icon families rather than clobbering
// them into tofu — design doc §7.3). M2-6 (orchestrate.ts) is landed: the
// end-to-end pipeline that runs all five and emits one `parseCapture`-
// validated `Capture`, budgeted and instrumented against P0-1's two
// seconds. The plan named this file for the orchestrator; it went to
// orchestrate.ts instead so this barrel stays a pure re-export file.
//
// Must stay free of `chrome.*` / `browser.*` extension APIs — see
// scripts/guard-core-no-extension-apis.mjs.

export * from './faces.js';
export * from './icon-fonts.js';
export * from './orchestrate.js';
export * from './roles.js';
export * from './sample.js';
export * from './scale.js';
