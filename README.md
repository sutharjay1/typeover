<p align="center">
  <img src="./docs/typeover.png" width="76" height="76" alt="">
</p>
<h1 align="center">Typeover</h1>
<p align="center">Try another site's typography on your page without editing your CSS.</p>
<p align="center">
  <a href="https://typeover.sutharjay.com/#playground">Try the demo</a> ·
  <a href="#install">Install</a> ·
  <a href="./CONTRIBUTING.md">Contribute</a> ·
  <a href="./LICENSE">GPL-3.0-or-later</a>
</p>

## How it works

1. Open a page you like, click Typeover, and choose **Copy**. Typeover captures the fonts, sizes, weights, line heights, and letter spacing.
2. Switch to your page and choose **Apply**. Your words stay the same so you can see how the new type affects headings, paragraphs, and line breaks.
3. Choose **Revert** to restore the original styles.

Use ordinary web pages. Browser settings, extension stores, and PDFs are restricted. If a font is unavailable, check the popup to see which fallback was used.

## Install

These desktop builds are unsigned. You can [build them yourself](#build-from-source) or use the ZIPs below. Keep the extracted folder in a permanent location.

### Chrome 106+

1. [Download Typeover for Chrome](https://typeover.sutharjay.com/downloads/typeover-0.1.0-chrome.zip) and unzip it.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select the folder containing `manifest.json`.
4. Open the extensions menu and pin **Typeover**.

### Firefox 140+

1. [Download Typeover for Firefox](https://typeover.sutharjay.com/downloads/typeover-0.1.0-firefox.zip) and unzip it.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on** and select `manifest.json` inside the extracted folder.

Firefox removes temporary add-ons when it restarts. Repeat steps 2 and 3 to load Typeover again.

### Build from source

Use Node.js 22.22.3 and pnpm 10.10.0. The [v0.1.0 source ZIP](https://typeover.sutharjay.com/downloads/typeover-0.1.0-sources.zip) accompanies the downloads above. To build the latest code, clone the repository and run the following commands.

```sh
git clone https://github.com/sutharjay1/typeover.git
cd typeover
pnpm install --frozen-lockfile
pnpm build
```

Follow the browser steps above using the matching build output.

| Browser | Select |
| --- | --- |
| Chrome | `apps/extension/.output/chrome-mv3/` |
| Firefox | `apps/extension/.output/firefox-mv3/manifest.json` |

See the [build guide](./docs/BUILD.md) for verification steps and packaging.

### Annotate the local site

Run `pnpm --filter web dev` and open [the local preview](http://127.0.0.1:50299/). Click the Agentation icon in the bottom-right corner, select an element, and add a note. Use **Copy feedback** to paste the notes into your coding agent. Notes stay in browser storage. Only the local development server loads the toolbar.

## Privacy and fonts

Typeover keeps the latest capture in browser session storage. It has no account system or telemetry. Your browser may request eligible fonts directly from Google Fonts. Previewing a font gives you no additional rights to publish or redistribute it.

[Privacy policy](./PRIVACY.md) · [Font licensing](./FONT-LICENSING.md) · [Report a security issue privately](./SECURITY.md)

## Contributing

[Open an issue](https://github.com/sutharjay1/typeover/issues/new/choose) or send a focused pull request. Include steps to reproduce the issue and evidence of the fix, such as a regression test or before-and-after screenshots. Sign off each commit with `git commit -s` under the [Developer Certificate of Origin](https://developercertificate.org/).

[Contribution guide](./CONTRIBUTING.md) · [Contributors](https://github.com/sutharjay1/typeover/graphs/contributors) · [CI results](https://github.com/sutharjay1/typeover/actions/workflows/ci.yml)

## License

Typeover's code is free software under the [GNU General Public License, version 3 or later](./LICENSE), without warranty. If you distribute a modified version, keep the notices, document your changes, and provide the corresponding source under the GPL when distributing binaries.

The bundled fonts have separate SIL Open Font License 1.1 notices for [Inter](./apps/extension/public/fonts/Inter-OFL.txt), [DM Sans](./apps/web/public/fonts/dm-sans-OFL.txt), and [Barlow Condensed](./apps/web/public/fonts/barlow-condensed-OFL.txt).

The Typeover name and logo identify the official project. No trademark rights are granted. Please use distinct branding for independently distributed forks.
