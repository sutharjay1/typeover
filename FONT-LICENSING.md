# Font Licensing

**Last updated:** 2026-09-04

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
| **Substitute-by-default for detected commercial fonts** | Fonts Typeover recognizes as commercially licensed are not carried over as real bytes by default. A metrically similar free alternative is applied instead, and clearly labeled as a substitute in the UI — never silently. **This applies to the Google Fonts fallback too, for a reason that is not obvious — see the note below the table.** |
| **Foundry name + Buy link on commercial fonts** | Where a font is identified as commercial, the UI shows the foundry's name and a link to purchase a proper license, instead of (or alongside) offering any preview at all. |

### A hazard the Google Fonts fallback creates, and how it is closed

SPEC §6.4's fallback chain has a rung that loads a family from Google Fonts when its own bytes
cannot be carried. It would be reasonable to assume that rung is licensing-safe by construction —
Google Fonts is the open-licence catalogue, after all. **It is not.**

Measured against the public `fonts.googleapis.com/css2` endpoint on 2026-09-05 (commands and raw
results in [`docs/spikes/2026-09-google-fonts-csp.md`](./docs/spikes/2026-09-google-fonts-csp.md)),
that endpoint **also serves families Google licenses for its own products**, from a separate,
restricted delivery path (`fonts.gstatic.com/l/font?kit=…&skey=…` rather than the open catalogue's
`fonts.gstatic.com/s/…`). It answers `200 OK` for **Helvetica, Helvetica Neue, Proxima Nova, Times
New Roman, Georgia, Verdana, Avenir and Consolas** — eight commercial families, **seven of which
are rows in the substitution table below** (Verdana is not a row; it was measured because it is a
commonly self-hosted commercial face, not because Typeover substitutes it).

So a fallback that decided "is this family on Google Fonts?" by asking the endpoint would have
served Monotype's Helvetica onto a third-party page on the strength of an HTTP status code,
skipping the substitute-by-default mitigation entirely. Three independent things stop that, and
all three are enforced by tests rather than by convention:

1. The Google Fonts rung consults a **curated catalogue** of families verified by hand to be in the
   *open* catalogue, never a live probe. A 200 is not accepted as evidence.
2. That catalogue **contains no family from the substitution table**, asserted directly.
3. The fallback chain **skips the Google Fonts rung entirely** for any family the
   substitute-by-default rule covers, so the question never even arises for a commercial family.

If you are adding a row to either table, the check that matters is not "did fonts.google.com show
me a result" — it is whether the CSS2 response for that family contains `fonts.gstatic.com/s/` URLs
and no `fonts.gstatic.com/l/font?kit=` ones. The exact command is in
`packages/core/src/fonts/google.ts`.

These mitigations are described at the design level in the project's
[spec, §9.1](./SPEC.md#91-font-licensing) and the corresponding entries in the [technical
design's security model, §8](./docs/superpowers/specs/2026-09-03-typeover-design.md#8-security-model).
**Every row in the table above describes the product's committed design and intended
behavior. Some of it is now shipped code and some of it is not, so here is exactly where the
line falls today**, as of the milestone this document was last updated for:

- **Built and running.** Reading a page's typography, resolving its `@font-face` rules,
  classifying where each font comes from, detecting icon fonts, and running all of that from
  the content script on the source page. **None of this fetches a single font byte** — it
  reads names, URLs and CSS values only.
- **Built, and now reachable in principle.** The substitution table documented in the next
  section, and the fallback-chain resolver that orders the four rungs and applies the
  substitute-by-default rule (`packages/core/src/fonts/resolve.ts`). Both are tested. **Nothing
  in the live apply path calls the resolver yet** — wiring it in belongs to the apply milestone —
  so the ordering is a property of tested code that no user-facing flow reaches.
- **Built.** Fetching font bytes from the source page's own context, validating them, encoding
  them, holding them in session storage, and loading a family from Google Fonts. Both of those
  fetches reach a third party in the common case, and the distinction between them is the one
  that matters here:
  - The **byte fetch** only ever requests a URL the *source page's own* `@font-face` already
    named, from that page's own context, under the CORS grant the page itself relies on. Typeover
    picks nothing; it re-issues a request the browser already made.
  - The **Google Fonts loader** is the only code in the project that requests an origin
    *Typeover* chose. That origin is a `https://fonts.googleapis.com` literal in the source with
    no configuration seam, the request carries nothing but a family name, weight and style, and
    it is reachable only from an explicit user action — see SPEC §8.3, which carves out exactly
    this case and nothing wider.
- **Not built.** Applying a capture to a target page at all, which is where the labelling these
  mitigations promise ("clearly labeled as a substitute in the UI") actually happens.

So the mitigations that concern *font bytes* — session-only storage, never exporting a font
file, no proxy, no CDN-bypass — describe committed design for machinery that does not exist
yet, and should not be read as claims about the current build. This document describes the
design intent honestly and will be updated if the shipped behavior ever needs to diverge
from what's written here.

## The substitution table

Substitute-by-default is the mitigation with the most exposure attached to it, because it is
the one where Typeover names a *different* font and renders that instead. That only helps if
the replacement is genuinely free to use, so the list of replacements is a fixed, curated
table in
[`packages/core/src/fonts/substitute.ts`](./packages/core/src/fonts/substitute.ts) rather
than anything computed at runtime, and every family it can name is recorded below with the
licence that makes it safe to name.

**Every target below is free for anyone to use, redistribute, and serve on any domain**, at
no cost and with no domain lock — which is precisely the property the commercial licences
discussed above lack. All of them are published on Google Fonts, which is how the extension
will deliver them — that delivery step is part of the apply pipeline described as "not
built" above, and today nothing loads any of these fonts.

| Substitute family | Licence | Notes |
|---|---|---|
| **Arimo** | SIL OFL 1.1 | Steve Matteson / Google. Metric-compatible with Arial. First released in 2010 among the Chrome OS core fonts under Apache 2.0 and later redistributed under the OFL; both are free licences. |
| **Cousine** | SIL OFL 1.1 | Steve Matteson / Google. Metric-compatible with Courier New. Same Chrome OS core-fonts release and same Apache-2.0-then-OFL history as Arimo. |
| **Gelasio** | SIL OFL 1.1 | Eben Sorkin. Metric-compatible with Georgia. |
| **Inconsolata** | SIL OFL 1.1 | Raph Levien. |
| **Inter** | SIL OFL 1.1 | Rasmus Andersson; the OFL 1.1 text ships as `LICENSE.txt` in the root of the [source repository](https://github.com/rsms/inter) (not as `OFL.txt`). |
| **Jost** | SIL OFL 1.1 | Owen Earl / indestructible type*. |
| **Montserrat** | SIL OFL 1.1 | Julieta Ulanovsky and contributors. |
| **Source Sans 3** | SIL OFL 1.1 | Paul D. Hunt / Adobe; OFL since its 2012 release as Source Sans Pro. |
| **Tinos** | SIL OFL 1.1 | Steve Matteson / Google. Metric-compatible with Times New Roman. Same Chrome OS core-fonts release and same Apache-2.0-then-OFL history as Arimo. |

Two rules govern that table, and both are enforced by tests rather than by review alone:

- **A family with an unclear licence does not go in.** Where a candidate's licence history
  could not be summarised honestly, it was left out and the commercial families it would
  have served fall through to a name-only label instead. A short table is the point.
- **A commercial family with no curated match is never guessed at.** Typeover does not
  reach for a "close enough" free font it has not deliberately paired; it tells the user
  plainly that only the font's name transferred. Most of the commercial web is in that
  category and is expected to stay there.

One obligation is worth stating before it becomes live. The OFL requires its licence text to
travel with the font files whenever those files are redistributed. That obligation is not
engaged while a substitute is delivered as a Google Fonts link — Typeover redistributes
nothing in that case, it points a page at a font the way any website does. It *would* be
engaged the moment anything in this project bundles or ships font bytes for a substitute, and
that is a condition of doing so, not an afterthought to it.

The same table is where Typeover's knowledge of *which* families are commercial currently
lives. That knowledge is necessarily partial: a family's absence from it is not a finding
that the family is freely licensed, only that Typeover has no curated replacement for it.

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
