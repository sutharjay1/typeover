# Contributing to Typeover

Thanks for considering a contribution. This project is early — the engine (`packages/core`)
is still being built out milestone by milestone — so please open an issue before starting
significant work, to avoid duplicate effort against a moving foundation.

## Sign-off, not a CLA

Typeover uses the **Developer Certificate of Origin (DCO)** instead of a Contributor
License Agreement. There is **no CLA** to sign — a CLA adds friction for contributors and
signals a future relicense, which this project has no intention of doing (see [§8.1 of the
spec](./SPEC.md#8-open-source-setup)).

The DCO is a lightweight attestation that you wrote the contribution, or otherwise have the
right to submit it under the project's license. Every commit must carry a `Signed-off-by`
trailer. The easiest way to add it is the `-s` flag:

```sh
git commit -s -m "fix: description of the change"
```

This appends a line like:

```
Signed-off-by: Your Name <your.email@example.com>
```

using the name and email from your git config. Pull requests with unsigned commits will be
asked to amend and force-push before merge (`git commit --amend -s`, or `git rebase
--signoff HEAD~N` for a range).

## Local setup

Requirements: Node (see [`.nvmrc`](./.nvmrc)) and [pnpm](https://pnpm.io) (see the
`packageManager` field in [`package.json`](./package.json)).

```sh
pnpm install
```

Key scripts, run from the repo root:

| Script | What it does |
|---|---|
| `pnpm build` | Builds every package/app via Turborepo (`turbo run build`). |
| `pnpm lint` | Runs Biome (`biome check .`) across the workspace. |
| `pnpm format` | Applies Biome's formatter in place. |
| `pnpm typecheck` | Runs `tsc` across every package (`turbo run typecheck`). |
| `pnpm test` | Runs the test suite (`turbo run test`). Vitest suites land starting with the capture engine milestone; a package with no tests yet is skipped, not a failure. |
| `pnpm guard:core` | Enforces the `packages/core` boundary: no `chrome.*`/`browser.*` references and zero runtime dependencies. |
| `pnpm guard:license` | Checks that first-party source files carry the required SPDX header. |

Run `pnpm lint`, `pnpm typecheck`, and `pnpm test` before opening a pull request. CI runs
the same checks.

## Code style

Formatting and linting are handled by [Biome](https://biomejs.dev) via the shared
[`@typeover/biome-config`](./packages/biome-config) package — don't hand-format. TypeScript
runs in `strict` mode across the workspace via
[`@typeover/tsconfig`](./packages/tsconfig).

`packages/core` must stay free of `chrome.*`/`browser.*` extension APIs and runtime
dependencies — this is what keeps the capture engine unit-testable without a browser and
keeps a future Firefox port a configuration change rather than a rewrite. Both constraints
are enforced by `pnpm guard:core`, not just documented; a pull request that fails it will
fail CI.

## On the store-publishing secrets

You may notice `.github/workflows/release.yml` (once it lands) references
`CHROME_CLIENT_ID`, `CHROME_CLIENT_SECRET`, and `CHROME_REFRESH_TOKEN` as GitHub Actions
secrets, used to drive `chrome-webstore-upload-cli` for automated Chrome Web Store
publishing.

**This is not a violation of the project's no-API-keys rule.** That rule (spec §8.3) is
about what ships in the extension bundle a user installs: no key, token, account, or login
the user has to provide, and nothing like that present in the shipped code. The store
secrets are the opposite of that — they are the maintainer's own CI credentials, held by
GitHub Actions, used only to push a built zip to the Chrome Web Store on a tagged release.
They never appear in, or are read by, any code that ships to users. Forks without these
secrets configured simply skip the publish job rather than failing the build.

If you're auditing the repo for the "zero API keys" claim, this is the one place secrets
appear in the codebase, and it's the expected, documented exception — please don't file an
issue about it without reading this section first.

## Pull requests

- Keep PRs scoped to one change. A PR that touches `packages/core` and the extension shell
  in the same diff is harder to review and more likely to blur the architectural boundary
  described above.
- Describe *why*, not just *what*, in the PR description.
- Add or update tests for anything in `packages/core` — it's the highest-leverage code in
  the project and the part most worth keeping regression-safe.

## Reporting bugs and requesting features

Open a GitHub issue. For anything that looks like a security vulnerability, do **not** open
a public issue — see [`SECURITY.md`](./SECURITY.md) instead.

## Code of Conduct

This project follows the [Contributor Covenant](./CODE_OF_CONDUCT.md). By participating,
you're expected to uphold it.
