# Contributing to Typeover

For a small fix, open a pull request directly. For a feature or a change to how Typeover handles fonts or permissions, [open an issue](https://github.com/sutharjay1/typeover/issues/new/choose) first. Report vulnerabilities [privately](./SECURITY.md).

## Set up a fork

Fork the repository on GitHub. Clone your fork, then run these commands from its root with Node.js 22.22.3 and pnpm 10.10.0.

```sh
git switch -c fix/preview-spacing
pnpm install --frozen-lockfile
pnpm build
```

The [build guide](./docs/BUILD.md) explains how to load the extension in Chrome and Firefox. See the [architecture](./docs/ARCHITECTURE.md) for the boundary between the browser extension and the typography engine. Keep browser APIs and runtime dependencies out of `packages/core`.

## Verify your change

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm guard:core
pnpm guard:license
pnpm guard:storage
pnpm guard:manifest
```

Use `pnpm format` for formatting. For a browser behavior change, install Chromium with `pnpm exec playwright install chromium` and run `pnpm test:e2e --workers=1`. The [build guide](./docs/BUILD.md#checks) also covers testing the toolbar in Chrome and Firefox.

## Sign off your commits

Read the [Developer Certificate of Origin 1.1](https://developercertificate.org/). By signing off, you certify that you have the right to submit your contribution under the project's license. Typeover uses the DCO and does not require a separate contributor license agreement.

Check your Git name and email before committing. Both appear in the public commit history. Use an email address you are comfortable publishing.

```sh
git commit -s -m "fix(core): preserve spacing when reverting a preview"
git log -1 --format=%B
```

Every commit should include a `Signed-off-by: Your Name <your-email>` trailer. To add a missing sign-off to your own latest commit, run `git commit --amend --no-edit -s` before pushing.

## Pull requests

- Keep the change focused. Explain what a user will notice and link the related issue.
- Include the commands you ran and the results. For bug fixes, give the steps that failed before the change and the outcome after it. Add a regression test for engine changes.
- For visual changes, include before-and-after screenshots, the browser version, and the viewport size. Remove private URLs, account details, and page content.
- Include the source, license, and required notices for any new third-party assets. Use synthetic or appropriately licensed test fonts.
- Push your branch to your fork, open a pull request against `main`, and check the [CI results](https://github.com/sutharjay1/typeover/actions/workflows/ci.yml).

All contributors follow the [Code of Conduct](./CODE_OF_CONDUCT.md).
