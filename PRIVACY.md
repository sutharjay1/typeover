# Privacy Policy

**Last updated:** 2026-12-25. This policy covers the Typeover browser extension and its project site.

## What Typeover keeps

The Typeover extension has no account, backend, telemetry, analytics, or remote error reporting.

When you click **Copy**, Typeover reads typography values from the current page, including font family, weight, size, line height, and letter spacing. It keeps the latest capture, its source origin, and any prepared font assets in the extension’s session storage. It also stores the injected stylesheet and preview status needed to restore a destination tab. The browser clears session storage when it closes. Typeover does not write captured font files to persistent extension storage. The browser manages its own network cache.

## What Typeover requests

Typeover uses `activeTab`, `scripting`, and `storage`. The browser grants temporary access when you invoke the extension. Typeover reads or restyles the top-level document when you use its controls and removes its injected styles when you revert or replace the preview.

## Font requests

When an eligible face is available through Google Fonts, Typeover can ask the browser to request a stylesheet or font directly from Google’s font endpoints. A stylesheet request contains the requested font family and style. The browser may include source or destination origin and other ordinary request metadata. Firefox discloses these requests as website content and browsing activity during installation. Typeover sends no requests to a developer-controlled server and does not send page text to Google. See [Font Licensing](./FONT-LICENSING.md) for the eligibility and fallback rules.

The project site serves the open-license Inter font with the site files. Its demo runs with local assets.

The site uses [Kobbe](https://kobbe.io) for cookieless analytics. Kobbe receives the page path, site hostname, referring site, visit time and ordinary request metadata. It does not run when your browser sends Global Privacy Control or Do Not Track. The extension does not include it.

## Questions and updates

See [Security](./SECURITY.md) for reporting security issues. Project changes are recorded in the [changelog](./CHANGELOG.md).
