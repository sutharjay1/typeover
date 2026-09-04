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
//   google.ts     — rung 2. Whether a family can be served by Google Fonts,
//                   and the CSS2 URL for it, from a CURATED catalogue rather
//                   than a live probe: SPEC §8.3 forbids an API key, and the
//                   public endpoint turns out to answer 200 for several
//                   COMMERCIAL families from Google's restricted delivery
//                   path, so a status code is the wrong oracle. Issues no
//                   requests — SPEC §8.3's carve-out is user-initiated only,
//                   and the surest way to honour that is to have nothing here
//                   that can fire one.
//   substitute.ts — rung 3. When bytes cannot or should not be transferred,
//                   the nearest metric match from a curated, freely licensed
//                   table. An unknown family falls through to rung 4 rather
//                   than guessing; a confident wrong substitute would defeat
//                   P0-6. Every target's licence is recorded in
//                   FONT-LICENSING.md and pinned by a test that reads that
//                   file off disk.
//   resolve.ts    — the chain itself. A pure function from (what is known
//                   about a font, what happened at each rung) to one
//                   `TransferOutcome` plus a trace. The only place the 1-2-3-4
//                   ordering — and the commercial mitigation's departure from
//                   it — is written down.
//
// The fetch and storage halves are the extension's (M3-1's `fonts/fetch.ts`,
// M3-4's `storage/broker.ts`): they need a browser, and this package must not.
//
// A note the whole barrel is worth reading with: NONE OF THESE MODULES CAN
// PROMISE A FONT RENDERS. rung 1's `data:` URI and rung 2's Google Fonts URL
// are each blocked by a restrictive `font-src` on the target page, and they
// are blocked INDEPENDENTLY — see docs/spikes/2026-09-font-src-csp.md and
// docs/spikes/2026-09-google-fonts-csp.md. Rendering is a property of the
// (capture, target-origin) pair, modelled by `FontApplyOutcome` and
// discovered by M4-7 at apply time.
//
// Must stay free of `chrome.*` / `browser.*` extension APIs — see
// scripts/guard-core-no-extension-apis.mjs.

export * from './classify.js';
export * from './encode.js';
export * from './google.js';
export * from './resolve.js';
export * from './substitute.js';
export * from './validate.js';
