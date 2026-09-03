#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Guards the M1-5 storage split (design doc §7.2/§8's threat table, SPEC
// P0-5): font bytes must only ever be written to `chrome.storage.session`,
// never `chrome.storage.local`, and `chrome.storage.session.setAccessLevel`
// must never be called.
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
// built-ins only) — so the rule is now structural instead of lexical: it
// constrains *where* `chrome.storage.local` may be touched at all, rather
// than trying to infer what flows into it.
//
// The structural rule, in three parts:
//
//   1. `chrome.storage.local` may be referenced ONLY in
//      `apps/extension/src/storage/library.ts` (`ALLOWED_LOCAL_PATH` below).
//      Any reference anywhere else under the scanned directories is a
//      violation — regardless of what the call's argument is named or
//      shaped like. This works because `library.ts` is the one module that
//      stores whole, validated `Capture` values, and `Capture.assets` is
//      typed `Record<string, never>` (`@typeover/core`'s
//      `types/capture.ts`) — "never bytes" is carried by the type system at
//      that one call site, not inferred from a naming convention at every
//      call site.
//   2. `library.ts` itself must not import anything from `storage/session.ts`
//      — otherwise the one module allowed to touch `local` could become a
//      laundering route (re-export a byte value under a different name, then
//      write it to `local` without ever writing the string "bytes" itself).
//   3. `setAccessLevel` must never be called, in any spelling, anywhere.
//
// Detection is still a plain-text scan (no JS parser, same disclaimer as
// guard-core-*.mjs and this file's own prior version), but it now runs
// against a *comment-and-string-stripped* copy of each file
// (`stripNoise`, below), not the raw source. That is a new and necessary
// piece: several real files' own doc comments and test descriptions
// legitimately contain the literal text "chrome.storage.local" in prose
// (e.g. `storage/session.ts`'s header explains *why* it must never write
// there) — scanning raw text the way guard-core-*.mjs deliberately does
// would make this guard fail on its own documentation. `stripNoise` blanks
// `//` and `/* */` comments entirely, and blanks quoted-string contents
// *unless* the string is immediately preceded by `[` (a computed-member
// bracket) — which is exactly the case where a quoted string is itself part
// of the code being scanned for (`chrome.storage['local']`,
// `foo['setAccessLevel'](...)`), not prose.
//
// What this still cannot catch (residual limits, stated honestly):
//   - Any dynamic construction that only assembles the property name at
//     runtime — e.g. `chrome.storage[['l','o','c','a','l'].join('')]`,
//     `chrome.storage[getAreaName()]`, or reflection via
//     `Reflect.get(chrome.storage, 'local')`. Defeating the guard this way
//     requires a deliberate, visible act, not an innocent rename — which is
//     the bar this guard is trying to hold, not "catch every conceivable
//     dynamic construction" (impossible without a real type-flow analysis).
//   - Code inside a template-literal `${...}` interpolation: `stripNoise`
//     treats an entire template literal (backtick to matching backtick) as
//     an opaque string span, so a chrome.storage access hidden inside a
//     `${...}` expression is not scanned. Not a realistic way to write this
//     code by accident.
//   - A second alias chain longer than one hop (e.g. `const a = s; const b =
//     a; b.local`) — only a direct alias of `chrome.storage` (or of
//     `chrome.storage.local` itself) is tracked, not alias-of-an-alias.
//   - `chrome-mock.ts` (`apps/extension/src/test/chrome-mock.ts`) is
//     excluded from every check in this file, by exact path — it legitimately
//     *defines* a `setAccessLevel` method and fake `session`/`local` storage
//     areas for tests to use, and none of that is a real `chrome.storage`
//     access. The exclusion is a single hardcoded path, not a glob, so it
//     can't accidentally swallow a real violation living in some other test
//     file.
//
// See `scripts/guard-storage.test.mjs` for a fixture-driven self-test that
// exercises this file's own detection logic against each of the bypass
// spellings above (run it with `node --test scripts/guard-storage.test.mjs`).

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_EXTENSIONS = /\.(ts|tsx|js|jsx|mts|cts)$/;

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

/** The one file allowed to reference `chrome.storage.local`, repo-relative, posix-separated. */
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

/**
 * Blank out `//` line comments, `/* *\/` block comments, and quoted-string
 * *contents* (single, double, and template-literal strings alike), while
 * preserving line numbers (every stripped character that isn't a newline
 * becomes a single space) so later `lineNumberAt` calls stay accurate.
 *
 * Two exceptions, where a quoted string is left untouched because it's code
 * this guard needs to see rather than prose:
 *   - immediately preceded (ignoring whitespace) by `[` — a computed-member
 *     bracket (`chrome.storage['local']`, `x['setAccessLevel'](...)`);
 *   - immediately preceded by the word `from` — an import/re-export module
 *     specifier (`import { x } from './session.js'`), needed by the
 *     library.ts-imports-from-session.ts check.
 * See this file's header for the residual limits this implies.
 */
export function stripNoise(source) {
  const out = [];
  const n = source.length;
  let i = 0;

  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];

    // Line comment. Every stripped source character (including the `//`
    // itself) becomes one output character — `clean` must stay exactly the
    // same length as `source`, character-for-character, or match indices
    // found in `clean` would point at the wrong offset in `source` when
    // computing line numbers.
    if (ch === '/' && next === '/') {
      while (i < n && source[i] !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }

    // Block comment — same one-output-character-per-source-character rule,
    // including the opening `/*` and closing `*/` delimiters themselves.
    if (ch === '/' && next === '*') {
      out.push(' ', ' ');
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        out.push(source[i] === '\n' ? '\n' : ' ');
        i++;
      }
      if (i < n) {
        out.push(' ', ' '); // the closing `*/`
        i += 2;
      }
      continue;
    }

    // Quoted string (single, double, or template literal).
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      let j = out.length - 1;
      while (j >= 0 && (out[j] === ' ' || out[j] === '\n' || out[j] === '\t')) j--;
      const tail = out.slice(Math.max(0, j - 40), j + 1).join('');
      const preserve = /\[$/.test(tail) || /\bfrom$/.test(tail);

      const start = i;
      i++;
      while (i < n && source[i] !== quote) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        i++;
      }
      i = Math.min(i + 1, n); // consume closing quote, if any

      const raw = source.slice(start, i);
      if (preserve) {
        out.push(raw);
      } else {
        for (const rawCh of raw) out.push(rawCh === '\n' ? '\n' : ' ');
      }
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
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

/** Directories scanned, repo-relative, posix-separated — see header for why `packages/` is included now. */
export const SCAN_DIR_NAMES = ['apps/extension/src', 'apps/extension/entrypoints', 'packages'];

function collectScanFiles(repoRoot) {
  const files = [];
  for (const dirName of SCAN_DIR_NAMES) walk(join(repoRoot, ...dirName.split('/')), files);
  return files;
}

// ---------------------------------------------------------------------------
// setAccessLevel — any spelling, anywhere.
// ---------------------------------------------------------------------------

// Matches a real invocation via a leading dot (`x.setAccessLevel(...)`, for
// any receiver `x` — deliberately receiver-agnostic, so an aliased
// `chrome.storage.session` still gets caught) or via computed-member bracket
// call syntax (`x['setAccessLevel'](...)`). The leading-dot/bracket-call
// requirement (not just the bare word) is what lets `chrome-mock.ts`'s own
// method *definition* (`async setAccessLevel() {`, no leading dot) go
// unflagged — though that file is excluded by path anyway (see header).
const SET_ACCESS_LEVEL_PATTERN = /\.\s*setAccessLevel\s*\(|\[\s*(['"])setAccessLevel\1\s*\]\s*\(/g;

function findSetAccessLevelViolations(clean) {
  const indices = [];
  SET_ACCESS_LEVEL_PATTERN.lastIndex = 0;
  for (
    let match = SET_ACCESS_LEVEL_PATTERN.exec(clean);
    match !== null;
    match = SET_ACCESS_LEVEL_PATTERN.exec(clean)
  ) {
    indices.push(match.index);
  }
  return indices;
}

// ---------------------------------------------------------------------------
// chrome.storage.local — structural reference detection.
// ---------------------------------------------------------------------------

// The four dot/bracket combinations for `chrome.storage.local` itself. This
// also catches `const area = chrome.storage.local;` at the declaration
// line — no separate alias-tracking is needed for that case, since the
// declaration's own right-hand side already contains one of these patterns.
const DIRECT_LOCAL_PATTERNS = [
  /\bchrome\s*\.\s*storage\s*\.\s*local\b/g,
  /\bchrome\s*\.\s*storage\s*\[\s*(['"])local\1\s*\]/g,
  /\bchrome\s*\[\s*(['"])storage\1\s*\]\s*\.\s*local\b/g,
  /\bchrome\s*\[\s*(['"])storage\1\s*\]\s*\[\s*(['"])local\2\s*\]/g,
];

// Aliasing the *whole* `chrome.storage` object to a local variable —
// `const s = chrome.storage;` — followed elsewhere by `s.local`/`s['local']`.
// The negative lookahead requires the assignment to stop at `chrome.storage`
// (not chain into `.local` itself, which DIRECT_LOCAL_PATTERNS above already
// covers).
const WHOLE_STORAGE_ALIAS_PATTERNS = [
  /\b(?:const|let|var)\s+(\w+)\s*=\s*chrome\s*\.\s*storage\b(?!\s*[.[])/g,
  /\b(?:const|let|var)\s+(\w+)\s*=\s*chrome\s*\[\s*(['"])storage\2\s*\]\b(?!\s*[.[])/g,
];

// Destructuring `local` (optionally renamed) straight off `chrome.storage` —
// `const { local } = chrome.storage;` or `const { local: area } = ...`. The
// destructured binding *is* the local storage area, so this is flagged at
// the declaration itself; no further alias-tracking needed.
const DESTRUCTURE_STORAGE_PATTERNS = [
  /\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*chrome\s*\.\s*storage\b/g,
  /\b(?:const|let|var)\s*\{([^{}]*)\}\s*=\s*chrome\s*\[\s*(['"])storage\2\s*\]\b/g,
];

const DESTRUCTURED_LOCAL_KEY_PATTERN = /\blocal\b/;

/**
 * Find every index in `clean` where `chrome.storage.local` is structurally
 * referenced — directly, via a one-hop alias of `chrome.storage`, or via a
 * destructure that pulls `local` off `chrome.storage`. Returns a sorted,
 * deduplicated list of character indices.
 */
function findLocalReferenceIndices(clean) {
  const indices = new Set();

  for (const pattern of DIRECT_LOCAL_PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(clean); match !== null; match = pattern.exec(clean)) {
      indices.add(match.index);
    }
  }

  const wholeStorageAliases = [];
  for (const pattern of WHOLE_STORAGE_ALIAS_PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(clean); match !== null; match = pattern.exec(clean)) {
      wholeStorageAliases.push(match[1]);
    }
  }
  for (const alias of wholeStorageAliases) {
    const escaped = escapeRegExp(alias);
    const aliasPatterns = [
      new RegExp(`\\b${escaped}\\s*\\.\\s*local\\b`, 'g'),
      new RegExp(`\\b${escaped}\\s*\\[\\s*(['"])local\\1\\s*\\]`, 'g'),
    ];
    for (const pattern of aliasPatterns) {
      for (let match = pattern.exec(clean); match !== null; match = pattern.exec(clean)) {
        indices.add(match.index);
      }
    }
  }

  for (const pattern of DESTRUCTURE_STORAGE_PATTERNS) {
    pattern.lastIndex = 0;
    for (let match = pattern.exec(clean); match !== null; match = pattern.exec(clean)) {
      if (DESTRUCTURED_LOCAL_KEY_PATTERN.test(match[1])) {
        indices.add(match.index);
      }
    }
  }

  return [...indices].sort((a, b) => a - b);
}

// ---------------------------------------------------------------------------
// library.ts must not import from storage/session.ts.
// ---------------------------------------------------------------------------

const IMPORT_OR_REEXPORT_PATTERN = /(?:import|export)\s+[^;]*?\bfrom\s*(['"])([^'"]+)\1/g;

function findSessionImportIndices(clean) {
  const indices = [];
  IMPORT_OR_REEXPORT_PATTERN.lastIndex = 0;
  for (
    let match = IMPORT_OR_REEXPORT_PATTERN.exec(clean);
    match !== null;
    match = IMPORT_OR_REEXPORT_PATTERN.exec(clean)
  ) {
    const specifier = match[2];
    const basename = specifier.replace(/\.js$/, '').split('/').pop();
    if (basename === 'session') indices.push(match.index);
  }
  return indices;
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
 * @param {string} repoRoot
 * @returns {{ file: string; line: number; rule: string; detail: string }[]}
 */
export function scanRepo(repoRoot) {
  const violations = [];

  for (const fullPath of collectScanFiles(repoRoot)) {
    const relPath = toPosixRelative(repoRoot, fullPath);
    if (EXCLUDED_PATHS.has(relPath)) continue;

    const raw = readFileSync(fullPath, 'utf8');
    const clean = stripNoise(raw);

    for (const index of findSetAccessLevelViolations(clean)) {
      violations.push({
        file: relPath,
        line: lineNumberAt(raw, index),
        rule: 'set-access-level',
        detail:
          'setAccessLevel must never be called — session storage must stay at its default TRUSTED_CONTEXTS access level',
      });
    }

    if (relPath !== ALLOWED_LOCAL_PATH) {
      for (const index of findLocalReferenceIndices(clean)) {
        violations.push({
          file: relPath,
          line: lineNumberAt(raw, index),
          rule: 'local-outside-library',
          detail: `chrome.storage.local may only be referenced in ${ALLOWED_LOCAL_PATH} — font bytes must only ever be written to chrome.storage.session`,
        });
      }
    }

    if (relPath === ALLOWED_LOCAL_PATH) {
      for (const index of findSessionImportIndices(clean)) {
        violations.push({
          file: relPath,
          line: lineNumberAt(raw, index),
          rule: 'session-import-in-library',
          detail:
            'library.ts must not import anything from storage/session.ts — the one module allowed to touch chrome.storage.local must not become a route for laundering byte-carrying values into it',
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
    'guard-storage: OK — chrome.storage.local is referenced only in library.ts, library.ts imports nothing from storage/session.ts, and setAccessLevel is never called',
  );
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) main();
