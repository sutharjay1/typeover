# Typeover

Copy the typography from any website and try it on your own — live, in the browser.

**Status: in development.** Typeover is not yet published to the Chrome Web Store. This
repository tracks the build from foundation through launch; see
[`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) for how the pieces fit together.

## What it is

Typeover is a browser extension that reads the type system of a page you're looking at —
families, weights, the size scale, line-heights, letter-spacing — and lets you apply that
same system to a different page, live, so you can judge it in context instead of on a
specimen page. Two clicks: Copy on the site you admire, Apply on your own. No font picker,
no design tool, no account.

## Zero Data

Typeover collects no data, transmits no data, and has no backend, no accounts, and no
telemetry. Everything runs locally in your browser, on the page you explicitly activate the
extension on. Font bytes fetched while capturing a typography system live in memory for
that browsing session only — nothing is written to disk, and no request is ever made to a
server operated by the developer.

Fonts are the one part of the extension that fetches anything at all, and that logic lives
in one place: [`packages/core/src/fonts/`](./packages/core/src/fonts/). If a network call to
a developer-controlled host ever existed in this codebase, that is where it would be — the
directory is intentionally free of `chrome.*`/`browser.*` APIs so it stays unit-testable
(enforced by [`scripts/guard-core-no-extension-apis.mjs`](./scripts/guard-core-no-extension-apis.mjs)),
and it never talks to anything but the page already open in the user's tab or a public font
CDN, on the user's own action.

See [`PRIVACY.md`](./PRIVACY.md) for the full policy and [`FONT-LICENSING.md`](./FONT-LICENSING.md)
for how font licensing is handled.

## Install

Not yet published. Typeover is coming to the Chrome Web Store — this line will be replaced
with a real listing link once the first submission clears review.

## Contributing

Contributions are welcome. See [`CONTRIBUTING.md`](./CONTRIBUTING.md) for local setup, the
DCO sign-off process, and the project's scripts. Please also read the
[`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md). To report a security issue, see
[`SECURITY.md`](./SECURITY.md) instead of filing a public issue.

## License

Typeover is released under [GPL-3.0-or-later](./LICENSE).

> Typeover is released under GPL-3.0. The name "Typeover", the logo, and the Chrome Web Store listing are not covered by that license and remain reserved. Forks are welcome — please ship them under a different name.
