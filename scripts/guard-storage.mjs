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
// *unless* the string is immediately preceded by a computed-member `[` or
// the word `from` — which is exactly the case where a quoted string is
// itself part of the code being scanned for (`chrome.storage['local']`,
// `foo['setAccessLevel'](...)`, an import specifier), not prose.
//
// ---------------------------------------------------------------------------
// Fix round 2 (M1-5 review, second pass): round 1's own `stripNoise` had a
// Critical bug. It had no concept of a regex literal, so a `'`/`"` inside
// one — most innocuously the extremely common `/['"]/` or an apostrophe
// like `/can't/` — made the scanner believe a string had just opened. It
// then scanned forward for a matching quote, never found one, and blanked
// *every remaining character to end of file* as "string content." A
// reviewer reproduced the original P0 bypass hidden this way: one harmless
// regex line above a real `session` → `local` swap on `putFontAsset` made
// `scanRepo()` return zero violations. No deliberate act was required —
// any ordinary future regex containing a quote character, anywhere earlier
// in a file, silently disabled the guard for the rest of that file. That
// is a guard failing *open*, which is the worst possible failure mode for
// a privacy guard, so three things changed:
//
//   1. A `'`/`"` string can no longer swallow past its own line. Real JS
//      string literals can't contain a raw newline, so `stripNoise` now
//      looks for the closing quote only up to the next `\n`; if it isn't
//      there, the character was never a string start in the first place —
//      it's left as ordinary text and scanning continues normally. This
//      alone bounds the worst case to "misreads part of one line," never
//      "loses the rest of the file." Template literals (backtick) *can*
//      span lines and are handled as their own case below.
//   2. `stripNoise` now recognises an obvious regex-literal start — a `/`
//      where a value is expected: after `=`, `(`, `,`, `[`, `:`, `return`,
//      `&&`, `||`, `!`, or at the start of a line — and copies it through
//      verbatim up to its closing unescaped `/` (honouring `[...]`
//      character classes), so the quote characters inside never reach the
//      string-handling code at all. This is deliberately heuristic (a `/`
//      after an identifier or `)` is left as division, the far more common
//      case); when unsure, it falls through to ordinary-character handling
//      rather than guessing wrong in the unsafe direction. Between this and
//      (1), a stray quote inside a regex can no longer eat any code at all
//      in the common cases, and is bounded to its own line even in the
//      contrived cases neither heuristic recognises.
//   3. `stripNoise` now fails closed instead of open: if it reaches
//      end-of-file inside an unterminated template literal or block
//      comment — a construct it cannot safely resolve — it throws
//      `GuardAnalysisError` naming the file and starting line, which `main`
//      turns into a non-zero exit and a "cannot safely analyse, refusing to
//      pass" message instead of silently reporting whatever partial scan it
//      managed. See `scripts/guard-storage.test.mjs` for the fixtures that
//      pin both the regex-literal fix and the fail-closed behaviour down.
//
// A simpler alternative was considered and rejected: deleting the
// string-stripper entirely and scanning raw source (accepting that a
// string that literally contains "chrome.storage.local" would flag as a
// false positive for a human to glance at). That *is* simpler and would
// have been preferred per this guard's own bias toward the safer design —
// but it isn't safe against the real tree: `storage/session.test.ts` and
// `storage/library.test.ts` both have test descriptions whose prose
// mentions the other file's forbidden API by name (e.g. "writes only to
// chrome.storage.local, never chrome.storage.session"), which would
// self-trigger `local-outside-library` in files that do nothing wrong. So
// the stripper stays, hardened as described above, rather than removed.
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
//   - The regex-literal heuristic is position-based only, looking at the
//     single preceding significant character; a same-line construction
//     that pairs an odd number of quote characters across a regex literal
//     and adjacent real code in a way the heuristic doesn't recognise could
//     still misparse that one line (never more than that line — see fix
//     round 2 point 1 above). This requires a contrived, deliberate
//     same-line construction, not an innocent edit.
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
 * Thrown by `stripNoise` when it reaches end-of-file inside a construct it
 * cannot safely resolve (an unterminated template literal or block
 * comment). This is this guard's fail-closed mechanism (see header, "Fix
 * round 2"): when the scanner can't confidently tell what the rest of a
 * file contains, that must be a hard error a human sees, never a silent
 * "here's what we managed to scan" fallback. `main` catches this and exits
 * non-zero; `scanRepo` re-throws it with the offending file's repo-relative
 * path prefixed onto the message.
 */
export class GuardAnalysisError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GuardAnalysisError';
  }
}

/**
 * Best-effort test for "the `/` about to be scanned starts a regex
 * literal, not a division operator." Looks only at the single significant
 * character already emitted just before it (or "start of line"/"start of
 * file"), per the position list in this file's header (Fix round 2, point
 * 2). Deliberately cheap and deliberately biased toward false negatives:
 * missing a real regex literal here just means its quote characters fall
 * through to the ordinary line-bounded string handling below, which by
 * itself can never swallow more than the rest of that one line — so
 * getting this wrong is safe in both directions.
 */
function isRegexLiteralPosition(out) {
  let j = out.length - 1;
  while (j >= 0 && (out[j] === ' ' || out[j] === '\t')) j--;
  if (j < 0 || out[j] === '\n') return true; // start of file or start of line
  const ch = out[j];
  if (ch === '=' || ch === '(' || ch === ',' || ch === '[' || ch === ':' || ch === '!') return true;
  if (ch === '&' && out[j - 1] === '&') return true;
  if (ch === '|' && out[j - 1] === '|') return true;
  const tail = out.slice(Math.max(0, j - 6), j + 1).join('');
  return /\breturn$/.test(tail);
}

/**
 * Blank out `//` line comments and `/* *\/` block comments entirely, and
 * blank quoted-string *contents* (single- and double-quoted strings, and
 * template literals), while preserving line numbers (every stripped
 * character that isn't a newline becomes a single space) so later
 * `lineNumberAt` calls stay accurate.
 *
 * Three cases get special handling, in this order, before a character is
 * treated as an ordinary single- or double-quoted string:
 *   - An obvious regex-literal start (`isRegexLiteralPosition`, above) is
 *     copied through verbatim to its closing unescaped `/` (honouring
 *     `[...]` character classes), so a quote *inside* the regex — the
 *     round-1 bypass (`/can't/`, `/['"]/`) — never reaches the
 *     string-handling code below at all.
 *   - A single/double-quoted string's closing quote is searched for only
 *     up to the next `\n`. Real JS strings can't contain a raw newline, so
 *     if the quote doesn't close on the same line, it was never a string
 *     start in the first place — the character is left as ordinary text
 *     and scanning continues normally from the next character. This is
 *     what stops an unrecognised regex-literal quote from swallowing past
 *     end of line, belt-and-braces with the point above.
 *   - A template literal (backtick) *can* span multiple lines, so it's
 *     scanned to its closing backtick with no line bound — but reaching
 *     end-of-file first throws `GuardAnalysisError` (fail closed) rather
 *     than silently truncating.
 *
 * A quoted string is preserved untouched (not blanked) when it's code this
 * guard needs to see rather than prose:
 *   - immediately preceded (ignoring whitespace) by a computed-member `[`
 *     — `chrome.storage['local']`, `x['setAccessLevel'](...)` — but only
 *     when that `[` is itself immediately preceded by an identifier
 *     character or `)`/`]` (i.e. it can plausibly be the object of a
 *     subscript). A `[` that opens a plain array literal instead
 *     (`['chrome', 'storage', 'local']`) doesn't match, so its elements are
 *     treated as ordinary strings — tightened from fix round 1 per the
 *     M1-5 review's Minor: not exploitable either way (the structural
 *     patterns below still require the literal `chrome`/`storage` tokens
 *     regardless), but no reason to leave it silently imprecise once
 *     noticed;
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
    // Fail closed (Fix round 2) if `*/` never arrives.
    if (ch === '/' && next === '*') {
      const startLine = lineNumberAt(source, i);
      out.push(' ', ' ');
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        out.push(source[i] === '\n' ? '\n' : ' ');
        i++;
      }
      if (i >= n) {
        throw new GuardAnalysisError(
          `unterminated block comment starting at line ${startLine} — cannot safely analyse, refusing to pass`,
        );
      }
      out.push(' ', ' '); // the closing `*/`
      i += 2;
      continue;
    }

    // Regex literal (Fix round 2, point 2) — attempted only where a value
    // is expected, and only committed to if a closing `/` is actually
    // found before end of line. Passed through verbatim (not blanked):
    // there's nothing unsafe about leaving a regex's own text visible, and
    // doing so avoids re-processing the quote characters it may contain.
    if (ch === '/' && next !== '/' && next !== '*' && isRegexLiteralPosition(out)) {
      let k = i + 1;
      let inClass = false;
      let closed = false;
      while (k < n && source[k] !== '\n') {
        if (source[k] === '\\') {
          k += 2;
          continue;
        }
        if (source[k] === '[') inClass = true;
        else if (source[k] === ']') inClass = false;
        else if (source[k] === '/' && !inClass) {
          closed = true;
          break;
        }
        k++;
      }
      if (closed) {
        let end = k + 1;
        while (end < n && /[a-zA-Z]/.test(source[end])) end++; // trailing flags, e.g. /x/gi
        for (let m = i; m < end; m++) out.push(source[m]);
        i = end;
        continue;
      }
      // Not resolvable as a regex literal on this line — fall through and
      // let `/` (and whatever follows) be handled as ordinary text below.
    }

    // Single/double-quoted string — bounded to the current line (Fix round
    // 2, point 1). See this function's JSDoc for why.
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let k = i + 1;
      let closed = false;
      while (k < n && source[k] !== '\n') {
        if (source[k] === '\\') {
          k += 2;
          continue;
        }
        if (source[k] === quote) {
          closed = true;
          break;
        }
        k++;
      }

      if (!closed) {
        // Not a string start after all — leave this one character as
        // ordinary text and let the main loop re-evaluate from the next
        // character normally (it might itself open a comment, a regex, or
        // nothing special at all).
        out.push(ch);
        i++;
        continue;
      }

      let j = out.length - 1;
      while (j >= 0 && (out[j] === ' ' || out[j] === '\n' || out[j] === '\t')) j--;
      const tail = out.slice(Math.max(0, j - 40), j + 1).join('');
      const preserveBracket = /[A-Za-z0-9_$)\]]\s*\[$/.test(tail);
      const preserve = preserveBracket || /\bfrom$/.test(tail);

      const end = k + 1; // include the closing quote
      const raw = source.slice(i, end);
      if (preserve) {
        out.push(raw);
      } else {
        for (let m = 0; m < raw.length; m++) out.push(' '); // raw contains no '\n' — scan above stops at the first one
      }
      i = end;
      continue;
    }

    // Template literal — unlike `'`/`"` above, this CAN legitimately span
    // multiple lines, so it's scanned with no line bound. Fail closed (Fix
    // round 2) if the closing backtick never arrives, rather than treating
    // the rest of the file as string contents.
    if (ch === '`') {
      const startLine = lineNumberAt(source, i);
      let k = i + 1;
      let closed = false;
      while (k < n) {
        if (source[k] === '\\') {
          k += 2;
          continue;
        }
        if (source[k] === '`') {
          closed = true;
          break;
        }
        k++;
      }
      if (!closed) {
        throw new GuardAnalysisError(
          `unterminated template literal starting at line ${startLine} — cannot safely analyse, refusing to pass`,
        );
      }
      const end = k + 1;
      const raw = source.slice(i, end);
      for (const rawCh of raw) out.push(rawCh === '\n' ? '\n' : ' ');
      i = end;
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
    let clean;
    try {
      clean = stripNoise(raw);
    } catch (err) {
      if (err instanceof GuardAnalysisError) {
        throw new GuardAnalysisError(`${relPath}: ${err.message}`);
      }
      throw err;
    }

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

  let violations;
  try {
    violations = scanRepo(repoRoot);
  } catch (err) {
    if (err instanceof GuardAnalysisError) {
      console.error('guard-storage: FAILED');
      console.error(`  ${err.message}`);
      process.exit(1);
    }
    throw err;
  }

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
