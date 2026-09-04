# M3-5 spike — does rung 2 (Google Fonts) die to the same CSP that kills rung 1?

**Status:** answered. Shaped the M3-5 implementation; **changed the rung-2 delivery design before
it shipped**.

## The question

The M1-1 spike ([`2026-09-font-src-csp.md`](./2026-09-font-src-csp.md)) established that a strict
`font-src` **blocks** an extension-injected `data:` font — SPEC §6.4's rung 1 — including on any
page carrying only a bare `default-src` and no explicit `font-src`. Confirmed on github.com and
stripe.com.

`font-src 'self'` blocks `https://fonts.gstatic.com` for exactly the same reason it blocks `data:`.
So the natural reading is that rung 2 shares rung 1's single point of failure, that the first two
rungs of SPEC §6.4's chain fall together, and that on a strict-CSP page only rungs 3 and 4 survive.

That reading is **half right, and the half it gets wrong is the half that matters**.

## The verdict, in one table

Measured on Chromium 151.0.7922.34, 2026-09-05. `pnpm spike:google`; raw per-cell results in
[`evidence/2026-09-google-fonts-csp.json`](./evidence/2026-09-google-fonts-csp.json), written by
the harness on every run.

| Target | CSP in force | rung 1 (`data:`) | rung 2 as shipped |
|---|---|---|---|
| Control: `self-hosted-webfont` fixture | none | **Rendered** | **Rendered** |
| `permissive-csp` fixture | `font-src 'self' data:` | **Rendered** | **Blocked** |
| `font-cdn-csp` fixture (new) | `font-src 'self' <cdn>` | **Blocked** | **Rendered** |
| `import-style-csp` fixture (new) | `default-src 'self'; font-src 'self' <cdn>` | **Blocked** | **Rendered** |
| `strict-csp` fixture (M0-13) | `font-src 'self'` | **Blocked** | **Blocked** |
| `default-src-csp` fixture | `default-src 'self'` | **Blocked** | **Blocked** |
| example.com (live, 2026-09-05) | none | **Rendered** | **Rendered** (real Google Fonts) |
| github.com (live, 2026-09-05) | `font-src github.githubassets.com` | **Blocked** | **Blocked** |

**Rungs 1 and 2 are governed by the same directive but are NOT a single point of failure, and
neither dominates the other.** They fail together on the two most restrictive shapes and they
disagree, in both directions, on the two shapes in the middle:

- On `font-src 'self' data:`, rung 1 renders and **rung 2 is blocked** — the CDN's origin is not in
  the source list.
- On `font-src 'self' <font CDN>`, rung 1 is blocked and **rung 2 renders**. This is not a
  contrived shape: it is what **every site that itself uses a third-party font CDN sends**, and a
  site using Google Fonts writes literally `font-src 'self' https://fonts.gstatic.com`. Rung 2's
  constituency is exactly the set of pages that already load webfonts from somewhere, which is a
  large and unusually relevant slice of the web for a typography tool.

So the honest product statement is neither "rung 2 is the escape hatch from rung 1's CSP problem"
nor "the first two rungs share one point of failure". It is:

> Rungs 1 and 2 both answer to `font-src`, and each is allowed by source-list entries the other is
> not. A target page's `font-src` decides which — possibly neither, occasionally both. Nothing
> before apply time can know which.

## The finding that changed the design: `@import` is a silent no-op under `insertCSS`

Rung 2 was first written as SPEC §6.4's description implies — put
`@import url("https://fonts.googleapis.com/css2?family=…")` at the top of the stylesheet
`chrome.scripting.insertCSS` injects, and let the browser fetch Google's CSS and then the fonts it
names.

**It does not work, on any target, including the fixture with no CSP at all.**

Evidence (`control-no-csp/rung2-import`, a page serving no CSP header and no `<meta>` CSP):

- `insertCSS` result: `{ ok: true }`.
- `securitypolicyviolation` events: **none**.
- Console messages matching `/csp|content security policy|font-src|style-src|blocked/i`: **none**.
- Matching `FontFace` entry in `document.fonts`: **none at all** — not `'error'`, absent.
- Probe width `393.36px` vs fallback width `393.36px` — **identical**, i.e. the element rendered in
  the fallback family.

Chromium does not resolve an `@import` inside a stylesheet injected through
`chrome.scripting.insertCSS`, and it says nothing when it declines to. That is the worst possible
failure shape for this project: shipping it would have produced a `TransferOutcome` of
`{ kind: 'google-fonts' }` — rendered to the user by `describeTransferOutcome` as
"Loaded from Google Fonts (…)" — for a font that never arrived, on **every** page, forever, with no
signal anywhere that anything had gone wrong. It is precisely the confident-and-wrong labelling
P0-6 exists to prevent, and it would have been indistinguishable from a CSP block without this
control.

The probe is kept in the harness rather than deleted, so that a future Chromium that starts
honouring the import shows up as a failing spike rather than as a rediscovery. It is expected
`false` on all eight targets and **asserted on the six offline fixture ones**; the two
live-network targets are recorded but not asserted, because their CSP can change independently of
this repository and a suite that fails when github.com edits a header is a suite people learn to
ignore. The same 6-of-8 split applies to every assertion in this spike.

### What shipped instead

The extension **fetches the CSS2 stylesheet itself and injects its text**. Three consequences, all
improvements over the `@import` design:

1. **One CSP hurdle, not two.** The injected text names `fonts.gstatic.com` files directly, so only
   `font-src` governs it — the same single directive rung 1 answers to. Proven, not assumed, by the
   `import-style-csp` fixture: its `default-src 'self'` blocks every cross-origin stylesheet the
   page itself could fetch, its `font-src` names the CDN, and rung 2 renders there.
2. **The request is ours**, so it can be made to fire only on an explicit user action — which is
   what SPEC §8.3's carve-out requires and what M3-5's acceptance criteria measure. An `@import`
   fires whenever the browser decides to.
3. **The response is remote content about to be injected into someone else's page**, so it gets a
   gate: `sanitizeGoogleFontsStylesheet` in `packages/core/src/fonts/google.ts` accepts nothing but
   a run of `@font-face` blocks whose every `url()` resolves to `fonts.gstatic.com`, and rebuilds
   the CSS from what it validated.

## The membership problem, and why probing the endpoint is the wrong oracle

SPEC §8.3 forbids shipping an API key, so Google Fonts' Developer API is unavailable and "does this
family exist on Google Fonts" has to be answered another way. Probing the public CSS2 endpoint and
reading its status was the obvious candidate. It was measured before being rejected. Commands, all
run 2026-09-05 with a Chrome UA:

```sh
UA='Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'

# a family Google does not publish
curl -s -o /dev/null -w '%{http_code}\n' -A "$UA" \
  'https://fonts.googleapis.com/css2?family=Circular'                  # 400

# CORS headers on the 400 versus the 200
curl -s -o /dev/null -D - -A "$UA" \
  'https://fonts.googleapis.com/css2?family=Definitely+Not+Real+Xyzzy' | grep -i 'access-control'
  #   (nothing)
curl -s -o /dev/null -D - -A "$UA" \
  'https://fonts.googleapis.com/css2?family=Inter' | grep -i 'access-control'
  #   access-control-allow-origin: *

# case sensitivity
curl -s -o /dev/null -w '%{http_code}\n' -A "$UA" 'https://fonts.googleapis.com/css2?family=inter'  # 400
curl -s -o /dev/null -w '%{http_code}\n' -A "$UA" 'https://fonts.googleapis.com/css2?family=Inter'  # 200

# a weight the family does not ship
curl -s -o /dev/null -w '%{http_code}\n' -A "$UA" 'https://fonts.googleapis.com/css2?family=Lato:wght@450'      # 400
curl -s -o /dev/null -w '%{http_code}\n' -A "$UA" 'https://fonts.googleapis.com/css2?family=Lato:wght@400;700'  # 200

# THE ONE THAT SETTLED IT — open catalogue vs Google's restricted product-licensed path
for f in Inter Helvetica 'Helvetica+Neue' 'Proxima+Nova' 'Times+New+Roman' Georgia Verdana Avenir Consolas; do
  printf '%-20s open=%s restricted=%s\n' "$f" \
    "$(curl -s -A "$UA" "https://fonts.googleapis.com/css2?family=$f" | grep -c 'fonts.gstatic.com/s/')" \
    "$(curl -s -A "$UA" "https://fonts.googleapis.com/css2?family=$f" | grep -c 'fonts.gstatic.com/l/font?kit=')"
done
```

Three results, in increasing order of how badly they break the probe design:

1. **The 400 is unreadable cross-origin.** The 200 carries `access-control-allow-origin: *`; the
   400 carries no CORS header at all. Typeover's `host_permissions` is empty (SPEC §6.6), so every
   request it can make is a cross-origin one, and a cross-origin caller cannot read the status of a
   response the CORS check rejected. The 400 arrives as an opaque `TypeError` — indistinguishable
   from being offline, from DNS failure, and from a captive portal. This is the same wall
   `fonts/fetch.ts`'s `network-or-cors` failure documents and that `tests/e2e/font-fetch.spec.ts`
   already pins for cross-origin 404s.
2. **The endpoint is case-sensitive and axis-strict.** `family=inter` is a 400; `Lato:wght@450` is
   a 400 because Lato ships 100/300/400/700/900. A probe answering "yes" on a bare family name
   tells you nothing about whether the URL you will actually build — which carries the captured
   weight and style — will work.
3. **A 200 does not mean "on Google Fonts" in the sense SPEC §6.4 means it.** The endpoint also
   serves families Google licenses for its own products, from a *different, restricted* delivery
   path — `fonts.gstatic.com/l/font?kit=…&skey=…` rather than the open catalogue's
   `fonts.gstatic.com/s/<family>/v<n>/…`. Measured 200s on the restricted path:

   | Family | open `/s/` faces | restricted `/l/font?kit=` faces |
   |---|---|---|
   | Inter | 7 | 0 |
   | Helvetica | 0 | 3 |
   | Helvetica Neue | 0 | 4 |
   | Proxima Nova | 0 | 4 |
   | Times New Roman | 0 | 9 |
   | Georgia | 0 | 4 |
   | Verdana | 0 | 6 |
   | Avenir | 0 | 2 |
   | Consolas | 0 | 1 |

   **Seven** of those eight are rows in `SUBSTITUTION_TABLE` — Helvetica, Helvetica Neue,
   Proxima Nova, Times New Roman, Georgia, Avenir and Consolas — families this project has
   decided, in `substitute.ts` and FONT-LICENSING.md, that it must **not** carry onto a
   third-party page. Verdana is the eighth measured family and is deliberately **not** a
   substitution row; it is in the probe list because it is a commonly self-hosted commercial
   face, and it stays in the table above as measurement rather than being quietly dropped. A
   probe-based membership test would have answered "yes, Helvetica is on Google Fonts", built a
   rung-2 URL for it, and served Monotype's Helvetica onto a stranger's website on the strength of
   an HTTP status code — skipping the substitute-by-default mitigation rung 3 exists to apply.

   (`Arial`, `Futura`, `Söhne`, `Circular`, `Gotham`, `Graphik`, `GT America`, `Avenir Next` and
   `Selawik` all return 400, so the restricted set is a specific list, not "everything".)

**Committed artifact.** The table above is not hand-transcribed: `pnpm spike:catalogue`
(`scripts/probe-google-fonts.mjs`) re-measures it, together with every row of
`GOOGLE_FONTS_CATALOGUE`, and writes the result to
[`evidence/2026-09-google-fonts-catalogue.json`](./evidence/2026-09-google-fonts-catalogue.json)
— including a sample URL per family, so the two delivery-path shapes are visible rather than only
counted:

```
Helvetica   200 restricted  https://fonts.gstatic.com/l/font?kit=JIAxUVNqfH9WuVQQRM4zUxOnPzMveA&skey=22efe…
Inter       200 open        https://fonts.gstatic.com/s/inter/v20/UcCO3FwrK3iLTeHuS_nVMrMxCp50SjIw2boKoduK…
Circular    400 absent      —
```

That run also confirms the premise two of the sanitiser's refusals depend on: across all 76
catalogue families, **zero responses contain a backslash and zero `url()` tokens contain
whitespace**, so refusing both costs nothing.

**Conclusion: a status code is the wrong oracle for this question.** M3-5 ships a curated,
hand-verified catalogue (`GOOGLE_FONTS_CATALOGUE`, 76 families, every one checked for the `/s/`
path as well as the 200, with its weight list and italic availability recorded). It is incomplete
by construction and therefore errs toward "no", which costs fidelity and never correctness — the
same direction `substitute.ts` errs in, for the same reason. The verification commands live in that
file's doc comment so a contributor re-runs them rather than trusting this document.

## Method

`tests/spikes/font-google-csp/` — throwaway-but-committed, **not** wired into `pnpm test:e2e`
(`playwright.config.ts`'s `testDir` is `./tests/e2e`; this lives under `tests/spikes`). Run via
`pnpm spike:google`; `SPIKE_OFFLINE=1 pnpm spike:google` skips the two live targets and leaves 18
fully offline, asserting cells.

Deliberately the M1-1 harness's method, so the two spikes' results are directly comparable: a
separate throwaway MV3 extension loaded unpacked via `chromium.launchPersistentContext` (see that
spike's write-up for why a separate extension rather than `apps/extension`'s build — `activeTab` is
granted by a toolbar gesture Playwright cannot simulate, and permission *acquisition* is orthogonal
to CSP enforcement); the target's real CSP header read by an independent Node `fetch()`; a
uniquely-named `securitypolicyviolation` listener and two probe elements installed via plain DOM
APIs rather than a `<style>` tag; `chrome.scripting.insertCSS` called from the real background
service worker; and three signals read after `document.fonts.ready`
(`document.fonts.check`, the injected `FontFace`'s `.status`, and a width comparison against a
fallback element pinned to a proportional serif stack, **not** `monospace` — see M1-1 for the
false negative that produced).

**One probe per test**, so a violation event is attributable to its probe by construction rather
than by elimination.

### Two measurement notes, both learned here

- **`document.fonts.check()` returns `true` when the family is not declared at all.** Every
  `rung2-import` cell shows `fontsCheck: true` alongside identical widths and no `FontFace` entry:
  the check reports whether the faces that *would* be used are loaded, and when no face matches
  there is nothing to load, so it answers `true`. It is therefore **not** a usable block detector on
  its own in the "the rule never took effect" case — only in M1-1's "the face exists and errored"
  case. The width comparison is what carries the verdict here. M4-7 should key on
  `FontFace.status === 'error'` and the width probe, and treat a bare `check()` as corroboration
  only.
- **`FontFace.status` is per-subset — measured, not inferred.** `example-com/rung2-inline` records
  `probeFontFaceStatus: 'unloaded'` while `fontsCheck` is `true` and the widths differ by 18px:
  the real Inter rendered. This claim is load-bearing (it is the reason the `rendered` predicate
  below accepts `status !== 'error'` instead of requiring `'loaded'`), and in the first revision of
  this document it was an *inference* from a single matched entry — the harness computed the full
  face list and then threw it away before writing the evidence. It no longer does. That cell now
  records `matchedFontFaceCount: 7` and the whole list:

  ```json
  "allFontFaceEntries": [
    { "family": "Inter", "status": "unloaded" },   // x6 — the subsets the Latin probe text never needed
    { "family": "Inter", "status": "loaded"   }    // the latin subset, which is what painted
  ]
  ```

  Six `unloaded`, one `loaded`, and the harness's `find` matched an `unloaded` one first. So a
  predicate requiring `status === 'loaded'` would have reported "blocked" for a font that visibly
  painted, which is exactly why this spike uses
  `fontsCheck && widthsDiffer && status !== 'error'`. Two positive signals must still agree, and
  the status may not contradict them. **For M4-7 this is the more important half of the finding:**
  a subsetted webfont has many `FontFace` objects per family, most of them legitimately unloaded,
  so a detector that picks one arbitrarily will report failure at random.

## Evidence per target

Condensed from [`evidence/2026-09-google-fonts-csp.json`](./evidence/2026-09-google-fonts-csp.json),
which the harness writes on every run and which is the primary artifact.

Widths below are `probe / fallback` in px. The probe font is
`tests/fixtures/assets/typeover-test-sans.woff2` (rung 1 and the local rung-2 cells) or real Inter
(live rung-2 cells).

### Control — no CSP (`self-hosted-webfont` fixture)

- CSP header observed: `null`.
- `rung1-data`: check `true`, status `loaded`, widths `360 / 393.36`, no violations → **RENDERED**.
- `rung2-import`: check `true`, **no matching FontFace entry**, widths `393.36 / 393.36`, no
  violations, no console messages → **DID NOT RENDER**. The `@import` finding.
- `rung2-inline`: check `true`, status `loaded`, widths `360 / 393.36`, no violations →
  **RENDERED**. This cell is what makes every blocked rung-2 cell below interpretable.

### `permissive-csp` — `font-src 'self' data:`

- `rung1-data`: **RENDERED** (widths `360 / 393.36`).
- `rung2-inline`: check `false`, status `error`, widths identical, violation
  `{ effectiveDirective: 'font-src', blockedURI: 'http://127.0.0.1:4173/cdn-assets/…woff2' }` →
  **BLOCKED**.
- The row where rung 1 wins and rung 2 loses.

### `font-cdn-csp` (new) — `font-src 'self' http://127.0.0.1:4173`

The shape a site using a third-party font CDN sends.

- `rung1-data`: check `false`, status `error`, widths identical, violation
  `{ effectiveDirective: 'font-src', blockedURI: 'data' }` → **BLOCKED**.
- `rung2-inline`: check `true`, status `loaded`, widths `360 / 393.36`, no violations →
  **RENDERED**.
- The row where rung 2 wins and rung 1 loses. **This is rung 2's reason to exist.**

### `import-style-csp` (new) — `default-src 'self'; font-src 'self' http://127.0.0.1:4173`

- `rung1-data`: **BLOCKED** (`font-src` ← `data`).
- `rung2-inline`: **RENDERED** (widths `360 / 393.36`, no violations).
- `default-src 'self'` covers `style-src` and would block any cross-origin stylesheet the page
  itself fetched. Rung 2 renders anyway, because the extension fetched the stylesheet and injected
  its text — the page's only fetch is the font. **This is the proof that the shipped delivery has no
  `style-src` exposure.**

### `strict-csp` — `font-src 'self'` / `default-src-csp` — `default-src 'self'`

- Both rungs **BLOCKED** on both fixtures, all four cells with
  `{ effectiveDirective: 'font-src' }` violations (`blockedURI: 'data'` for rung 1, the CDN font URL
  for rung 2) and `FontFace.status: 'error'`.
- Consistent with M1-1's finding that the `default-src` fallback is not a loophole, and it is not
  one for rung 2 either.

### example.com (live network, 2026-09-05) — the real Google Fonts control

- CSP header observed: `null`.
- `rung2-inline` used the **real** `https://fonts.googleapis.com/css2?family=Inter:ital,wght@0,400&display=swap`
  response, fetched with a Chrome UA and injected verbatim, naming real
  `https://fonts.gstatic.com/s/inter/v20/…woff2` files.
- check `true`, widths `411.83 / 393.36` (real Inter, wider than the serif fallback), no violations,
  status `unloaded` for the reason in the measurement notes above → **RENDERED**.
- This is what closes the gap between the local `127.0.0.1:4173` stand-in and Google's actual
  infrastructure: their redirects, their UA-conditional CSS, their per-subset splitting and their
  CORS posture are all exercised here.

### github.com (live network, 2026-09-05)

- CSP header observed: `default-src 'none'; …; font-src github.githubassets.com; …`.
- `rung1-data`: **BLOCKED**, violation `{ effectiveDirective: 'font-src', blockedURI: 'data' }`.
- `rung2-inline`: **BLOCKED**, **seven** violations — one per `unicode-range` subset face in the
  real Inter stylesheet — each `{ effectiveDirective: 'font-src', blockedURI: '…gstatic…woff2' }`,
  with matching console errors:
  `Loading the font 'https://fonts.gstatic.com/s/inter/v20/…woff2' violates the following Content
  Security Policy directive: "font-src github.githubassets.com". The action has been blocked.`
- Worth noting for M4-7: a blocked rung-2 face produces **one violation event per subset**, where a
  blocked rung-1 face produces one. A detector that counts events rather than checking outcomes
  will over-report.

## What this means for rung 3 — an interaction M3-6 should know about

**Rung 3 is delivered by rung 2's mechanism, so on a page where rung 2 is blocked, rung 3 is
blocked too.**

`substitute.ts`'s `FreeFontTarget.onGoogleFonts` says this in as many words: "Google Fonts is the
one delivery route the apply step already has (it is rung 2's mechanism), so a target that is not
on it has no way to arrive." Every one of the nine `FREE_SUBSTITUTE_TARGETS` is `onGoogleFonts:
true`, and none of them is installed on a typical machine — Arimo, Gelasio, Tinos and Cousine are
metric-compatible clones that exist precisely because the originals are not free, and nobody has
them locally.

So on `strict-csp`, on `default-src-csp`, and on github.com:

- rung 1 is blocked,
- rung 2 is blocked,
- **rung 3 announces a substitute that is fetched the same way and therefore also blocked**, and the
  page renders its own fallback stack,
- which is rung 4's outcome, presented to the user under rung 3's label: *"Substituted with the
  closest free match, Gelasio."*

That is a confident wrong answer under P0-6, and it is worth being blunt that **M3-5 does not fix
it**. What M3-5 contributes is the evidence and two things that bound the damage:

- The chain resolver in `packages/core/src/fonts/resolve.ts` records a rung trace, so the fact that
  a resolution came from rung 3 is available to whatever decides what to tell the user.
- The M1-1 spike's own recommendation for M4-7 — attempt the injection, observe
  `FontFace.status`/width, and degrade to family-name-only when it did not paint — applies verbatim
  to a blocked rung-3 substitute. It is the same detector, and it must be run for rung 3's face
  too, not only rung 1's.

**The concrete ask for M4-7:** the post-apply outcome check must cover *every* rung's injected face,
and the label shown to the user must come from what actually painted, not from what the resolver
chose. `FontApplyOutcome` (types/capture.ts) already has the right shape for that —
`blocked-by-target-csp` is a fact about the target, separate from `TransferOutcome`'s fact about the
source. Nothing in the type system currently forces the two to be reconciled before a label is
shown, and that reconciliation is where this bug will either be fixed or shipped.

## Chrome/Chromium version and date

- **Chromium 151.0.7922.34** (`channel: 'chromium'`, the same channel `tests/e2e/extension.ts` uses).
- Playwright `1.62.1`, Node `v22.22.3`.
- Measured **2026-09-05**. Live CSP headers for example.com and github.com, and everything measured
  against `fonts.googleapis.com` / `fonts.gstatic.com`, are recorded as observed on that date and
  can change independently of this repository.

## Reproduction

```sh
pnpm spike:google                  # 24 cells, 8 targets x 3 probes, 2 targets live
SPIKE_OFFLINE=1 pnpm spike:google  # 18 cells, fully offline, all asserting
pnpm spike:catalogue               # ~670 live requests: re-verify the catalogue and this
                                   # document's restricted-delivery-path table
```

The harness asserts the expected `rendered` outcome on all six offline fixture targets, so a
regression — a Chromium change, or an accidental weakening of a fixture's CSP — fails loudly rather
than printing output nobody reads. The two live targets are recorded but not asserted; their CSP is
outside this repository's control.

To re-derive the CSP headers without Chromium:

```sh
curl -sI https://github.com/ | grep -i content-security-policy
curl -sI https://example.com/ | grep -i content-security-policy   # none
```

## Confidence and caveats

- **High confidence in the `@import` no-op**, which is the finding that changed the design: it
  reproduced on all eight targets including a page with no CSP whatsoever, with four independent
  signals agreeing (no FontFace entry, identical widths, no `securitypolicyviolation`, no console
  message), against a same-harness control (`rung2-inline`) that rendered on the same page in the
  same run.

  **One correction to that "no console message" claim, because it is not true of all eight cells.**
  `default-src-csp/rung2-import` records two, and they are not the probe's:

  ```
  [error] Applying inline style violates the following Content Security Policy directive
          'default-src 'self''. Either the 'unsafe-inline' keyword, a hash (...), or a nonce
          (...) is required to enable inline execution.
  ```

  That is the **fixture's own `<style>` block** being refused — `default-src 'self'` covers
  `style-src`, and the fixture has no `'unsafe-inline'`. It is a fixture confound, not a signal
  about the probe, and it is exactly the confound `import-style-csp` was built without (see that
  fixture's comment, which says so). `default-src-csp` is M1-1's fixture and is left alone here
  rather than edited, so that re-running `pnpm spike:csp` still reproduces that spike's committed
  evidence — the cost is this paragraph. The seven other `rung2-import` cells do record zero
  console messages, and no cell records a console message *about the import*.
- **High confidence in the CSP matrix.** Every cell blocked *by CSP* — that is, every blocked
  `rung1-data` and `rung2-inline` cell — produced an explicit `font-src` `securitypolicyviolation`
  with a matching console error naming the directive. The eight `rung2-import` cells are the
  exception and are not counterexamples: they record `cspViolationEvents: []` because **nothing was
  ever requested**, which is the `@import` finding itself rather than a gap in the measurement. And
  every rendered
  cell produced two agreeing positive signals and no violation. The two "disagreeing" rows —
  `permissive-csp` and `font-cdn-csp` — differ from each other only in their CSP source list, which
  isolates the operative cause.
- **Chromium only.** As with M1-1, none of this has been run against Firefox, whose CSP enforcement
  against extension-injected CSS could differ. M9-2 owns re-validating both spikes there. The
  `@import` behaviour in particular is an implementation detail, not a specification, and Firefox
  could plausibly differ — which would be a *good* difference (rung 2 working via `@import`) and
  still would not change the shipped design, since fetch-and-inline works on both.
- **The local rung-2 stand-in collapses two hosts into one.** Google splits stylesheet
  (`fonts.googleapis.com`) and binary (`fonts.gstatic.com`) delivery; `127.0.0.1:4173` serves both
  roles in the offline fixtures. That difference cannot affect the offline verdicts — with
  fetch-and-inline the page never touches the stylesheet host at all — and the example.com and
  github.com cells exercise the real two-host split anyway.
- **The catalogue's contents are a point-in-time measurement.** Google adds families (a miss →
  rung 3, harmless) and occasionally re-cuts one so a weight it used to serve 400s (a false "yes" →
  a rung-2 URL that fails). `pnpm spike:catalogue` detects the second in a few seconds and exits
  non-zero, but nothing *runs* it automatically — that is a deliberate trade against putting a
  third party's uptime in CI, and it means the real backstop is still M4-7's outcome check, which
  sees that the face never painted and degrades with a correct label.
- **Not measured:** whether an extension-injected `<link rel="stylesheet">` behaves differently from
  `@import` (a third delivery, not needed once fetch-and-inline worked); whether `insertCSS` honours
  `@import` in a page that is same-origin with the imported sheet; and anything about
  `chrome.storage`-cached stylesheets, which M4 may want for repeat applies.
