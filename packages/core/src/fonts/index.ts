// SPDX-License-Identifier: GPL-3.0-or-later
// fonts: resolves, matches, and substitutes fonts between the captured page
// and the applied output.
//
// M2-4 (classify.ts) is landed: origin classification — self-hosted, Google
// Fonts, Adobe Fonts, other CDN, or system stack — over the `@font-face`
// sources that capture/faces.ts resolves.
//
// M3 adds three rungs of SPEC §6.4's fallback chain, in the order the bytes
// travel:
//
//   validate.ts   — the gate. Bytes come from a page the user visited, and
//                   that page controls what its font URLs return, so nothing
//                   is trusted: magic-number sniffing plus per-face and
//                   per-capture size caps. Every rejection is a typed value
//                   the caller must handle, never an exception.
//   encode.ts     — validated bytes to a `data:` URI, which makes the font a
//                   same-origin resource on the target page. Note the M1-1
//                   spike (docs/spikes/2026-09-font-src-csp.md): a strict
//                   `font-src` still blocks these, so encoding successfully
//                   does not mean the font will render.
//   substitute.ts — rung 3. When bytes cannot or should not be transferred,
//                   the nearest metric match from a curated, freely licensed
//                   table. An unknown family falls through to rung 4 rather
//                   than guessing; a confident wrong substitute would defeat
//                   P0-6. Every target's licence is recorded in
//                   FONT-LICENSING.md and pinned by a test that reads that
//                   file off disk.
//
// Rung 2 (Google Fonts) and the fetch/storage path are M3-1, M3-4 and M3-5.
//
// Must stay free of `chrome.*` / `browser.*` extension APIs — see
// scripts/guard-core-no-extension-apis.mjs.

export * from './classify.js';
export * from './encode.js';
export * from './substitute.js';
export * from './validate.js';
