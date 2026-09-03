#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Guards the second half of the core boundary: packages/core must ship with
// zero runtime dependencies. The engine is meant to be a small, portable,
// dependency-free library — this keeps it that way mechanically rather than
// relying on code review to catch a stray `pnpm add` in the wrong package.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = fileURLToPath(new URL('.', import.meta.url));
const repoRoot = join(scriptDir, '..');
const pkgPath = join(repoRoot, 'packages/core/package.json');

let pkg;
try {
  pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
} catch (err) {
  console.error(`guard-core-zero-deps: failed to read/parse ${pkgPath}:`, err);
  process.exit(1);
}

const deps = pkg.dependencies;
const depNames = deps && typeof deps === 'object' ? Object.keys(deps) : [];

if (depNames.length > 0) {
  console.error('guard-core-zero-deps: FAILED');
  console.error(
    `packages/core/package.json must have an empty or absent "dependencies" field, found ${depNames.length}:`,
  );
  for (const name of depNames) {
    console.error(`  ${name}: ${deps[name]}`);
  }
  process.exit(1);
}

console.log('guard-core-zero-deps: OK — packages/core/package.json has no runtime dependencies');
