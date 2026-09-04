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
// Fix round 5 added suites for the class the first four rounds never
// modelled: a storage area can be addressed *without any member access at
// all*, because WXT's ambient `storage` API puts the area in the key string
// (`storage.setItem('local:k', v)`), and because `sync`/`managed` were
// unguarded in every spelling. Plus the nested-brace destructure, the
// non-declarator alias forms, the generated-directory exclusions, and an
// allowlist-exactness test that fails if the allowlist is widened from an
// exact path to a suffix match.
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
import { ALLOWED_LOCAL_DIR, ALLOWED_LOCAL_PATH, scanRepo } from './guard-storage.mjs';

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

describe('library.ts must not import from its own storage directory', () => {
  it('flags a relative import of a byte-carrying symbol', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `import { putFontAsset } from './session.js';
export async function saveCapture() {
  await chrome.storage.local.set({ x: 1 });
}`,
    });
    const hits = violationsFor(violations, ALLOWED_LOCAL_PATH);
    assert.equal(hits.filter((v) => v.rule === 'storage-sibling-import-in-library').length, 1);
  });

  it('flags a re-export (export ... from)', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `export { getFontAsset } from './session.js';`,
    });
    assert.equal(
      violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
        (v) => v.rule === 'storage-sibling-import-in-library',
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
        (v) => v.rule === 'storage-sibling-import-in-library',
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
        (v) => v.rule === 'storage-sibling-import-in-library',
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
      (v) => v.rule === 'storage-sibling-import-in-library',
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
        (v) => v.rule === 'storage-sibling-import-in-library',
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
        (v) => v.rule === 'storage-sibling-import-in-library',
      ).length,
      1,
    );
  });

  // Fix round 6 (M3-4 review, CRITICAL): the rule used to match the specifier
  // BASENAME against `session`, so the day a second module appeared in this
  // directory it was importable from `library.ts` with the guard exiting 0 —
  // and `storage/broker.ts` exports `readFontAsset`, which returns a
  // `FontAsset` whose `base64` field is the font bytes. These cases pin the
  // directory rule that replaced it, in every spelling the old one accepted.
  it('flags a sibling that is not session.ts (the M3-4 bridge)', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `import { releaseFontAssets } from './broker.js';
export const drop = releaseFontAssets;`,
    });
    const hits = violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
      (v) => v.rule === 'storage-sibling-import-in-library',
    );
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 1);
  });

  it('flags a sibling reached by climbing out and back in', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `import { readFontAsset } from '../storage/broker.js';`,
    });
    assert.equal(
      violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
        (v) => v.rule === 'storage-sibling-import-in-library',
      ).length,
      1,
    );
  });

  it('flags a module in a subdirectory of the storage directory', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `import { getFontAsset } from './internal/bridge.js';`,
    });
    assert.equal(
      violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
        (v) => v.rule === 'storage-sibling-import-in-library',
      ).length,
      1,
    );
  });

  it('flags a directory-index import of the storage directory itself', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `import { getFontAsset } from '.';`,
    });
    assert.equal(
      violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
        (v) => v.rule === 'storage-sibling-import-in-library',
      ).length,
      1,
    );
  });

  it('flags a dynamic import of a sibling that is not session.ts', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `const mod = await import('./broker.js');`,
    });
    assert.equal(
      violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
        (v) => v.rule === 'storage-sibling-import-in-library',
      ).length,
      1,
    );
  });

  it('flags a `..` chain that climbs above the repo root, rather than ignoring it', () => {
    // Unresolvable by string arithmetic, so it fails closed. The one
    // direction this resolution is allowed to be wrong in.
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `import { x } from '../../../../../../../../elsewhere/bridge.js';`,
    });
    assert.equal(
      violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
        (v) => v.rule === 'storage-sibling-import-in-library',
      ).length,
      1,
    );
  });

  it('does not flag a module outside the storage directory', () => {
    // The rule must not have widened into "library.ts may import nothing" —
    // it imports `../shared/validate.js` and `@typeover/core` for real.
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `import { parseCapture } from '@typeover/core';
import { requireObject } from '../shared/validate.js';
import { storage } from '#imports';
export const x = [parseCapture, requireObject, storage];`,
    });
    assert.equal(
      violationsFor(violations, ALLOWED_LOCAL_PATH).filter(
        (v) => v.rule === 'storage-sibling-import-in-library',
      ).length,
      0,
    );
  });

  it('applies the rule to library.ts only, not to every file in the directory', () => {
    // `broker.ts` importing `session.ts` is the intended architecture; only
    // the file allowed to address the persistent area is constrained.
    const violations = scanFixture({
      [`${ALLOWED_LOCAL_DIR}/broker.ts`]: `import { getFontAsset } from './session.js';
export const read = getFontAsset;`,
    });
    assert.equal(
      violations.filter((v) => v.rule === 'storage-sibling-import-in-library').length,
      0,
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
        (v) => v.rule === 'storage-sibling-import-in-library',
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
// `packages/core` is excluded by directory prefix (limit L14). The exclusion
// rests on `guard:core` proving core cannot reach extension storage at all,
// so an area-shaped token there is always something else. These tests pin the
// exclusion's SHAPE: it must cover core and nothing beyond it. Without the
// second and third cases, a future widening of the prefix list to something
// like `packages/` would silently blank a real scan target.
// ---------------------------------------------------------------------------

describe('packages/core is excluded by directory prefix', () => {
  it('the CSS local() source function no longer reads as the local area', () => {
    // The exact construct from capture/faces.ts that first tripped this:
    // `local` here is the @font-face src function naming a system-installed
    // face, not a storage area.
    const violations = scanFixture({
      'packages/core/src/capture/faces.ts': `const localToken = tokens.find((token) => token.name === 'local');`,
    });
    assert.deepEqual(violations, []);
  });

  it('even an unambiguous violation inside packages/core is ignored', () => {
    // Not a construct core could actually contain — guard:core rejects it
    // first — but it pins that the exclusion is total rather than pattern-
    // specific, which is what makes L14 a scope decision and not a narrowing.
    const violations = scanFixture({
      'packages/core/src/anything.ts': `chrome.storage.local.set({ x: 1 });`,
    });
    assert.deepEqual(violations, []);
  });

  it('a sibling package outside core is still scanned', () => {
    const violations = scanFixture({
      'packages/tsconfig/src/thing.ts': `chrome.storage.local.set({ x: 1 });`,
    });
    assert.equal(violations.length, 1);
  });

  it('the extension is still scanned', () => {
    const violations = scanFixture({
      'apps/extension/src/somewhere.ts': `const key = 'local';`,
    });
    assert.equal(violations.length, 1);
  });

  it('a path merely containing the prefix elsewhere is still scanned', () => {
    // `startsWith`, not `includes` — a vendored copy nested under the
    // extension must not inherit core's exemption.
    const violations = scanFixture({
      'apps/extension/vendor/packages/core/thing.ts': `chrome.storage.local.set({ x: 1 });`,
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
  // This originally asserted `packages/core/src` was scanned. That was
  // reversed when M2-4 landed `capture/faces.ts`, which uses the bare literal
  // `'local'` for the CSS `local()` @font-face source function — see limit
  // L14 and `EXCLUDED_DIR_PREFIXES`. Core provably cannot reach extension
  // storage (`guard:core`), so every match there is a false positive by
  // construction, and `sync` — banned outright everywhere — is an ordinary
  // enough word that this would have recurred. The scope defence this test
  // exists to provide is kept below, retargeted at a package that IS scanned.
  it('a violation inside a scanned package is caught', () => {
    const violations = scanFixture({
      'packages/tsconfig/src/oops.ts': `chrome.storage.local.set({ x: 1 });`,
    });
    assert.equal(violations.length, 1);
    assert.equal(violations[0].file, 'packages/tsconfig/src/oops.ts');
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
    // `packages/core/src/oops.ts` was here until M2-4; core is now excluded
    // by directory prefix (limit L14). A sibling package stands in, so this
    // still proves the scan reaches under `packages/` and not only `apps/`.
    'packages/tsconfig/src/oops.ts',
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

// ---------------------------------------------------------------------------
// Fix round 5, CRITICAL: the WXT `storage` API addresses the area by string
// key prefix, so a write to a persistent area can contain no `storage` ->
// area member access whatsoever. `storage` is an ambient global in every
// scanned extension file (`.wxt/types/imports.d.ts:19`, same generated file
// that declares `browser`), so this needs no import — and the round-4 rule
// set, whose sole anchor was that member access, passed it with exit 0 on
// the real `putFontAsset`.
// ---------------------------------------------------------------------------

describe('fix round 5: the WXT area-prefixed key string is caught (no member access exists)', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  it('a backtick key whose prefix names the local area — the exact resurrected P0 bypass', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `export async function putFontAsset(asset) {
  await storage.setItem(\`local:\${fontAssetKey(asset.fontId)}\`, asset);
}`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'local-outside-library');
    assert.equal(hits[0].line, 2);
  });

  for (const [label, source] of [
    ['storage.setItem with a single-quoted key', `await storage.setItem('local:font', asset);`],
    ['storage.getItem', `const v = await storage.getItem('local:k');`],
    ['storage.defineItem', `const item = storage.defineItem('local:k');`],
    ['storage.setItems', `await storage.setItems([{ key: 'local:k', value: v }]);`],
    ['storage.getItems', `await storage.getItems(['local:k']);`],
    ['storage.removeItem', `await storage.removeItem("local:k");`],
    ['storage.watch', `storage.watch('local:k', cb);`],
    ['storage.getMeta', `await storage.getMeta('local:k');`],
    ['storage.snapshot with a bare area name', `const all = await storage.snapshot('local');`],
    [
      'storage.restoreSnapshot with a bare area name',
      `await storage.restoreSnapshot('local', data);`,
    ],
    [
      'a key held in a variable first',
      `const KEY = 'local:font';\nawait storage.setItem(KEY, asset);`,
    ],
    [
      'an area name held in a variable first',
      `const AREA = 'local';\nawait storage.snapshot(AREA);`,
    ],
    [
      'the explicit import form of the same global',
      `import { storage } from '#imports';\nawait storage.setItem('local:k', v);`,
    ],
    ['a backtick key with no substitution', 'await storage.setItem(`local:k`, v);'],
  ]) {
    it(`catches ${label}`, () => {
      const violations = scanFixture({ [SESSION_PATH]: source });
      const hits = violationsFor(violations, SESSION_PATH);
      assert.ok(hits.length >= 1, `expected a violation for: ${label}`);
      assert.equal(hits[0].rule, 'local-outside-library');
    });
  }

  it('the same key-prefix write is allowed in library.ts (the local area is its job)', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `await storage.setItem('local:typeover.library', state);`,
    });
    assert.deepEqual(violations, []);
  });
});

// ---------------------------------------------------------------------------
// Fix round 5, HIGH: `sync` and `managed` are banned outright, everywhere —
// no allowlist, not even library.ts. `sync` persists to disk, is
// content-script-readable exactly like the local area, and replicates
// off-device; for font bytes it is strictly worse than local, and it was
// reachable by the same one-word rename this guard exists to stop.
// ---------------------------------------------------------------------------

describe('fix round 5: the sync and managed areas are banned everywhere', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  for (const area of ['sync', 'managed']) {
    for (const [label, source] of [
      [`chrome.storage.${area}.set(...)`, `await chrome.storage.${area}.set({ x: asset });`],
      [`browser.storage.${area}.set(...)`, `await browser.storage.${area}.set({ x: asset });`],
      [`chrome.storage['${area}'].set(...)`, `await chrome.storage['${area}'].set({ x: 1 });`],
      [`chrome.storage?.${area}?.set(...)`, `await chrome.storage?.${area}?.set({ x: 1 });`],
      [`storage.setItem('${area}:k', ...)`, `await storage.setItem('${area}:k', asset);`],
      [`storage.snapshot('${area}')`, `await storage.snapshot('${area}');`],
      [
        `const { ${area} } = chrome.storage`,
        `const { ${area} } = chrome.storage;\n${area}.set({ x: 1 });`,
      ],
      [
        `const s = chrome.storage; s.${area}...`,
        `const s = chrome.storage;\nawait s.${area}.set({ x: 1 });`,
      ],
    ]) {
      it(`catches ${label}`, () => {
        const violations = scanFixture({ [SESSION_PATH]: source });
        const hits = violationsFor(violations, SESSION_PATH);
        assert.ok(hits.length >= 1, `expected a violation for: ${label}`);
        assert.equal(hits[0].rule, 'forbidden-storage-area');
      });
    }

    it(`bans ${area} in library.ts too — the allowlist covers only the local area`, () => {
      const violations = scanFixture({
        [ALLOWED_LOCAL_PATH]: `await chrome.storage.${area}.set({ x: 1 });`,
      });
      const hits = violationsFor(violations, ALLOWED_LOCAL_PATH);
      assert.equal(hits.length, 1);
      assert.equal(hits[0].rule, 'forbidden-storage-area');
    });
  }
});

// ---------------------------------------------------------------------------
// Fix round 5, MEDIUM: a nested brace used to disable the destructure rule
// entirely — `\{([^{}]*)\}` matched nothing at all once any nested pattern
// appeared, even with `local` destructured plainly right alongside it, zero
// hops off `chrome.storage`.
// ---------------------------------------------------------------------------

describe('fix round 5: a nested brace no longer disables the destructure rule', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  it('const { session: { get: sGet }, local } = chrome.storage', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const { session: { get: sGet }, local } = chrome.storage;
await local.set({ x: 1 });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'local-outside-library');
    assert.equal(hits[0].line, 1);
  });

  it('const { local: { set } } = chrome.storage', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const { local: { set } } = chrome.storage;
await set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('two levels of nesting still match', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const { session: { get: { bind: b } }, local } = chrome.storage;
void b;
await local.set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('a nested destructure that pulls only session out stays clean', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const { session: { get, set } } = chrome.storage;
await set({ x: 1 });
void get;`,
    });
    assert.deepEqual(violations, []);
  });
});

// ---------------------------------------------------------------------------
// Fix round 5, MEDIUM/LOW: alias capture is anchored on the binding operator
// (`=` / `:`), not on a `const|let|var` declarator, and alias-of-alias is
// followed transitively.
// ---------------------------------------------------------------------------

describe('fix round 5: non-declarator alias forms are caught', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  it('reassignment: let s; s = chrome.storage; s.local.set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `let s;
s = chrome.storage;
await s.local.set({ x: 1 });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 3);
  });

  it('default parameter: function put(s = chrome.storage) { s.local.set(...) }', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `export async function put(asset, s = chrome.storage) {
  await s.local.set({ x: asset });
}`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('object-literal property: const o = { s: chrome.storage }; o.s.local.set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const o = { s: chrome.storage };
await o.s.local.set({ x: 1 });`,
    });
    assert.equal(violationsFor(violations, SESSION_PATH).length, 1);
  });

  it('alias-then-destructure: const s = chrome.storage; const { local } = s;', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const s = chrome.storage;
const { local } = s;
await local.set({ x: 1 });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 2);
  });

  it('alias-of-alias: const a = chrome.storage; const b = a; b.local.set(...)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const a = chrome.storage;
const b = a;
await b.local.set({ x: 1 });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 3);
  });

  it('a four-hop alias chain is still followed', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const a = browser.storage;
const b = a;
const c = b;
const d = c;
await d.sync.set({ x: 1 });`,
    });
    const hits = violationsFor(violations, SESSION_PATH);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].rule, 'forbidden-storage-area');
    assert.equal(hits[0].line, 5);
  });

  it('an arrow function is not mistaken for an assignment (=> is not =)', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `const f = (s) => s.session.set({ x: 1 });
void f;`,
    });
    assert.deepEqual(violations, []);
  });

  // DOCUMENTED RESIDUAL LIMIT L4 — pinned here so the hole is loud rather
  // than silent. A storage object arriving as an ordinary function parameter
  // has no textual binding to the parameter name, and linking argument
  // position to parameter position needs a parser (which fails open — the
  // failure class that broke rounds 1-3). If a future round closes this,
  // delete this test AND limit L4 from the guard's header together.
  it('LIMIT L4 (documented, not endorsed): a plain function parameter is NOT caught', () => {
    const violations = scanFixture({
      [SESSION_PATH]: `async function put(s, asset) {
  await s.local.set({ x: asset });
}
await put(chrome.storage, asset);`,
    });
    assert.deepEqual(violations, []);
  });
});

// ---------------------------------------------------------------------------
// Fix round 5: the session API — the CORRECT one — must never be flagged.
// This is the false positive that would break the product rather than merely
// annoy someone, so it is pinned explicitly in both reach paths.
// ---------------------------------------------------------------------------

describe('fix round 5: the session area is never flagged', () => {
  const SESSION_PATH = 'apps/extension/src/storage/session.ts';

  for (const [label, source] of [
    ['chrome.storage.session.set(...)', `await chrome.storage.session.set({ [k]: asset });`],
    ['browser.storage.session.get(...)', `await browser.storage.session.get(k);`],
    ['chrome.storage.session.remove(...)', `await chrome.storage.session.remove(k);`],
    ['storage.setItem with a session: key', `await storage.setItem(\`session:\${k}\`, asset);`],
    ['storage.setItem with a quoted session: key', `await storage.setItem('session:font', asset);`],
    ['storage.snapshot("session")', `await storage.snapshot('session');`],
    [
      'const { session } = chrome.storage',
      `const { session } = chrome.storage;\nawait session.set({ x: 1 });`,
    ],
    [
      'const s = chrome.storage; s.session.set(...)',
      `const s = chrome.storage;\nawait s.session.set({ x: 1 });`,
    ],
    [
      'a key prefix that merely starts with the same letters',
      `await storage.setItem('locale:en', v);`,
    ],
    ['a longer word starting with an area name', `const localeName = 'en';\nvoid localeName;`],
    ['the real module key prefixes', `const FONT_KEY = 'typeover.session.font.';\nvoid FONT_KEY;`],
  ]) {
    it(`does not flag ${label}`, () => {
      const violations = scanFixture({ [SESSION_PATH]: source });
      assert.deepEqual(violations, [], `expected no violation for: ${label}`);
    });
  }
});

// ---------------------------------------------------------------------------
// Fix round 5, LOW: the allowlist is an EXACT path, not a suffix match.
// Mirrors the `chrome-mock.ts` narrowness test above. Without this,
// widening `relPath !== ALLOWED_LOCAL_PATH` to
// `!relPath.endsWith('library.ts')` left the whole suite green.
// ---------------------------------------------------------------------------

describe('fix round 5: the local-area allowlist is one exact path, not a filename match', () => {
  for (const relPath of [
    'apps/web/src/library.ts',
    'apps/extension/src/other/library.ts',
    // `packages/core/src/storage/library.ts` was here until M2-4; core is
    // excluded by directory prefix now (limit L14), so it can no longer
    // demonstrate the filename-vs-path distinction this test is about.
    'packages/tsconfig/src/storage/library.ts',
    'apps/extension/entrypoints/library.ts',
  ]) {
    it(`still flags a different file also named library.ts: ${relPath}`, () => {
      const violations = scanFixture({
        [relPath]: `await chrome.storage.local.set({ x: 1 });`,
      });
      assert.equal(violations.length, 1, `expected ${relPath} to be outside the allowlist`);
      assert.equal(violations[0].file, relPath);
      assert.equal(violations[0].rule, 'local-outside-library');
    });
  }

  it('the allowlisted path itself is still clean', () => {
    const violations = scanFixture({
      [ALLOWED_LOCAL_PATH]: `await chrome.storage.local.set({ x: 1 });`,
    });
    assert.deepEqual(violations, []);
  });
});

// ---------------------------------------------------------------------------
// Fix round 5, LOW: generated trees other frameworks produce are excluded by
// directory name — and only by DIRECTORY name, so a first-party *file*
// called `build.mjs` stays scanned (residual limit L7).
// ---------------------------------------------------------------------------

describe('fix round 5: other frameworks generated trees are excluded', () => {
  const VIOLATION = `browser.storage.local.set({ x: 1 });`;

  for (const relPath of [
    'apps/web/.next/static/chunk.js',
    'apps/web/build/bundle.js',
    'apps/web/out/index.js',
    'apps/web/.svelte-kit/output/entry.js',
    'apps/web/.vercel/output/fn.js',
    'apps/web/storybook-static/iframe.js',
    'apps/web/.cache/x.js',
    'apps/web/.vite/deps/dep.js',
    'apps/web/.nuxt/app.js',
    'apps/web/.astro/types.ts',
  ]) {
    it(`does not scan ${relPath}`, () => {
      const violations = scanFixture({ [relPath]: VIOLATION });
      assert.deepEqual(violations, [], `expected ${relPath} to be out of scan scope`);
    });
  }

  for (const relPath of ['apps/web/build.mjs', 'apps/web/out.ts', 'apps/web/src/dist.ts']) {
    it(`still scans the first-party file ${relPath} (dir names only)`, () => {
      const violations = scanFixture({ [relPath]: VIOLATION });
      assert.equal(violations.length, 1, `expected ${relPath} to be scanned`);
    });
  }
});
