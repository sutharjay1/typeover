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
export * from './fetch.js';
export * from './message.js';
