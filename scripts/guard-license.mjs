#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Guards the project's licensing position (SPEC.md §8.1): every first-party
// source file must open with an SPDX license identifier, so the license that
// governs the codebase is machine-checkable rather than resting on the
// LICENSE file alone. See task-m0-8-brief.md.
//
// This is a real check over file contents (not a lint rule someone can
// silence), run as its own CI/guard script so it can't be bypassed by
// disabling a linter.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(scriptDir, '..');

const REQUIRED_HEADER = 'SPDX-License-Identifier: GPL-3.0-or-later';

// Covered-file rule, deliberately explicit rather than "everything under the
// repo": first-party TypeScript/JavaScript source we author, scoped to the
// directories that actually hold it. This mirrors how guard-core-*.mjs
// scopes its own scan to packages/core/src rather than walking the whole
// tree.
//
//   - packages/*/src           — library source (e.g. @typeover/core)
//   - apps/extension/entrypoints — WXT entrypoints (background/content/popup)
//   - apps/extension/src        — extension-side modules (messaging, storage)
//   - apps/extension/wxt.config.ts — the extension's own build config
//   - apps/web/build.mjs        — the marketing site's build script
//   - scripts/                  — guard scripts and other repo tooling
//
// Deliberately EXCLUDED: JSON files (package.json, tsconfig*.json,
// biome.json, etc. — not source and not commented in a standard way);
// generated `.d.ts` files; and anything under node_modules, dist, .output,
// .wxt, .turbo, or .git (build output / generated / vendored, never
// first-party source we hand-author).
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.mjs', '.js']);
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

/**
 * Recursively collect covered source files under `dir`.
 * @param {string} dir
 * @param {string[]} out
 */
function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    // Root doesn't exist (e.g. a package with no src/ yet) — nothing to scan.
    return;
  }
  for (const entry of entries) {
    if (EXCLUDED_DIR_NAMES.has(entry)) continue;
    const fullPath = join(dir, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      walk(fullPath, out);
      continue;
    }
    if (!stat.isFile()) continue;
    const ext = entry.slice(entry.lastIndexOf('.'));
    if (!SOURCE_EXTENSIONS.has(ext)) continue;
    if (entry.endsWith('.d.ts')) continue;
    out.push(fullPath);
  }
}

/** @type {string[]} */
const files = [];

// packages/*/src
const packagesDir = join(repoRoot, 'packages');
for (const pkg of readdirSync(packagesDir)) {
  const srcDir = join(packagesDir, pkg, 'src');
  if (statSync(join(packagesDir, pkg)).isDirectory()) {
    walk(srcDir, files);
  }
}

// apps/extension/entrypoints
walk(join(repoRoot, 'apps/extension/entrypoints'), files);

// apps/extension/src
walk(join(repoRoot, 'apps/extension/src'), files);

// apps/extension/wxt.config.ts (single file, not under entrypoints/src)
const wxtConfig = join(repoRoot, 'apps/extension/wxt.config.ts');
try {
  if (statSync(wxtConfig).isFile()) files.push(wxtConfig);
} catch {
  // Not present — nothing to check.
}

// apps/web/build.mjs
const webBuildScript = join(repoRoot, 'apps/web/build.mjs');
try {
  if (statSync(webBuildScript).isFile()) files.push(webBuildScript);
} catch {
  // Not present — nothing to check.
}

// scripts/ (guard scripts and other repo tooling, including this file)
walk(join(repoRoot, 'scripts'), files);

/** @type {string[]} */
const violations = [];

for (const file of files) {
  const contents = readFileSync(file, 'utf8');
  // The header must appear on one of the first few lines (allowing a
  // shebang like `#!/usr/bin/env node` to come first), not merely anywhere
  // in the file.
  const firstLines = contents.split('\n').slice(0, 3).join('\n');
  if (!firstLines.includes(REQUIRED_HEADER)) {
    violations.push(relative(repoRoot, file));
  }
}

if (violations.length > 0) {
  console.error('guard-license: FAILED');
  console.error(
    `${violations.length} file(s) missing the required header ("// ${REQUIRED_HEADER}") in the first 3 lines:`,
  );
  for (const violation of violations.sort()) {
    console.error(`  ${violation}`);
  }
  process.exit(1);
}

console.log(`guard-license: OK — ${files.length} file(s) carry the SPDX header`);
