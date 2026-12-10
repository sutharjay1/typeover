# Font Licensing

**Last updated:** 2026-12-10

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

## Release behavior

- Typeover uses a curated open Google Fonts catalogue to choose downloadable family and style combinations. A family name from a source page alone does not establish reuse rights.
- Existing system faces can render from the user’s browser environment. When an eligible original does not render, the popup describes the substitute or target fallback used.
- Captured assets live in the extension’s session storage. Typeover does not offer a font-download action. The browser manages its own network cache.
- Font requests go directly from the browser to the font provider. Typeover does not proxy requests or circumvent an origin’s security restrictions.
- The popup and project page include Inter under the [SIL Open Font License](./apps/extension/public/fonts/Inter-OFL.txt).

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

The toolbar workflow uses that catalogue and substitution table. For an eligible open face, it can reuse exact source bytes only when the source file matches the validated official Google stylesheet. It can also apply eligible declarations from that stylesheet. When neither route is available, Typeover can keep the destination font while applying the captured type metrics.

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
discussed above lack. All of them are published on Google Fonts and can be selected as substitutes when their requested faces are available.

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
