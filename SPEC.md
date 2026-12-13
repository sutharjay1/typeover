# Typeover — Product & Technical Spec

**Version** 1.0 · **Status** Draft · **Owner** Jay Suthar
**One-liner** Copy the typography from any website and try it on your own — live, in the browser.

**0.1.0 release scope · 10 December 2026.** The release includes desktop Chrome and Firefox, a single session capture, and a popup for Copy, Apply, and Revert. The library, export, element picker, mobile browsers, and additional visual properties remain roadmap features. Current behavior, font limitations, and release checks are documented in [Build](./docs/BUILD.md), [Architecture](./docs/ARCHITECTURE.md), and [Privacy](./PRIVACY.md). The rest of this document records the original product spec.

---

## 1. Problem statement

Designers and frontend devs evaluate typography by looking at sites they admire, then guessing. The current loop is: open DevTools, read the computed `font-family`, note the weight, note the size, go find the font, wire it up locally, rebuild, look, repeat. It takes 20+ minutes to answer a question that should take 20 seconds — *"what would my site look like with Linear's type system?"*

Existing extensions solve a narrower problem. They identify fonts (WhatFont, GetFont) or swap in a font you pick from a dropdown (FontSwap, Fontswap, Google Fonts Preview). None of them take **another website as the input**, and none of them transplant the whole type *system* — the family stack, the weight ladder, the size scale, line-heights, letter-spacing.

Cost of not solving it: nothing breaks. This is a "nobody is dying" tool. It wins on delight and shareability, not on pain relief. That shapes every decision below — especially the decision to keep it free, offline, and dead simple.

---

## 2. Goals

1. **Reduce the copy-to-preview loop from ~20 minutes to under 15 seconds**, measured as time from clicking Copy on the source tab to seeing the applied result on the target tab.
2. **Two-click core flow.** Copy on Site A, Apply on Site B. If a user needs to read documentation, the design failed.
3. **Zero trust cost.** No account, no API key, no backend, no telemetry, no network calls originating from the extension. The install decision should require zero thought.
4. **Reach 10,000 installs in 90 days** off organic distribution alone, with a 7-day retention above 30%.
5. **Establish the token-export hook** — every user who applies a capture is one click from a Tailwind/CSS-vars export, which is the on-ramp to a future paid tier.

## 3. Non-goals

| Not doing | Why |
|---|---|
| **A font picker / Google Fonts browser** | Fully commoditised. Six free extensions already do it. Building it makes us the 12th font changer instead of the 1st type transplanter. |
| **Colors, spacing, shadows, radii** | The obvious v2. Shipping it in v1 quadruples scope and blurs the pitch. Architect for it (see §6.7), don't build it. |
| **Accounts, cloud sync, cross-device library** | Requires a backend, which breaks Goal 3. The library is local and disposable by design. |
| **Persisting font binaries to disk** | Legal exposure (see §9.1) with almost no UX gain. Session-scoped only. |
| **Firefox / Safari at launch** | Chrome first for review velocity and distribution. The stack (§6.1) makes the port a config change, so this is a "later", not a "never". |
| **Editing/tweaking type after applying** | Typeover copies a system faithfully. A slider panel turns it into a design tool and doubles the surface area. |

---

## 4. Users & jobs

**Primary — the design-engineer.** Builds their own product, cares about type, no formal design training. *"When I see a site whose typography feels right, I want to try that exact system on my own site so I can judge it in context instead of on a specimen page."*

**Secondary — the frontend dev under a deadline.** Type is not their specialty, they need something that doesn't look default. *"When my landing page looks generic, I want to borrow a system that's known to work so I can stop fiddling and ship."*

**Tertiary — the design-curious lurker.** Won't build anything, will install it because the demo video is fun, will star the repo. Not the target, but they're the distribution.

What they're firing: DevTools + a notes file + manual CSS edits.

---

## 5. User stories

**Core**
- As a design-engineer, I want to capture the typography of the page I'm on so I can reuse it elsewhere.
- As a design-engineer, I want to apply a captured system to any other page so I can judge it in real context.
- As a design-engineer, I want to revert instantly so I never wonder whether I broke the page.
- As a frontend dev, I want to export what I'm seeing as CSS variables or a Tailwind config so I can move from preview to code without retyping values.

**Precision**
- As a design-engineer, I want to hover a single element and copy only its type so I can grab just a heading style.
- As a design-engineer, I want to see which fonts a page uses and whether they're free or commercial so I know what I can actually use.

**Edge cases**
- As a user on a page with icon fonts, I want icons to stay icons so the page doesn't turn into a wall of tofu.
- As a user whose source font can't be fetched, I want the closest free match applied and clearly labelled so I'm not misled.
- As a user on a `chrome://` page, I want a clear explanation rather than a silent failure.

---

## 6. Technical design

### 6.1 Stack

| Layer | Choice | Why |
|---|---|---|
| Framework | **WXT** | Vite-based, file-based entrypoints, MIT, actively maintained. Plasmo is more popular (~12k stars) but is in maintenance mode; WXT (~9.5k) is the safe default for new projects and has first-class Firefox/Safari output, which makes the cross-browser port trivial later. |
| Language | TypeScript, `strict: true` | Non-negotiable for a repo you want contributions to. |
| Popup UI | **Preact + Signals**, or vanilla TS | ~5KB. React is 45KB for a 320px popup — that's absurd. Start vanilla; add Preact only when the library list justifies it. |
| Injected UI | Vanilla TS inside a **closed Shadow DOM** | Non-negotiable. Prevents our styles leaking into the page *and* prevents the captured font applying to our own revert pill. |
| Styling | Plain CSS with custom properties | Tailwind in a content script is a style-bleed disaster. In the popup it's fine but not worth the build weight. |
| Lint/format | **Biome** | One binary, one config, fast. Replaces ESLint + Prettier. |
| Tests | Vitest (unit) + Playwright (e2e, `launchPersistentContext` with the unpacked extension) | Extension e2e is genuinely testable now; capture-and-apply against a set of fixture pages is the critical path. |
| Package manager | pnpm | Consistent with the rest of your work. |
| CI | GitHub Actions | Lint, typecheck, test, build, attach zip to release. |

**Runtime dependencies target: zero.** Everything above is a devDependency. The shipped bundle should be your own code plus nothing. This is both a security posture and a review-time advantage.

### 6.2 Architecture

```
┌─ popup (entrypoints/popup/) ──────────────────┐
│  library list · copy button · apply · export  │
└───────────────┬───────────────────────────────┘
                │ runtime.sendMessage
┌───────────────▼───────────────────────────────┐
│  background service worker                    │
│  · owns the capture registry                    │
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

### 6.3 Capture

1. Sample the **rendered** DOM, not the declared CSS. Walk a representative element set (`h1`–`h6`, `p`, `li`, `button`, `a`, `code`, `input`) and call `getComputedStyle` on each. Declared CSS lies — it lists a fallback stack; computed style plus `document.fonts.check()` tells you what actually rendered.
2. Bucket into **roles**: display, heading, body, mono, ui. Cluster by family + weight + size rather than by tag, so a `<div>` styled as a heading gets caught.
3. Build the **scale**: sort distinct font sizes, derive the ratio, capture the paired line-height and letter-spacing for each step.
4. Resolve **font sources** by walking `document.styleSheets` for `CSSFontFaceRule` and reading `src`. Classify each: same-origin self-hosted / Google Fonts / Adobe Fonts / other CDN / system stack.
5. **Detect and exclude icon fonts.** Font Awesome, Material Icons, Remix, Phosphor, and anything whose glyph coverage is in the Private Use Area. If you skip this, every icon on the target page becomes a tofu box and the product looks broken. This is the single highest-leverage detail in the whole spec.

### 6.4 Font transfer — the hard part

Site B cannot load Site A's font files. Browsers fetch fonts in CORS mode, and a font CDN that doesn't send `Access-Control-Allow-Origin` for your origin will refuse.

**Approach:** fetch the font bytes **from the content script on the source page**, not from the service worker. The source page already loaded that font successfully, which means either it's same-origin or the CDN already sends permissive CORS headers for cross-origin font loading. Re-fetching from that same page context hits the browser cache and succeeds under the same rules the page itself relied on.

Then: encode to base64, hand to the service worker, store in `chrome.storage.session`, and on the target page inject an `@font-face` whose `src` is a `data:font/woff2;base64,…` URI. Data URIs are same-origin by definition, so the cross-origin font restriction disappears.

`chrome.storage.session` is the right home for this: it's in-memory, cleared when the browser closes, and not exposed to content scripts by default. It satisfies the ephemerality constraint from §9.1 for free.

**Fallback chain**, in order:
1. Real bytes via the above.
2. Same family available on Google Fonts → load from there.
3. Nearest free match by metric similarity (x-height ratio, width, contrast, terminal style) → apply, and **label it visibly** as a substitute.
4. Family name only, target's own fallback stack renders → tell the user plainly.

Never silently substitute. A wrong preview presented as right is worse than no preview.

### 6.5 Apply

- Inject via `chrome.scripting.insertCSS`, not an appended `<style>` tag. Cleaner teardown and it isn't subject to the page's `style-src` CSP.
- **Known risk:** a strict `font-src` CSP on the target page may still block `data:` fonts. Needs a spike (see §13). Mitigation if confirmed: detect the CSP header, warn the user, and fall back to family-name-only mode on those origins.
- Selector strategy: a low-specificity base rule plus role-scoped rules, all with `!important`. Ugly, necessary — you're fighting the page's own author styles.
- Preserve everything that isn't type: no touching color, layout, spacing.
- Teardown is a single `removeCSS` call plus removing the shadow host. Revert must be perfect; if a user reverts and the page looks different, trust is gone.

### 6.6 Permissions — the review-time decision

This matters more than it looks. Broad host patterns are the single biggest predictor of a slow Chrome Web Store review: `<all_urls>` or `https://*/*` almost always triggers manual review and pushes turnaround to 1–3 weeks, and a brand-new developer account adds another 1–2 weeks. `activeTab` with clean MV3 typically clears in hours.

**Therefore:**

```jsonc
{
  "permissions": ["activeTab", "scripting", "storage"],
  "optional_host_permissions": ["<all_urls>"],
  "host_permissions": []
}
```

`activeTab` is granted by the user's click on the extension icon — which is exactly our interaction model. Everything in the core flow works under it. Request `<all_urls>` at runtime, only if a genuine edge case demands it, with an in-product explanation. This buys you a fast first review, an honest privacy story, and a permissions list a stranger would find reasonable.

Reviewer notes template (write this before submitting):
> Typeover reads typography properties from the page the user explicitly activates it on, and applies CSS to a page the user explicitly selects. It has no backend, makes no network requests to any server operated by the developer, collects no data, and contains no remotely hosted code. Source: github.com/sutharjay1/typeover — the published build is reproducible from tag vX.Y.Z.

### 6.7 Architected-for, not built

Keep the capture output as a **generic design-token document**, not a typography-shaped struct:

```ts
type Capture = {
  version: 1;
  source: { origin: string; capturedAt: number };
  tokens: {
    typography: TypeToken[];
    color?: ColorToken[];      // v2
    spacing?: SpacingToken[];  // v2
  };
  assets: Record<string, never>; // session-only, never serialised
};
```

Versioned from day one, extensible without a migration. This is the difference between v2 being a feature and v2 being a rewrite.

---

## 7. Requirements

### P0 — cannot ship without

| # | Requirement | Acceptance criteria |
|---|---|---|
| P0-1 | Capture type system from active tab | Given any normal https page, when the user clicks Copy, then a capture is created within 2s containing ≥1 family, a weight set, and ≥3 size steps. |
| P0-2 | Apply to a different tab | Given a capture exists, when the user clicks Apply on another tab, then visible text re-renders in ≤1s with no layout crash. |
| P0-3 | Perfect revert | Given a capture is applied, when the user clicks Revert, then computed styles on a sampled element set match the pre-capture snapshot exactly. |
| P0-4 | Icon-font exclusion | Given a page using Font Awesome or Material Icons, when a capture is applied, then zero icon glyphs render as tofu. |
| P0-5 | Session-only font bytes | Font binaries exist only in `chrome.storage.session`. Verified: after browser restart, no font bytes persist anywhere on disk. |
| P0-6 | Honest fallback labelling | Given source bytes are unavailable, when a substitute is applied, then the UI shows "Substitute: [name]" for the duration. |
| P0-7 | Graceful restricted-page handling | On `chrome://`, the Web Store, or a PDF viewer, the popup shows a plain-language explanation, never a silent failure or a stack trace. |
| P0-8 | Zero network egress | A full session with devtools network logging shows zero requests to any developer-controlled domain. |

### P1 — fast follow

| # | Requirement | Acceptance criteria |
|---|---|---|
| P1-1 | Local library | Up to 20 captures persist by origin + label; metadata only, no bytes. |
| P1-2 | Element picker | Hover any text → tooltip with family/weight/size/line-height; click copies just that role. |
| P1-3 | Token export | Copy as CSS custom properties, Tailwind v4 `@theme` block, or JSON. |
| P1-4 | Commercial-font labelling + Buy link | Detected commercial fonts show the foundry and a purchase link. Doubles as legal goodwill (§9.1). |
| P1-5 | Keyboard shortcuts | `Cmd+Shift+C` capture, `Cmd+Shift+G` apply last. |

### P2 — designed for, not built

Full visual-system capture (color, spacing, radii, shadows) · Firefox and Safari builds · shareable capture files (`.typeover` JSON, metadata only) · a diff view comparing two sites' type systems · variable-font axis capture.

---

## 8. Open-source setup

### 8.1 License — **GPL-3.0**

Not MIT. Reasoning:

MIT maximises adoption for *libraries*, where you want people embedding your code. Typeover is an *end-user application*, and the realistic threat isn't under-adoption — it's someone forking it, bolting on affiliate links and analytics, and shipping a paid clone to the same store. GPL-3.0 doesn't slow down a single legitimate user, and it makes that clone publish its source, which removes most of the incentive. uBlock Origin sits in exactly this position and uses GPL-3.0.

Ship alongside it a trademark reservation in the README:

> Typeover is released under GPL-3.0. The name "Typeover", the logo, and the Chrome Web Store listing are not covered by that license and remain reserved. Forks are welcome — please ship them under a different name.

This is the real moat. The code is copyable; the name, the listing, and the install base are not.

If you later build a paid exporter, keep it in a separate repository under a separate license. Do not relicense this one — retroactive license changes on a community project cost more goodwill than the revenue is worth.

### 8.2 Repo contents

```
typeover/
├─ .github/
│  ├─ workflows/ci.yml            # lint, typecheck, test, build
│  ├─ workflows/release.yml       # tag → zip → GH Release → store upload
│  └─ ISSUE_TEMPLATE/
├─ entrypoints/
│  ├─ background.ts
│  ├─ content.ts
│  └─ popup/
├─ src/
│  ├─ capture/                    # sampling, roles, scale, icon detection
│  ├─ apply/                      # css generation, teardown
│  ├─ fonts/                      # fetch, encode, classify, substitute
│  └─ types/capture.ts
├─ tests/fixtures/                # pages: icon fonts, strict CSP, shadow DOM
├─ LICENSE                        # GPL-3.0
├─ README.md
├─ PRIVACY.md
├─ SECURITY.md
├─ CONTRIBUTING.md
├─ FONT-LICENSING.md              # §9.1, user-facing
└─ CHANGELOG.md
```

**No CLA.** It adds friction and signals a future relicense. Use DCO sign-off if you want provenance, or nothing at all.

### 8.3 On "no API keys"

Your constraint, stated precisely so it survives contact with reality:

**Hard rules — never violate:**
- No key, token, account, or login the *user* has to provide or that ships in the bundle.
- No backend operated by you. No analytics endpoint. No error reporting service. No "anonymous usage stats" toggle — not even off by default, because its presence in the code is the thing people object to.
- No remotely hosted code. Prohibited by MV3 anyway, but it's also the trust story.
- No affiliate links, no sponsored font placements.

**Not a violation — don't confuse these:**
- GitHub Actions secrets for automated store publishing (`CLIENT_ID`, `CLIENT_SECRET`, `REFRESH_TOKEN` for `chrome-webstore-upload-cli`). These are your credentials in your CI, never in the shipped artifact. Document this in CONTRIBUTING so nobody files an issue about it.
- Fetching a font file from Google Fonts' public CDN as a *fallback*, initiated by the user's action. It's a public CDN, no key, and it's the same request the source site was already making.

Put a **Zero Data** section at the top of the README with a one-line summary and a link to the exact source file that would contain a network call if one existed. Reviewers and skeptical users both check.

---

## 9. Legal

### 9.1 Font licensing

Web font licenses are domain-locked. A typical EULA grants the right to display text via `@font-face` at a single domain identified in the order form, owned and controlled by the licensee, and explicitly forbids using the font on other people's domains. Foundries also state that one web license cannot be shared across multiple sites. So rendering Site A's licensed font on Site B is outside that grant, full stop — "it's only a preview" is a mitigating fact, not a defence.

Format handling is a second front: many commercial EULAs prohibit "modification", and designers read that broadly as covering any technical means of moving a font onto an unlicensed platform. Base64 is transport encoding — the bytes decode identically — which is a stronger position than actual conversion, but not one you want to argue.

**Design mitigations, all already reflected above:**

| Mitigation | Where |
|---|---|
| Session-only, in-memory font bytes; nothing durable on disk | §6.4, P0-5 |
| Never export a font file — CSS and tokens only | P1-3 |
| All fetching happens in the user's browser; no proxy, ever | §6.4 |
| Never bypass token-gated or referrer-gated font CDNs | §6.4 fallback chain |
| Substitute-by-default for detected commercial fonts | §6.4, P0-6 |
| Foundry name + Buy link on every commercial font | P1-4 |
| Published foundry opt-out with a hardcoded skip list | FONT-LICENSING.md |

The realistic downside is a Chrome Web Store takedown or a GitHub DMCA, not litigation — which is why the landing page, the mailing list, and the source live on your own domain, not only in the store. Get an actual IP lawyer's read before you charge money for anything in this space. I'm not one.

### 9.2 Store compliance

- Link the listing to [Typeover’s privacy policy](https://typeover.sutharjay.com/privacy/). It must match actual behaviour and state in one sentence that no data is collected or transmitted.
- Data-safety declarations in the dashboard: all "no".
- EU trader status: declare **non-trader** (individual) while it's unmonetised. This affects listing visibility for EU users, not your ability to publish.
- Never ship obfuscated or heavily minified code — it gets flagged. WXT's default build is fine; keep sourcemaps.

---

## 10. Distribution

### Phase 0 — validate before building (1 weekend)

The riskiest assumption is not technical. It's: **do people want to copy from a URL, or do they just want a font picker?** If it's the latter, the whole differentiation collapses and you've built a worse FontSwap.

Test: a single-page site where you paste a URL and see that site's type system extracted onto sample text. Headless fetch, no extension. Post it. If people paste a hundred URLs, build. If they don't, you saved a month for the cost of a weekend.

### Phase 1 — launch

- **$5 one-time** Chrome Web Store developer registration, paid once for the account, covering up to 20 extensions. Pay it now so it's not on the critical path.
- Expect **hours to a day** for review on an `activeTab`-only extension. If you'd gone with `<all_urls>`, it'd be 1–3 weeks — that's what §6.6 buys you.
- Launch asset: **one 15-second screen recording.** Stripe's typography landing on a plain HTML page. No voiceover, no captions, no music. That video is the entire pitch.
- Channels: X, r/webdev, r/web_design, Hacker News (Show HN), Designer News, Product Hunt. Your usual playbook.
- README needs the GIF above the fold and an install badge. Most repo visitors decide in four seconds.

### Phase 2 — the funnel

Token export (P1-3) is the bridge. Someone who exports a Tailwind config is telling you they'd pay for a better exporter. That's the audience for a separate Pro product later — full visual-system capture, shadcn theme output, multi-site diffing. Separate repo, separate license, separate decision.

---

## 11. Success metrics

**Leading (weeks 1–4)**
- Installs: 2,000 success / 5,000 stretch by day 30
- **Capture → apply conversion ≥ 60%** — the one that actually matters. If people capture but never apply, the two-tab mental model isn't landing.
- Time from capture to apply: median under 15s
- Apply-error rate (crash, tofu, failed revert) under 3%
- GitHub stars: 300 success / 1,000 stretch by day 30

**Lagging (months 2–3)**
- 7-day retention above 30%; 30-day above 15%
- Uninstall rate under 25% at day 7 (extension baseline is brutal; anything under 30% is healthy)
- Installs at day 90: 10,000
- Export usage above 20% of active users — the Pro-tier signal

Measurement: Chrome Web Store dashboard and GitHub only. There is no in-product analytics and there never will be — see §8.3. You're trading measurement precision for trust, deliberately.

---

## 12. Phasing

| Phase | Scope | Est. |
|---|---|---|
| 0 | URL-paste web validator, posted publicly | 1 weekend |
| 1 | P0-1 → P0-8, Chrome only, store submission | ~2 weeks |
| 2 | P1-1 → P1-5 | ~1 week |
| 3 | Firefox + Safari builds | ~3 days (WXT does the heavy lifting) |
| 4 | Decide on Pro exporter based on §11 export usage | — |

Hard rule: **no P1 work before P0 ships to the store.** The review queue is the long pole; get in it early.

---

## 13. Open questions

**Blocking**
- **[eng] Does a strict `font-src` CSP block `data:` URI fonts injected via `chrome.scripting.insertCSS`?** Timebox 2 days. If yes, ~15% of target sites need family-name-only mode. Test against github.com, stripe.com, and a site with `font-src 'self'`.
- **[product] Does anyone actually want URL-as-source?** Resolved by Phase 0. Do not build Phase 1 until this is answered.

**Non-blocking**
- **[eng]** Icon-font detection heuristic — PUA glyph coverage vs a maintained known-families list vs both. Start with the list, add the heuristic if false negatives show up.
- **[eng]** Handling text inside cross-origin iframes. Probably out of scope for v1; confirm how visible the gap is.
- **[design]** Where does the revert pill live so it doesn't cover a page's own floating UI? Bottom-right collides with most chat widgets.
- **[legal]** Is a published foundry opt-out list sufficient good faith, or does it invite an inbox full of requests? Revisit if anyone actually asks.

---

## 14. Parking lot

Ideas that came up and are deliberately not in this spec: font pairing suggestions · a11y contrast/readability scoring on the applied result · "capture history" scrubbing · community gallery of shared captures · Figma plugin companion · capture from a screenshot via OCR.

---

## Appendix: naming

**Typeover** — a real word meaning to overwrite text in place, with "type" carried in the name. Verb-able ("typeover this page"), and it describes the mechanic without implying theft, which matters given §9.1.

Known trade-offs, accepted: the first four letters spell "typo", and it can be misread as "tip over". Neither is fatal, but expect people to type `typeover.com` — secure that redirect if the domain is available.

Backups if it doesn't stick: Typeport · Typegraft · Typemirror.
Domain: `typover.com`. Check whether `typeover.com` and `typeover.dev` are available to redirect from.
Tagline: **Try any site's type on your own.**
