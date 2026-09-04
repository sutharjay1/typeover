#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Guards the M1-5 storage split (design doc §7.2/§8's threat table, SPEC
// P0-5): font bytes must only ever be written to the extension's *session*
// storage area, never to any area that persists to disk, and
// `setAccessLevel` must never be called on it.
//
// ---------------------------------------------------------------------------
// Fix round 1 (M1-5 review): this used to be a keyword-lexical check — it
// flagged a `local.set(...)` call only when its *argument text* contained a
// byte-shaped token (`bytes`, `Uint8Array`, `base64`, ...). A reviewer showed
// that fails on the single most realistic mistake: renaming `session` to
// `local` on an existing `putFontAsset` call site keeps the argument
// (`asset`) exactly as it was, with no byte-shaped token in sight, so the old
// check passed it clean. Guessing whether an argument is "byte-shaped" from
// its *name* is unwinnable without type information — and this project
// forbids adding a parser dependency (zero runtime deps, guards use Node
// built-ins only) — so the rule is structural instead of lexical: it
// constrains *where* a persistent storage area may be addressed at all,
// rather than trying to infer what flows into it. That structural rule
// (below) has not changed in intent since round 1; rounds 2-5 revised how it
// is matched, where it is applied, and which areas it covers.
//
// ---------------------------------------------------------------------------
// Fix round 2 (M1-5 review, second pass): round 1 paired the structural rule
// with a comment/string stripper (`stripNoise`) so the guard could scan a
// "noise-free" copy of each file instead of raw text — motivated by real
// prose in this project's own files that spells out the forbidden API by
// name (see round 3 below). That stripper had a Critical bug: it had no
// concept of a regex literal, so a `'`/`"` inside one — most innocuously the
// extremely common `/['"]/` or an apostrophe like `/can't/` — made it believe
// a string had just opened, then scanned forward for a matching quote, never
// found one, and blanked *every remaining character to end of file*. Round 2
// hardened the stripper: line-bounded quotes, a regex-literal recognizer,
// fail-closed on unterminated constructs.
//
// ---------------------------------------------------------------------------
// Fix round 3 (M1-5 review, third pass) — DELETE THE STRIPPER. A reviewer
// mutation-tested round 2's hardened stripper and broke it again, twice, with
// working exit-0 reproductions of the original P0 bypass:
//   - `=>` is missing from the regex-literal-position list, so
//     `(s) => /can't/.test(s)` is not recognised as a regex; its apostrophe
//     opens a phantom string; that string's close lands just before a `/*`;
//     the block-comment branch is unbounded, so it blanks to the *next*
//     `*/` anywhere in the file — a later JSDoc supplies one, so it doesn't
//     even fail closed. Same class via a phantom template literal (odd
//     residual backtick).
//   - A single ordinary line — `const put = (k, v) => /'/.test(k) &&
//     <the forbidden area>.set({ 'k': v });` — hides the real violation on
//     its own, no earlier setup required.
//
// Three independent hand-rolled lexers (round 1's stripper, round 2's
// hardening of it, and every heuristic added along the way) each had a
// fail-*open* hole — a way to make `scanRepo` silently report zero
// violations on a tree that has one. That is the one failure mode a privacy
// guard must never have: a lint rule that's too strict is an annoyance; a
// privacy guard that's too lenient is a silent leak. There is no fourth
// stripper design being tried here. The stripper is deleted, along with
// every helper that existed only to serve it. This file does exactly what
// its header always claimed the alternative would be: read each file, run
// plain regexes over its *raw* text, report line numbers. There is no state
// machine left in it to have a hole in.
//
// The cost, measured against the real tree rather than assumed: raw-text
// scanning produces false positives on a handful of lines, every one of them
// prose in files this guard itself owns — a doc comment or test description
// that spells out the forbidden API verbatim to explain what must never
// happen. All of them have been reworded (see this task's report) to describe
// the forbidden API without spelling it out in a form these patterns match —
// e.g. "the local storage area". That is a one-time chore. A silent
// fail-open is permanent and invisible. Every future contributor who touches
// these files must keep following the same house rule — see "PROSE RULE".
//
// ---------------------------------------------------------------------------
// Fix round 4 (M1-5 review, fourth pass). Round 3's architecture survived —
// raw text, plain regexes, no lexer — and is kept exactly. But with the
// stripper gone, the *pattern set* became the sole line of defense, and a
// reviewer showed it was under-specified. The headline finding:
// `browser.storage.local` bypassed the guard completely, because WXT declares
// `browser` as an ambient global in every scanned file
// (`apps/extension/.wxt/types/imports.d.ts`), so no import is needed to use
// it and the word `browser` appeared nowhere in this file. The fix was to
// make the area rule *receiver-agnostic* — anchor on the `storage` -> area
// member access itself, whatever receiver it is reached through — exactly as
// the `setAccessLevel` rule had always been. Round 4 also accepted optional
// chaining (`?.`) everywhere a `.` is accepted, accepted template-literal
// computed keys, widened the scan scope to all of `apps/**` and
// `packages/**`, and taught rule 2 the side-effect / dynamic-`import()` /
// `require()` import spellings.
//
// ---------------------------------------------------------------------------
// Fix round 5 (M1-5 review, fifth pass) — CLOSE THE CLASS, NOT THE SPELLING.
// Rounds 1-4 each enumerated one more spelling of a single member access
// (`storage` -> `local`) and each was defeated by a spelling outside that
// enumeration. Round 5 stops enumerating spellings of one access and instead
// models the two *orthogonal ways* a non-session area can be addressed at
// all, and every non-session *area*, not just `local`:
//
//   CRITICAL — WXT's `storage` API addresses the area by STRING KEY PREFIX,
//   producing no `storage` -> area member access whatsoever. The same
//   generated file that declares the ambient `browser` global also declares
//   `const storage: typeof import('wxt/utils/storage').storage`
//   (`apps/extension/.wxt/types/imports.d.ts:19`), and in `@wxt-dev/storage`
//   the area is part of the key:
//     type StorageArea    = 'local' | 'session' | 'sync' | 'managed';
//     type StorageItemKey = `${StorageArea}:${string}`;
//   so a one-line change to the real `putFontAsset` that writes the very
//   bytes P0-5 protects — `storage.setItem(<a key whose prefix names the
//   local area>, asset)` — contained no member access for the entire
//   round-4 rule set to anchor on, and passed with exit 0. The whole family
//   is the same shape: `getItem`, `setItems`, `defineItem`, `watch`,
//   `getMeta`, `snapshot`, `restoreSnapshot`, ... Enumerating *methods*
//   would repeat rounds 1-4's mistake one abstraction up. So the rule is on
//   the string, not the method and not the receiver: a string literal that
//   names a forbidden area — either exactly (`'local'`, the bare form
//   `snapshot()` takes) or as a key prefix (`'local:...'`, including a
//   template literal with substitutions after the colon) — is a reference to
//   that area, wherever it appears. `import { storage } from '#imports'`
//   changes nothing, because nothing in the rule depends on how `storage`
//   got into scope.
//
//   HIGH — `sync` and `managed` were entirely unguarded, in every spelling.
//   `chrome.storage.sync` persists to disk and is content-script-readable
//   exactly like the local area, *and* replicates off-device to Google — for
//   font bytes it is strictly worse than local. It was reachable by the same
//   one-word rename the whole guard exists to stop. Nothing in this product
//   uses `sync` or `managed`, so they are banned outright, everywhere, with
//   no allowlist. Banning the whole set of non-session areas — rather than
//   adding `sync` to a list and waiting for `managed` to be found next round
//   — is what closes the area-enumeration class.
//
//   MEDIUM — a nested brace silently disabled the destructure rule: the
//   pattern captured `\{([^{}]*)\}`, so `const { session: { get }, local } =
//   chrome.storage;` did not match *at all*, even though `local` is
//   destructured plainly right there, zero hops off `chrome.storage`. The
//   brace group now admits up to three levels of nesting (`BRACE_GROUP`).
//
//   MEDIUM/LOW — alias capture required a `const|let|var NAME =` declarator,
//   so reassignment (`s = chrome.storage`), a default parameter
//   (`function f(s = chrome.storage)`) and an object-literal property
//   (`{ s: chrome.storage }`) all bound the storage object to a name the
//   guard did not know. Alias capture is now on the *binding operator*
//   (`=` or `:`), not on the declaration keyword, and alias-of-alias is
//   followed transitively to a bounded depth, so `const a = chrome.storage;
//   const b = a; b.local` is caught. Destructuring off an alias
//   (`const s = chrome.storage; const { local } = s;`) is caught too.
//
//   LOW — scope walked generated trees that other frameworks produce
//   (`.next`, `build`, `out`, `.svelte-kit`, `.vercel`, `storybook-static`,
//   `.cache`, `.vite`, `.nuxt`, `.astro`); they are excluded now. This one
//   failed *closed* (CI noise, not a leak) but is worth not having.
//
//   LOW — allowlist exactness was unpinned: mutating the allowlist test from
//   an exact path to `relPath.endsWith('library.ts')` left the whole suite
//   green. There is now a test that a *different* file also named
//   `library.ts` is still flagged, mirroring the `chrome-mock.ts` narrowness
//   test the suite already had.
//
// ---------------------------------------------------------------------------
// PROSE RULE, for anyone editing a file under the scanned directories below.
// This guard scans raw source text by design (see round 3 for why), so prose
// that spells out a forbidden pattern verbatim reads as a violation to it,
// exactly as real code would. In a comment, doc string, or test description,
// do not write any of:
//   - the token `storage` immediately followed by a non-session area name
//     (`local`, `sync`, `managed`) in any dot / optional-chain / bracket
//     spelling, with or without a `chrome.`/`browser.` prefix;
//   - a string literal that is exactly a non-session area name, or that
//     begins with one followed by a colon (`'local'`, `` `sync:...` ``);
//   - a `setAccessLevel(` call.
// And in `ALLOWED_LOCAL_PATH` specifically, do not write an import/require
// statement whose specifier resolves into that file's own directory, even as
// an example of what must never be written — rule 2 reads raw text and cannot
// tell your example from the real thing. (Round 6 hit this immediately: a
// comment explaining the very hole being closed reproduced the forbidden
// import verbatim and failed the guard.) Describe it instead — "a relative
// import of X from the module beside it".
// Describe the forbidden thing without spelling it out instead — e.g. "the
// local storage area", or "the local one" alongside "the session one". This
// is also documented in `docs/DEVELOPMENT.md`.
//
// ---------------------------------------------------------------------------
// The structural rule, as of round 5:
//
//   1. A non-session storage area may be *addressed* — by member access off a
//      `storage` object, or by a string that names the area (bare, or as a
//      `area:key` prefix) — only as follows:
//        - the `local` area: only in `apps/extension/src/storage/library.ts`
//          (`ALLOWED_LOCAL_PATH`);
//        - the `sync` and `managed` areas: nowhere at all.
//      Any other occurrence under the scanned directories is a violation —
//      regardless of the receiver it is reached through, and regardless of
//      what a call's argument is named or shaped like. The `local` allowance
//      works because `library.ts` is the one module that stores whole,
//      validated `Capture` values, and `Capture.assets` is typed
//      `Record<string, never>` (`@typeover/core`'s `types/capture.ts`) —
//      "never bytes" is carried by the type system at that one call site, not
//      inferred from a naming convention at every call site. `sync` and
//      `managed` have no such call site and no use in this product, so they
//      get no allowance.
//   2. `library.ts` itself must not import anything from its own directory,
//      `apps/extension/src/storage/` — otherwise the one module allowed to
//      touch the local area could become a laundering route (obtain a byte
//      value from a neighbour, then write it without ever writing the string
//      "bytes" itself). Round 6 widened this from "`storage/session.ts`"
//      after that narrow spelling was defeated by a second module appearing
//      in the directory; see the rule's own comment for the reproduction.
//   3. `setAccessLevel` must never be called, in any spelling, anywhere.
//
// ---------------------------------------------------------------------------
// RESIDUAL LIMITS — what this still cannot catch. This list is the part of
// the header that has been wrong before, so it is written to be believed
// rather than to reassure. Everything knowingly left open is here; if you
// close one, delete it from this list, and if you find one that is missing,
// add it rather than quietly fixing only the instance you found.
//
//   L1. TRANSITIVE LAUNDERING THROUGH A BRIDGE MODULE OUTSIDE
//       `apps/extension/src/storage/`. Rule 2 is still a single-file text
//       check: it sees only `library.ts`'s own import specifiers. What round
//       6 closed is the case this limit used to end on — "if a bridge module
//       is ever added under `apps/extension/src/storage/`, this rule will not
//       notice; review must". One was (M3-4's `broker.ts`, which exports a
//       byte-returning `readFontAsset`), review did not notice, and rule 2
//       now denies `library.ts` every import from that directory, so a bridge
//       placed beside it is covered.
//
//       STILL OPEN: a bridge placed ANYWHERE ELSE. `apps/extension/src/
//       shared/font-bridge.ts` containing `export { getFontAsset } from
//       '../storage/session.js';`, imported by `library.ts`, passes — the
//       specifier `../shared/font-bridge.js` resolves outside the storage
//       directory, and this guard has no module graph with which to follow it
//       one more hop. Closing THAT needs full resolution (`.js` -> `.ts`
//       mapping, `index` files, tsconfig path aliases, package boundaries),
//       and every one of those steps fails *open* when it cannot resolve,
//       which is the failure class that broke rounds 1-3. Rule 2 remains a
//       defense-in-depth backstop; the primary control is rule 1 plus the
//       type system (`Capture.assets: Record<string, never>`). Treat any new
//       module that re-exports a byte-carrying symbol as review-worthy
//       wherever it lives.
//   L2. AREA NAMES ASSEMBLED AT RUNTIME. Anything where the area name does
//       not appear as a contiguous literal: `storage[['l','o','c','a','l']
//       .join('')]`, `storage[getAreaName()]`, `` storage[`loc${x}al`] ``,
//       `Reflect.get(chrome.storage, 'local')`, and the key-string
//       equivalents — `storage.setItem(AREA + ':' + key, v)`,
//       `` storage.setItem(`${area}:${key}`, v) `` with `area` a variable,
//       `storage.snapshot(areaVariable)`. Defeating the guard this way takes
//       a deliberate, visible act, not an innocent rename — which is the bar
//       this guard holds, not "catch every conceivable dynamic construction"
//       (impossible without real type-flow analysis).
//   L3. A COMMENT INTERLEAVED AFTER `storage` IN A MEMBER ACCESS —
//       `chrome.storage/*x*/.local` — is not matched: the patterns allow
//       whitespace between segments, not comments. (Note the *receiver* side
//       is fine: `chrome./*x*/storage.local` IS caught, because the rule is
//       receiver-agnostic and anchors on `storage.local` itself. An earlier
//       version of this header had that example backwards.) Same class as
//       L2: it cannot happen by accident.
//   L4. A STORAGE OBJECT THAT REACHES A NAME WITH NO TEXTUAL BINDING TO IT.
//       Alias capture needs a literal `NAME = <...>storage` or
//       `NAME: <...>storage` (and follows alias-of-alias transitively, up to
//       `MAX_ALIAS_HOPS` hops). It cannot see a storage object arriving as an
//       ordinary function parameter (`function put(area) { area.local.set(x) }`
//       called as `put(chrome.storage)`), as a function's return value
//       (`const s = getStorage(); s.local`), or through an array destructure
//       (`const [s] = [chrome.storage]`). Note the *direct* forms are all
//       still caught wherever they are written, so this only hides an
//       indirection someone built on purpose.
//   L5. A STRING THAT NAMES AN AREA ONLY IN PART OR ONLY AFTER A
//       SUBSTITUTION — `` `${prefix}local:${k}` ``, `'loc' + 'al:' + k`. The
//       string rule matches a literal that *is* an area name or *begins*
//       with `area:`; it does not evaluate concatenation. Subset of L2.
//   L6. SCOPE. Only `apps/**` and `packages/**` are scanned. `scripts/**`
//       (these guards and their self-tests, which must be able to spell the
//       forbidden API out), `tests/**` (root-level Playwright e2e and spikes,
//       none of which ship in the extension), and root config files are NOT
//       scanned. A real violation living only in root-level test code would
//       not be reported.
//   L7. GENERATED-DIRECTORY EXCLUSIONS ARE BY NAME, NOT BY PROVENANCE. A
//       directory called `build`, `out`, `dist`, `coverage`, ... is skipped
//       wherever it appears, so first-party source that lived in a directory
//       with one of those names would go unscanned. This is the one
//       deliberate fail-*open* in the file. It is accepted because the names
//       are conventional build-output names and because a *file* named
//       `build.mjs` (e.g. `apps/web/build.mjs`) is still scanned — only
//       directories are matched. Both directions are pinned by tests.
//   L8. ONLY SOURCE EXTENSIONS ARE SCANNED (`SOURCE_EXTENSIONS`). A
//       violation inside `.json`, `.html`, `.vue`, `.svelte`, `.md` or any
//       other non-listed extension is invisible — including a
//       `manifest.json` permission that grants access to a persistent area
//       in the first place.
//   L9. `chrome-mock.ts` (`apps/extension/src/test/chrome-mock.ts`) is
//       excluded from every check, by exact path — it legitimately *defines*
//       a `setAccessLevel` method and fake storage areas for tests, none of
//       which is a real storage access. The exclusion is a single hardcoded
//       path, not a glob, so it cannot accidentally swallow a real violation
//       in some other test file; a test pins that. But a real violation
//       written *inside that one file* is not reported.
//  L10. THIS GUARD CONSTRAINS WHERE AREAS ARE NAMED, NOT WHAT FLOWS INTO
//       THEM. It cannot tell whether the value written to the allowlisted
//       local area contains bytes; that half is carried by the type system
//       (`Capture.assets: Record<string, never>`), and a change that weakens
//       that type would not be reported here. It also cannot see a bundled
//       third-party dependency writing to a persistent area.
//  L12. THE ALLOWLIST HAS NO EXPORT DISCIPLINE. Rule 2 stops `library.ts`
//       *importing* from `session.ts`, but not `library.ts` *exporting* the
//       local area itself (`export const captureArea = chrome.storage.local`)
//       or an area-prefixed key builder, for another module to consume. The
//       direct spelling is then written in the one file where it is legal.
//       Deliberate two-file construction, not a rename — but rule 2 guards the
//       narrower of the two routes, so treat any new export from `library.ts`
//       as review-worthy.
//  L13. ONLY `chrome.storage` IS MODELLED. `localStorage`, IndexedDB and the
//       Cache API are all reachable from an MV3 service worker and all persist
//       to disk, and none is matched here. P0-5 is about font bytes reaching
//       disk; this guard only covers the storage API they are supposed to use.
//  L11. FALSE POSITIVES ARE BY DESIGN AND ARE NOT A BUG TO BE "FIXED" BY
//       NARROWING. A comment, doc string, test title, or unrelated code that
//       happens to match (an object with a `storage.local` shape; a string
//       literal `'sync'` used as some unrelated mode name) will be reported.
//       The fix is to reword the prose, rename the unrelated identifier, or —
//       if a file's entire job is describing this API — add its exact path to
//       `EXCLUDED_PATHS`. Never narrow a detection pattern to silence one.
//  L14. `packages/core` IS NOT SCANNED AT ALL. See `EXCLUDED_DIR_PREFIXES`
//       for the full argument. In short: core provably cannot reach extension
//       storage (`guard:core` enforces no `chrome.*`/`browser.*` there, on
//       every CI run), so an area-shaped token in core is always something
//       else — `capture/faces.ts` uses the bare literal `'local'` for the CSS
//       `local()` font-source function. This is a scope decision, not a
//       narrowed pattern, and it is the ONE exception L11 permits: it rests
//       on another guard proving the reach is impossible, not on a judgement
//       that a particular match looked harmless. It is only sound while
//       `guard:core` runs; if that changes, this prefix goes with it.
//
// See `scripts/guard-storage.test.mjs` for a fixture-driven self-test that
// exercises this file's own detection logic, including permanent regression
// tests for the three round-2 stripper reproductions, the round-4 receiver
// bypass, and the round-5 key-prefix bypass (run it with
// `node --test scripts/guard-storage.test.mjs`).

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

/**
 * Directory names never walked. Dependency and build/generated trees only —
 * see residual limit L7 for the fail-open this by-name matching implies.
 */
const EXCLUDED_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '.turbo',
  '.wxt',
  '.output',
  'dist',
  'build',
  'out',
  'coverage',
  'playwright-report',
  'test-results',
  '.next',
  '.nuxt',
  '.astro',
  '.svelte-kit',
  '.vercel',
  '.cache',
  '.vite',
  'storybook-static',
]);

/** The one file allowed to reference the local storage area, repo-relative, posix-separated. */
export const ALLOWED_LOCAL_PATH = 'apps/extension/src/storage/library.ts';

/**
 * Files excluded from every check in this script, by exact repo-relative
 * (posix-separated) path. Deliberately a small hardcoded set, not a glob —
 * see residual limit L9 for why `chrome-mock.ts` needs it.
 */
const EXCLUDED_PATHS = new Set(['apps/extension/src/test/chrome-mock.ts']);

/**
 * Directory prefixes excluded from every check in this script, repo-relative
 * and posix-separated.
 *
 * `packages/core/` is excluded on a structural argument, not a convenience
 * one. This script is deliberately receiver- and method-agnostic: a bare
 * string literal `'local'` counts as addressing the local area no matter what
 * surrounds it, because WXT addresses an area by key prefix with no member
 * access at all (the round-5 bypass). That breadth is correct for the
 * extension, and wrong for `packages/core`, which cannot reach any storage
 * area even in principle — `guard-core-no-extension-apis.mjs` proves, on
 * every CI run, that nothing under `packages/core/src` references `chrome.*`
 * or `browser.*`, and there is no other route to extension storage. So a
 * `'local'` in core is necessarily something else: `capture/faces.ts` uses it
 * for the CSS `local()` font source function, which is the spelling
 * `@font-face` uses for a system-installed face.
 *
 * The two guards compose, and the exclusion is only sound while they do. If
 * `guard:core` is ever weakened or dropped from CI, delete this prefix in the
 * same change — core would then be able to touch storage, and this script
 * would be the only thing watching.
 */
const EXCLUDED_DIR_PREFIXES = ['packages/core/'];

/**
 * The storage areas that persist to disk and are therefore forbidden to font
 * bytes. `session` is deliberately absent: it is the *correct* area, and
 * nothing in this file may flag it.
 *
 * `local` is allowlisted to `ALLOWED_LOCAL_PATH` (capture metadata, typed so
 * it cannot carry bytes). `sync` and `managed` have no use in this product at
 * all and are banned outright — `sync` in particular is strictly worse than
 * `local` for bytes, since it replicates off-device.
 */
const AREA_LOCAL = 'local';
const AREAS_BANNED_EVERYWHERE = ['sync', 'managed'];

/** How many alias-of-alias hops to follow (see residual limit L4). */
const MAX_ALIAS_HOPS = 8;

function toPosixRelative(repoRoot, fullPath) {
  return relative(repoRoot, fullPath).split(sep).join('/');
}

function escapeRegExp(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lineNumberAt(contents, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (contents[i] === '\n') line++;
  }
  return line;
}

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry);
    let stat;
    try {
      stat = statSync(fullPath);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      // Excluded names apply to directories only — a *file* named `build.mjs`
      // or `out.ts` is first-party source and stays scanned (limit L7).
      if (EXCLUDED_DIR_NAMES.has(entry)) continue;
      walk(fullPath, out);
      continue;
    }
    if (!stat.isFile() || !SOURCE_EXTENSIONS.test(entry)) continue;
    out.push(fullPath);
  }
}

/**
 * Roots scanned, repo-relative, posix-separated. All first-party source under
 * `apps/**` and `packages/**` — every workspace app (not just the extension's
 * `src`/`entrypoints`), including build-time config like `wxt.config.ts` and
 * `vitest.config.ts`, and any app added later. Generated/build trees are
 * excluded by directory name via `EXCLUDED_DIR_NAMES`. See residual limit L6
 * for why `scripts/**` and `tests/**` are deliberately out.
 */
export const SCAN_DIR_NAMES = ['apps', 'packages'];

function collectScanFiles(repoRoot) {
  const files = [];
  for (const dirName of SCAN_DIR_NAMES) walk(join(repoRoot, ...dirName.split('/')), files);
  return files;
}

// ---------------------------------------------------------------------------
// Shared regex fragments.
//
// These exist so that every pattern below accepts the same set of innocent
// spellings. Optional chaining (`?.`) is accepted everywhere a plain `.` is:
// `chrome.storage?.local` is not obfuscation, it's how a defensive developer
// writes it. Template literals are accepted everywhere `'` and `"` are, for
// the same reason.
// ---------------------------------------------------------------------------

/** A member-access dot: `.` or `?.`, with incidental whitespace. */
const DOT = String.raw`\s*\??\s*\.\s*`;
/** A computed-member opening bracket: `[` or `?.[`, with incidental whitespace. */
const OPEN = String.raw`\s*(?:\?\s*\.\s*)?\[\s*`;
/** The three JavaScript string-literal quote characters (`\x60` is a backtick). */
const QUOTE = String.raw`['"\x60]`;
/** Zero or more `ident.` / `ident?.` segments — `globalThis.chrome.`, `self.browser.`, ... */
const RECEIVER_PREFIX = String.raw`(?:[A-Za-z_$][\w$]*${DOT})*`;
/** A receiver chain ending in an identifier — `chrome`, `globalThis.chrome`, ... */
const RECEIVER_BASE = String.raw`${RECEIVER_PREFIX}[A-Za-z_$][\w$]*`;
/** An identifier. */
const IDENT = String.raw`[A-Za-z_$][\w$]*`;
/**
 * A binding operator: `=` (declaration, reassignment, default parameter) or
 * `:` (object-literal property). `(?![=>])` keeps `==`, `===` and `=>` out.
 */
const ASSIGN = String.raw`\s*=(?![=>])\s*`;
const PROP = String.raw`\s*:\s*`;

/**
 * A brace group with its inner text captured, tolerating up to three levels of
 * nested braces. Round 4's `\{([^{}]*)\}` matched nothing at all once any
 * nested pattern appeared — `const { session: { get }, local } =
 * chrome.storage;` slipped through even though `local` sits right there.
 * The alternation branches (`[^{}]` vs `\{`) are disjoint at every position,
 * so this cannot backtrack catastrophically.
 */
const BRACE_L0 = '[^{}]*';
const BRACE_L1 = String.raw`(?:[^{}]|\{${BRACE_L0}\})*`;
const BRACE_L2 = String.raw`(?:[^{}]|\{${BRACE_L1}\})*`;
const BRACE_GROUP = String.raw`\{(${BRACE_L2})\}`;

function collectMatches(text, pattern, onMatch) {
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
    onMatch(match);
    // Guard against a zero-length match stalling the loop.
    if (match[0].length === 0) pattern.lastIndex += 1;
  }
}

// ---------------------------------------------------------------------------
// setAccessLevel — any spelling, anywhere.
// ---------------------------------------------------------------------------

// Matches a real invocation via a leading dot (`x.setAccessLevel(...)` or
// `x?.setAccessLevel(...)`, for any receiver `x` — deliberately
// receiver-agnostic, so an aliased session area still gets caught) or via
// computed-member bracket call syntax (`x['setAccessLevel'](...)`,
// `` x[`setAccessLevel`](...) ``, `x?.['setAccessLevel'](...)`). The
// leading-dot/bracket-call requirement (not just the bare word) is what lets
// `chrome-mock.ts`'s own method *definition* (`async setAccessLevel() {`, no
// leading dot) go unflagged — though that file is excluded by path anyway
// (L9). It's also what lets prose that names the method without writing a
// call (no trailing `(`) and identifiers like `setAccessLevelCallCount(` (not
// immediately followed by `(`) go unflagged without any comment/string
// stripping.
const SET_ACCESS_LEVEL_PATTERN = new RegExp(
  String.raw`(?:\?\s*)?\.\s*setAccessLevel\s*\(|(?:\?\s*\.\s*)?\[\s*(${QUOTE})setAccessLevel\1\s*\]\s*\(`,
  'g',
);

function findSetAccessLevelViolations(text) {
  const indices = [];
  collectMatches(text, SET_ACCESS_LEVEL_PATTERN, (match) => indices.push(match.index));
  return indices;
}

// ---------------------------------------------------------------------------
// Aliasing a storage object to a name.
//
// Round 4 required a `const|let|var NAME =` declarator, which missed
// reassignment, default parameters and object-literal properties. The anchor
// is now the binding operator itself. Alias-of-alias is followed
// transitively (round 4 tracked one hop only). See residual limit L4 for the
// forms that have no textual binding at all.
// ---------------------------------------------------------------------------

const STORAGE_BINDING_PATTERNS = [
  // NAME = <receiver...>storage      /  NAME: <receiver...>storage
  // The trailing lookahead requires the expression to *stop* at `storage`;
  // if it chains on into `.local`, the direct patterns already cover it.
  new RegExp(String.raw`\b(${IDENT})${ASSIGN}${RECEIVER_PREFIX}storage\b(?!\s*[.?[])`, 'g'),
  new RegExp(String.raw`\b(${IDENT})${PROP}${RECEIVER_PREFIX}storage\b(?!\s*[.?[])`, 'g'),
  // NAME = <receiver>['storage']     /  NAME: <receiver>['storage']
  new RegExp(
    String.raw`\b(${IDENT})${ASSIGN}${RECEIVER_BASE}${OPEN}(${QUOTE})storage\2\s*\](?!\s*[.?[])`,
    'g',
  ),
  new RegExp(
    String.raw`\b(${IDENT})${PROP}${RECEIVER_BASE}${OPEN}(${QUOTE})storage\2\s*\](?!\s*[.?[])`,
    'g',
  ),
];

/**
 * Every name in `text` that is bound to a storage object, directly or through
 * a chain of aliases. Over-collecting is safe: an extra name only matters if
 * that name is later used with a forbidden area, and over-flagging fails
 * closed.
 */
function collectStorageAliases(text) {
  const aliases = new Set();
  for (const pattern of STORAGE_BINDING_PATTERNS) {
    collectMatches(text, pattern, (match) => aliases.add(match[1]));
  }

  for (let hop = 0; hop < MAX_ALIAS_HOPS; hop++) {
    const discovered = [];
    for (const alias of aliases) {
      const escaped = escapeRegExp(alias);
      for (const op of [ASSIGN, PROP]) {
        const pattern = new RegExp(String.raw`\b(${IDENT})${op}${escaped}\b(?!\s*[.?[])`, 'g');
        collectMatches(text, pattern, (match) => {
          if (!aliases.has(match[1])) discovered.push(match[1]);
        });
      }
    }
    if (discovered.length === 0) break;
    for (const name of discovered) aliases.add(name);
  }

  return aliases;
}

// ---------------------------------------------------------------------------
// Addressing a storage area.
//
// Two orthogonal reach paths, both modelled receiver-agnostically and both
// applied to every forbidden area:
//
//   (a) MEMBER ACCESS — `<anything>.storage.local`, `storage['local']`,
//       `alias.local`, `const { local } = <a storage object>`, ...
//   (b) STRING KEY — WXT's `storage` API takes the area *in the key*
//       (`'local:font'`) or as a bare area name (`snapshot('local')`), so no
//       member access exists to anchor on. A string literal that is exactly
//       an area name, or that begins with `area:`, is treated as a reference
//       to that area wherever it appears. Method- and receiver-agnostic on
//       purpose: enumerating `setItem`/`getItem`/`defineItem`/... is the same
//       mistake as enumerating spellings, one level up.
//
// Over-flagging (an unrelated object with a `storage.local` shape, an
// unrelated string `'sync'`) is the accepted trade: a false positive is a
// reword, a false negative is a privacy leak. See L11.
// ---------------------------------------------------------------------------

/** Member-access spellings of `storage` -> `area`, for any receiver or none. */
function directAreaPatterns(area) {
  return [
    new RegExp(String.raw`\bstorage${DOT}${area}\b`, 'g'),
    // Non-adjacent: anything between the `storage` anchor and the area that is
    // not a statement or line break — a type assertion `(chrome.storage as
    // unknown as Areas).local`, a non-null assertion `chrome.storage!.local`,
    // a redundant paren, an interleaved comment. `as unknown as X` is lint-
    // and format-clean under this repo's Biome config, so adjacency is not a
    // safe assumption. Bounded and newline-free so it cannot run away.
    new RegExp(String.raw`\bstorage\b[^;\n]{0,120}?${DOT}${area}\b`, 'g'),
    new RegExp(String.raw`\bstorage${OPEN}(${QUOTE})${area}\1\s*\]`, 'g'),
    new RegExp(String.raw`\[\s*(${QUOTE})storage\1\s*\]${DOT}${area}\b`, 'g'),
    new RegExp(String.raw`\[\s*(${QUOTE})storage\1\s*\]${OPEN}(${QUOTE})${area}\2\s*\]`, 'g'),
  ];
}

/** `alias.area` / `alias['area']`, for a name known to hold a storage object. */
function aliasAreaPatterns(alias, area) {
  const escaped = escapeRegExp(alias);
  return [
    new RegExp(String.raw`\b${escaped}${DOT}${area}\b`, 'g'),
    // Same non-adjacent case as directAreaPatterns: `(s as any).local`, `s!.local`.
    new RegExp(String.raw`\b${escaped}\b[^;\n]{0,120}?${DOT}${area}\b`, 'g'),
    new RegExp(String.raw`\b${escaped}${OPEN}(${QUOTE})${area}\1\s*\]`, 'g'),
  ];
}

/**
 * `{ ...area... } = <a storage object>` — declaration, reassignment or
 * default parameter, with or without a `const|let|var` keyword, off a direct
 * storage expression or off a known alias. The destructured binding *is* the
 * area, so this is flagged at the destructure itself. Group 1 is always the
 * brace contents.
 */
function destructurePatterns(aliases) {
  const rightHandSides = [
    String.raw`${RECEIVER_PREFIX}storage\b`,
    String.raw`${RECEIVER_BASE}${OPEN}(?:${QUOTE})storage(?:${QUOTE})\s*\]`,
    ...[...aliases].map((alias) => String.raw`${escapeRegExp(alias)}\b`),
  ];
  return rightHandSides.map((rhs) => new RegExp(`${BRACE_GROUP}${ASSIGN}${rhs}`, 'g'));
}

/**
 * A string literal naming the area: exactly `'local'` (the bare form
 * `snapshot()`/`restoreSnapshot()` take) or a WXT `StorageItemKey` prefix
 * `'local:...'` — for which only the opening quote and the `area:` prefix
 * need match, so a template literal with substitutions after the colon
 * (`` `local:${key}` ``, the exact shape of the round-5 CRITICAL bypass) is
 * caught.
 */
function areaStringPattern(area) {
  return new RegExp(String.raw`(${QUOTE})${area}(?:\1|:)`, 'g');
}

/**
 * Every index in `text` where `area` is addressed. `aliases` comes from
 * `collectStorageAliases` and is computed once per file.
 *
 * @returns {number[]} sorted, deduplicated character indices
 */
function findAreaReferenceIndices(text, area, aliases) {
  const indices = new Set();
  const add = (match) => indices.add(match.index);

  for (const pattern of directAreaPatterns(area)) collectMatches(text, pattern, add);

  for (const alias of aliases) {
    for (const pattern of aliasAreaPatterns(alias, area)) collectMatches(text, pattern, add);
  }

  const areaKey = new RegExp(String.raw`\b${area}\b`);
  for (const pattern of destructurePatterns(aliases)) {
    collectMatches(text, pattern, (match) => {
      if (areaKey.test(match[1])) indices.add(match.index);
    });
  }

  collectMatches(text, areaStringPattern(area), add);

  return [...indices].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// library.ts must not import ANY of its siblings under
// `apps/extension/src/storage/`.
//
// Round 6 widened this from "must not import `session.ts`" after an M3-4
// review. The narrow rule was defeated the day a second module appeared in
// that directory: `storage/broker.ts` exports `readFontAsset(fontId):
// Promise<FontAsset | null>` and `FontAsset.base64` IS the font bytes, so
// `import { readFontAsset } from './broker.js'` in `library.ts` put a
// byte-returning function one hop from the one file allowed to address the
// local area — with this guard exiting 0. A denylist naming one file was
// always going to be outgrown; the directory is the boundary that actually
// describes the hazard, because every module in it exists to talk to a
// storage area.
//
// Same-directory is decided by resolving the specifier as a path, with no
// filesystem access and no package resolution: `./x.js`, `../storage/x.js`,
// `./sub/x.js` and `.` all land inside and are flagged; `../shared/x.js` and
// any bare/package specifier land outside and are not. A specifier that
// escapes above the repo root is flagged rather than ignored — the one
// direction an unresolvable path may fail in.
//
// The cost is that a legitimate helper for `library.ts` may not live beside
// it. That is the intended reading, not collateral: a module in this
// directory is a storage module, and `library.ts` is the file the whole
// guard exists to keep isolated. Put the helper elsewhere.
//
// A bridge module OUTSIDE this directory is still not covered — see residual
// limit L1, which is narrower than it was but not closed.
// ---------------------------------------------------------------------------

const SESSION_SPECIFIER_PATTERNS = [
  // `import ... from '...'` / `export ... from '...'` (incl. `import type`,
  // `export * from`).
  /(?:import|export)\s+[^;]*?\bfrom\s*(['"])([^'"]+)\1/g,
  // Side-effect import: `import './session.js';`
  new RegExp(String.raw`\bimport\s*(${QUOTE})([^'"\x60]+)\1`, 'g'),
  // Dynamic import: `await import('./session.js')`
  new RegExp(String.raw`\bimport\s*\(\s*(${QUOTE})([^'"\x60]+)\1\s*\)`, 'g'),
  // CommonJS: `require('./session')`
  new RegExp(String.raw`\brequire\s*\(\s*(${QUOTE})([^'"\x60]+)\1\s*\)`, 'g'),
];

/** The directory `ALLOWED_LOCAL_PATH` lives in — its siblings are what rule 2 denies. */
export const ALLOWED_LOCAL_DIR = ALLOWED_LOCAL_PATH.split('/').slice(0, -1).join('/');

/**
 * Does `specifier`, written inside `ALLOWED_LOCAL_PATH`, resolve to something
 * inside `ALLOWED_LOCAL_DIR`?
 *
 * Pure string arithmetic over path segments — no `node:path` resolution
 * against a real tree, no extension guessing, no package resolution — so
 * there is no lookup that can fail and quietly answer "no". The two answers
 * it can give are "inside" (flag) and "not a relative specifier / outside"
 * (allow), and the one genuinely ambiguous case (a `..` chain climbing above
 * the repo root) answers "inside".
 */
function resolvesIntoAllowedLocalDir(specifier) {
  // Bare and package specifiers (`@typeover/core`, `wxt/utils/storage`) are
  // never siblings; only a relative specifier can be one.
  if (!specifier.startsWith('.')) return false;

  const segments = ALLOWED_LOCAL_DIR.split('/');
  for (const part of specifier.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      // Climbed past the repo root: unresolvable, so fail closed.
      if (segments.length === 0) return true;
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  const resolved = segments.join('/');
  // The resolved path is the imported FILE (`.../storage/broker.js`), or the
  // directory itself for a bare `.`/`./` (which resolves to its index file).
  return resolved === ALLOWED_LOCAL_DIR || resolved.startsWith(`${ALLOWED_LOCAL_DIR}/`);
}

function findStorageSiblingImportIndices(text) {
  const indices = new Set();
  for (const pattern of SESSION_SPECIFIER_PATTERNS) {
    collectMatches(text, pattern, (match) => {
      if (resolvesIntoAllowedLocalDir(match[2])) indices.add(match.index);
    });
  }
  return [...indices].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// Putting it together.
// ---------------------------------------------------------------------------

/**
 * Scan `repoRoot` and return every violation found. Pure and side-effect
 * free (besides reading files) — takes `repoRoot` as a parameter rather than
 * deriving it from `import.meta.url` so `guard-storage.test.mjs` can point
 * it at a fixture directory instead of the real repo.
 *
 * Scans each file's raw text directly — see this file's header for why
 * there is deliberately no comment/string stripping step anymore.
 *
 * @param {string} repoRoot
 * @returns {{ file: string; line: number; rule: string; detail: string }[]}
 */
export function scanRepo(repoRoot) {
  const violations = [];

  for (const fullPath of collectScanFiles(repoRoot)) {
    const relPath = toPosixRelative(repoRoot, fullPath);
    if (EXCLUDED_PATHS.has(relPath)) continue;
    if (EXCLUDED_DIR_PREFIXES.some((prefix) => relPath.startsWith(prefix))) continue;

    const text = readFileSync(fullPath, 'utf8');
    const aliases = collectStorageAliases(text);

    // One construct is deliberately matched by several patterns at once —
    // `chrome.storage['local']` is both a bracket member access and a bare
    // area-name string, and that redundancy is the point (each pattern covers
    // reach paths the other does not). Reporting it once per line per rule
    // keeps the output honest without narrowing any pattern: the unit a
    // reader acts on is "this rule fires on this line", and every distinct
    // rule and every distinct line is still reported.
    const seen = new Set();
    const report = (index, rule, detail) => {
      const line = lineNumberAt(text, index);
      const key = `${rule}:${line}`;
      if (seen.has(key)) return;
      seen.add(key);
      violations.push({ file: relPath, line, rule, detail });
    };

    for (const index of findSetAccessLevelViolations(text)) {
      report(
        index,
        'set-access-level',
        'setAccessLevel must never be called — session storage must stay at its default TRUSTED_CONTEXTS access level',
      );
    }

    if (relPath !== ALLOWED_LOCAL_PATH) {
      for (const index of findAreaReferenceIndices(text, AREA_LOCAL, aliases)) {
        report(
          index,
          'local-outside-library',
          `the local storage area may only be addressed in ${ALLOWED_LOCAL_PATH} — through any receiver (chrome, browser, an alias) and by any spelling, including a WXT area-prefixed key string; font bytes must only ever be written to the session area`,
        );
      }
    }

    for (const area of AREAS_BANNED_EVERYWHERE) {
      for (const index of findAreaReferenceIndices(text, area, aliases)) {
        report(
          index,
          'forbidden-storage-area',
          `the ${area} storage area must never be addressed anywhere — it persists to disk, is readable by content scripts, and nothing in this product uses it; font bytes belong only in the session area`,
        );
      }
    }

    if (relPath === ALLOWED_LOCAL_PATH) {
      for (const index of findStorageSiblingImportIndices(text)) {
        report(
          index,
          'storage-sibling-import-in-library',
          `library.ts must not import anything from ${ALLOWED_LOCAL_DIR}/ — the one module allowed to touch the local storage area must not become a route for laundering byte-carrying values into it, and every module in that directory (session.ts's byte primitives, broker.ts's byte-returning readFontAsset) is one hop from bytes`,
        );
      }
    }
  }

  return violations;
}

function main() {
  const scriptDir = fileURLToPath(new URL('.', import.meta.url));
  const repoRoot = join(scriptDir, '..');

  const violations = scanRepo(repoRoot);

  if (violations.length > 0) {
    console.error('guard-storage: FAILED');
    const byRule = new Map();
    for (const violation of violations) {
      if (!byRule.has(violation.rule)) byRule.set(violation.rule, []);
      byRule.get(violation.rule).push(violation);
    }
    for (const [rule, ruleViolations] of byRule) {
      console.error(`${ruleViolations.length} ${rule} violation(s):`);
      for (const v of ruleViolations) {
        console.error(`  ${v.file}:${v.line}: ${v.detail}`);
      }
    }
    process.exit(1);
  }

  console.log(
    `guard-storage: OK — the local storage area is addressed only in library.ts, the sync and managed areas nowhere, library.ts imports nothing from ${ALLOWED_LOCAL_DIR}/, and setAccessLevel is never called`,
  );
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) main();
