// SPDX-License-Identifier: GPL-3.0-or-later
// apply: takes a captured/tokenized snapshot and re-renders it into a target
// DOM, driving the actual visual "typeover" effect.
//
// The four modules, in the order a value flows through them:
//
//   stylesheet.ts        — M4-1, the security boundary. Decides what a
//                          declaration may SAY: an eight-property whitelist, a
//                          serialiser per property with real bounds, CSS string
//                          escaping, and a selector alphabet. NOTHING in this
//                          package emits CSS text except through
//                          `buildStyleRule`/`buildStylesheet`, and no untrusted
//                          value is ever interpolated around them.
//   selectors.ts         — M4-2, decides WHICH ELEMENTS hear it: a `*` base rule
//                          at (0,0,0) plus bare-tag role rules at (0,0,1), every
//                          declaration `!important` per SPEC §6.5. Read its
//                          SPECIFICITY BUDGET section before adding a selector
//                          anywhere in this directory.
//   icon-preservation.ts — M4-3, decides what must be put BACK: the target
//                          page's own icon faces, which the `*` rule would
//                          otherwise turn into tofu (P0-4). Reads the target
//                          DOM through an injected style reader; writes nothing.
//   compose.ts           — M4-4, decides the ORDER, builds the `@font-face`
//                          blocks from the session's font bytes, and drives the
//                          per-level heading ladder off `Capture.scale`. The one
//                          place the whole injected string is assembled.
//
// Must stay free of `chrome.*` / `browser.*` extension APIs — see
// scripts/guard-core-no-extension-apis.mjs. In particular the INJECTION itself
// (`scripting.insertCSS`) is not here and cannot be: this package
// produces the string, the extension's `src/apply/execute.ts` performs the call.

export * from './compose.js';
export * from './icon-preservation.js';
export * from './selectors.js';
export * from './stylesheet.js';
