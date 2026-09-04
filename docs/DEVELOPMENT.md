# Development

The daily loop for working on Typeover: getting the repo running, what each
workspace and script is for, how to run one test instead of the whole suite,
and the two rules a reviewer rejects on sight.

For installing prerequisites and producing a loadable Chrome build, see
[`docs/BUILD.md`](./BUILD.md) first — this document assumes that's done.

## Clone and run

```sh
pnpm install
pnpm build
```

That's the whole loop for "does the workspace build." From there:

```sh
pnpm build                      # rebuild the workspace after a change
pnpm test                       # run unit tests
pnpm lint                       # check formatting/lint
```

**Do not reach for `pnpm --filter extension build` or `pnpm --filter extension
test` here.** They look like the fast path and they are a trap — see [The
stale-`core` trap](#the-stale-core-trap) below. Every script in the table
further down builds what it tests.

There is no `pnpm dev` script at the workspace root yet. Inside
`apps/extension` itself, `pnpm --filter extension dev` runs `wxt` in watch
mode if you want live rebuilds while iterating on the extension shell.

## Workspace layout

```
typeover/
├─ apps/
│  ├─ extension/          WXT · Chrome MV3 today, Firefox planned (M9)
│  │  ├─ wxt.config.ts    manifest: name, permissions, host_permissions
│  │  └─ entrypoints/     background.ts · content.ts · popup/
│  └─ web/                static informational site (landing, PRIVACY, FONT-LICENSING) → GitHub Pages
├─ packages/
│  ├─ core/               @typeover/core — the extension-agnostic engine (stubs as of M0)
│  │  └─ src/              capture/ · apply/ · fonts/ · tokens/ · types/
│  ├─ tsconfig/            @typeover/tsconfig — shared strict TS presets (base/lib/app)
│  └─ biome-config/        @typeover/biome-config — shared lint/format config
├─ tests/
│  ├─ e2e/                 Playwright specs + the extension-loading fixture
│  ├─ fixtures/            static pages served during e2e (see below)
│  └─ server.mjs           zero-dependency static server for the fixtures
└─ scripts/                guard-*.mjs — mechanical checks CI and `pnpm guard:*` run
```

`packages/core` is the only package with product logic in it, and it's
currently stub modules (`export {}` in each of `capture/`, `apply/`,
`fonts/`, `tokens/`, `types/`) — capture/apply/font-transfer land in later
milestones (see the Technical Design's milestone table). `apps/extension`'s
entrypoints are similarly scaffolding: `background.ts` and `content.ts` are
empty `defineBackground`/`defineContentScript` calls, and the popup renders a
static "Typeover" heading and nothing else yet.

## Scripts

Every script below is real, defined in the root
[`package.json`](../package.json), and runs from the repo root.

| Script | Runs | What it does |
| --- | --- | --- |
| `pnpm lint` | `biome check .` | Lint + format check across the whole workspace via Biome. |
| `pnpm format` | `biome format --write .` | Applies Biome's formatter in place. |
| `pnpm format:check` | `biome format .` | Format check only, no writes (what CI runs). |
| `pnpm typecheck` | `turbo run typecheck` | `tsc --noEmit` (or `tsc -b` for `core`) in every package, in dependency order, cached by Turborepo. |
| `pnpm test` | `turbo run test` | Runs each package's test script. `turbo.json` gives `test` a `dependsOn: ["^build"]`, so a package's workspace dependencies are rebuilt before its tests run. A package with no `test` script is skipped, not a failure. |
| `pnpm test:e2e` | `turbo run build --filter=extension && playwright test` | Builds the extension **and everything it depends on**, then runs the Playwright e2e suite against the built `.output/chrome-mv3/` directory. The `turbo run build` (rather than a bare `pnpm --filter extension build`) is load-bearing — see [The stale-`core` trap](#the-stale-core-trap). |
| `pnpm spike:catalogue` | `node scripts/probe-google-fonts.mjs` | Re-verifies `GOOGLE_FONTS_CATALOGUE` (`packages/core/src/fonts/google.ts`) against the live Google Fonts endpoint — membership, exact spelling, open-vs-restricted delivery path, every declared weight, the italic flag both ways — and rewrites `docs/spikes/evidence/2026-09-google-fonts-catalogue.json`. **Not in CI**: ~670 requests to a third party. Needs `pnpm build` first. Exits non-zero on any drift. |
| `pnpm build` | `turbo run build` | Builds every package/app in dependency order (`wxt build` for the extension, `tsc -b` for `core`, the static-site build for `web`). |
| `pnpm guard:core` | `guard:core:no-extension-apis` + `guard:core:zero-deps` | Both boundary checks on `packages/core`, in sequence. |
| `pnpm guard:core:no-extension-apis` | `node scripts/guard-core-no-extension-apis.mjs` | Scans `packages/core/src` for `chrome.`/`browser.` references and fails if any are found. |
| `pnpm guard:core:zero-deps` | `node scripts/guard-core-zero-deps.mjs` | Fails if `packages/core/package.json` has a non-empty `dependencies` field. |
| `pnpm guard:license` | `node scripts/guard-license.mjs` | Fails if any first-party source file (`packages/*/src`, `apps/extension/entrypoints`, `apps/extension/wxt.config.ts`, `apps/web/build.mjs`, `scripts/`) is missing the `SPDX-License-Identifier: GPL-3.0-or-later` header in its first three lines. |
| `pnpm guard:storage` | `node scripts/guard-storage.mjs` (plus its own self-test) | Enforces SPEC P0-5: the extension's `storage.local` area may only be addressed in `apps/extension/src/storage/library.ts`, and the `sync`/`managed` areas nowhere at all — through *any* receiver (`chrome`, `browser`, `globalThis.chrome`, an alias), any dot/optional-chain/bracket spelling, *and* any WXT area-prefixed key string (`storage.setItem('local:…')`). `library.ts` must not import from `storage/session.ts`, and `setAccessLevel` must never be called anywhere. Scans raw source text under `apps/**` and `packages/**` (excluding dependency and build/generated directories) — see the next section for the one house rule this implies for anyone editing those files. |

## Why the guards exist

**`pnpm guard:core`** enforces the single most load-bearing architectural
decision in the project (Technical Design §3): `packages/core` must never
reference `chrome.*`/`browser.*` and must ship zero runtime dependencies.
That boundary is what makes the capture engine testable with plain Vitest
against a `Document`, instead of needing a full browser launch for every
change to a role-clustering or icon-detection heuristic — and it's what
keeps a Firefox port a build-configuration change rather than a fork of the
engine. It's checked by a plain-text/JSON scan (`scripts/guard-core-*.mjs`),
not a lint rule, specifically so it can't be silenced by disabling a linter.

**`pnpm guard:license`** enforces the project's licensing position
(SPEC §8.1): every first-party source file carries its own SPDX header, so
the license that governs the code is machine-checkable per file rather than
resting only on the root `LICENSE` file. It currently covers
`packages/*/src`, `apps/extension/entrypoints/*`,
`apps/extension/wxt.config.ts`, `apps/web/build.mjs`, and `scripts/*` — JSON
files and Markdown docs (including this one) are deliberately excluded, since
they aren't source and don't have a standard comment syntax to carry the
header in.

**`pnpm guard:storage`** enforces the M1-5 storage split (SPEC P0-5): font
bytes must only ever be written to `chrome.storage.session`, never
`chrome.storage.local`. It scans each source file's *raw* text with plain
regexes — no comment/string stripping — because every attempt at a
hand-rolled lexer for that (three of them, across two prior review rounds)
turned out to have a fail-*open* hole: a way to make the guard silently
report zero violations on a tree that has a real one. A privacy guard that's
occasionally too strict is an annoyance; one that's sometimes too lenient is
a silent leak, so the guard now has no parser state to have a hole in.

The rule is receiver-agnostic (a reviewer defeated an earlier round with
`browser.storage.local`, which WXT makes available as an ambient global in
every extension file), tolerates optional chaining (`chrome.storage?.local`),
and covers `'`/`"`/backtick computed keys.

It also models the *second*, entirely separate way an area can be addressed,
which defeated a later round: WXT's ambient `storage` API (declared alongside
`browser` in `.wxt/types/imports.d.ts`) puts the area **in the key string** —
`storage.setItem('local:font', asset)` writes to `chrome.storage.local` while
containing no `storage.local` member access for a member-access rule to
anchor on. So a string literal that *is* a forbidden area name (`'local'`,
the bare form `snapshot()` takes) or that *begins* with one followed by a
colon (`` `local:${key}` ``) counts as addressing that area, wherever it
appears and whatever method consumes it. And the ban covers every
disk-persisting area, not just `local`: `sync` and `managed` are forbidden
outright, with no allowlisted file — `sync` additionally replicates
off-device, so for font bytes it is strictly worse than `local`.

The one consequence: **never spell out, verbatim in a comment, doc string, or
test description anywhere under `apps/**` or `packages/**`,** either (a) the
token `storage` immediately followed by `local`, `sync` or `managed` (in any
dot/optional-chain/bracket spelling, with or without a `chrome.`/`browser.`
prefix), (b) a string literal that is exactly one of those area names or
begins with one plus a colon, or (c) a `setAccessLevel(...)` call. The guard
cannot tell such prose apart from real code, by design, so it will flag it
the same way. Describe the forbidden thing without spelling it out instead —
e.g. "the local storage area" instead of `chrome.storage.local`. (Files under
`docs/`, `scripts/` and `tests/` are not scanned, so this document can name
the API directly.)

`scripts/guard-storage.mjs`'s header carries the complete, deliberately
maintained list of what the guard still cannot catch (limits L1–L11) — read
it before assuming a construct is covered.

## Running a single test

**Vitest** (inside `packages/core`, or via a workspace filter from the root):

```sh
pnpm --filter @typeover/core exec vitest run -t "<test name or pattern>"
# or, with a path filter — e.g. the barrel smoke test that exists today:
pnpm --filter @typeover/core exec vitest run src/index.test.ts
```

**Playwright** (a single e2e test by name). Prefer `pnpm test:e2e -g`, which
builds `packages/core` and then `.output/chrome-mv3/` before running:

```sh
pnpm test:e2e -g "extension popup renders"
```

Reach for the raw Playwright binary only when you deliberately want to skip
the build (e.g. re-running a flaky test against an artifact you just built),
and know that it runs against whatever is on disk:

```sh
pnpm exec playwright test -g "extension popup renders"
```

`-g` matches against the test title (from `test('...', ...)` in
`tests/e2e/*.spec.ts`), the same as Playwright's own `--grep`.

## Fixtures

`tests/fixtures/` holds the static pages the e2e suite (and, going forward,
capture/apply integration tests) runs against, served locally by
`tests/server.mjs` on `http://localhost:4173` during `pnpm test:e2e`. Ten
fixtures, one per hazard the capture/apply pipeline has to survive (the last
four exist for the CSP spikes specifically — see below):

| Fixture | What it exercises |
| --- | --- |
| `icon-fonts/` | A page using an icon font (e.g. Font Awesome–style glyphs) — capture must exclude it from the type token set, and apply must not clobber the target page's own icon font with tofu (P0-4). |
| `strict-csp/` | A page serving a strict `font-src 'self'` CSP header — the M1-1 spike question (Technical Design §13, `docs/spikes/2026-09-font-src-csp.md`) of whether that blocks `data:`-URI font injection via `insertCSS`. Answer: yes, blocked. |
| `shadow-dom/` | A page using shadow DOM in its own content — capture must still find and sample the right elements, and the injected revert-pill UI (itself a closed shadow root) must coexist with it. |
| `self-hosted-webfont/` | A page loading a same-origin `@font-face` — the straightforward case for the "fetch bytes in the source page's context" transfer approach. Also the M1-1 spike's no-CSP control. |
| `google-fonts/` | A page loading a font from Google Fonts — exercises the CDN-with-permissive-CORS branch of font transfer, and rung 2 of the SPEC §6.4 fallback chain if bytes aren't available. |
| `default-src-csp/` | M1-1 spike fixture: a `default-src 'self'` CSP with no explicit `font-src` — the most common real-world CSP shape, added in the spike's fix round 1 to close a coverage gap the original spike missed. |
| `permissive-csp/` | M1-1 spike fixture: `font-src 'self' data:` — a positive control isolating "`font-src` missing `data:`" as the specific cause of the block, distinct from "a CSP is present at all." |
| `cdn-webfont/` | M3-1 fixture: a webfont on a *different origin* (`127.0.0.1:4173`, genuinely cross-origin from `localhost:4173`) served with `Access-Control-Allow-Origin: *` — the fonts.gstatic.com posture. Its `cached.html` variant exists so the "re-fetch hits the browser cache" property can be asserted against the server's request counter. |
| `font-cdn-csp/` | M3-5 spike fixture: `font-src 'self' <cdn>` — what every site that itself uses a third-party font CDN sends. The row where rung 1 (`data:`) is **blocked** and rung 2 (Google Fonts) **renders**, which is what shows the two rungs fail independently rather than together. |
| `import-style-csp/` | M3-5 spike fixture: `default-src 'self'; font-src 'self' <cdn>` — the font host is allowed but every cross-origin *stylesheet* is not. Proves the shipped rung-2 delivery (fetch the CSS ourselves, inject its text) has no `style-src` exposure. |

Below the fixtures used directly for CSP measurement, two spike harnesses —
`tests/spikes/font-csp/csp-font-src.spike.spec.ts` (`pnpm spike:csp`) and
`tests/spikes/font-google-csp/google-font-src.spike.spec.ts`
(`pnpm spike:google`) — are what actually exercise `strict-csp/`,
`default-src-csp/`, `permissive-csp/`, `font-cdn-csp/` and
`import-style-csp/`. Neither runs under `pnpm test:e2e`, and `pnpm test:e2e`'s
own smoke test does not touch those pages. Both accept `SPIKE_OFFLINE=1` to
skip their live-network targets. Write-ups:
`docs/spikes/2026-09-font-src-csp.md` and
`docs/spikes/2026-09-google-fonts-csp.md`.

## The stale-`core` trap

`@typeover/core`'s `package.json` sets `"main": "./dist/index.js"`. Every
consumer — the extension's Vitest run, `wxt build`, the built extension the
e2e suite loads — resolves the package to **`packages/core/dist`, not
`packages/core/src`**. So a change to core's source has no effect on anything
outside core until core is rebuilt.

Three commands rebuild it for you, because `turbo.json` gives both `build` and
`test` a `dependsOn: ["^build"]`:

```sh
pnpm build        # turbo run build
pnpm test         # turbo run test      -> builds core, then tests everything
pnpm test:e2e     # turbo run build --filter=extension -> builds core, then Playwright
```

Two commands used to bypass it, and one still can:

```sh
pnpm --filter extension build   # wxt build only. Does NOT build core.
pnpm --filter extension test    # routed through turbo since M3-5 (see below).
```

**Why this matters more than a stale artifact usually would.** This is not a
"you'll see an old string in the UI" problem — it silently voids tests. It was
found during M3-5 while mutation-testing a security control: disabling the
Google Fonts stylesheet sanitiser's host check in `packages/core/src` and
running `pnpm --filter extension test` gave **211 passed**, because Vitest was
still importing the pre-mutation `dist`. `pnpm test` and `pnpm test:e2e` both
caught it. A green suite that is testing yesterday's code is exactly the
failure mode this project has been bitten by before, and it is invisible:
nothing warns you, the tests just pass.

`apps/extension`'s own `test` script therefore runs
`turbo run build --filter=extension^...` as a `pretest` step — `^...` selects
the package's *dependencies*, excluding the package itself, so there is no
recursion — which makes the hazard unreachable rather than merely documented.
`pnpm --filter extension build` remains a bare `wxt build`: it is a build
command, not a test command, and making it silently build other packages would
be surprising in the other direction. Use `pnpm build` if you want the
workspace.

## The two rules a reviewer rejects on sight

1. **No `chrome.*`/`browser.*` inside `packages/core`.** If a PR adds one,
   `pnpm guard:core:no-extension-apis` fails and CI fails with it — this
   isn't a style opinion, it's the boundary the whole testing strategy is
   built on (Technical Design §3).
2. **Never interpolate an untrusted captured string directly into CSS.** Any
   code building a stylesheet from a `Capture`'s family names or other
   captured values must go through a fixed property whitelist and a typed
   serialiser (quoted + escaped family names, re-serialised numerics), never
   plain string concatenation/interpolation — this is the mitigation for the
   project's one real cross-origin vulnerability class (Technical Design
   §7.1). A PR that builds a CSS string with a captured value spliced in
   directly should be rejected regardless of how narrow the change looks.
