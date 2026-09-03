# Privacy Policy

**Last updated:** 2026-09-03 · **Applies to:** the Typeover browser extension and this
repository's associated properties (this repo, `apps/web`, the eventual Chrome Web Store
listing).

## Summary

**Typeover collects no data, transmits no data, and has no backend.** There is nothing to
opt out of, because there is nothing being collected. This page describes the extension's
actual behavior, not a policy layered on top of one — it should hold up against reading the
source code directly.

## What Typeover does not do

- **No data collection.** Typeover does not collect, log, or record anything about you, the
  pages you visit, or how you use the extension.
- **No data transmission.** Typeover makes no network requests to any server operated by
  the developer. There is no endpoint to send data to, because none exists.
- **No accounts.** There is no sign-in, no user identifier, no session token tied to you as
  a person.
- **No telemetry, analytics, or crash reporting.** No "anonymous usage statistics" toggle
  either — not even one that defaults to off. The presence of that code path is itself a
  trust cost this project isn't willing to pay (see the project's [spec, §8.3](./SPEC.md#83-on-no-api-keys)).
- **No error reporting service.** Errors surface in the browser's own extension console,
  local to your machine, and nowhere else.
- **No backend of any kind.** Typeover has no server component. It is a client-side browser
  extension, full stop.
- **No remotely hosted code.** Everything the extension runs ships inside the installed
  bundle. This is also required by Chrome's Manifest V3 rules, but it's true independent of
  that requirement.

## What Typeover does with data, and where it lives

Typeover's core function is copying a website's typography and applying it elsewhere. That
necessarily involves reading data from the page you're on — here is exactly what happens to
it. **This describes Typeover's designed behavior for the pre-1.0 product; the
capture/apply/storage pipeline below is still being built.** What's true of the extension
today, as it stands, is the summary above: it collects and transmits nothing, because the
pipeline that would touch page data doesn't exist yet.

- **Typography values** (font family names, weights, sizes, line-heights, letter-spacing)
  read from the page you explicitly activate the extension on (via `activeTab`, granted by
  your click) are held in the extension's own storage — `chrome.storage.local` for capture
  metadata — on your device only, so a capture can be reused later in that browser profile.
  This never leaves your device.
- **Font bytes** — the actual font files needed to render a captured typography system on a
  different page — are fetched, when needed, directly by your browser from the source page
  itself or a public font CDN (e.g. Google Fonts), never through a server Typeover
  operates. Those bytes are held only in `chrome.storage.session` — an in-memory store that
  Chrome clears automatically when the browser closes. **Font bytes are never written to
  disk anywhere in the extension's code, and never leave your device.** After a browser
  restart, no font bytes remain, because they were never persisted in the first place.
- **The page you apply a capture to** is restyled locally, in your browser, via CSS the
  extension generates and injects into that tab. No content from that page is sent
  anywhere.

## Permissions

Typeover requests `activeTab`, `scripting`, and `storage` — not broad host access. Font
transfer and style injection only happen on tabs you explicitly interact with via the
extension's own UI (clicking Copy or Apply), never in the background and never on tabs you
haven't engaged with. See the project's [technical design, §8 — Security
model](./docs/superpowers/specs/2026-09-03-typeover-design.md#8-security-model) for the
full permissions rationale and threat model.

## Third parties

The only third-party network requests the extension can make are to public font CDNs (such
as Google Fonts), and only as a fallback when a source page's own font bytes can't be
reused — see [`FONT-LICENSING.md`](./FONT-LICENSING.md) for how that fallback chain works.
Those requests go directly from your browser to the CDN; Typeover is not a party to them and
does not proxy, log, or see them.

## Changes to this policy

Typeover has no analytics on this document either, so there's no way to notify you other
than the document itself. Material changes will be reflected in [`CHANGELOG.md`](./CHANGELOG.md)
and in this file's "Last updated" date above.

## Questions or concerns

Open an issue on [the repository](https://github.com/sutharjay1/typeover), or see
[`SECURITY.md`](./SECURITY.md) if your concern is a vulnerability rather than a policy
question.
