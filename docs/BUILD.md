# Build

How to build Typeover from source and load it as an unpacked extension. This
document stops at "it's loaded and running unpacked" — packaging a release
zip, versioning, and Chrome Web Store / AMO submission are a separate guide,
`docs/DEPLOYMENT.md`, planned for M7 and not written yet.

## Prerequisites

| Tool | Version | Pinned by |
| --- | --- | --- |
| Node.js | `22.22.3` | [`.nvmrc`](../.nvmrc) |
| pnpm | `10.10.0` | the `packageManager` field in [`package.json`](../package.json) |

Both are pinned exactly, not as ranges — `pnpm install` with a mismatched pnpm
version will refuse to run under Corepack. If you use `nvm`, `nvm use` in the
repo root picks up `.nvmrc` automatically.

## Install

```sh
git clone https://github.com/sutharjay1/typeover.git
cd typeover
pnpm install
```

This installs dependencies for every workspace package (`apps/extension`,
`apps/web`, `packages/core`, `packages/tsconfig`, `packages/biome-config`) in
one pass, via the workspaces declared in
[`pnpm-workspace.yaml`](../pnpm-workspace.yaml).

## Building the Chrome extension

Chrome (MV3) is the only build target that exists today. Build it with:

```sh
pnpm --filter extension build
```

This runs `wxt build` inside `apps/extension` and writes the built,
unpacked extension to:

```
apps/extension/.output/chrome-mv3/
```

That directory — not the repo root, not `apps/extension/` — is what you load
into Chrome and what `pnpm test:e2e` points Playwright at.

You can also build everything in the workspace (the extension, the web app,
and `packages/core`) in dependency order with the root `pnpm build` (`turbo
run build`), but if you only want the extension, `pnpm --filter extension
build` is faster and sufficient.

## Loading it unpacked in Chrome

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Select `apps/extension/.output/chrome-mv3/` (the directory produced by the
   build above, not a zip).

Chrome loads the extension and assigns it a local extension id. The icon
appears in the toolbar (pin it via the puzzle-piece menu if it doesn't show).

### Confirming the permission list

Chrome's install/details view for the extension should show exactly:

- **Read your browsing history and site content while you're on the page you
  activate the extension on** — this is `activeTab`, granted only by an
  explicit click on the extension's icon.
- Storage — `storage`, used for `chrome.storage.session` (font bytes,
  in-memory, cleared on browser close) and `chrome.storage.local` (capture
  metadata only).
- No standing "read and change all your data on all websites" line. There are
  no `host_permissions` — the manifest's `host_permissions` is an empty
  array, and `<all_urls>` is listed only under `optional_host_permissions`,
  which means it is requested at runtime (if a future edge case needs it),
  never granted at install.

This matches [`apps/extension/wxt.config.ts`](../apps/extension/wxt.config.ts):

```jsonc
{
  "permissions": ["activeTab", "scripting", "storage"],
  "host_permissions": [],
  "optional_host_permissions": ["<all_urls>"]
}
```

If the installed extension's permission prompt ever shows more than this, the
manifest has drifted from SPEC §6.6's review-velocity decision and that's
worth a bug report before anything else.

## Firefox — planned, not built yet

Firefox is Milestone 9 (see the Technical Design's milestone table) and has
no build script today. There is **no `build:firefox` command** — don't run
one; it doesn't exist. What's already true is that WXT (the build tool this
project uses) supports Firefox as a build target out of the box, which is
part of why it was chosen over alternatives (SPEC §6.1) — porting is expected
to be a configuration change (a target flag to WXT's build, plus a
`browser_specific_settings` block for AMO) rather than a second codebase,
because `packages/core` never references `chrome.*`/`browser.*` in the first
place (enforced by `pnpm guard:core`).

When that milestone lands, loading a Firefox build unpacked works the same
way in spirit as Chrome's, through a different door: open
`about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and
select the built manifest file (Firefox's temporary-load flow picks a file,
not a directory). This section will be updated with the real
`pnpm --filter extension build:firefox`-shaped command once M9 adds it —
until then, treat any reference to a Firefox build command elsewhere as
aspirational.
