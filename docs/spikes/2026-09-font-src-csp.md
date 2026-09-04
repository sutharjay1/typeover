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
from). This was true on **all four blocking-case targets tested**: the local `font-src 'self'`
fixture, a local `default-src 'self'`-only fixture (no explicit `font-src` at all), github.com, and
stripe.com. Two same-target, same-technique **control runs against pages that allow the `data:`
font succeeded** (font loaded, rendered, zero violations) — a no-CSP control and a permissive
`font-src 'self' data:` control — which rules out a harness bug as the explanation for the blocking
cases and isolates the operative cause to "`font-src` (or its `default-src` fallback) doesn't allow
`data:`", not "a CSP is present at all." This is Chrome's real, deliberate enforcement behavior,
not a mistake in the test.

| Target | `font-src` in force | `data:` font via `insertCSS` |
|---|---|---|
| Control: `self-hosted-webfont` fixture (no restrictive CSP) | none | **Rendered** |
| Control: `permissive-csp` fixture (`font-src 'self' data:`) | `font-src 'self' data:` | **Rendered** |
| Local fixture: `font-src 'self'` (M0-13) | `font-src 'self'` | **Blocked** |
| Local fixture: `default-src 'self'` only, no `font-src` | none explicit; `default-src` fallback | **Blocked** |
| github.com (live, 2026-09-03) | `font-src github.githubassets.com` (no `'self'`, no `data:`) | **Blocked** |
| stripe.com (live, 2026-09-03) | `font-src https://b.stripecdn.com 'self'` (no `data:`) | **Blocked** |

**Follow-up (M3-5):** the obvious next question — does rung 2 (Google Fonts) die to the same
`font-src` that kills rung 1? — is answered in
[`2026-09-google-fonts-csp.md`](./2026-09-google-fonts-csp.md). Short version: **they are governed
by the same directive but are not a single point of failure, and neither dominates.** Both fail on
`font-src 'self'` and on a bare `default-src 'self'`; rung 1 renders where rung 2 is blocked
(`font-src 'self' data:`), and rung 2 renders where rung 1 is blocked (`font-src 'self' <font CDN>`,
which is what every site that uses Google Fonts sends). That spike also records a finding this one's
guidance for M4-7 should be read alongside: `document.fonts.check()` returns `true` when the family
is not declared at all, so it is only a usable block detector in the case this spike measured (the
face exists and errored), not in the case where the rule never took effect.

**Raw evidence:** the full per-target JSON results (base64 font payloads elided) are committed at
[`docs/spikes/evidence/2026-09-font-src-csp.json`](./evidence/2026-09-font-src-csp.json), written
directly by the harness on every `pnpm spike:csp` run — this file, not the condensed prose below,
is the primary evidence artifact (fix round 1, finding I1).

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
  extension declares persistent `host_permissions` for `localhost:4173` (covering all four local
  fixture targets) plus the two live targets, to make the `insertCSS` call itself deterministic
  under automation, while still exercising the real `chrome.scripting` API from a real MV3
  background service worker.
- `tests/spikes/font-csp/extension.ts` — the Playwright fixture that launches it.
- `tests/spikes/font-csp/csp-font-src.spike.spec.ts` — the harness, run once per target (six
  targets as of fix round 1: the four local fixtures below plus github.com/stripe.com):
  1. **Record the real CSP header independently of the browser**: a plain Node `fetch()` against
     the target URL, reading `content-security-policy` off the response. This is what's reported
     in the table above, not a copy from memory. It also inspects the loaded page's own markup for
     a `<meta http-equiv="Content-Security-Policy">` tag and records what it finds
     (`metaCspTagsObserved`) — fix round 1, finding I7: this used to be an unmeasured claim about
     the two live targets, now it's a per-target measurement.
  2. Navigate the page (`page.goto`), then from the page's own JS context install a
     `securitypolicyviolation` listener on a **uniquely-named global**
     (`window.__typeoverSpikeCspViolations`, not a generic name a fixture might also define) and
     two plain `<div>` probe elements (`page.evaluate` — **not** a `<style>` tag; that would be the
     page-injection code path this spike is explicitly testing against). Fix round 1, finding I2:
     the `strict-csp` fixture used to declare its own `data:` `@font-face` (to demonstrate the CSP
     block on its own) plus its own `window.__cspViolations` listener under the same generic name
     the harness used — that fixture-authored violation was field-identical to the one the probe
     produces, and the harness's `page.evaluate` silently clobbered the fixture's array out from
     under its still-running listener. Both the confound (the fixture's own `data:` font-face) and
     the name collision are now removed: the fixture serves only the CSP header/meta pair, and the
     harness's global is namespaced so the violation it observes is attributable to its own
     injected probe **by construction**, not by coincidence.
  3. Get the tab's `chrome.tabs.query`-visible id from the background service worker
     (`context.serviceWorkers()[0]`, driven with Playwright's `worker.evaluate`), then call
     `chrome.scripting.insertCSS({ target: { tabId }, css })` **from that background service
     worker context** — the real API, the real call site SPEC §6.5 specifies, not a simulation of
     it. The injected CSS declares `@font-face { font-family: 'TypeoverSpikeProbe'; src:
     url('data:font/woff2;base64,…') format('woff2'); font-display: block; }` (the exact bytes of
     `tests/fixtures/assets/typeover-test-sans.woff2`, the same tiny self-authored test font the
     M0-13 fixtures already use) and applies it to one probe element; the other probe element is
     pinned to a dedicated fallback family for comparison (see the fallback-family note below).
  4. Wait for `document.fonts.ready` (raced against a 3s timeout so a stuck load can't hang the
     test), then read three independent signals: `document.fonts.check('40px "TypeoverSpikeProbe"')`,
     the injected `FontFace`'s `.status` (`'loaded'` vs `'error'`), and a `getBoundingClientRect()`
     width comparison between the two probe elements. **A family-name match alone would not be
     proof** — the width comparison is what confirms the *custom glyphs* actually painted rather
     than the family silently resolving to its declared fallback. (First attempt at this
     comparison used `monospace` as the fallback family and produced a false negative on the
     control target — the tiny test font's rectangle-glyph advance widths happened to almost
     exactly match the platform's default monospace metrics, so "loaded" and "not rendered"
     looked identical by width alone. Switched the fallback to a proportional serif stack, which is
     metrically far from the test font's fixed-width glyphs — the control target then showed a
     real, large width delta as expected. This is recorded here so a future reader of the harness
     understands why the serif fallback was chosen over the more obvious `monospace`, and doesn't
     revert it.)
  5. Collect any `securitypolicyviolation` events (recording `violatedDirective` **and**
     `effectiveDirective` — fix round 1, finding I4a) and relevant `console` messages.
  6. Print a structured JSON block per target (`===== SPIKE RESULT: <id> ===== … ===== END …`),
     with base64 font payloads redacted, and **write that same redacted result into the committed
     evidence file**, `docs/spikes/evidence/2026-09-font-src-csp.json` (fix round 1, finding I1) —
     the JSON blob is no longer just console output that has to be hand-copied into this doc.
  7. On the four local fixture targets, **assert the expected `rendered` outcome** — the spike
     fails loudly (`pnpm spike:csp` exits non-zero) if a target that should block ever renders, or
     vice versa (fix round 1, finding I3). The two live-network targets stay non-asserting on the
     verdict (their CSP can change independent of this repository) and can be skipped entirely with
     `SPIKE_OFFLINE=1 pnpm spike:csp` so the guard is runnable fully offline.

**Fallback family:** the probe's comparison element is pinned to `'Georgia', 'Liberation Serif',
serif` rather than bare `'Georgia', serif`. `Georgia` alone is platform-dependent — it isn't
installed on most Linux distributions, which fall back further to a generic serif there anyway
(fix round 1, minor item) — so `'Liberation Serif'` (the common Linux metric-compatible substitute
for Georgia) is listed ahead of the generic `serif` keyword to keep the width comparison meaningful
across platforms without depending on Georgia specifically being present.

**A note on the composite `rendered` flag:** the harness's per-target `rendered` boolean is a
conjunction of all three signals (`fontsCheck && status === 'loaded' && widthsDiffer`), which
biases it toward reporting "blocked" — any single signal not lining up (a slow-settling
`FontFace.status`, a coincidentally-close fallback metric) flips it to `false` even if the font in
fact loaded. Treat it as a convenience summary, not the basis for the verdict. The verdict in this
document rests on the three signals **agreeing individually** across every target, which is what
was checked before writing the table above — not on the flag alone (fix round 1, minor item).

## Evidence per target

Full raw output is reproducible via `pnpm spike:csp` (see Reproduction below). Condensed per
target:

### Control — `self-hosted-webfont` fixture, no restrictive CSP

- CSP header observed: none (`cspHeaderObserved: null`) — fixture serves no CSP.
- `<meta http-equiv="Content-Security-Policy">` observed: none.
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
- `<meta http-equiv="Content-Security-Policy">` observed: `font-src 'self'` (mirrors the header;
  this fixture's own markup carries both, kept in sync).
- `insertCSS` result: `{ ok: true }` (the API call itself does not throw or reject; the fetch it
  triggers is what fails).
- `document.fonts.check(...)`: **`false`**.
- Injected `FontFace.status`: **`'error'`**.
- Width: target `393.36px` vs. fallback `393.36px` — **identical** (silently fell back to the
  serif fallback family, exactly like the blocked target should).
- `securitypolicyviolation` events fired, e.g.:
  ```json
  { "violatedDirective": "font-src", "blockedURI": "data", "effectiveDirective": "font-src" }
  ```
- Matching console error:
  `Loading the font 'data:font/woff2;base64,…' violates the following Content Security Policy
  directive: "font-src 'self'". The action has been blocked.`
- **Verdict: BLOCKED.**

### Local fixture — `default-src 'self'` only, no explicit `font-src` (fix round 1, finding I4a)

The most common real-world CSP shape — a single `default-src` catch-all rather than a
per-resource-type allowlist — and it was untested by the original spike.

- CSP header observed (via independent `fetch()`): `default-src 'self'` — no `font-src` directive
  at all.
- `<meta http-equiv="Content-Security-Policy">` observed: `default-src 'self'`.
- `insertCSS` result: `{ ok: true }`.
- `document.fonts.check(...)`: **`false`**. Injected `FontFace.status`: **`'error'`**.
- Width: target `393.36px` vs. fallback `393.36px` — identical.
- `securitypolicyviolation` events fired:
  ```json
  { "violatedDirective": "font-src", "blockedURI": "data", "effectiveDirective": "font-src" }
  ```
  **Both fields read `"font-src"`, not `"default-src"`.** The brief for this fix round raised a
  real concern worth recording precisely: Chrome has historically been reported (elsewhere, not
  verified by this repo) to sometimes surface the *enforced* directive in `violatedDirective` when
  a fallback is in play. **That did not reproduce here** — on Chromium 151.0.7922.34,
  `violatedDirective` and `effectiveDirective` agree and both say `font-src` even though no
  explicit `font-src` directive exists on this page; only `default-src` does. The matching console
  message confirms the same thing in prose: *"Loading the font '...' violates the following
  Content Security Policy directive: \"default-src 'self'\". Note that 'font-src' was not
  explicitly set, so 'default-src' is used as a fallback."* — i.e. Chrome's own message names the
  header text of the directive that was *actually written* in the CSP (`default-src 'self'`) while
  the **structured event fields** both normalize to the *resource-type* directive (`font-src`).
  **Practical consequence for M4-7:** keying on `violatedDirective.startsWith('font-src')` is NOT
  wrong on this evidence — it would correctly match this fallback case too. That said,
  `effectiveDirective` remains the semantically-correct field per the CSP spec (it names "the
  directive whose semantics apply here" regardless of which directive's rule text happened to be
  enforced), and is the field this doc recommends M4-7 primarily key on — both because it's the
  more principled field going forward and because this is one browser version's observed behavior,
  not a documented cross-version guarantee. If a future Chromium version reintroduces the
  `violatedDirective: 'default-src'` behavior, a detector keyed on `effectiveDirective` survives
  unchanged; one keyed only on `violatedDirective` would silently stop matching this case.
- **Verdict: BLOCKED.** This confirms the fallback-CSP shape is not a loophole — `default-src`
  alone is exactly as effective at blocking the `data:` font as an explicit restrictive
  `font-src` would be.

### Local fixture — permissive `font-src 'self' data:` (fix round 1, finding I4b)

Isolates the operative cause ("`font-src` present but missing `data:`") from the confounded
alternative ("a CSP is present at all") by allowing `data:` explicitly.

- CSP header observed (via independent `fetch()`): `font-src 'self' data:`.
- `<meta http-equiv="Content-Security-Policy">` observed: `font-src 'self' data:`.
- `insertCSS` result: `{ ok: true }`.
- `document.fonts.check(...)`: **`true`**. Injected `FontFace.status`: **`'loaded'`**.
- Width: target `360px` vs. fallback `393.36px` — **differ** (real glyph render).
- `securitypolicyviolation` events: **none**.
- **Verdict: RENDERED.** Confirms the earlier three blocking verdicts are caused specifically by
  the absence of `data:` in the applicable directive, not by CSP enforcement in general.

### github.com (live network, 2026-09-03)

- CSP header observed (via independent `fetch()`):
  `…; font-src github.githubassets.com; …` (full header is far longer; `font-src` allows only
  `github.githubassets.com` — no `'self'`, no `data:`).
- `<meta http-equiv="Content-Security-Policy">` observed: **none** — measured directly by the
  harness (fix round 1, finding I7), not asserted from memory. Confirms this target delivers its
  CSP as a response header only.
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
- `<meta http-equiv="Content-Security-Policy">` observed: **none** — measured directly (fix round
  1, finding I7). Confirms this target, too, delivers its CSP as a response header only.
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
full URI with payload) — this is deliberate and consistent across all four blocked targets, and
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
(`tests/spikes/font-csp/spike-extension/`) unpacked, and runs all six targets sequentially
(`fullyParallel: false`, one worker, so console output per target doesn't interleave). Each
target prints a `===== SPIKE RESULT: <id> ===== … JSON … ===== END SPIKE RESULT: <id> =====`
block to stdout AND appends the same (base64-redacted) result to the committed evidence file,
[`docs/spikes/evidence/2026-09-font-src-csp.json`](./evidence/2026-09-font-src-csp.json) — that
file is the primary evidence artifact (fix round 1, finding I1); the tables above are a condensed,
hand-written read of it. The harness also asserts the expected `rendered` outcome on the four
local fixture targets, so a regression (or an accidental revert of the harness/fixtures) fails
`pnpm spike:csp` instead of silently passing (fix round 1, finding I3).

The two live-network targets need internet access; the four local targets do not. To run the
guard fully offline (e.g. in a network-restricted CI environment), skip the live targets:

```bash
SPIKE_OFFLINE=1 pnpm spike:csp
```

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
  own.** This is now a measured fact, not an assumption (fix round 1, finding I7): the harness
  inspects each target's live DOM for a matching `<meta>` tag and records what it finds. Both live
  targets in this spike (github.com, stripe.com) deliver their CSP as an HTTP response header
  only — neither has a matching `<meta>` tag (`metaCspTagsObserved: []` for both, confirmed on
  2026-09-03/04). A detector that only reads `<meta>` tags would silently miss the two real-world
  cases this spike tested and report false negatives (i.e., claim "not restrictive" when it is).
  Do not ship a meta-tag-only detector as the primary signal.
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
   above. **Corrected in fix round 1 (finding I6):** the earlier draft of this guidance said to
   compare against "the page's pre-apply fallback" — on a real target page Typeover does not
   control that page's fallback stack, so it cannot be assumed to be metrically distinct from the
   injected font (the earlier `monospace`-vs-`monospace` false negative in this very harness is a
   concrete example of a fallback that coincidentally *wasn't* distinct). The transferable advice
   is what this harness actually does: measure against a **dedicated, off-screen probe element
   pinned to a fallback family Typeover controls and has chosen to be metrically distant from the
   injected font** (this harness uses a proportional serif stack against a fixed-width test font —
   see the fallback-family note above), not whatever fallback the target page happens to declare.
3. Also listen for `securitypolicyviolation` and record both `event.violatedDirective` and
   `event.effectiveDirective`, plus `event.blockedURI === 'data'`, as a corroborating,
   unambiguous signal — this fired reliably and consistently across all four blocked targets in
   this spike (fix round 1 added a fourth: the `default-src`-only fixture). **Key the detector on
   `effectiveDirective` starting with `font-src`, not `violatedDirective`.** On Chromium
   151.0.7922.34 the two fields happened to agree even under the `default-src` fallback (see the
   `default-src` fixture's evidence above for the full detail), so `violatedDirective` would also
   have worked *today* — but `effectiveDirective` is the field the CSP spec defines for "which
   directive's semantics actually govern this resource," so it is the more robust, forward-looking
   choice regardless of which directive's literal text triggered the block.
4. If the outcome check reports failure, fall back to family-name-only mode for that origin
   (SPEC §6.4 fallback chain, tier 4 — "Family name only, target's own fallback stack renders"),
   and surface the warning to the user per SPEC §6.4's "never silently substitute" rule and P0-6's
   labelling requirement. **Corrected in fix round 1 (finding I6):** the earlier draft of this
   guidance said to "remove the failed rule" — that is not implementable as written.
   `docs/ARCHITECTURE.md` records that `chrome.scripting.removeCSS` requires the **byte-identical
   CSS string** the matching `insertCSS` call received; there is no API for removing one `@font-face`
   rule out of a larger injected stylesheet. In practice, "falling back to family-name-only mode"
   for an origin whose `insertCSS` stylesheet already contains the failed `data:` `@font-face` means:
   call `chrome.scripting.removeCSS` with that exact original CSS string to remove the **whole**
   injected stylesheet, then call `chrome.scripting.insertCSS` again with a **new, family-name-only
   variant** of it (the same selectors, without the `data:` `@font-face`/its `src`). State this
   remove-then-reinject sequence plainly in the M4-7 implementation rather than "remove the rule."
   Consider caching the negative result per-origin for the session so re-applying doesn't re-pay
   the same doomed attempt every time.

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
  restrictive `font-src`, including via the `default-src` fallback): four independent signals
  (`document.fonts.check`, `FontFace.status`, width measurement, `securitypolicyviolation` event)
  agreed on all four blocking targets, and the same harness/technique succeeded cleanly on two
  independent controls (no-CSP, and permissive `font-src 'self' data:`), ruling out a harness bug
  and isolating the operative cause to the missing `data:` allowance specifically.
- **This is observed Chromium behavior on one version (151.0.7922.34), not a documented spec
  guarantee.** Chrome does not appear to publicly document whether `chrome.scripting.insertCSS`
  is exempt from `font-src` (only `style-src` exemption for extension-injected CSS is documented
  behavior); this spike is empirical, not a citation. If a future Chrome version changes this,
  the regression would show up as a previously-blocked target suddenly rendering (or vice versa)
  — `pnpm spike:csp` against the local fixtures is a fast, offline way to re-check this without
  touching live sites, and now (fix round 1, finding I3) actively asserts on it rather than just
  printing output for a human to eyeball.
- **This verdict is Chromium-only. Firefox is unmeasured** (fix round 1, finding I5). The spike
  extension and harness both depend on Chrome's MV3 `chrome.scripting` API and Playwright's
  Chromium-specific persistent-context/service-worker driving; none of it has been run against
  Firefox, and Firefox's CSP enforcement against an extension-injected `@font-face` could differ
  from Chromium's (different engine, different extension-CSS-injection semantics). The
  implementation plan's **M9-2** ("audit `scripting.insertCSS`/`removeCSS` on Firefox") is the task
  that owns re-validating this finding on Firefox — flagging it explicitly here because M4-7's
  detector, built directly from this doc's guidance, will be Chromium-shaped (e.g. keyed on
  `effectiveDirective`, a WHATWG/Chromium-implemented event field) and should not be assumed
  correct on Firefox without that follow-up.
- **Not verified in this spike:** whether `webRequest`/`onHeadersReceived` works under bare
  `activeTab` (without persistent `host_permissions`) for the current tab. Flagged above as
  something to verify before M4-7 relies on it, rather than asserted either way.
- The two live-network targets are a one-off investigation, not part of the deterministic suite;
  their CSP headers can change at any time independent of this repository. The four controlled
  local fixtures are what matter for regression protection and are what `pnpm spike:csp` asserts
  on and can re-run fully offline (`SPIKE_OFFLINE=1 pnpm spike:csp`).
