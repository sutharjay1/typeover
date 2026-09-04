// SPDX-License-Identifier: GPL-3.0-or-later
// fonts: resolves, matches, and substitutes fonts between the captured page
// and the applied output.
//
// M2-4 (classify.ts) is landed: origin classification — self-hosted, Google
// Fonts, Adobe Fonts, other CDN, or system stack — over the `@font-face`
// sources that capture/faces.ts resolves. Matching and substitution (SPEC
// §6.4's fallback chain, rungs 2-4) arrive in a later milestone.
//
// Must stay free of `chrome.*` / `browser.*` extension APIs — see
// scripts/guard-core-no-extension-apis.mjs.

export * from './classify.js';
