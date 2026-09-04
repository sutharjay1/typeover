// SPDX-License-Identifier: GPL-3.0-or-later
// fonts: the extension-side half of SPEC §6.4's font transfer — the part that
// can only run inside the source page.
//
//   fetch.ts   — M3-1, rung 1. Fetches a face's bytes from the content script
//                on the source page, under the page's own CORS grant, and
//                reports every failure as a typed value rather than an
//                exception. Validation, encoding and storage are explicitly
//                somebody else's job: `@typeover/core`'s `fonts/validate.ts`
//                and `fonts/encode.ts`, and `src/storage/session.ts`.
//   message.ts — the `font/fetch-request` handler, composed onto the content
//                script's single message router rather than registering a
//                second one.
//   google.ts  — M3-5, rung 2. Fetches one face's Google Fonts stylesheet and
//                hands back the validated CSS. The only code in this project
//                that requests an origin TYPEOVER CHOSE — fetch.ts above also
//                reaches a third party in the common case, but only ever the
//                one the source page's own `@font-face` already named, which
//                is a materially different thing to promise. It is
//                reachable exclusively from a `font/google-request` message —
//                which nothing in the extension's own lifecycle sends, and
//                which a page cannot send at all. That is how SPEC §8.3's
//                "initiated by the user's action" is enforced rather than
//                merely intended. It does not inject; injection is M4's.
export * from './fetch.js';
export * from './google.js';
export * from './message.js';
