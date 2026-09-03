// SPDX-License-Identifier: GPL-3.0-or-later
// @typeover/core — the extension-agnostic engine. This barrel is the only
// public entry point; consumers (browser extension, tests, tooling) should
// import from here rather than reaching into submodules directly.
//
// This package must never reference `chrome.*` or `browser.*` — that boundary
// is what keeps the engine unit-testable without a browser and keeps a
// Firefox port a config change rather than a fork. Enforced by
// scripts/guard-core-no-extension-apis.mjs (see root `pnpm guard:core`).

export * from './apply/index.js';
export * from './capture/index.js';
export * from './fonts/index.js';
export * from './tokens/index.js';
export * from './types/index.js';
