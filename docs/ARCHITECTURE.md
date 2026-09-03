# Architecture

How Typeover works, mechanically: the pipeline from clicking Copy on one page
to a reverted, unchanged page after Revert. This document describes the
**designed** mechanism, consistent with [`SPEC.md`](../SPEC.md) §6.2–§6.5 and
the [Technical Design](./superpowers/specs/2026-09-03-typeover-design.md).
Most of it is not built yet — as of M0, `packages/core` is stub modules
(`export {}` in `capture/`, `apply/`, `fonts/`, `tokens/`) and the extension's
`background.ts`/`content.ts` entrypoints are empty. What follows describes
what those pieces are designed to do once M2–M5 build them, framed honestly
as intent, not shipped behaviour.

For *why* the system is shaped this way — the rationale for the core/shell
boundary, the four gaps the spec left open, the threat model, and the
alternatives that were considered and rejected — see the Technical Design
(§3, §7, §8). This document does not repeat that reasoning; it describes the
mechanism it produced.

## The three components

```
┌─ popup (entrypoints/popup/) ──────────────────┐
│  library list · copy button · apply · export  │
└───────────────┬───────────────────────────────┘
                │ runtime.sendMessage
┌───────────────▼───────────────────────────────┐
│  background service worker                    │
│  · owns the capture registry                  │
│  · chrome.storage.session → font bytes        │
│  · chrome.storage.local   → metadata only     │
└───────────────┬───────────────────────────────┘
                │ tabs.sendMessage
┌───────────────▼───────────────────────────────┐
│  content script (per tab, on demand)          │
│  · CAPTURE: walk styles, resolve @font-face   │
│  · APPLY: inject @font-face + override rules  │
│  · UI: shadow-root revert pill, element picker│
└───────────────────────────────────────────────┘
```

(Reproduced from SPEC §6.2.)

- **Popup** (`apps/extension/entrypoints/popup/`) — the only UI the user
  opens directly. Shows the current capture, offers Copy on the active tab
  and Apply to it, and will hold the local library and token export in later
  milestones (P1). It talks to the background worker over
  `runtime.sendMessage`; it never talks to a content script directly.
- **Background service worker** (`apps/extension/entrypoints/background.ts`)
  — the router and the only component that touches `chrome.storage`. It
  owns the in-memory capture registry for the current session, mediates
  every message between the popup and whichever tab's content script is
  involved, and is the boundary across which the `apps/extension` shell
  calls into `@typeover/core` for the actual capture/apply/font logic (the
  worker has `chrome.*` available; `packages/core` never does — see
  Technical Design §3).
- **Content script** (`apps/extension/entrypoints/content.ts`), injected
  per-tab on demand rather than declared against a static `matches` list —
  because `host_permissions` is empty (SPEC §6.6), it runs only where
  `activeTab` or a runtime-granted optional permission put it. It does three
  things: on Copy, walks the page's rendered styles and font sources; on
  Apply, injects the generated stylesheet; and it hosts the closed-shadow-root
  UI (the revert pill, and later the element picker) directly in the target
  page's DOM.

## Messaging

Two message channels, both discriminated unions validated at the boundary
(the design calls for a `protocol.ts` + `guards.ts` pair under
`apps/extension/src/messaging/`, not yet written): popup ↔ background over
`runtime.sendMessage`, and background ↔ content script over
`tabs.sendMessage`. Every inbound message is meant to be runtime-guarded
before use — a malformed message from a compromised or unusual page context
should fail a type check, not reach application logic (Technical Design §8).

## The pipeline: capture → transfer → apply → revert

```
SOURCE TAB                  BACKGROUND WORKER              TARGET TAB
──────────                  ─────────────────              ──────────
user clicks icon
  → activeTab granted
popup: Copy
  ├─ sample DOM
  ├─ cluster roles
  ├─ derive scale
  ├─ resolve @font-face
  ├─ detect icon fonts
  └─ fetch font bytes
       (page context —
        reuses the page's
        own CORS grant)
        │
        │ CaptureCreated ──▶  validate magic numbers
                              enforce size caps
                              storage.session ← bytes
                              storage.local   ← metadata
                                    │
                                    │        user clicks icon
                                    │          → activeTab granted
                                    │        popup: Apply
                                    │             │
                              ApplyRequest ◀──────┘
                                    │
                                    ├─ read bytes from session
                                    ├─ generate CSS (escaped)
                                    └─ scripting.insertCSS ──▶ page restyled
                                                               shadow-root revert pill
```

(Reproduced from the Technical Design §6.)

### Capture

Runs entirely in the content script, on the tab the user activates the
extension on:

1. Sample the *rendered* DOM — `getComputedStyle` across a representative
   element set (`h1`–`h6`, `p`, `li`, `button`, `a`, `code`, `input`) — not
   the declared CSS, which lists a fallback stack rather than what actually
   rendered.
2. Cluster the sampled elements into roles (display, heading, body, mono,
   ui) by family + weight + size, not by tag.
3. Derive the size scale from the distinct sizes found, pairing each step
   with its line-height and letter-spacing.
4. Resolve font sources by walking `document.styleSheets` for
   `CSSFontFaceRule`, classifying each as same-origin self-hosted / Google
   Fonts / Adobe Fonts / other CDN / system stack.
5. Detect icon fonts (a denylist of known families plus a Private-Use-Area
   codepoint heuristic) and exclude them from the token set.
6. Fetch the font bytes.

### Transfer: why bytes are fetched in the source page's context

Step 6 above runs as a `fetch()` issued **by the content script, in the
source page's own context** — not by the background service worker. The
source page already loaded that font successfully, which means the request
either was same-origin or the font's host already sends a permissive
`Access-Control-Allow-Origin` for that page's origin. Re-issuing the fetch
from the same page context hits the browser cache and succeeds under exactly
the CORS rules the page itself already satisfied. A fetch issued from the
service worker would carry a different origin (the extension's own) and
would fail against any font host that doesn't send a wildcard
`Access-Control-Allow-Origin` header.

The bytes, once fetched, are handed to the background worker, which
validates them (checks the leading magic number against the allowed set —
`wOF2`, `wOFF`, `OTTO`, etc. — and enforces per-face and per-capture size
caps) before anything is stored.

### Why `data:` URIs on apply

On the target tab, the stored bytes are base64-encoded into a `data:`-URI
`src` for an injected `@font-face` rule. A `data:` URI is same-origin by
definition — it isn't fetched over the network at all, it's inlined — so the
cross-origin font-loading restriction that motivated fetching in the source
page's context in the first place simply does not apply on the way back out.
This is also what makes the target page not need any permission or CORS
relationship with the font's original host: by the time it reaches the
target page, the font is no longer a cross-origin resource, it's a string.

### The storage split

- **`chrome.storage.session`** holds font bytes (base64) and, separately,
  the exact CSS string handed to `insertCSS` for each tab that has an active
  apply — the latter so that Revert (`chrome.scripting.removeCSS`, which
  requires the byte-identical string `insertCSS` received) still works after
  the service worker has been evicted and restarted, which MV3 does after
  roughly 30 seconds idle. Session storage is in-memory, cleared when the
  browser closes, and — left at its default `TRUSTED_CONTEXTS` access level —
  not readable by content scripts, only by the extension's own privileged
  contexts (popup, background worker).
- **`chrome.storage.local`** holds capture *metadata* only — family names,
  weights, sizes, origins, the fallback outcome for each font — never bytes.
  This is what P1's local library (up to 20 captures, persisted by origin +
  label) is designed to read from; it can survive a browser restart because
  it holds nothing that needs to be ephemeral.

### Apply

The background worker reads the stored bytes and metadata for the requested
capture, generates the CSS (built from a fixed property whitelist with typed,
escaped serialisers — never raw string interpolation of captured values), and
calls `chrome.scripting.insertCSS` on the target tab — not an appended
`<style>` element, which would be subject to the target page's `style-src`
CSP and harder to tear down cleanly. The generated stylesheet includes
higher-specificity restoration rules for any icon font detected on the
*target* page, so a broad `!important` type override doesn't turn the
target's own icons into tofu.

### Revert

A single `chrome.scripting.removeCSS` call, passed the same CSS string that
was inserted (read back from `storage.session`, see above), plus tearing down
the shadow host. Revert is designed to be exact: computed styles across the
same sampled element set used for capture should match the pre-apply
snapshot precisely, not approximately.

## Where the closed-shadow-root UI sits

The revert pill (and, later, the element picker) is injected directly into
the target page's DOM by the content script, but rendered inside a **closed**
Shadow DOM. Closed, specifically, so that neither direction of style leakage
is possible: the target page's own CSS cannot reach in and restyle the pill
(a page could otherwise disguise or hide the extension's own revert control),
and the `font-family`/`@font-face` overrides the apply step just injected
into the page cannot reach in and restyle the pill's own text either — the
pill needs to render in a font of its own choosing regardless of what was
just applied to the rest of the page. Because a closed root can't inherit CSS
custom properties from the page, it carries its own token block rather than
depending on anything the page (or even the popup) declares — see
[`docs/DESIGN.md`](./DESIGN.md) for what that token block contains and the
open questions around it.
