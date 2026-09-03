#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Guards the M1-5 storage split (design doc §7.2/§8's threat table, SPEC
// P0-5): font bytes must only ever be written to the extension's *session*
// storage area, never the *local* one, and `setAccessLevel` must never be
// called on it.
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
// constrains *where* the local storage area may be touched at all, rather
// than trying to infer what flows into it. That structural rule (below) has
// not changed since round 1; rounds 2-4 revised how it is matched and where
// it is applied, never what it says.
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
// reviewer showed it was under-specified in five ways. All five are closed
// here; none of them required a parser.
//
//   CRITICAL — `browser.storage.local` bypassed the guard completely. WXT
//   declares `browser` as an ambient global in every scanned file
//   (`apps/extension/.wxt/types/imports.d.ts`, pulled in by the extension's
//   `tsconfig.json` `include`), so no import is needed to use it, and the
//   word `browser` appeared nowhere in this file. The reviewer applied the
//   exact original P0 mutation to the real `putFontAsset` with one word
//   changed (`chrome` -> `browser`) and every gate went green. The fix is the
//   design that was already in this file and simply hadn't been applied to
//   the local-area rule: the `setAccessLevel` rule has always been
//   *receiver-agnostic* (it matches `.setAccessLevel(` after any receiver),
//   which is why an aliased `chrome.storage.session` never escaped it. The
//   local-area rule is now receiver-agnostic in the same way: it anchors on
//   the `storage` -> `local` member access itself, whatever the receiver is
//   (`chrome`, `browser`, `globalThis.chrome`, `self.browser`, a bare
//   `storage`, or any alias chain), instead of requiring the literal token
//   `chrome`. Aliasing and destructuring are receiver-agnostic too.
//
//   HIGH — optional chaining bypassed it: the patterns hardcoded `\s*\.\s*`,
//   so `chrome.storage?.local.set(...)` and `chrome?.storage?.local?.set(...)`
//   both walked straight through. That is an innocent spelling, not
//   obfuscation. `?.` is now accepted everywhere `.` is (see `DOT`/`OPEN`).
//
//   HIGH — scan scope had holes: only `apps/extension/src`,
//   `apps/extension/entrypoints` and `packages` were walked, so
//   `apps/extension/wxt.config.ts` and `apps/extension/vitest.config.ts`
//   (both of which execute at build time), all of `apps/web`, and any future
//   `apps/*` were unscanned. Scope is now all first-party source under
//   `apps/**` and `packages/**` (see `SCAN_DIR_NAMES`), with build output and
//   generated trees excluded by directory name, and `.mjs`/`.cjs` added to
//   the scanned extensions so build scripts like `apps/web/build.mjs` are
//   covered.
//
//   MEDIUM — `library.ts` could import `storage/session.ts` through spellings
//   the import rule didn't know: a side-effect `import './session.js'`, a
//   dynamic `await import('./session.js')`, and `require('./session')` all
//   slipped past a pattern that demanded a literal `from`. All three are
//   matched now. (The transitive/bridge case is deliberately still open —
//   see the residual limits below, where it is stated as a known limit rather
//   than left silent.)
//
//   MEDIUM — a template-literal computed key (`` storage[`local`] ``) was
//   missed because the bracket patterns admitted only `'` and `"`. Backticks
//   are accepted now (`QUOTE`), for both the `storage` and the `local`
//   segment.
//
// ---------------------------------------------------------------------------
// PROSE RULE, for anyone editing a file under the scanned directories below:
// do not spell out the local storage area's fully-qualified access (in any of
// the dot/bracket spellings this file matches, with or without a `chrome.`/
// `browser.` prefix — the token `storage` immediately followed by `local` is
// enough) or a `setAccessLevel(` call in a comment, doc string, or test
// description — not even to say "must never do this." This guard scans raw
// source text by design (see above for why), so prose that spells out the
// forbidden pattern verbatim reads as a violation to it, the same as real
// code would. Describe the forbidden thing without spelling it out instead —
// e.g. "the local storage area", or "the local one" alongside "the session
// one". This is also documented in `docs/DEVELOPMENT.md`.
//
// The structural rule itself, unchanged since round 1:
//
//   1. The extension's `storage.local` area may be referenced ONLY in
//      `apps/extension/src/storage/library.ts` (`ALLOWED_LOCAL_PATH` below).
//      Any reference anywhere else under the scanned directories is a
//      violation — regardless of the receiver it is reached through, and
//      regardless of what the call's argument is named or shaped like. This
//      works because `library.ts` is the one module that stores whole,
//      validated `Capture` values, and `Capture.assets` is typed
//      `Record<string, never>` (`@typeover/core`'s `types/capture.ts`) —
//      "never bytes" is carried by the type system at that one call site,
//      not inferred from a naming convention at every call site.
//   2. `library.ts` itself must not import anything from `storage/session.ts`
//      — otherwise the one module allowed to touch the local area could
//      become a laundering route (re-export a byte value under a different
//      name, then write it without ever writing the string "bytes" itself).
//   3. `setAccessLevel` must never be called, in any spelling, anywhere.
//
// What this still cannot catch (residual limits, stated honestly — this list
// is the part of the header that has been wrong before, so it is written to
// be believed, not to reassure):
//   - TRANSITIVE LAUNDERING THROUGH A BRIDGE MODULE. Rule 2 is a
//     single-file text check: it sees only `library.ts`'s own import
//     specifiers. A two-line indirection defeats it — `bridge.ts` containing
//     `export { getFontAsset } from './session.js';`, which `library.ts` then
//     imports — and the same is true of any longer chain. Closing this
//     properly needs a module graph (resolving relative specifiers, `.js`
//     -> `.ts` extension mapping, `index` files, tsconfig path aliases,
//     package boundaries), and every one of those resolution steps fails
//     *open* when it can't resolve — silently not traversing an edge, which
//     is precisely the failure class that broke rounds 1-3. That is judged
//     out of scope for this guard: rule 2 is a defense-in-depth backstop,
//     not the primary control. The primary control is rule 1 plus the type
//     system — bytes cannot reach the local area without passing through
//     `library.ts`'s `Capture`, whose `assets` field is `Record<string,
//     never>`. If a bridge module is ever added under `apps/extension/src/
//     storage/`, this rule will not notice; review must.
//   - Any dynamic construction that only assembles the property name at
//     runtime — e.g. `storage[['l','o','c','a','l'].join('')]`,
//     `storage[getAreaName()]`, a template literal with a substitution
//     (`` storage[`loc${x}al`] ``), or reflection via `Reflect.get(chrome
//     .storage, 'local')`. Defeating the guard this way requires a
//     deliberate, visible act, not an innocent rename — which is the bar this
//     guard is trying to hold, not "catch every conceivable dynamic
//     construction" (impossible without real type-flow analysis).
//   - A comment interleaved *inside* a member access — `chrome./*x*/storage
//     .local` — is not matched: the patterns allow whitespace between
//     segments, not comments. Same class as the dynamic constructions above:
//     it cannot happen by accident.
//   - A second alias chain longer than one hop (e.g. `const a = s; const b =
//     a; b.local`) — only a direct alias of a `storage` object (or of the
//     local area itself) is tracked, not alias-of-an-alias.
//   - Scope is `apps/**` and `packages/**` only. `scripts/**` (these guards
//     themselves), `tests/**` (root-level Playwright e2e and spikes), and
//     root config files are NOT scanned — the guards and their self-tests
//     have to be able to spell the forbidden API out, and nothing under
//     `tests/**` ships in the extension. A real violation living only in
//     root-level test code would not be reported.
//   - `chrome-mock.ts` (`apps/extension/src/test/chrome-mock.ts`) is
//     excluded from every check in this file, by exact path — it legitimately
//     *defines* a `setAccessLevel` method and fake `session`/`local` storage
//     areas for tests to use, and none of that is a real storage access. The
//     exclusion is a single hardcoded path, not a glob, so it can't
//     accidentally swallow a real violation living in some other test file.
//   - A comment or string that happens to match one of the structural
//     patterns below (e.g. a code sample inside a JSDoc block) is
//     indistinguishable from real code to this file, by design (see PROSE
//     RULE above) — it will report a violation, and the fix is to reword the
//     prose, not to narrow the guard.
//
// See `scripts/guard-storage.test.mjs` for a fixture-driven self-test that
// exercises this file's own detection logic, including permanent regression
// tests for the three round-2 stripper reproductions and the round-3
// bypasses above (run it with `node --test scripts/guard-storage.test.mjs`).

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;

const EXCLUDED_DIR_NAMES = new Set([
  'node_modules',
  'dist',
  '.output',
  '.wxt',
  '.turbo',
  '.git',
  'coverage',
  'playwright-report',
  'test-results',
]);

/** The one file allowed to reference the local storage area, repo-relative, posix-separated. */
export const ALLOWED_LOCAL_PATH = 'apps/extension/src/storage/library.ts';

/**
 * Files excluded from every check in this script, by exact repo-relative
 * (posix-separated) path. Deliberately a small hardcoded set, not a glob —
 * see this file's header for why `chrome-mock.ts` needs it.
 */
const EXCLUDED_PATHS = new Set(['apps/extension/src/test/chrome-mock.ts']);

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
    if (EXCLUDED_DIR_NAMES.has(entry)) continue;
    const fullPath = join(dir, entry);
    let stat;
    try {
      stat = statSync(fullPath);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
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
 * excluded by directory name via `EXCLUDED_DIR_NAMES`. See the header's
 * residual limits for why `scripts/**` and `tests/**` are deliberately out.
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
// (see header). It's also what lets prose that names the method without
// writing a call (no trailing `(`) and identifiers like
// `setAccessLevelCallCount(` (not immediately followed by `(`) go unflagged
// without needing any comment/string stripping.
const SET_ACCESS_LEVEL_PATTERN = new RegExp(
  String.raw`(?:\?\s*)?\.\s*setAccessLevel\s*\(|(?:\?\s*\.\s*)?\[\s*(${QUOTE})setAccessLevel\1\s*\]\s*\(`,
  'g',
);

function findSetAccessLevelViolations(text) {
  const indices = [];
  SET_ACCESS_LEVEL_PATTERN.lastIndex = 0;
  for (
    let match = SET_ACCESS_LEVEL_PATTERN.exec(text);
    match !== null;
    match = SET_ACCESS_LEVEL_PATTERN.exec(text)
  ) {
    indices.push(match.index);
  }
  return indices;
}

// ---------------------------------------------------------------------------
// The local storage area — structural reference detection.
//
// Receiver-agnostic by design (round 4's CRITICAL fix): these anchor on the
// `storage` -> `local` member access itself, not on a `chrome.` prefix, so
// `chrome`, `browser`, `globalThis.chrome`, `self.browser` and a bare
// `storage` are all covered by one pattern, and so is any receiver added by
// a future polyfill. Over-flagging (e.g. some unrelated object that happens
// to have `storage.local`) is the accepted trade: a false positive is a
// reword, a false negative is a privacy leak.
// ---------------------------------------------------------------------------

// The dot/bracket combinations for the `storage` -> `local` access itself.
// This also catches `const area = chrome.storage.local;` at the declaration
// line — no separate alias-tracking is needed for that case, since the
// declaration's own right-hand side already contains one of these patterns.
const DIRECT_LOCAL_PATTERNS = [
  new RegExp(String.raw`\bstorage${DOT}local\b`, 'g'),
  new RegExp(String.raw`\bstorage${OPEN}(${QUOTE})local\1\s*\]`, 'g'),
  new RegExp(String.raw`\[\s*(${QUOTE})storage\1\s*\]${DOT}local\b`, 'g'),
  new RegExp(String.raw`\[\s*(${QUOTE})storage\1\s*\]${OPEN}(${QUOTE})local\2\s*\]`, 'g'),
];

// Aliasing the *whole* storage object to a local variable —
// `const s = chrome.storage;` / `const b = browser.storage;` — followed
// elsewhere by `s.local` / `s?.local` / `s['local']`. The negative lookahead
// requires the assignment to stop at `storage` (not chain into `.local`
// itself, which DIRECT_LOCAL_PATTERNS above already covers).
const WHOLE_STORAGE_ALIAS_PATTERNS = [
  new RegExp(
    String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*${RECEIVER_PREFIX}storage\b(?!\s*[.?[])`,
    'g',
  ),
  new RegExp(
    String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*${RECEIVER_BASE}${OPEN}(${QUOTE})storage\2\s*\](?!\s*[.?[])`,
    'g',
  ),
];

// Destructuring `local` (optionally renamed) straight off a storage object —
// `const { local } = chrome.storage;`, `const { local } = browser.storage;`,
// or `const { local: area } = ...`. The destructured binding *is* the local
// storage area, so this is flagged at the declaration itself; no further
// alias-tracking needed.
const DESTRUCTURE_STORAGE_PATTERNS = [
  new RegExp(String.raw`\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*${RECEIVER_PREFIX}storage\b`, 'g'),
  new RegExp(
    String.raw`\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*${RECEIVER_BASE}${OPEN}(${QUOTE})storage\2\s*\]`,
    'g',
  ),
];

const DESTRUCTURED_LOCAL_KEY_PATTERN = /\blocal\b/;

/**
 * Find every index in `text` where the local storage area is structurally
 * referenced — directly, via a one-hop alias of a storage object, or via a
 * destructure that pulls `local` off one. Returns a sorted, deduplicated
 * list of character indices.
 */
function findLocalReferenceIndices(text) {
  const indices = new Set();

  for (const pattern of DIRECT_LOCAL_PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      indices.add(match.index);
    }
  }

  const wholeStorageAliases = [];
  for (const pattern of WHOLE_STORAGE_ALIAS_PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      wholeStorageAliases.push(match[1]);
    }
  }
  for (const alias of wholeStorageAliases) {
    const escaped = escapeRegExp(alias);
    const aliasPatterns = [
      new RegExp(String.raw`\b${escaped}${DOT}local\b`, 'g'),
      new RegExp(String.raw`\b${escaped}${OPEN}(${QUOTE})local\1\s*\]`, 'g'),
    ];
    for (const pattern of aliasPatterns) {
      for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
        indices.add(match.index);
      }
    }
  }

  for (const pattern of DESTRUCTURE_STORAGE_PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      if (DESTRUCTURED_LOCAL_KEY_PATTERN.test(match[1])) {
        indices.add(match.index);
      }
    }
  }

  return [...indices].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// library.ts must not import from storage/session.ts.
//
// Every direct spelling of "this module depends on that one" is matched:
// named/default/namespace import, re-export, side-effect import, dynamic
// `import()`, and `require()`. The transitive/bridge case is a documented
// known limit — see the header's residual limits.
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

const MODULE_EXTENSION_PATTERN = /\.(js|mjs|cjs|jsx|ts|mts|cts|tsx)$/;

function findSessionImportIndices(text) {
  const indices = new Set();
  for (const pattern of SESSION_SPECIFIER_PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      const specifier = match[2];
      const basename = specifier.replace(MODULE_EXTENSION_PATTERN, '').split('/').pop();
      if (basename === 'session') indices.add(match.index);
    }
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

    const text = readFileSync(fullPath, 'utf8');

    for (const index of findSetAccessLevelViolations(text)) {
      violations.push({
        file: relPath,
        line: lineNumberAt(text, index),
        rule: 'set-access-level',
        detail:
          'setAccessLevel must never be called — session storage must stay at its default TRUSTED_CONTEXTS access level',
      });
    }

    if (relPath !== ALLOWED_LOCAL_PATH) {
      for (const index of findLocalReferenceIndices(text)) {
        violations.push({
          file: relPath,
          line: lineNumberAt(text, index),
          rule: 'local-outside-library',
          detail: `the local storage area may only be referenced in ${ALLOWED_LOCAL_PATH} (any receiver — chrome, browser, an alias) — font bytes must only ever be written to the session area`,
        });
      }
    }

    if (relPath === ALLOWED_LOCAL_PATH) {
      for (const index of findSessionImportIndices(text)) {
        violations.push({
          file: relPath,
          line: lineNumberAt(text, index),
          rule: 'session-import-in-library',
          detail:
            'library.ts must not import anything from storage/session.ts — the one module allowed to touch the local storage area must not become a route for laundering byte-carrying values into it',
        });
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
    'guard-storage: OK — the local storage area is referenced only in library.ts, library.ts imports nothing from storage/session.ts, and setAccessLevel is never called',
  );
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) main();
