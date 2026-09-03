# Font Licensing

**Last updated:** 2026-09-03

This document explains how Typeover handles font licensing — the legal position it's
designed around, the specific mitigations built to respect it, and how a foundry can ask to
have a font excluded from previewing entirely.

## The position: web font licenses are domain-locked

Most commercial web font licenses grant the right to display text via `@font-face` on a
single domain named in the license's order form — a domain owned and controlled by the
licensee — and explicitly forbid using the font on other domains. Foundries generally state
that one web license cannot be shared across multiple sites.

Typeover's core feature is capturing typography from one site and previewing it on another.
Read literally, rendering Site A's licensed font on Site B falls outside the grant Site A's
owner holds — "it's only a preview, and it's temporary" is a mitigating fact about the
product's design, not a legal defense, and we don't treat it as one.

Font licenses also frequently restrict "modification" of the font file, which designers
often read broadly enough to cover any technical repackaging, including re-encoding. Base64
encoding a font's bytes for transport is not modification of the font data — the decoded
bytes are byte-identical to the original — but it's a technical argument, not a settled
one, and Typeover doesn't lean on it as license.

Given that, Typeover is designed to make the actual exposure as small as it can be, on
every axis that's under its control.

## Mitigations Typeover is designed around

| Mitigation | What it means in practice |
|---|---|
| **Session-only, in-memory font bytes; nothing durable on disk** | Font bytes fetched during a capture live only in `chrome.storage.session`, which Chrome clears when the browser closes. They are never written to `chrome.storage.local`, IndexedDB, the filesystem, or anywhere else. A restart leaves nothing behind. |
| **Never exports a font file** | Typeover's export features (CSS custom properties, a Tailwind theme block, JSON) emit font *names* and typographic *values* — never the font's binary data. There is no "save font" or "download font" action anywhere in the product. |
| **All fetching happens in the user's own browser; no proxy, ever** | Font bytes are fetched directly by the content script running on the source page — reusing the exact CORS grant that page's own font-loading already relies on — never routed through a server Typeover operates. There is no such server to route through. |
| **Never bypasses token-gated or referrer-gated font CDNs** | If a font is served behind a signed URL, a referrer check, or any other access control the foundry's CDN enforces, Typeover does not attempt to defeat that control. A font that can't be fetched under the same rules the source page itself relies on falls through to the substitution/fallback chain below, rather than being forced through. |
| **Substitute-by-default for detected commercial fonts** | Fonts Typeover recognizes as commercially licensed are not carried over as real bytes by default. A metrically similar free alternative is applied instead, and clearly labeled as a substitute in the UI — never silently. |
| **Foundry name + Buy link on commercial fonts** | Where a font is identified as commercial, the UI shows the foundry's name and a link to purchase a proper license, instead of (or alongside) offering any preview at all. |

These mitigations are described at the design level in the project's
[spec, §9.1](./SPEC.md#91-font-licensing) and the corresponding entries in the [technical
design's security model, §8](./docs/superpowers/specs/2026-09-03-typeover-design.md#8-security-model).
**Every row in the table above describes the product's committed design and intended
behavior, not shipped code.** Typeover is pre-implementation: the capture, storage, apply,
and font-classification pipeline this table describes — session storage, the substitution
engine, the skip list, the CDN-bypass avoidance — is still being built. None of it should be
read as a claim about the current build's behavior. This document describes the design
intent honestly and will be updated if the shipped behavior ever needs to diverge from what's
written here.

## Foundry opt-out

If you're a foundry (or represent one) and want a specific font family excluded from
Typeover's preview and byte-transfer path entirely — meaning Typeover will never fetch or
transfer that font's bytes, and will fall straight to a free substitute or a
family-name-only label — you can ask for that, and it will be honored.

**How the skip list works:** the list of fonts excluded from byte transfer is a hardcoded
list maintained in the codebase, in
[`packages/core/src/fonts/`](./packages/core/src/fonts/) — the same module responsible for
classifying and substituting fonts generally. It ships inside the extension bundle, so an
opted-out font is excluded for every user, in every install, not behind a runtime toggle or
a server-side flag (Typeover has no server to hold one).

**How to request removal:**

1. Open an issue on [the repository](https://github.com/sutharjay1/typeover/issues) titled
   `Font opt-out: <foundry / family name>`, or contact the maintainer via
   [@sutharjay1](https://github.com/sutharjay1) on GitHub if you'd prefer not to file a
   public issue.
2. Identify the font family (and foundry, if the family name alone is ambiguous) you want
   excluded.
3. The family will be added to the skip list in `packages/core/src/fonts/` in the next
   release. Once merged, Typeover will never transfer that font's bytes — it substitutes or
   falls back to family-name-only for that family, the same as it already does for any font
   it can't safely fetch.

This is a published, good-faith process, not a guarantee against every possible edge case —
if you believe Typeover's behavior toward your fonts falls short of what's described here
after an opt-out request, please say so via the same channel.

## Questions

For anything not covered here, open an issue on [the repository](https://github.com/sutharjay1/typeover),
or see [`PRIVACY.md`](./PRIVACY.md) for the separate (and simpler) question of what data
Typeover collects, which is none.
