# Typeover

Copy a website’s type system and preview it on your own page, live in Chrome or Firefox.

Typeover captures type families, weights, sizes, line heights, and letter spacing. Click **Copy** on a reference page, switch tabs, and click **Apply**. Use **Revert** to remove the preview. Typeover reports when a browser or page policy prevents a font from rendering.

## Run locally

Use Node.js 22.22.3 and pnpm 10.10.0.

```sh
pnpm install --frozen-lockfile
pnpm build
```

- **Chrome** · Load `apps/extension/.output/chrome-mv3/` unpacked from `chrome://extensions`.
- **Firefox** · Load `apps/extension/.output/firefox-mv3/manifest.json` as a temporary add-on from `about:debugging#/runtime/this-firefox`.
- **Portfolio demo** · Serve the files in `apps/web/dist/` to try switching typography on a sample page.

The [build guide](./docs/BUILD.md) covers local installation, release archives, and verification. Store distribution requires signing and review through the relevant store.

### Annotate the local site

Run `pnpm --filter web dev` and open [the local preview](http://127.0.0.1:50299/). Click the Agentation icon in the bottom-right corner, select an element, and add a note. Use **Copy feedback** to paste the notes into your coding agent. Notes stay in browser storage. Only the local development server loads the toolbar.

## Privacy and fonts

Typeover has no backend, accounts, or telemetry. It acts in tabs you explicitly select and keeps the latest capture and fetched font assets in browser session storage. When an eligible font is available through Google Fonts, the browser can request it directly. The [privacy policy](./PRIVACY.md) and [font licensing notes](./FONT-LICENSING.md) explain what happens when fonts are restricted or unavailable.

## Contribute

See the [architecture](./docs/ARCHITECTURE.md), [development guide](./docs/DEVELOPMENT.md), [contribution guidelines](./CONTRIBUTING.md), and [security reporting policy](./SECURITY.md).

Typeover is released under [GPL-3.0-or-later](./LICENSE). The Typeover name, logo, and store listings are reserved. The bundled Inter font is distributed under the [SIL Open Font License](./apps/extension/public/fonts/Inter-OFL.txt).
