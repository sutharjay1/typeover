# Font Licensing

Web font licenses are domain-locked: a typical license grants the right to display text via `@font-face` on one licensee-owned domain and forbids sharing that license across other sites. Typeover previews another site's typography on your own page, so it's designed to minimize that exposure on every axis it controls.

Mitigations built into the product:

- Session-only, in-memory font bytes — never written to disk.
- Never exports a font file. Only names and typographic values are exported.
- All font fetching happens in your own browser, directly from the source page — never proxied through a server Typeover operates.
- Token-gated or referrer-gated font CDNs are never bypassed.
- Detected commercial fonts are substituted by default with a free alternative, clearly labeled, instead of carrying over real bytes.
- Commercial fonts show the foundry's name and a link to buy a proper license.

Foundries can request that a specific font family be excluded from preview and byte-transfer entirely — see the opt-out process in the canonical document.

This page is a short summary. The canonical, full font-licensing policy — including the foundry opt-out process and where the exclusion list lives in the code — lives at [FONT-LICENSING.md](https://github.com/sutharjay1/typeover/blob/main/FONT-LICENSING.md) in the repository root, and this summary will never contradict it.
