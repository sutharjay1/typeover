# Build and verify Typeover

Use Node.js 22.22.3 and pnpm 10.10.0 from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm guard:manifest
```

The build creates Chrome and Firefox extension folders, the shared engine, and the static site. Both extensions use Manifest V3 and request `activeTab`, `scripting`, and `storage`. The Firefox build targets desktop Firefox 140 and newer and discloses font-request data through Firefox’s install prompt.

## Chrome

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select `apps/extension/.output/chrome-mv3/`.
3. Pin Typeover from the extensions menu.

## Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on** and select `apps/extension/.output/firefox-mv3/manifest.json`.
3. Pin Typeover from the extensions menu if needed. Temporary add-ons are removed when Firefox closes.

## Try the extension

Open a normal web page and your destination in separate tabs. Click Typeover and **Copy** on the reference, then click Typeover and **Apply** on the destination. Look at the font status in the popup and use **Revert** to restore the destination. For an offline smoke test, run `node tests/server.mjs` and try `http://localhost:4173/toolbar-source/` and `http://localhost:4173/apply-target/`.

Typeover previews typography in the top-level document. Browser pages, restricted store pages, and PDFs are outside its scope. The availability of the exact face depends on the font, browser, and destination policy. A cold font request can extend capture or preview time. With a warning or uncertain result, compare the preview and original visually before using it as a design reference.

## Checks

Run the complete checks from the repository checkout. The store-review source ZIP includes build inputs, documentation, and browser fixture data. WXT omits unit and Playwright spec files from that archive.

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm guard:core
pnpm guard:license
pnpm guard:storage
pnpm exec playwright install chromium
pnpm test:e2e --workers=1
```

The Chromium fixture suite tests individual engine behaviors. For the browser-action acceptance test, point `TYPEOVER_CHROME` to a Chrome for Testing executable, `TYPEOVER_FIREFOX` to an official desktop Firefox executable, and `TYPEOVER_GECKODRIVER` to geckodriver, then run `pnpm test:toolbar`. The runner exercises unmodified extension packages in isolated profiles. It records evidence in `test-results/toolbar/` by default.

## Portfolio and release archives

Run `pnpm release:zip` to build the Chrome and Firefox upload archives in `apps/extension/.output/`. They are unsigned local release artifacts. Public distribution requires publishing in the Chrome Web Store and signing or listing through Mozilla Add-ons.

Run `pnpm release:portfolio` to build the portfolio site with downloadable local Chrome and Firefox packages.

The static portfolio demo is in `apps/web/dist/`. Serve that directory with any static host or run `python3 -m http.server 4175 --directory apps/web/dist` and open `http://localhost:4175`. Its navigation and assets use relative paths, so the site can also be hosted under a portfolio subdirectory.
