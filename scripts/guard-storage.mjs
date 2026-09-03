#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Guards the M1-5 storage split (design doc §7.2/§8's threat table, SPEC
// P0-5): font bytes must only ever be written to `chrome.storage.session`,
// never `chrome.storage.local`, and `chrome.storage.session.setAccessLevel`
// must never be called — that call is what would move session storage away
// from its default `TRUSTED_CONTEXTS` access level, which is the entire
// mechanism behind "a content script cannot read font bytes back out."
//
// Two independent checks, both real scans over file contents (not lint
// rules someone can silence), mirroring scripts/guard-core-*.mjs's own
// style and its own disclaimer: this is a plain-text scan, not a JS parser.
//
//   1. setAccessLevel — flag any `.setAccessLevel(` call anywhere under the
//      scanned directories. The leading-dot requirement is deliberate: it
//      matches a real invocation (`chrome.storage.session.setAccessLevel(...)`,
//      or the same call through a locally-aliased storage area) without
//      also flagging a *definition* of a same-named method — the test
//      suite's fake chrome (apps/extension/src/test/chrome-mock.ts)
//      legitimately defines a `setAccessLevel` method on its mock storage
//      area so tests can assert it is never called for real; that
//      definition has no leading dot and is correctly left alone.
//
//   2. Bytes into `local.set(...)` — flag any `local.set(` call (matching
//      `chrome.storage.local.set(...)`, a locally-aliased `local.set(...)`,
//      etc.) whose argument expression contains a token that denotes actual
//      byte content (`bytes`, `Uint8Array`, `ArrayBuffer`, `base64`,
//      `data:`, or `btoa(`). Calling `local.set(...)` at all is completely
//      normal — `storage/library.ts` does it constantly, to persist capture
//      metadata — so only the *argument's own content* is scanned, not the
//      call site itself. This is exactly what SPEC P0-5 requires: metadata
//      in `local`, never bytes.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(scriptDir, '..');
const scanDirs = [
  join(repoRoot, 'apps/extension/src'),
  join(repoRoot, 'apps/extension/entrypoints'),
];

const SOURCE_EXTENSIONS = /\.(ts|tsx|js|jsx|mts|cts)$/;

/** @type {{ file: string; line: number; detail: string }[]} */
const setAccessLevelViolations = [];
/** @type {{ file: string; line: number; detail: string }[]} */
const bytesToLocalViolations = [];

const SET_ACCESS_LEVEL_PATTERN = /\.setAccessLevel\s*\(/g;
const LOCAL_SET_CALL_PATTERN = /\blocal\s*\.\s*set\s*\(/g;
const BYTE_TOKEN_PATTERN = /\b(bytes|Uint8Array|ArrayBuffer|base64)\b|data:|btoa\s*\(/i;

function lineNumberAt(contents, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (contents[i] === '\n') line++;
  }
  return line;
}

/**
 * Given `contents` and the index of the `(` that opens a call's argument
 * list, return the substring between that `(` and its matching `)`. A
 * simple depth counter, not a real parser — sufficient for flagging
 * suspicious tokens in argument text, per this file's own header note.
 */
function extractCallArguments(contents, openParenIndex) {
  let depth = 0;
  for (let i = openParenIndex; i < contents.length; i++) {
    const ch = contents[i];
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return contents.slice(openParenIndex + 1, i);
    }
  }
  // Unbalanced — return the rest of the file so a caller still has
  // something to check rather than throwing.
  return contents.slice(openParenIndex + 1);
}

function scanFile(fullPath, relPath) {
  const contents = readFileSync(fullPath, 'utf8');

  SET_ACCESS_LEVEL_PATTERN.lastIndex = 0;
  for (
    let match = SET_ACCESS_LEVEL_PATTERN.exec(contents);
    match !== null;
    match = SET_ACCESS_LEVEL_PATTERN.exec(contents)
  ) {
    setAccessLevelViolations.push({
      file: relPath,
      line: lineNumberAt(contents, match.index),
      detail:
        'setAccessLevel must never be called — session storage must stay at its default TRUSTED_CONTEXTS access level',
    });
  }

  LOCAL_SET_CALL_PATTERN.lastIndex = 0;
  for (
    let match = LOCAL_SET_CALL_PATTERN.exec(contents);
    match !== null;
    match = LOCAL_SET_CALL_PATTERN.exec(contents)
  ) {
    const openParenIndex = match.index + match[0].length - 1;
    const args = extractCallArguments(contents, openParenIndex);
    const byteMatch = BYTE_TOKEN_PATTERN.exec(args);
    if (byteMatch) {
      bytesToLocalViolations.push({
        file: relPath,
        line: lineNumberAt(contents, match.index),
        detail: `local.set(...) argument contains "${byteMatch[0]}" — font bytes must only ever be written to chrome.storage.session, never chrome.storage.local`,
      });
    }
  }
}

function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      walk(fullPath);
      continue;
    }
    if (!stat.isFile() || !SOURCE_EXTENSIONS.test(entry)) continue;
    scanFile(fullPath, fullPath.replace(`${repoRoot}/`, ''));
  }
}

for (const dir of scanDirs) walk(dir);

const violations = [...bytesToLocalViolations, ...setAccessLevelViolations];

if (violations.length > 0) {
  console.error('guard-storage: FAILED');
  if (bytesToLocalViolations.length > 0) {
    console.error(`${bytesToLocalViolations.length} font-bytes-into-local.set(...) violation(s):`);
    for (const v of bytesToLocalViolations) {
      console.error(`  ${v.file}:${v.line}: ${v.detail}`);
    }
  }
  if (setAccessLevelViolations.length > 0) {
    console.error(`${setAccessLevelViolations.length} setAccessLevel call(s) found:`);
    for (const v of setAccessLevelViolations) {
      console.error(`  ${v.file}:${v.line}: ${v.detail}`);
    }
  }
  process.exit(1);
}

console.log(
  'guard-storage: OK — no font bytes written to chrome.storage.local, and setAccessLevel is never called',
);
