#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Fixture-driven self-test for scripts/guard-storage.mjs.
//
// Fix round 3 rewrote this file for the raw-text-scanning design (see
// guard-storage.mjs's own header for the full rationale): there is no
// stripper left to test, so every case here builds a small fixture repo on
// disk (each just the handful of files a given case needs, under
// `os.tmpdir()`) and calls `scanRepo` directly against it, asserting on
// violations found in *raw* source text. The three permanent regression
// tests near the bottom of this file are the round-2 reviewer's exact
// working exit-0 reproductions against the now-deleted stripper — they must
// report a violation forever, because a raw-text scan has no code path left
// that could hide them.
//
// Fix round 4 added suites for the five under-specified pattern gaps a
// reviewer found once the pattern set became the sole line of defense:
// receiver-agnostic matching (`browser.storage.local` and friends — the
// resurrected P0 bypass), optional chaining, template-literal computed keys,
// the widened scan scope (pinned in *both* directions — what must be scanned
// and what must not), and the three `library.ts` import spellings a
// `from`-only pattern missed.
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
import { ALLOWED_LOCAL_PATH, scanRepo } from './guard-storage.mjs';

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

  it('flags a re-export (export ... from)', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `export { getFontAsset } from './session.js';`,
    });
    assert.equal(
      violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
        (v) => v.rule === 'session-import-in-library',
      ).length,
      1,
    );
  });

  it('flags a type-only import', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `import type { FontAsset } from './session.js';`,
    });
    assert.equal(
      violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
        (v) => v.rule === 'session-import-in-library',
      ).length,
      1,
    );
  });

  // Fix round 4, MEDIUM: three direct spellings that a `from`-only pattern
  // missed entirely.
  it('flags a side-effect import (no `from`)', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `import './session.js';`,
    });
    assert.equal(
      violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
        (v) => v.rule === 'session-import-in-library',
      ).length,
      1,
    );
  });

  it('flags a dynamic import()', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `export async function load() {
  const mod = await import('./session.js');
  return mod;
}`,
    });
    const hits = violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
      (v) => v.rule === 'session-import-in-library',
    );
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 2);
  });

  it('flags a require()', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `const { getFontAsset } = require('./session');`,
    });
    assert.equal(
      violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
        (v) => v.rule === 'session-import-in-library',
      ).length,
      1,
    );
  });

  it('flags a template-literal dynamic import specifier', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: 'const mod = await import(`./session.js`);',
    });
    assert.equal(
      violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
        (v) => v.rule === 'session-import-in-library',
      ).length,
      1,
    );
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
// setAccessLevel — definitions vs. calls, and near-miss identifiers.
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

  it('a longer identifier that merely starts with setAccessLevel is not flagged', () => {
    // e.g. a test helper's `setAccessLevelCallCount()` — the pattern requires
    // `(` immediately (whitespace aside) after the literal word, which this
    // is not, so raw-text scanning does not need a stripper to get this
    // right.
    const violations = scanFixture({
      'apps/extension/src/storage/session.test.ts': `expect(handles.session.setAccessLevelCallCount()).toBe(0);`,
    });
    assert.deepEqual(violations, []);
  });

  it('prose naming setAccessLevel without a call is not flagged', () => {
    // Mirrors the real session.ts header comment: names the method to say it
    // must never be called, but never writes `setAccessLevel(`.
    const violations = scanFixture({
      'apps/extension/src/storage/session.ts': `// THIS MODULE MUST NEVER CALL chrome.storage.session.setAccessLevel.`,
    });
    assert.deepEqual(violations, []);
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
// Fix round 4, CRITICAL: the local-area rule is receiver-agnostic. `browser`
// is an ambient global in every scanned file (WXT declares it in
// `.wxt/types/imports.d.ts`, which the extension tsconfig includes), so
// `browser.storage.local` is a live bypass, not a hypothetical Firefox
// concern. Every receiver spelling must be caught, exactly as the
// setAccessLevel rule has always been receiver-agnostic.
// ---------------------------------------------------------------------------

describe('fix round 4: the local-area rule is receiver-agnostic', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  it('browser.storage.local.set(...) — the exact resurrected P0 bypass', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `export async function putFontAsset(asset) {
  await browser.storage.local.set({ [asset.fontId]: asset });
}`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'local-outside-library');
    assert.equal(hits[0].line, 2);
  });

  it('globalThis.chrome.storage.local.set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `globalThis.chrome.storage.local.set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('self.browser.storage.local.set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `self.browser.storage.local.set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it("browser['storage']['local'].set(...)", () => {
    const violations = scanFixture({
      [SESSION_PATH]: `browser['storage']['local'].set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it("browser['storage'].local.set(...)", () => {
    const violations = scanFixture({
      [SESSION_PATH]: `browser['storage'].local.set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('const { local } = browser.storage — destructure off a browser receiver', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const { local } = browser.storage;
local.set({ x: 1 });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 1);
  });

  it('const b = browser.storage; b.local.set(...) — alias off a browser receiver', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const b = browser.storage;
b.local.set({ x: 1 });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 2);
  });

  it('const { local: area } = globalThis.browser.storage — renamed destructure, chained receiver', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const { local: area } = globalThis.browser.storage;
area.set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('a bare storage.local (no receiver at all) is caught', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `storage.local.set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('setAccessLevel stays receiver-agnostic on a browser receiver', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `await browser.storage.session.setAccessLevel({ accessLevel: 'x' });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'set-access-level');
  });
});

// ---------------------------------------------------------------------------
// Fix round 4, HIGH: optional chaining is an innocent spelling, so `?.` must
// be accepted everywhere `.` is.
// ---------------------------------------------------------------------------

describe('fix round 4: optional chaining does not bypass the guard', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  it('chrome.storage?.local.set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `await chrome.storage?.local.set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('chrome?.storage?.local?.set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `await chrome?.storage?.local?.set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it("chrome.storage?.['local'].set(...)", () => {
    const violations = scanFixture({
      [SESSION_PATH]: `await chrome.storage?.['local'].set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('const s = browser?.storage; s?.local.set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const s = browser?.storage;
s?.local.set({ x: 1 });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 2);
  });

  it('sess?.setAccessLevel(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `sess?.setAccessLevel({ accessLevel: 'x' });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'set-access-level');
  });

  it("sess?.['setAccessLevel'](...)", () => {
    const violations = scanFixture({
      [SESSION_PATH]: `sess?.['setAccessLevel']({ accessLevel: 'x' });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'set-access-level');
  });
});

// ---------------------------------------------------------------------------
// Fix round 4, MEDIUM: template-literal computed keys.
// ---------------------------------------------------------------------------

describe('fix round 4: template-literal computed keys are caught', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  it('chrome.storage[`local`].set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: 'await chrome.storage[`local`].set({ x: 1 });',
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('browser[`storage`][`local`].set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: 'await browser[`storage`][`local`].set({ x: 1 });',
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('sess[`setAccessLevel`](...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: 'await sess[`setAccessLevel`]({ accessLevel: 1 });',
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'set-access-level');
  });
});

// ---------------------------------------------------------------------------
// Fix round 4, HIGH: scan scope. All first-party source under apps/** and
// packages/**, and nothing generated. The boundary is pinned in both
// directions — what must be scanned, and what must not be.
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

describe('fix round 4: scan scope covers all first-party source under apps/ and packages/', () => {
  const VIOLATION = `browser.storage.local.set({ x: 1 });`;

  for (const relPath of [
    'apps/extension/src/storage/session.ts',
    'apps/extension/entrypoints/background.ts',
    'apps/extension/entrypoints/popup/main.ts',
    'apps/extension/wxt.config.ts',
    'apps/extension/vitest.config.ts',
    'apps/web/build.mjs',
    'apps/web/src/thing.ts',
    'apps/some-future-app/index.cjs',
    'packages/core/src/oops.ts',
  ]) {
    it(`scans ${relPath}`, () => {
      const violations = scanFixture({ [relPath]: VIOLATION });
      assert.equal(violations.length, 1, `expected ${relPath} to be scanned`);
      assert.equal(violations[0].file, relPath);
    });
  }

  for (const relPath of [
    'apps/extension/node_modules/some-pkg/index.js',
    'apps/extension/.wxt/types/imports.d.ts',
    'apps/extension/.output/chrome-mv3/background.js',
    'apps/extension/coverage/lcov-report/block.js',
    'apps/web/dist/bundle.js',
    'packages/core/dist/index.js',
    'scripts/guard-something.mjs',
    'tests/e2e/apply.spec.ts',
    'playwright.config.ts',
  ]) {
    it(`does not scan ${relPath}`, () => {
      const violations = scanFixture({ [relPath]: VIOLATION });
      assert.deepEqual(violations, [], `expected ${relPath} to be out of scan scope`);
    });
  }

  it('a non-source file under a scanned directory is ignored', () => {
    const violations = scanFixture({
      'apps/web/content/privacy.md': `We never call chrome.storage.local.set(...) with font bytes.`,
    });
    assert.deepEqual(violations, []);
  });
});

// ---------------------------------------------------------------------------
// Raw-text scanning: prose/comments that spell out the forbidden API DO trip
// the guard now, by design (see guard-storage.mjs's header, "PROSE RULE").
// This is the deliberate trade-off round 3 made — no false negatives, a
// handful of false positives that get reworded once. Pin the shape of that
// trade-off down so a future change doesn't silently reintroduce a stripper
// (and its fail-open risk) to make these "pass".
// ---------------------------------------------------------------------------

describe('raw-text scanning: prose spelling out the forbidden API is flagged, by design', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  it('a line comment mentioning chrome.storage.local IS flagged (reword the prose instead)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `// Font bytes must live in session storage, never chrome.storage.local.
export async function putFontAsset(asset) {
  await chrome.storage.session.set({ x: asset });
}`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'local-outside-library');
    assert.equal(hits[0].line, 1);
  });

  it('rewording to avoid the literal spelling keeps the same file clean', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `// Font bytes must live in the session storage area, never the local one.
export async function putFontAsset(asset) {
  await chrome.storage.session.set({ x: asset });
}`,
    });
    assert.deepEqual(violations, []);
  });

  it('still catches a real violation on the very next line after such a comment', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `// Font bytes must live in the session storage area, never the local one.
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
// Fix round 3 permanent regressions: the round-2 reviewer's exact working
// exit-0 reproductions against the (now-deleted) stripper. Each of these
// used to make `scanRepo()` return zero violations on a tree that has a real
// one; a raw-text scan has no code path that could hide any of them, but
// they stay here forever as the concrete proof of that, and as a tripwire if
// anyone ever reintroduces a stripper.
// ---------------------------------------------------------------------------

describe('fix round 3: permanent regressions for the round-2 stripper bypasses', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  it('=> missing from a regex-position heuristic no longer matters: arrow-function regex + real violation + later JSDoc', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const isTok = (s) => /can't/.test(s) ? '/*' : '';

export async function putFontAsset(asset) {
  // BUG (simulated): should be chrome.storage.session
  await chrome.storage.local.set({ [asset.fontId]: asset });
}

/** jsdoc unrelated to the bug above, that a phantom-string bypass used to consume as its "closing" comment */
export function unrelated() {}`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'local-outside-library');
  });

  it('phantom-template-literal variant: regex with apostrophe, then a backtick inside a line comment', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const isTok = (s) => /can't/.test(s);
// a stray backtick in a comment: \`
export async function putFontAsset(asset) {
  await chrome.storage.local.set({ [asset.fontId]: asset });
}`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'local-outside-library');
  });

  it("single ordinary line hides the violation on its own: const put = (k, v) => /'/.test(k) && chrome.storage.local.set(...)", () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const put = (k, v) => /'/.test(k) && chrome.storage.local.set({ 'k': v });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'local-outside-library');
    assert.equal(hits[0].line, 1);
  });
});
