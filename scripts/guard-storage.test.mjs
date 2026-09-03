#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Fixture-driven self-test for scripts/guard-storage.mjs — makes the guard's
// own detection logic testable, per the M1-5 "Fix round 1" review: the guard
// bites the reviewer's real bypass now, but that alone doesn't prove the
// *other* realistic spellings are caught, or that legitimate prose/library.ts
// usage stays clean. This file builds small fixture repos on disk (each just
// the handful of files a given case needs, under `os.tmpdir()`) and calls
// `scanRepo` directly against them — no need to spawn a child process or
// touch the real repo tree.
//
// Uses only Node built-ins (`node:test`, `node:assert/strict`, `node:fs`,
// `node:os`, `node:path`) — no test framework dependency, consistent with
// this project's zero-runtime-deps guards.
//
// Run with: node --test scripts/guard-storage.test.mjs
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { after, describe, it } from 'node:test';
import { ALLOWED_LOCAL_PATH, GuardAnalysisError, scanRepo, stripNoise } from './guard-storage.mjs';

const tempRoots = [];

/**
 * Build a throwaway fixture repo containing exactly `files`
 * (`{ 'apps/extension/src/storage/session.ts': '...contents...' }`), scan
 * it, and return the violations. The temp dir is tracked for cleanup in the
 * suite's `after` hook rather than deleted per-test, so a failing assertion
 * doesn't leak into a half-cleaned-up state during debugging.
 *
 * @param {Record<string, string>} files
 */
function scanFixture(files) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'guard-storage-fixture-'));
  tempRoots.push(repoRoot);
  for (const [relPath, contents] of Object.entries(files)) {
    const fullPath = join(repoRoot, ...relPath.split('/'));
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, contents, 'utf8');
  }
  return scanRepo(repoRoot);
}

after(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function violationsFor(violations, relPath) {
  return violations.filter((v) => v.file === relPath.split(sep).join('/'));
}

// ---------------------------------------------------------------------------
// The seven bypass spellings the M1-5 review demanded coverage for.
// ---------------------------------------------------------------------------

describe('chrome.storage.local — the seven bypass spellings are all caught', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  it('1. chrome.storage.local.set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `export async function putFontAsset(asset) {
  await chrome.storage.local.set({ [asset.fontId]: asset });
}`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'local-outside-library');
    assert.equal(hits[0].line, 2);
  });

  it("2a. chrome.storage['local'].set(...)", () => {
    const violations = scanFixture({
      [SESSION_PATH]: `await chrome.storage['local'].set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('2b. chrome.storage["local"].set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `await chrome.storage["local"].set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('3. const { local } = chrome.storage; local.set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const { local } = chrome.storage;
local.set({ x: 1 });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 1); // flagged at the destructure itself
  });

  it('4. const s = chrome.storage; s.local.set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const s = chrome.storage;
s.local.set({ x: 1 });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 2); // flagged where the alias is actually used
  });

  it('5. const area = chrome.storage.local; area.set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const area = chrome.storage.local;
area.set({ x: 1 });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 1); // the declaration itself already spells out chrome.storage.local
  });

  it("6. chrome.storage.session['setAccessLevel'](...)", () => {
    const violations = scanFixture({
      [SESSION_PATH]: `await chrome.storage.session['setAccessLevel']({ accessLevel: 'x' });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'set-access-level');
  });

  it('7. const sess = chrome.storage.session; sess.setAccessLevel(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const sess = chrome.storage.session;
sess.setAccessLevel({ accessLevel: 'x' });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'set-access-level');
    assert.equal(hits[0].line, 2);
  });
});

// ---------------------------------------------------------------------------
// Rule 2: library.ts must not import from storage/session.ts.
// ---------------------------------------------------------------------------

describe('library.ts must not import from storage/session.ts', () => {
  it('flags a relative import of a byte-carrying symbol', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `import { putFontAsset } from './session.js';
export async function saveCapture() {
  await chrome.storage.local.set({ x: 1 });
}`,
    });
    const hits = violationsFor(violations, ALLOWED_LOCAL_PATH);
    assert.equal(hits.filter((v) => v.rule === 'session-import-in-library').length, 1);
  });

  it('does not flag an import from an unrelated module', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `import { parseCapture } from '@typeover/core';
export async function saveCapture() {
  await chrome.storage.local.set({ x: 1 });
}`,
    });
    assert.equal(
      violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
        (v) => v.rule === 'session-import-in-library',
      ).length,
      0,
    );
  });
});

// ---------------------------------------------------------------------------
// Legitimate usage in library.ts must stay clean.
// ---------------------------------------------------------------------------

describe('legitimate chrome.storage.local usage in library.ts is not flagged', () => {
  it('a plain get/set in library.ts produces no violations', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `export async function readState() {
  const result = await chrome.storage.local.get('typeover.library');
  return result;
}
export async function writeState(state) {
  await chrome.storage.local.set({ 'typeover.library': state });
}`,
    });
    assert.deepEqual(violations, []);
  });
});

// ---------------------------------------------------------------------------
// Documentation prose must not trip the guard — this is the regression the
// old lexical check never had to worry about, but a naive "scan raw text for
// the substring chrome.storage.local" rewrite of the structural rule would
// fail on the project's own real comments and test descriptions.
// ---------------------------------------------------------------------------

describe('comments and prose strings mentioning chrome.storage.local do not trip the guard', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  it('a line comment mentioning chrome.storage.local is ignored', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `// Font bytes must live in chrome.storage.session, never chrome.storage.local.
export async function putFontAsset(asset) {
  await chrome.storage.session.set({ x: asset });
}`,
    });
    assert.deepEqual(violations, []);
  });

  it('a block comment mentioning chrome.storage.local is ignored', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `/**
 * Store bytes. Only ever writes to chrome.storage.session, in
 * \`chrome.storage.local\`, and never the bytes themselves.
 */
export async function putFontAsset(asset) {
  await chrome.storage.session.set({ x: asset });
}`,
    });
    assert.deepEqual(violations, []);
  });

  it('a test description string mentioning chrome.storage.local is ignored', () => {
    const violations = scanFixture({
      'apps/extension/src/storage/session.test.ts': `describe('session', () => {
  it('writes font assets only to chrome.storage.session, never chrome.storage.local', async () => {
    await chrome.storage.session.set({ x: 1 });
  });
});`,
    });
    assert.deepEqual(violations, []);
  });

  it('still catches a real violation on the very next line after such a comment', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `// Font bytes must live in chrome.storage.session, never chrome.storage.local.
export async function putFontAsset(asset) {
  await chrome.storage.local.set({ x: asset });
}`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 3);
  });
});

// ---------------------------------------------------------------------------
// setAccessLevel — definitions vs. calls.
// ---------------------------------------------------------------------------

describe('setAccessLevel', () => {
  it('a method definition (no leading dot) is not flagged', () => {
    const violations = scanFixture({
      'apps/extension/src/test/some-other-mock.ts': `const area = {
  async setAccessLevel() {
    calls += 1;
  },
};`,
    });
    assert.deepEqual(violations, []);
  });

  it('a plain call is flagged regardless of receiver name', () => {
    const violations = scanFixture({
      'apps/extension/src/storage/session.ts': `await weirdAliasName.setAccessLevel({ accessLevel: 'x' });`,
    });
    assert.equal(violations.length, 1);
    assert.equal(violations[0].rule, 'set-access-level');
  });
});

// ---------------------------------------------------------------------------
// chrome-mock.ts is excluded by exact path, narrowly.
// ---------------------------------------------------------------------------

describe('chrome-mock.ts is excluded from every check, by exact path', () => {
  const MOCK_PATH = 'apps/extension/src/test/chrome-mock.ts';

  it('a violating construct inside chrome-mock.ts is ignored', () => {
    const violations = scanFixture({
      [MOCK_PATH]: `export function installFakeChrome() {
  chrome.storage.local.set({ x: 1 }); // would violate if this file weren't excluded
  chrome.storage.session.setAccessLevel({ accessLevel: 'x' }); // same
}`,
    });
    assert.deepEqual(violations, []);
  });

  it('the same construct in a different file under src/test is still caught', () => {
    const violations = scanFixture({
      'apps/extension/src/test/other-helper.ts': `chrome.storage.local.set({ x: 1 });`,
    });
    assert.equal(violations.length, 1);
  });
});

// ---------------------------------------------------------------------------
// packages/ is scanned too, not just apps/extension.
// ---------------------------------------------------------------------------

describe('packages/ is scanned', () => {
  it('a violation inside packages/core/src is caught', () => {
    const violations = scanFixture({
      'packages/core/src/oops.ts': `chrome.storage.local.set({ x: 1 });`,
    });
    assert.equal(violations.length, 1);
    assert.equal(violations[0].file, 'packages/core/src/oops.ts');
  });
});

// ---------------------------------------------------------------------------
// Fix round 2 regression: a quote-bearing regex literal must never let
// stripNoise swallow the rest of the file. This is the reviewer's exact
// reproduction of the round-1 Critical bypass — a fixture with an
// innocuous regex line (containing an unpaired quote) above a real
// `chrome.storage.local.set(...)` violation used to make `scanRepo()`
// return zero violations. It must not, ever again.
// ---------------------------------------------------------------------------

describe('fix round 2: a quote-bearing regex literal does not hide a later violation', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  it("an apostrophe inside /can't/ does not swallow the rest of the file", () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const apostropheRe = /can't/;
export async function putFontAsset(asset) {
  await chrome.storage.local.set({ [asset.fontId]: asset });
}`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'local-outside-library');
    assert.equal(hits[0].line, 3);
  });

  it('the input-sanitisation idiom /[\'"]/ does not swallow the rest of the file', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const quoteRe = /['"]/;
export async function putFontAsset(asset) {
  await chrome.storage.local.set({ [asset.fontId]: asset });
}`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'local-outside-library');
    assert.equal(hits[0].line, 3);
  });

  it('the exact reviewer reproduction: both regexes together, then the swapped call', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `// sanitisation helpers used elsewhere in this module
const apostropheRe = /can't/;
const quoteRe = /['"]/;

export async function putFontAsset(asset) {
  // BUG (simulated): should be chrome.storage.session
  await chrome.storage.local.set({ [asset.fontId]: asset });
}`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'local-outside-library');
  });
});

// ---------------------------------------------------------------------------
// Fix round 2: fail closed on anything stripNoise cannot safely resolve,
// rather than silently scanning whatever it managed to get through.
// ---------------------------------------------------------------------------

describe('fix round 2: fails closed on unparseable constructs', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  it('an unterminated template literal makes scanRepo throw GuardAnalysisError', () => {
    assert.throws(
      () =>
        scanFixture({
          [SESSION_PATH]: `const label = \`unterminated template literal
export async function putFontAsset(asset) {
  await chrome.storage.local.set({ [asset.fontId]: asset });
}`,
        }),
      (err) => {
        assert.ok(err instanceof GuardAnalysisError);
        assert.match(err.message, /cannot safely analyse, refusing to pass/);
        assert.match(err.message, new RegExp(SESSION_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        return true;
      },
    );
  });

  it('an unterminated block comment makes scanRepo throw GuardAnalysisError', () => {
    assert.throws(
      () =>
        scanFixture({
          [SESSION_PATH]: `/* this comment never closes
export async function putFontAsset(asset) {
  await chrome.storage.local.set({ [asset.fontId]: asset });
}`,
        }),
      (err) => {
        assert.ok(err instanceof GuardAnalysisError);
        assert.match(err.message, /cannot safely analyse, refusing to pass/);
        return true;
      },
    );
  });

  it('stripNoise itself throws directly for an unterminated template literal', () => {
    assert.throws(() => stripNoise('const x = `abc'), GuardAnalysisError);
  });

  it('stripNoise itself throws directly for an unterminated block comment', () => {
    assert.throws(() => stripNoise('/* abc'), GuardAnalysisError);
  });
});

// ---------------------------------------------------------------------------
// Fix round 2 Minor: the bracket-preserve check must not treat a plain
// array literal's leading `[` as a computed-member access.
// ---------------------------------------------------------------------------

describe('fix round 2 minor: array literals are not mistaken for computed-member brackets', () => {
  it('a plain array of strings does not get preserved as a member-access chain', () => {
    const violations = scanFixture({
      'apps/extension/src/storage/session.ts': `const words = ['chrome', 'storage', 'local'];`,
    });
    // The array holds the word "local" as a plain string element, not
    // `chrome.storage.local` or `chrome.storage['local']` — no structural
    // pattern should match it.
    assert.deepEqual(violations, []);
  });
});

// ---------------------------------------------------------------------------
// stripNoise itself: must never change the string's length, or every match
// index found against the stripped text would point at the wrong offset in
// the original when converted to a line number.
// ---------------------------------------------------------------------------

describe('stripNoise preserves string length (required for correct line numbers)', () => {
  // Deliberately excludes unterminated constructs (a dangling block comment
  // or template literal) — since fix round 2, those throw `GuardAnalysisError`
  // instead of returning a same-length string; see the "fails closed on
  // unparseable constructs" suite above for that behaviour.
  const samples = [
    'plain code, no comments or strings',
    '// a line comment\nconst x = 1;',
    '/* a block\n comment spanning lines */\nconst x = 1;',
    `const x = 'a single-quoted string';`,
    'const x = "a double-quoted string";',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional — plain string holding literal source text for stripNoise, not a mistaken template literal.
    'const x = `a template ${literal} string`;',
    `const x = 'it\\'s got an escape';`,
    "chrome.storage['local']",
    "/can't/",
    '/[\'"]/',
  ];

  for (const sample of samples) {
    it(`preserves length for: ${JSON.stringify(sample.slice(0, 40))}`, () => {
      assert.equal(stripNoise(sample).length, sample.length);
    });
  }
});
