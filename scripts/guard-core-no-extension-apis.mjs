#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Guards the core architectural boundary: packages/core must never reference
// browser-extension globals (`chrome.*` / `browser.*`). That's what keeps the
// engine unit-testable without a browser and keeps a Firefox port a config
// change rather than a fork. See task-m0-5-brief.md.
//
// This is a real check over file contents (not a lint rule someone can
// silence), run as its own CI/guard script so it can't be bypassed by
// disabling a linter.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(scriptDir, '..');
const targetDir = join(repoRoot, 'packages/core/src');

// Matches `chrome.` / `browser.` used as an API accessor: the identifier must
// not itself be preceded by another identifier character (so `webbrowser.`
// or `myChrome.` don't match), and the dot must be followed by another
// identifier character (a property access like `chrome.runtime`). This
// intentionally does NOT flag:
//   - the bare words "chrome" or "browser" on their own (e.g. a comment like
//     "test in Chrome and Firefox", or a URL)
//   - "chrome." / "browser." followed by something that isn't a property
//     name, e.g. glob-style prose like "chrome.*" in documentation
// It DOES flag `chrome.<word>` / `browser.<word>` even inside comments or
// strings — deliberately, since this is a plain-text scan (no JS parser, to
// keep this dependency-free), and a stray real-looking accessor is worth a
// human look either way.
const API_ACCESS_PATTERN = /(?<![\w$])(chrome|browser)\s*\.(?=[\w$])/g;

/** @type {string[]} */
const violations = [];

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      walk(fullPath);
      continue;
    }
    if (!stat.isFile()) continue;
    if (!/\.(ts|tsx|js|jsx|mts|cts)$/.test(entry)) continue;

    const contents = readFileSync(fullPath, 'utf8');
    const lines = contents.split('\n');
    lines.forEach((line, index) => {
      API_ACCESS_PATTERN.lastIndex = 0;
      const match = API_ACCESS_PATTERN.exec(line);
      if (match) {
        violations.push(
          `${fullPath.replace(`${repoRoot}/`, '')}:${index + 1}: found "${match[0]}" — packages/core must never reference chrome.*/browser.* extension APIs`,
        );
      }
    });
  }
}

try {
  walk(targetDir);
} catch (err) {
  console.error(`guard-core-no-extension-apis: failed to scan ${targetDir}:`, err);
  process.exit(1);
}

if (violations.length > 0) {
  console.error('guard-core-no-extension-apis: FAILED');
  console.error('packages/core must stay free of chrome.*/browser.* extension APIs.');
  for (const violation of violations) {
    console.error(`  ${violation}`);
  }
  process.exit(1);
}

console.log(
  'guard-core-no-extension-apis: OK — no chrome.*/browser.* references under packages/core/src',
);
