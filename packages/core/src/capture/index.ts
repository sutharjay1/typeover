// SPDX-License-Identifier: GPL-3.0-or-later
// capture: reads the DOM/CSSOM of a page and produces a serializable snapshot
// of its visual state (layout, computed styles, text).
//
// M2-1 (sample.ts) is landed: the DOM sampler that reads computed rather
// than declared style. M2-2 (roles.ts) and M2-3 (scale.ts) are landed: pure
// transforms over `TypeSample[]` that bucket samples into `TypeToken` roles
// and derive an ordered `ScaleStep[]`. @font-face resolution (M2-4),
// icon-font detection (M2-5), and end-to-end orchestration into a `Capture`
// (M2-6) are implemented in later milestones.
//
// Must stay free of `chrome.*` / `browser.*` extension APIs — see
// scripts/guard-core-no-extension-apis.mjs.

export * from './roles.js';
export * from './sample.js';
export * from './scale.js';
