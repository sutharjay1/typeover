# M1-1 spike — does a strict `font-src` CSP block extension-injected `data:` fonts?

**Status:** answered. **Blocks M3 (font transfer) and M4 (apply/revert) — unblocked as of this
document.**

## The question

SPEC §6.4/§6.5's font-transfer design fetches font bytes from the *source* page, base64-encodes
them, and on the *target* page injects an `@font-face` whose `src` is a
`data:font/woff2;base64,…` URI, via `chrome.scripting.insertCSS`. Data URIs are same-origin by
definition, which is meant to dodge the cross-origin font-loading restriction (SPEC §6.4).

Extension-injected stylesheets are generally exempt from a page's `style-src` (that's *why* SPEC
§6.5 says to use `insertCSS` rather than an appended `<style>` tag). The open question: is the
**font fetch** that an injected `@font-face` triggers likewise exempt from the page's `font-src`
directive, or does Chrome enforce `font-src` against it regardless of who injected the CSS?

## The verdict

**YES — a strict `font-src` CSP BLOCKS an extension-injected `data:` font.** `insertCSS` gets no
exemption from `font-src` (unlike `style-src`, which extension-injected stylesheets *are* exempt
from). This was true on **all three blocking-case targets tested**: the local `font-src 'self'`
fixture, github.com, and stripe.com. A same-target, same-technique **control run against a page
with no restrictive CSP succeeded** (font loaded, rendered, zero violations), which rules out a
harness bug as the explanation for the three failures — this is Chrome's real, deliberate
enforcement behavior, not a mistake in the test.

| Target | `font-src` in force | `data:` font via `insertCSS` |
|---|---|---|
| Control: `self-hosted-webfont` fixture (no restrictive CSP) | none | **Rendered** |
| Local fixture: `font-src 'self'` (M0-13) | `font-src 'self'` | **Blocked** |
| github.com (live, 2026-09-03) | `font-src github.githubassets.com` (no `'self'`, no `data:`) | **Blocked** |
| stripe.com (live, 2026-09-03) | `font-src https://b.stripecdn.com 'self'` (no `data:`) | **Blocked** |

## Method / harness design

`tests/spikes/font-csp/` — throwaway-but-committed, **not** wired into `pnpm test:e2e`
(`playwright.config.ts`'s `testDir` is `./tests/e2e`; this lives under `tests/spikes`, so the
standard config never sees it). Run explicitly via `pnpm spike:csp`
(`playwright.spike.config.ts`, `testDir: './tests/spikes'`, `testMatch: '**/*.spike.spec.ts'`).

- `tests/spikes/font-csp/spike-extension/` — a minimal, separate, throwaway MV3 extension (own
  `manifest.json` + empty `background.js`), loaded unpacked via
  `chromium.launchPersistentContext` (same pattern as `tests/e2e/extension.ts`). **Why a separate
  extension instead of reusing `apps/extension`'s build:** the real extension only requests
  `activeTab` (no persistent `host_permissions` — SPEC §6.6, `wxt.config.ts`), and `activeTab` is
  granted by a real user gesture on the browser-action icon, which Playwright cannot simulate
  (`page.goto()` to the popup URL does not fire the toolbar-click event that grants it). Permission
  *acquisition* is orthogonal to what this spike measures — Chrome's `font-src` enforcement against
  `chrome.scripting.insertCSS`-injected CSS does not vary by how the extension got access to the
  tab, only by whether `insertCSS` is the code path used at all (as opposed to a page-injected
  `<style>` tag, a different, non-exempt path this spike deliberately does not use). So the spike
  extension declares persistent `host_permissions` for exactly the three test targets, to make the
  `insertCSS` call itself deterministic under automation, while still exercising the real
  `chrome.scripting` API from a real MV3 background service worker.
- `tests/spikes/font-csp/extension.ts` — the Playwright fixture that launches it.
- `tests/spikes/font-csp/csp-font-src.spike.spec.ts` — the harness, run once per target:
  1. **Record the real CSP header independently of the browser**: a plain Node `fetch()` against
     the target URL, reading `content-security-policy` off the response. This is what's reported
     in the table above, not a copy from memory.
  2. Navigate the page (`page.goto`), then from the page's own JS context install a
     `securitypolicyviolation` listener and two plain `<div>` probe elements (`page.evaluate` —
     **not** a `<style>` tag; that would be the page-injection code path this spike is explicitly
     testing against).
  3. Get the tab's `chrome.tabs.query`-visible id from the background service worker
     (`context.serviceWorkers()[0]`, driven with Playwright's `worker.evaluate`), then call
     `chrome.scripting.insertCSS({ target: { tabId }, css })` **from that background service
     worker context** — the real API, the real call site SPEC §6.5 specifies, not a simulation of
     it. The injected CSS declares `@font-face { font-family: 'TypeoverSpikeProbe'; src:
     url('data:font/woff2;base64,…') format('woff2'); font-display: block; }` (the exact bytes of
     `tests/fixtures/assets/typeover-test-sans.woff2`, the same tiny self-authored test font the
     M0-13 fixtures already use) and applies it to one probe element; the other probe element is
     pinned to a `Georgia, serif` fallback for comparison.
  4. Wait for `document.fonts.ready` (raced against a 3s timeout so a stuck load can't hang the
     test), then read three independent signals: `document.fonts.check('40px "TypeoverSpikeProbe"')`,
     the injected `FontFace`'s `.status` (`'loaded'` vs `'error'`), and a `getBoundingClientRect()`
     width comparison between the two probe elements. **A family-name match alone would not be
     proof** — the width comparison is what confirms the *custom glyphs* actually painted rather
     than the family silently resolving to its declared fallback. (First attempt at this
     comparison used `monospace` as the fallback family and produced a false negative on the
     control target — the tiny test font's rectangle-glyph advance widths happened to almost
     exactly match the platform's default monospace metrics, so "loaded" and "not rendered"
     looked identical by width alone. Switched the fallback to `Georgia, serif`, which is
     proportional and metrically far from the test font's fixed-width glyphs — the control target
     then showed a real, large width delta as expected. This is recorded here so a future reader
     of the harness understands why `Georgia, serif` was chosen over the more obvious
     `monospace`.)
  5. Collect any `securitypolicyviolation` events and relevant `console` messages.
  6. Print a structured JSON block per target (`===== SPIKE RESULT: <id> ===== … ===== END …`) —
     this is what's pasted into the evidence section below.

## Evidence per target

Full raw output is reproducible via `pnpm spike:csp` (see Reproduction below). Condensed per
target:

### Control — `self-hosted-webfont` fixture, no restrictive CSP

- CSP header observed: none (`cspHeaderObserved: null`) — fixture serves no CSP.
- `insertCSS` result: `{ ok: true }`.
- `document.fonts.check('40px "TypeoverSpikeProbe"')`: **`true`**.
- Injected `FontFace.status`: **`'loaded'`**.
- Width: target `360px` vs. fallback `393.36px` — **differ** (real glyph render, not a
  fallback-family match).
- `securitypolicyviolation` events: **none**.
- **Verdict: RENDERED.** This confirms the harness/technique itself works when nothing blocks it
  — the failures below are not a harness artifact.

### Local fixture — `font-src 'self'` (M0-13)

- CSP header observed (via independent `fetch()`): `font-src 'self'`.
- `insertCSS` result: `{ ok: true }` (the API call itself does not throw or reject; the fetch it
  triggers is what fails).
- `document.fonts.check(...)`: **`false`**.
- Injected `FontFace.status`: **`'error'`**.
- Width: target `393.36px` vs. fallback `393.36px` — **identical** (silently fell back to
  `Georgia, serif`, exactly like the blocked target should).
- `securitypolicyviolation` events fired, e.g.:
  ```json
  { "violatedDirective": "font-src", "blockedURI": "data", "effectiveDirective": "font-src" }
  ```
- Matching console error:
  `Loading the font 'data:font/woff2;base64,…' violates the following Content Security Policy
  directive: "font-src 'self'". The action has been blocked.`
- **Verdict: BLOCKED.**

### github.com (live network, 2026-09-03)

- CSP header observed (via independent `fetch()`):
  `…; font-src github.githubassets.com; …` (full header is far longer; `font-src` allows only
  `github.githubassets.com` — no `'self'`, no `data:`).
- `insertCSS` result: `{ ok: true }`.
- `document.fonts.check(...)`: **`false`**. Injected `FontFace.status`: **`'error'`**.
- Width: target `393.36px` vs. fallback `393.36px` — identical.
- `securitypolicyviolation`:
  `{ "violatedDirective": "font-src", "blockedURI": "data", "effectiveDirective": "font-src" }`
- Matching console error:
  `Loading the font 'data:font/woff2;base64,…' violates the following Content Security Policy
  directive: "font-src github.githubassets.com". The action has been blocked.`
- **Verdict: BLOCKED.** (Also note: github.com's `font-src` doesn't even include `'self'` — a
  real site can be stricter than the M0-13 fixture.)

### stripe.com (live network, 2026-09-03)

- CSP header observed (via independent `fetch()`):
  `…; font-src https://b.stripecdn.com 'self'; …` (`'self'` present, `data:` absent).
- `insertCSS` result: `{ ok: true }`.
- `document.fonts.check(...)`: **`false`**. Injected `FontFace.status`: **`'error'`**.
- Width: target `393.36px` vs. fallback `393.36px` — identical.
- `securitypolicyviolation`:
  `{ "violatedDirective": "font-src", "blockedURI": "data", "effectiveDirective": "font-src" }`
- Matching console error:
  `Loading the font 'data:font/woff2;base64,…' violates the following Content Security Policy
  directive: "font-src https://b.stripecdn.com 'self'". The action has been blocked.`
- **Verdict: BLOCKED.**

Note on `blockedURI`: Chromium reports it as the bare scheme `"data"` for `data:` URIs (not the
full URI with payload) — this is deliberate and consistent across all three blocked targets, and
is itself a small extra signal to key off if a future implementation wants to distinguish a
`font-src` block from other resource-load failures.

## Chrome/Chromium version and date

- **Chromium 151.0.7922.34** (via `channel: 'chromium'`, `browser.version()` — the same channel
  `tests/e2e/extension.ts` and this spike's fixture use to load unpacked MV3 extensions).
- Playwright `1.62.1`.
- Node `v22.22.3`.
- Tested **2026-09-03**. The live-network CSP headers for github.com/stripe.com are recorded as
  observed on that date; either site's header can change independently of Typeover.

## Reproduction steps

```bash
pnpm spike:csp
```

This starts `tests/server.mjs` (the same zero-dependency fixture server `pnpm test:e2e` uses) if
it isn't already running, launches Chromium with the throwaway spike extension
(`tests/spikes/font-csp/spike-extension/`) unpacked, and runs all four targets sequentially
(`fullyParallel: false`, one worker, so console output per target doesn't interleave). Each
target prints a `===== SPIKE RESULT: <id> ===== … JSON … ===== END SPIKE RESULT: <id> =====`
block to stdout — that JSON is the primary evidence artifact; the tables above are a condensed
read of it. The two live-network targets need internet access; the two local targets do not.

To re-derive just the CSP headers without Chromium at all:

```bash
curl -sI https://github.com/ | grep -i content-security-policy
curl -sI https://stripe.com/ | grep -i content-security-policy
```

## Implications for M3/M4 — concrete guidance for M4-7

SPEC §6.5's mitigation, now confirmed necessary: **detect a restrictive `font-src` on the target
origin, warn the user plainly, and degrade that origin to family-name-only mode** (M4-7).

**Constraint that changes the design:** Typeover's only permission set is `activeTab` + `scripting`
+ `storage` (`apps/extension/wxt.config.ts`) — no persistent `host_permissions` (only an
*optional*, user-opt-in `<all_urls>`). This rules out the obvious "read the header in advance"
approaches:

- **`<meta http-equiv="Content-Security-Policy">` parsing is not a viable detection method on its
  own.** Both live targets in this spike (github.com, stripe.com) deliver their CSP as an HTTP
  response header only — neither has a matching `<meta>` tag. A detector that only reads `<meta>`
  tags would silently miss the two real-world cases this spike tested and report false negatives
  (i.e., claim "not restrictive" when it is). Do not ship a meta-tag-only detector as the primary
  signal.
- **The `webRequest` API (`onHeadersReceived`) could read the real response header**, but Chrome's
  documented permission model requires host permissions (or, per Chrome's own docs, sometimes
  activeTab for the *specific* active tab — this was not verified empirically in this spike and
  should be spiked separately before relying on it if M4-7 wants to pursue it; the headline
  finding above did not require settling this). Given SPEC §6.6's explicit priority — avoid
  `host_permissions` because broad host patterns slow Chrome Web Store review — building the
  primary detection path on `webRequest` cuts against that priority even if it turns out to work
  under `activeTab` alone. **Recommendation: don't build M4-7's primary path on `webRequest`.**
- There is no DOM API that exposes "the effective CSP of the current document" to a content
  script directly (no `document.contentSecurityPolicy` equivalent exists).

**Recommended approach — outcome-based detection, not header inspection.** This spike's own
harness is the validated reference implementation: it required no permission beyond `activeTab` +
`scripting`, and correctly distinguished the blocked case from the control case on every signal.
Concretely, for M4-7:

1. Inject the real `@font-face` (`data:` URI) via `chrome.scripting.insertCSS` as SPEC §6.5
   already specifies, applied to the actual role-scoped selectors, exactly as normal.
2. From a content script already running in that tab (which `activeTab` + `scripting` already
   permits without any extra permission), shortly after injection: await
   `document.fonts.ready` (raced against a short timeout, e.g. 2–3s, so a slow/failed load can't
   hang the apply flow), then check **both** `document.fonts.check(...)` for the applied family
   **and** the `FontFace.status` of the specific injected face (`'loaded'` vs `'error'`) — do not
   rely on the family-name check alone, per this spike's own control-run false-negative lesson
   above (pick a fallback/comparison strategy — e.g. computed-style/width comparison against the
   page's pre-apply fallback — that is metrically distinct from the injected font, not something
   coincidentally close to it).
3. Also listen for `securitypolicyviolation` (`event.violatedDirective` starting with `font-src`,
   `event.blockedURI === 'data'`) as a corroborating, unambiguous signal — this fired reliably
   and consistently across all three blocked targets in this spike.
4. If the outcome check reports failure: remove the failed rule, fall back to family-name-only
   mode for that origin (SPEC §6.4 fallback chain, tier 4 — "Family name only, target's own
   fallback stack renders"), and surface the warning to the user per SPEC §6.4's "never silently
   substitute" rule and P0-6's labelling requirement. Consider caching the negative result
   per-origin for the session so re-applying doesn't re-pay the same doomed attempt every time.

This sidesteps the permission question entirely: Typeover never needs to know the CSP header in
advance, only whether its own injection attempt actually worked — which it can always observe
locally in the tab it already has `scripting` access to.

**If M4-7 later wants proactive (pre-apply) detection** — e.g., to skip a doomed attempt instead
of always trying and falling back — that would need either the optional `<all_urls>` permission
(already modeled in `wxt.config.ts` as `optional_host_permissions`, requestable at runtime with
user consent) to use `webRequest`, or accepting the CWS-review cost SPEC §6.6 wants to avoid.
Given the fallback chain in SPEC §6.4 already treats family-name-only as an acceptable, clearly
labelled last resort, outcome-based detection (above) is sufficient and does not require that
tradeoff. This spike's finding is what makes that tradeoff decision available, not what makes it
for M4-7 — flagging it here so it isn't re-litigated as a rediscovery.

## Confidence and caveats

- **High confidence for the core verdict** (data: fonts via `insertCSS` are blocked by a
  restrictive `font-src`): four independent signals (`document.fonts.check`, `FontFace.status`,
  width measurement, `securitypolicyviolation` event) agreed on all three blocking targets, and
  the same harness/technique succeeded cleanly on a no-CSP control, ruling out a harness bug.
- **This is observed Chromium behavior on one version (151.0.7922.34), not a documented spec
  guarantee.** Chrome does not appear to publicly document whether `chrome.scripting.insertCSS`
  is exempt from `font-src` (only `style-src` exemption for extension-injected CSS is documented
  behavior); this spike is empirical, not a citation. If a future Chrome version changes this,
  the regression would show up as a previously-blocked target suddenly rendering (or vice versa)
  — `pnpm spike:csp` against the local fixture is a fast, offline way to re-check this without
  touching live sites.
- **Not verified in this spike:** whether `webRequest`/`onHeadersReceived` works under bare
  `activeTab` (without persistent `host_permissions`) for the current tab. Flagged above as
  something to verify before M4-7 relies on it, rather than asserted either way.
- The two live-network targets are a one-off investigation, not part of the deterministic suite;
  their CSP headers can change at any time independent of this repository. The controlled local
  fixture (`font-src 'self'`) is the target that matters for regression protection and is the one
  `pnpm spike:csp` re-runs offline.
