# M1-2 spike — does the two-tab capture-then-apply flow survive on `activeTab` alone?

**Status:** answered, with one item left for a human to confirm in ~2 minutes (see
[Manual verification](#manual-verification-the-one-thing-a-human-must-confirm)).
**Unblocks:** the permission model in SPEC.md §6.6 / `apps/extension/wxt.config.ts`
(`activeTab` + `scripting` + `storage`, `host_permissions: []`), and gives the M5 runtime
`<all_urls>` request a real, documented trigger to check for rather than a speculative one.

## The question, and why it matters

SPEC.md §6.6 is explicit that permission scope is a Chrome Web Store *review-speed* lever, not
just a privacy one: `<all_urls>` or `https://*/*` "almost always triggers manual review and pushes
turnaround to 1–3 weeks"; `activeTab` with a clean MV3 extension "typically clears in hours."
Typeover's whole interaction model — activate on a source tab (capture), then activate on a
target tab (apply) — is built on the premise that `activeTab` alone covers it, because capture is
**self-contained**: once font bytes land in `chrome.storage.session`, nothing about Apply ever
touches the source tab again (Technical Design / SPEC.md §6.2–§6.5).

Two tab activations, one permission grant each, is *not* the same as one continuous grant across
both tabs — `activeTab` is revoked when the user navigates away from or closes the granted tab
(documented Chrome behavior, cited below). So the real question splits in two:

1. Does `chrome.storage.session`, once written from tab A, actually survive everything that
   happens to tab A in between — navigation, closing it entirely, switching focus away, and even
   the background service worker itself being evicted and restarted?
2. Once the user activates the extension on tab B, does Apply need *anything else* from tab A, or
   only what's already sitting in `storage.session`?

If the answer to both is yes, the two-tab flow needs nothing beyond `activeTab` per tab. If either
answer is no, that's the concrete, documented trigger the M5 runtime `<all_urls>` request needs.

## The verdict

**The two-tab flow works under `activeTab` alone.** Every mechanical claim behind "capture is
self-contained" was verified directly, with real evidence, including a forced, CDP-confirmed
service-worker eviction:

- `chrome.storage.session` data survives tab-A navigation, tab-A close, switching the active tab
  away, and a genuine, CDP-verified service-worker eviction+restart — byte-for-byte identical
  across every step. **Verified empirically**, reproducibly (6+ consecutive runs). **The payload
  used in every run was a harness-seeded stand-in** (`synthetic: true`), not a value captured from
  tab A through a genuine `activeTab` grant — see Finding D below for why, and why the persistence
  result still holds regardless: `chrome.storage.session` read/write is unconditional under the
  `storage` permission, so it doesn't matter *how* a value got in there for the purpose of proving
  it survives navigation/close/eviction. What this bullet does **not** establish on its own is that
  a real, `activeTab`-gated capture-write from tab A is what feeds this path end to end — that's
  folded into the needs-human-confirmation item below.
- Once *any* access to tab B exists, applying to it needs nothing from tab A — demonstrated with a
  real, successful `chrome.scripting.insertCSS` call reading only `chrome.storage.session`, run
  after tab A had already been closed. **Verified empirically.**
- Opening the extension's popup by URL (not a real click) does **not** grant `activeTab`, and
  `chrome.action.openPopup()` called with no real gesture does **not** grant it either (a
  surprising nuance here — see Finding C) — so neither is a backdoor around the real click
  requirement. **Verified empirically.**
- The one link in the chain this harness could not drive directly is the real click/keyboard
  gesture itself, on *each* of the two tabs, in the same live session. Chrome's own documentation
  states plainly that this gesture grants `activeTab` (cited below), and every other moving part
  in the chain that gesture depends on is independently verified above — so this is a **reasoned,
  low-risk, but not yet human-confirmed** gap, not an open question about the architecture. Manual
  steps to close it in ~2 minutes are below.

**No case was found that genuinely requires `<all_urls>` for the core two-tab flow.** See
[No `<all_urls>` case found](#no-all_urls-case-found-for-the-core-flow) for what was checked.

## Method / harness design

`tests/spikes/activetab-lifetime/` — throwaway-but-committed, **not** wired into `pnpm test:e2e`
(`playwright.config.ts`'s `testDir` is `./tests/e2e`; this lives under `tests/spikes`, invisible to
that config). Run via `pnpm spike:activetab` (`playwright.spike.config.ts`). Entirely offline —
every page is served by `tests/server.mjs` on `localhost:4173`, the same fixture server
`pnpm test:e2e` uses.

Two extensions, two spec files, deliberately kept separate because they answer two different
questions (the same split M1-1's spike used, and for the same reason):

- **`spike-extension/`** (used by `activetab-lifetime.spike.spec.ts`) — its manifest is a
  **deliberate mirror of `apps/extension/wxt.config.ts`'s real permission set**: `activeTab`,
  `scripting`, `storage`; `host_permissions: []`. This is the extension that answers "how is
  access to a tab obtained, and does it survive." Substituting persistent host permissions here
  would answer a different question than the one this spike is for.
- **`control-extension/`** (used by `apply-self-contained.spike.spec.ts`) — declares persistent
  `host_permissions: ["http://localhost:4173/*"]`, exactly like `tests/spikes/font-csp/spike-extension`
  does for M1-1's unrelated CSP question. This extension exists purely to make **apply mechanics**
  deterministic and automatable: given *some* access to tab B, does `chrome.scripting.insertCSS`
  need anything about tab A? That question is orthogonal to *how* access to B was obtained.

Both are loaded the standard way for this repo's Playwright extension tests: a persistent Chromium
context launched with `--disable-extensions-except` / `--load-extension` on the `chromium`
channel (see `tests/e2e/extension.ts` for the original pattern this project follows).

### Why the real gesture can't be driven directly (confirmed, not assumed)

The M1-1 spike already found that Playwright cannot simulate a real toolbar click. This spike
looked for a way around that rather than taking it on faith:

- **`chrome.commands` keyboard shortcut** — Chrome's own docs
  ([developer.chrome.com/docs/extensions/develop/concepts/activeTab](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab))
  list exactly four gestures that grant `activeTab`: *"Executing an action, Executing a context
  menu item, Executing a keyboard shortcut from the commands API, Accepting a suggestion from the
  omnibox API."* A `commands`-bound keyboard shortcut looked like the one gesture with a chance of
  being CDP-drivable, since Playwright's `page.keyboard.press()` dispatches CDP input events that
  are treated as trusted for many other gesture-gated web-platform APIs (autoplay unmute,
  clipboard, fullscreen). **Tested directly, and it does not work**: `spike-extension/manifest.json`
  registers a real, non-reserved command (`activate-typeover`, bound to
  `Ctrl+Shift+Y`/`Cmd+Shift+Y`) with a `chrome.commands.onCommand` listener in the background that
  writes an observable log entry to `chrome.storage.session`. Dispatching the exact shortcut via
  `page.keyboard.press()` on the focused tab never triggered that listener — confirmed empirically,
  reproducibly, across every run (Finding A below). CDP-level key dispatch does not reach Chrome's
  extension-command accelerator table the way it reaches a page's own web-platform gesture checks.
- **Opening the popup by URL** (`page.goto('chrome-extension://<id>/popup.html')`) — tested
  directly. Confirmed **not** to grant `activeTab` (Finding B).
- **`chrome.action.openPopup()` called from script** — tested directly. The call itself did not
  throw (Finding C), which is the one genuinely surprising result in this spike, but a follow-up
  check proved it did not actually grant tab access either — see Finding C's write-up.

None of the three worked as an `activeTab`-granting substitute, which is itself informative: it
rules out a "sneaky automatable acquisition path" that would have undermined trusting the manual
click for the real product, and it means the residual gap really is just "has a human clicked the
actual toolbar icon," nothing subtler.

## Findings — verified / reasoned / needs-human-confirmation

### Verified empirically

**Finding A — `chrome.commands` keyboard shortcut is not CDP-drivable in this harness.**

```json
{
  "keyPressSent": "Meta+Shift+Y",
  "commandEventObserved": false,
  "commandEntry": null,
  "captureWrittenByCommand": null,
  "verdict": "NOT DELIVERED — Playwright key dispatch never reached chrome.commands.onCommand within 5s"
}
```

Reproducible across every run. This does not mean the mechanism doesn't work for a real user —
Chrome's docs say it does (quoted above) — only that Playwright cannot exercise it, which the M1-2
brief anticipated as plausible and asked to be reported honestly either way.

**Finding B — opening the popup by URL does not grant `activeTab`.**

```json
{
  "method": "page.goto('chrome-extension://<id>/popup.html?targetTabId=990128353')",
  "result": {
    "ok": false,
    "error": "Error: Cannot access contents of the page. Extension manifest must request permission to access the respective host."
  },
  "verdict": "AS EXPECTED: opening the popup by URL did NOT grant activeTab (executeScript threw)"
}
```

The popup script attempted `chrome.scripting.executeScript` against a specific, already-open tab
(passed via query string, not `chrome.tabs.query({active:true})`, so the check is precise about
which tab is under test regardless of which tab Chrome happens to focus when a popup opens as a
plain navigated-to page). It threw the same "manifest must request permission" error a page with
no access at all would produce — confirming the popup document existing is not what grants access;
the click on the action is.

**Finding D — `chrome.storage.session` survives navigation, close, tab switch, and a real,
CDP-verified service-worker eviction.** This is the load-bearing half of "capture is
self-contained," and the part most worth trusting since it's fully mechanical — **with one caveat
disclosed up front: the value under test here is a harness-seeded synthetic stand-in, not a value
captured from tab A through a real `activeTab` grant.** Finding A (above) never delivered a working
automated gesture in any run (`commandEventObserved: false`, `captureWrittenByCommand: null`), so
the spec falls through to seeding `typeover_spike_capture` directly via
`worker.evaluate(() => chrome.storage.session.set(...))`, tagged `synthetic: true` (see
`activetab-lifetime.spike.spec.ts`, the fallback right after Finding A's block). That synthetic
object — not anything obtained through a genuine `activeTab`-gated read of tab A — is what every
field below actually tracked. This does not weaken the persistence conclusion itself:
`chrome.storage.session` read/write is unconditional under the `storage` permission and has no way
to check where a value came from, so persistence across navigation/close/switch/eviction holds
regardless of the payload's origin. It does mean the literal claim "data written from tab A
survives…" is not what this run exercised — it was written by the harness, bypassing tab
interaction entirely — which is why the needs-human-confirmation section below now covers the
capture-write itself, not just the click. Full, unabridged block (all fields, including the
`synthetic: true` marker) from a real `pnpm spike:activetab` run:

```json
{
  "workerInstanceBeforeEviction": "1788460749078-1mdpthjwqd6j",
  "workerInstanceAfterEviction": "1788460757818-znq0dnooiqa",
  "workerGenuinelyRestarted": true,
  "cdpEvictionAttempted": true,
  "cdpEvictionError": null,
  "captureBeforePerturbation": {
    "capturedAt": 1788460754407,
    "fakeFontBytes": "ZmFrZS1mb250LWJ5dGVzLXNwaWtl",
    "pageTitle": "synthetic (Finding A gesture was not automatable — see finding-A result)",
    "synthetic": true,
    "tabId": -1,
    "url": "synthetic:not-from-a-real-activeTab-grant"
  },
  "afterTabANavigatedAway": "<identical to captureBeforePerturbation above>",
  "afterTabAClosed": "<identical to captureBeforePerturbation above>",
  "afterTabSwitchToC": "<identical to captureBeforePerturbation above>",
  "afterForcedWorkerEviction": "<identical to captureBeforePerturbation above>",
  "survivedEveryStepUnchanged": true
}
```

The four `after*` fields are elided above only because they are byte-for-byte identical to
`captureBeforePerturbation` (that identity is exactly what `survivedEveryStepUnchanged` asserts) —
nothing about the `synthetic: true` marker or any other field is hidden; the elision is purely to
avoid repeating the same six-key object five times.

`survivedEveryStepUnchanged` is a byte-for-byte (`JSON.stringify`) comparison of the captured
value against itself after each of: tab A navigating to `about:blank` (a genuine cross-origin
navigation — Chrome's docs, quoted below, say this is exactly what revokes `activeTab` for that
tab), tab A closing entirely, a third tab opening and taking focus, and a forced service-worker
eviction. It was `true` on every run.

The eviction itself is independently, mechanically confirmed via the CDP `ServiceWorker` domain,
not assumed from a timeout: `ServiceWorker.stopWorker` was called against the worker's live
`versionId`, and `ServiceWorker.workerVersionUpdated` events recorded the real state transition —

```json
["…:0:running", "…:0:stopping", "…:0:stopped", "…:0:stopped", "…:0:starting", "…:0:starting", "…:0:starting", "…:0:running"]
```

— stopped, then a fresh instance starting and running again. `workerGenuinelyRestarted` compares a
random marker written once per module instantiation (`typeover_spike_worker_instance`), read back
*after* the restart through a plain extension page rather than the (by-then-recycled) worker
object, confirming this is a new JS module evaluation, not the same worker's closures surviving.

*Harness pitfall worth recording so it isn't rediscovered:* an earlier version of this test used
CDP `Target.closeTarget` on the service-worker's target instead of `ServiceWorker.stopWorker`.
That call did not actually terminate the worker — Playwright's `context.serviceWorkers()` kept
returning the exact same object afterward, and evaluating on it hung indefinitely (10s timeout, no
error). `ServiceWorker.stopWorker` — the same primitive `chrome://serviceworker-internals`'s own
"Stop" button uses — is the correct tool.

**Finding — apply-to-B mechanics need nothing from tab A, demonstrated with a real success**
(`apply-self-contained.spike.spec.ts`, the control extension):

```json
{
  "tabAClosedBeforeApply": true,
  "tabBId": 1831897149,
  "applyResult": { "ok": true, "usedCapture": { "capturedAt": 1788459625092, "sourceUrl": "http://localhost:4173/self-hosted-webfont/", "fakeFontBytes": "ZmFrZS1mb250LWJ5dGVzLXNwaWtl" } },
  "domOnTabBReflectsAppliedRule": "\"typeover-control-applied\"",
  "verdict": "CONFIRMED: insertCSS on tab B succeeded using ONLY chrome.storage.session, with tab A fully closed beforehand — Apply is self-contained once tab B has any access, independent of tab A entirely"
}
```

Tab A closed completely before tab B was even opened — there was nothing left to read from it.
`chrome.scripting.insertCSS` on tab B, sourcing its CSS entirely from `chrome.storage.session`,
succeeded, and the applied rule was independently confirmed via `getComputedStyle` on tab B. This
uses a separately-permissioned control extension (see Method, above) purely so this specific,
narrower mechanical claim could be demonstrated with a genuine pass rather than only inferred from
the main spec's negative result (Finding E, next).

**Finding E — in the real-permission-set spec, Apply-to-B's *only* failure mode is tab B's own
missing grant, never anything about tab A:**

```json
{
  "tabAClosedBeforeThisStep": true,
  "applyResult": {
    "ok": false,
    "error": "Error: Cannot access contents of the page. Extension manifest must request permission to access the respective host."
  },
  "verdict": "Apply to tab B did not fully succeed — ... that error is about tab B's own activeTab grant (Finding A's gesture path), not about anything needed from tab A"
}
```

This is expected given Finding A: without a working automated gesture, tab B never receives a
grant either, so `insertCSS` throws the same generic permission error a completely unrelated tab
would. The error is specifically about tab B's own access — there is no code path here that
touches tab A at all (it was closed before this ran), and the *positive* control finding above
already proves the mechanics succeed once B has access. Finding E's value is negative-space
confirmation: nothing quietly depends on tab A still being around.

### Reasoned from documented Chrome behavior

- **`activeTab` is revoked on navigation or tab close.** Chrome's docs: *"Access to the tab lasts
  while the user is on that page, and is revoked when the user navigates away or closes the tab."*
  This is exactly the boundary Finding D's D1/D2 steps are modeled on (a genuine cross-origin
  navigation to `about:blank`, then closing the tab outright) — the spike doesn't need to prove
  this rule itself, only that data written before the boundary survives crossing it, which it does.
- **The four `activeTab`-granting gestures are documented, closed-set, and none is a scriptable
  backdoor.** Same source: *"Executing an action, Executing a context menu item, Executing a
  keyboard shortcut from the commands API, Accepting a suggestion from the omnibox API."* Findings
  B and C directly ruled out the two mechanisms that might have been scriptable substitutes (open
  the popup by URL; call `openPopup()` programmatically) — reinforcing, rather than assuming, that
  a real user gesture is the only path in, exactly as the product design (and CWS's trust model
  for `activeTab`) requires.
- **`chrome.action.openPopup()`'s documented contract** is that it can only be called while
  handling a user gesture. Finding C's raw API-level result (`{ ok: true }`, no thrown error) looks
  like it contradicts this — but the follow-up `executeScript` attempt on tab A immediately after
  still failed with the same permission error a completely gesture-less call would produce. The
  most likely explanation, reasoned rather than proven: Playwright's CDP-driven `Runtime.evaluate`
  (which `worker.evaluate()` uses) is documented/known to carry a "trusted user activation" flag
  for other gesture-gated web-platform APIs (autoplay, clipboard, fullscreen), and `openPopup()`'s
  own gesture check likely accepts that same flag rather than checking specifically for a real
  action-icon click — so the *call* goes through, but nothing about `activeTab` acquisition is
  actually satisfied, which the follow-up check confirms directly. Practically: this is a
  Playwright/CDP automation quirk, not a route a real (non-automated) extension or web page could
  exploit — pages can't drive `Runtime.evaluate` against a background service worker, and this
  spike did not find any way to turn the "quirk" into an actual tab-access grant.

### Needs human confirmation

**The one thing this harness could not verify directly: does a real toolbar click (or a real,
physically-pressed keyboard shortcut) on tab A, followed by the same on tab B, complete the full
capture-then-apply flow end to end in a live browser?**

Every other link in that chain is independently verified above:

- The gesture, per Chrome's own docs, grants `activeTab` (reasoned, standard, unambiguous
  language — not this spike's novel claim).
- Once *something* is written to `storage.session`, it survives everything that happens to tab A
  afterward, including a real service-worker eviction (Finding D, verified) — though note Finding D
  tested this with a harness-seeded synthetic value, not a value written by a genuine
  `activeTab`-gated capture, because Finding A's gesture never delivered one to test with.
- Applying to tab B, once tab B has any access at all, needs nothing else from tab A (control
  finding, verified with a real pass).
- The two mechanisms that might have quietly substituted for the real gesture (open popup by URL;
  call `openPopup()` unprompted) do not actually grant access (Findings B and C, verified).

So the residual risk is: this harness could not drive (1) the real click on the toolbar icon
itself, and (2) the genuine capture-write that a real `activeTab` grant would then allow — this
spike had to substitute a synthetic stand-in for (2) precisely because (1) couldn't be driven.
Both are Playwright-can't-click-browser-chrome limitations, not open questions about the
architecture: Chrome's own docs are unambiguous that the click grants `activeTab`, and every
downstream mechanical step the resulting capture would feed into (survival across
navigation/close/eviction, apply-to-B) is independently verified above using the synthetic
stand-in. It's still a quick check, just slightly wider than "click the icon" — see the manual
steps below.

#### Manual verification: what a human must still confirm

Against the already-built extension at `apps/extension/.output/chrome-mv3/` (run `pnpm build`
first if it's stale):

1. Open `chrome://extensions`, enable Developer mode, "Load unpacked", select
   `apps/extension/.output/chrome-mv3/`. Pin the Typeover icon to the toolbar.
2. Open `chrome://extensions/shortcuts` and confirm nothing else is bound to a shortcut you plan
   to test — or just use the toolbar icon directly, which is the real product interaction anyway.
3. Navigate a tab to any page with visible headings/body text (e.g. `https://github.com` or any
   article page) — this is "tab A."
4. Click the Typeover toolbar icon. (At this milestone the popup is still scaffolding — M0-6's
   placeholder — so there's no Copy/Apply UI yet to interact with. That also means this step can
   only confirm the click **itself** grants access, not that a genuine capture-write follows from
   it — that second half is exactly what this spike had to substitute a synthetic value for.
   Confirm the click succeeds without Chrome logging a permission error in the extension's
   service-worker console — open `chrome://extensions`, click "service worker" under Typeover's
   card, and confirm the DevTools console shows no `"Cannot access contents of the page"`-style
   error after the click.)
5. Open a second tab ("tab B") to a different page, click the Typeover icon there too, and confirm
   the same clean result.
6. This confirms the gesture itself is live and unblocked, but **not yet** that a real
   capture-write from tab A is what ends up in `storage.session` — this spike could only exercise
   that half with the synthetic stand-in (Finding D). Once M2/M3/M4 land the real capture/apply
   logic behind this same gesture, re-run this exact sequence (click A, navigate/close A, click B)
   and confirm the applied typography actually appears on B, sourced from a capture genuinely
   written during tab A's click — that is the full end-to-end confirmation (both the gesture *and*
   the real capture-write) this spike's automated findings predict but cannot themselves produce
   before that logic exists.

Expected result, per everything verified above: the click succeeds silently (no permission error),
because that's precisely the one documented `activeTab`-granting gesture Chrome describes. The
fuller confirmation — that a genuine, non-synthetic capture survives the same way the synthetic
stand-in did in Finding D — waits on M2/M3/M4's real capture logic, per step 6 above.

## No `<all_urls>` case found for the core flow

Nothing in the two-tab capture-then-apply flow — capture-gesture, storage handoff, or apply —
required `<all_urls>` or any host permission in this investigation. Specifically checked and ruled
out as *not* needing it:

- Capture-gesture acquisition (`activeTab` via the four documented gestures).
- `chrome.storage.session` read/write (unconditional under the `storage` permission — no host
  permission gates it at all, regardless of which tab or origin the data concerns).
- `chrome.scripting.insertCSS` on the target tab, sourcing entirely from `storage.session` (needs
  only a per-tab `activeTab`/`scripting` grant on *that* tab, verified in the control finding).

**This is the ideal outcome and should be recorded as such** — per the M1-2 brief, "if you find NO
such case, say so plainly." The one adjacent, previously-flagged item is **not** a case this spike
found — it's a cross-reference worth naming so it isn't confused for one: M1-1
(`docs/spikes/2026-09-font-src-csp.md`) noted that *proactive* (pre-apply) detection of a
restrictive `font-src` CSP would need either `webRequest` (itself possibly workable under
`activeTab`, per Chrome's docs, but not verified) or `<all_urls>` — and separately recommended
**not** taking that path, in favor of outcome-based detection that needs no extra permission at
all. That recommendation stands; nothing in this spike changes it or surfaces a new candidate.

## Chrome/Chromium version and date

- **Chromium 151.0.7922.34** (`channel: 'chromium'`, the same Playwright-managed build
  `tests/spikes/font-csp` uses — confirmed via the bundled `Google Chrome for Testing.app`'s
  `CFBundleShortVersionString`).
- Playwright `1.62.1`, Node `v22.22.3`.
- Tested **2026-09-03**, entirely offline (no live-network targets in this spike).

## Reproduction

```bash
pnpm spike:activetab
```

Runs both spec files (`activetab-lifetime.spike.spec.ts` and
`apply-self-contained.spike.spec.ts`) against `playwright.spike.config.ts`, starting
`tests/server.mjs` if it isn't already running. Each finding prints a
`===== SPIKE RESULT: <id> ===== … JSON … ===== END SPIKE RESULT: <id> =====` block — the primary
evidence artifact this document's tables are a condensed read of. Deterministic and offline; run
it as many times as you like (it was run 6+ times while building this doc with identical
qualitative results each time — Finding D's `survivedEveryStepUnchanged` was `true` on every run).

## Confidence and caveats

- **High confidence in Finding D** (storage persistence across navigation/close/switch/eviction):
  four independent checkpoints per run, a real CDP-confirmed worker termination and restart (not a
  timeout-based guess), and a random per-instantiation marker proving genuine module re-evaluation
  — reproduced identically across 6+ runs. **Caveat:** the value exercised in every run was a
  harness-seeded synthetic stand-in (`synthetic: true`), not a value captured from tab A through a
  real `activeTab` grant — see Finding D's full disclosure above. This doesn't lower confidence in
  the persistence mechanism itself (storage doesn't check payload origin), but it does mean the
  end-to-end "captured from tab A" path is not what Finding D measured.
- **High confidence in the apply-mechanics control finding**: a real, successful `insertCSS` call
  with tab A already fully closed, independently confirmed via `getComputedStyle` on tab B.
- **Medium-high confidence, not full certainty, on the end-to-end real-gesture claim** — this is
  exactly the item flagged above for human confirmation. The gap is narrow (Chrome's own
  documentation is unambiguous about this gesture, and every downstream mechanical step is
  verified), but this spike does not itself click a toolbar icon.
- **This is observed behavior on one Chromium build (151.0.7922.34) plus documented Chrome
  behavior, not a spec guarantee.** `ServiceWorker.stopWorker`'s exact interaction with
  DevTools-attached workers and MV3's idle-eviction timing are not publicly specified in detail;
  if a future Chrome version changes worker lifecycle handling, `pnpm spike:activetab` is a fast,
  offline way to re-check Finding D without touching any live site.
- Findings A/B/C characterize **this specific automation harness** (Playwright + CDP), not a
  general claim about what any automation tooling can or can't do to Chrome's extension-gesture
  system.
