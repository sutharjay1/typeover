// SPDX-License-Identifier: GPL-3.0-or-later
// The apply executor (M4-4) — SPEC §6.5, P0-2. The service-worker half.
//
// This is the first place the whole chain runs end to end: a capture out of the
// library, its font bytes out of session storage, the target page's own icon
// faces out of a live scan, all composed by `@typeover/core` into ONE string
// and handed to `chrome.scripting.insertCSS`.
//
// As with `capture/execute.ts`, everything with a decision in it lives here
// rather than in `entrypoints/background.ts`: WXT evaluates `entrypoints/*` as
// part of its build pipeline and logic buried there is disproportionately hard
// to unit test. The entrypoint is one composition line.
//
// ===========================================================================
// DECISION 1 — `origin: 'AUTHOR'`, chosen rather than inherited
// ===========================================================================
//
// `chrome.scripting.insertCSS` takes an `origin` of `'AUTHOR'` (the default) or
// `'USER'`. The difference is not cosmetic and it decides what this product can
// promise, so it is written down here with the measurements behind it.
//
// MEASURED, Chromium 151, a real `insertCSS` from this worker against a page
// carrying `#probe { color: … !important; font-family: … !important }` and an
// element with `style="color: …"`:
//
//   injected sheet                     page `#id !important`   verdict
//   ---------------------------------------------------------------------
//   AUTHOR, every declaration !imp     present                 PAGE wins
//   USER,   every declaration !imp     present                 WE win
//
// And separately (M4-2's own measurement, reproduced): the injected AUTHOR
// sheet sorts BEFORE the page's own author stylesheets, so every specificity
// tie goes to the page — which is why every declaration is `!important` under
// either origin, and why dropping `!important` is never the lever.
//
// SO THE HONEST GUARANTEE UNDER AUTHOR IS: we beat every page declaration of
// NORMAL importance at any specificity, inline `style="font-family: …"`
// included. We lose to a page `!important` at specificity >= ours, and to
// inline `!important`.
//
// `USER` was available, does strictly more, and is NOT taken. Four reasons, in
// the order they weighed:
//
//   1. USER-origin `!important` is the cascade band CSS reserves for the
//      VIEWER'S OWN overrides. It is what a user's contrast stylesheet, a
//      reader-mode extension, and an accessibility profile all live in. A
//      design preview appropriating that band overrides exactly the
//      declarations a low-vision user depends on — and it would do so
//      indiscriminately, since this sheet carries no media query and would
//      therefore also outrank a page's `@media print` and
//      `@media (prefers-contrast: more)` rules. SPEC §6.5's "preserve
//      everything that isn't type" is a narrower promise than "beat everything
//      at any cost", and the second is not an upgrade of the first.
//   2. BLAST RADIUS. M4-1 is the security boundary and it is good, but the
//      whole point of a boundary is that it is assumed to fail eventually.
//      Under AUTHOR, a page can still defend itself from anything that gets
//      past M4-1 by declaring `!important`. Under USER it cannot, at all.
//   3. REVERT (P0-3). `removeCSS` is origin-matched — MEASURED: a sheet
//      inserted as AUTHOR and removed as USER is NOT removed, and vice versa.
//      That is one more piece of state that has to agree between apply and
//      revert, and M4-5 byte-compares the string as it is. One origin,
//      constant, named once ({@link APPLY_CSS_ORIGIN}) is the version of that
//      with no failure mode.
//   4. The residual failure is VISIBLE, not silent. A page whose `!important`
//      wins produces a page that plainly did not change — which the user can
//      see, and which M4-7's labelling is the right place to explain. That is
//      the opposite of the failure SPEC §6.4 calls unacceptable ("a wrong
//      preview presented as right").
//
// This is a decision, not a default, and it has a cost: on a page that declares
// its type with `!important` at `#id` or above, apply does nothing visible. The
// escalation path if that turns out to be common is to detect the loss (compare
// a sampled element's computed family against the capture's after injection —
// M4-7 already has to sample for `FontApplyOutcome`) and TELL the user, not to
// quietly move the whole product into the user-origin band.
//
// ===========================================================================
// DECISION 2 — what "applying twice is idempotent, not cumulative" means here
// ===========================================================================
//
// MEASURED, Chromium 151: `insertCSS` with the IDENTICAL string twice inserts
// TWO sheets. One `removeCSS` afterwards leaves the styles applied; a second
// removes them. Chrome stacks the injections; it does not deduplicate.
//
// So idempotency is not free and is not a property of `insertCSS`. It is this
// function's, and it is implemented as REPLACE, NOT ADD:
//
//   1. read `AppliedCssHandle` for this tab out of session storage;
//   2. if one exists, `removeCSS` that exact string FIRST — before anything
//      else, and if that call fails, ABORT rather than inject on top;
//   3. only then scan, compose, and insert;
//   4. store the new handle.
//
// The four concrete properties that follow, all asserted in
// tests/e2e/apply.spec.ts rather than argued here:
//
//   - ONE SHEET. After N applies, exactly one `removeCSS` returns the page to
//     its pristine computed styles. Under a cumulative implementation the first
//     removal would leave N-1 sheets and the page would still be restyled.
//     This is the load-bearing assertion, because it is the only one a
//     do-nothing apply cannot also satisfy.
//   - SAME COMPUTED STYLES. Apply N == apply 1, and both differ from pristine.
//     The second half is the control: without it the test passes against an
//     executor that never injected anything.
//   - NO GROWTH. `AppliedCssHandle.css` is byte-identical between applies, so
//     the string M4-5 persists and compares does not accumulate.
//   - NO SCROLL JUMP. Step 2 happening before step 3 also means the page is
//     never briefly un-styled between two applies, which is what would move the
//     scroll anchor.
//
// Step 2 comes before the SCAN as well as before the insert, and that ordering
// is load-bearing for a second reason: M4-3's derivation must run against the
// PRISTINE page. Scanning a document that still carries the previous sheet
// reads back the CAPTURE's family as each element's computed family, matches no
// icon family, and emits no restoration rules — a silent, green-looking
// degradation that turns every icon on the page to tofu on the SECOND apply
// only. (Found the hard way in M4-3's own e2e harness; see the note on its
// `build` helper.)
//
// ===========================================================================
// DECISION 3 — a target that cannot be scanned is a REFUSAL, not a partial apply
// ===========================================================================
//
// The scan is a message to the target tab's content script, so it fails on any
// page that has no content script. Two options; this file takes the second.
//
//   (a) Compose without icon rules and inject anyway. Cheap, and it means
//       applying a capture to a page using Font Awesome or Material Icons
//       renders every icon as tofu, with nothing in the product able to say so.
//       That is precisely P0-4.
//   (b) Refuse. The user gets no preview on that page, and no icons turned to
//       tofu behind their back.
//
// BE PRECISE ABOUT WHAT (b) DELIVERS TODAY, because an earlier version of this
// comment said "a typed error the popup can explain, which is the shape P0-7
// already uses for restricted pages" and that overstates it. There is no
// `restricted-page` or `unsupported-target` code in `MessageErrorCode`. The
// dominant failure surfaces as:
//
//   { "code": "internal-error",
//     "message": "Could not establish connection. Receiving end does not exist." }
//
// — indistinguishable, to a popup, from the composer throwing. So the REFUSAL is
// right and the DIAGNOSIS is not yet available: a popup written against this
// today can say "Typeover could not apply here" and nothing more specific.
// Giving that case its own code is a protocol change with a blast radius past
// this task (every parser, every guard test and the popup have to agree on it),
// so it is named here as owed rather than smuggled in.
//
// The cost of (b) is real and belongs in the report rather than in a comment
// that minimises it: TODAY THE CONTENT SCRIPT'S `matches` IS A FIXED
// TWO-ENTRY PLACEHOLDER (`*://*.example.com/*` and the fixture server), so
// apply reaches those origins and nothing else. Widening `matches` is exactly
// what SPEC §6.6 forbids; the supported path is
// `chrome.scripting.registerContentScripts` under an `activeTab` or
// runtime-granted host permission, which `entrypoints/content.ts`'s header
// already names as M4's, and which is not this task.

import {
  type ApplyFontFace,
  type Capture,
  composeApplyStylesheet,
  type FontDescriptor,
  type StyleRuleInput,
} from '@typeover/core';
import type { InboundMessageHandler } from '../messaging/guards.js';
import { parseTypeoverMessage } from '../messaging/guards.js';
import type {
  ApplyReport,
  ApplyResponseMessage,
  ApplyScanResponseMessage,
  MessageError,
  MessageErrorCode,
  TypeoverMessage,
} from '../messaging/protocol.js';
import { readFontAsset, touchFontAssets } from '../storage/broker.js';
import { getCapture } from '../storage/library.js';
import {
  type AppliedCssHandle,
  type AppliedCssRead,
  putAppliedCss,
  readAppliedCss,
  removeAppliedCss,
} from '../storage/session.js';
import { iconRestorationRuleToStyleRule } from './scan.js';
import { withTabLock } from './tab-lock.js';

// ---------------------------------------------------------------------------
// Policy constants
// ---------------------------------------------------------------------------

/**
 * The `chrome.scripting` style origin every insert AND every remove uses. See
 * DECISION 1 in the file header for the measurements and the reasoning, and
 * note that `removeCSS` is origin-matched, so this constant has to be the same
 * one on both sides — which is why it is a constant and not two literals.
 */
export const APPLY_CSS_ORIGIN = 'AUTHOR' as const;

/**
 * The ONLY `chrome.scripting.insertCSS` call in this extension.
 *
 * A function rather than an inline arrow inside {@link defaultApplyContext},
 * so that it and {@link removeApplyCss} are the single pair every injection and
 * every teardown routes through. `apply/revert.ts` imports the removal side
 * from here rather than declaring its own — see that function's note on why the
 * coupling is structural instead of "two constants that happen to agree".
 */
export function insertApplyCss(tabId: number, css: string, documentId?: string): Promise<void> {
  const target = documentId === undefined ? { tabId } : { tabId, documentIds: [documentId] };
  return chrome.scripting.insertCSS({ target, css, origin: APPLY_CSS_ORIGIN });
}

/**
 * The ONLY `chrome.scripting.removeCSS` call in this extension — apply's own
 * "replace, not add" step and M4-5's revert both call THIS function.
 *
 * MEASURED (M4-4, Chromium 151): `removeCSS` is ORIGIN-MATCHED. A sheet
 * inserted as `AUTHOR` and removed as `USER` is not removed, and vice versa —
 * silently, with a resolved promise either way. So an origin disagreement
 * between the injector and the reverter is a permanently unrevertable page that
 * reports success, which is exactly the failure SPEC §6.5 says destroys trust.
 *
 * Naming {@link APPLY_CSS_ORIGIN} once is necessary and not sufficient: two
 * call sites can each read a shared constant and still drift, because nothing
 * stops the second from being written with a literal. ONE FUNCTION removes the
 * opportunity — there is no second call site to get wrong. `revert.test.ts`
 * asserts the function identity across both default contexts, and
 * `scripting-origin.test.ts` asserts by scanning `src/` that no other module
 * calls `chrome.scripting.insertCSS`/`removeCSS` at all.
 */
export function removeApplyCss(tabId: number, css: string, documentId?: string): Promise<void> {
  const target = documentId === undefined ? { tabId } : { tabId, documentIds: [documentId] };
  return chrome.scripting.removeCSS({ target, css, origin: APPLY_CSS_ORIGIN });
}

// ---------------------------------------------------------------------------
// The injected context
// ---------------------------------------------------------------------------

/**
 * Everything the executor touches outside itself, injected rather than reached
 * for — the same shape `BrokerContext` uses, and for the same three reasons it
 * gives: a unit test can drive every branch without a browser, the audit
 * question "what does apply touch?" is answerable from this declaration, and
 * nothing here is grabbed from a global where a test cannot reach it.
 */
export type ApplyContext = {
  now: () => number;
  googleStylesheets?: readonly string[];
  preserveFamilies?: Capture['tokens']['typography'][number]['role'][];
  library: {
    getCapture: (id: string) => Promise<Capture | null>;
  };
  fonts: {
    read: (fontId: string) => Promise<{ format: ApplyFontFace['format']; base64: string } | null>;
    /** Reference the faces to `tabId` so closing that tab releases their bytes. */
    touch: (fontIds: string[], tabId: number) => Promise<void>;
  };
  applied: {
    /**
     * A TRI-STATE, not `AppliedCssHandle | null`. See DECISION 2's "the
     * unreadable case" and `storage/session.ts`'s {@link AppliedCssRead}: an
     * unparseable handle and no handle at all are different facts, and treating
     * them as one made this function stack a second sheet.
     */
    get: (tabId: number) => Promise<AppliedCssRead>;
    put: (handle: AppliedCssHandle) => Promise<void>;
    remove: (tabId: number) => Promise<void>;
  };
  target: {
    /** `chrome.tabs.sendMessage(tabId, { type: 'apply/scan-request' })`, validated. */
    scan: (tabId: number) => Promise<ApplyScanResponseMessage>;
    insertCss: (tabId: number, css: string) => Promise<void>;
    removeCss: (tabId: number, css: string) => Promise<void>;
  };
};

/**
 * The real wiring. `chrome.*` is addressed here and in no other function in
 * this file, so every code path below is exercisable from a unit test.
 */
export const defaultApplyContext: ApplyContext = {
  now: () => Date.now(),
  library: { getCapture },
  fonts: {
    read: async (fontId) => {
      const asset = await readFontAsset(fontId);
      // Deliberately projected down to the two fields the composer needs. The
      // broker's `FontAsset` also carries `fontId`, and echoing it into an
      // `ApplyFontFace` would invite building the `@font-face` family from a
      // storage key rather than from the capture's `FontDescriptor`.
      return asset === null ? null : { format: asset.format, base64: asset.base64 };
    },
    touch: (fontIds, tabId) => touchFontAssets(fontIds, tabId),
  },
  applied: { get: readAppliedCss, put: putAppliedCss, remove: removeAppliedCss },
  target: {
    scan: async (tabId) => {
      const raw: unknown = await chrome.tabs.sendMessage(tabId, { type: 'apply/scan-request' });
      // The reply came from a CONTENT SCRIPT, which shares a world with an
      // untrusted page, so it is validated exactly like any inbound message
      // rather than trusted for having the right TypeScript type at the send
      // site. `sendTypeoverMessage`'s own doc comment says this in as many
      // words: it owns the compile-time pairing and nothing at runtime.
      const parsed = parseTypeoverMessage(raw);
      if (!parsed.ok) {
        return { type: 'apply/scan-response', ok: false, error: parsed.error };
      }
      if (parsed.value.type !== 'apply/scan-response') {
        return {
          type: 'apply/scan-response',
          ok: false,
          error: {
            code: 'invalid-message',
            message: `the target tab answered apply/scan-request with ${parsed.value.type}`,
          },
        };
      }
      return parsed.value;
    },
    insertCss: insertApplyCss,
    removeCss: removeApplyCss,
  },
};

// ---------------------------------------------------------------------------
// Failure shaping
// ---------------------------------------------------------------------------

/** See `capture/execute.ts`'s `describeThrown` for why extracting this can itself throw. */
function describeThrown(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return '';
  }
}

/**
 * Build the failure response, blank-guarding `message` for the reason
 * `capture/execute.ts` gives: `guards.ts` runs it through
 * `requireNonBlankString`, so a blank one would make our own failure response
 * fail to parse AT THE RECEIVER.
 */
function failure(code: MessageErrorCode, message: string, path?: string): ApplyResponseMessage {
  const trimmed = message.trim();
  const error: MessageError = {
    code,
    message: trimmed.length > 0 ? trimmed : 'apply failed without reporting a reason',
  };
  const trimmedPath = path?.trim();
  if (trimmedPath !== undefined && trimmedPath.length > 0) error.path = trimmedPath;
  return { type: 'apply/response', ok: false, error };
}

// ---------------------------------------------------------------------------
// Font faces
// ---------------------------------------------------------------------------

/**
 * Whether a descriptor's bytes should become a `@font-face` on the target.
 *
 * `transfer.kind === 'bytes'` is the load-bearing test: it is the capture's own
 * record that SPEC §6.4's rung 1 was the rung that produced this face's
 * outcome. A descriptor whose transfer resolved to `substitute` has bytes in
 * session storage only if something upstream stored them anyway, and injecting
 * them would silently undo FONT-LICENSING.md's substitute-by-default mitigation
 * for commercial families — the one thing `resolveFontTransfer`'s header says
 * must not happen by the side door.
 *
 * `isIconFont` is a second, independent refusal of the same shape. Rung 1
 * already skips icon fonts (see `resolveFontTransfer`'s `ICON_FONT_REASON`), so
 * a descriptor that is both an icon font and `kind: 'bytes'` is a contradiction
 * — and the safe reading of a contradiction is the restrictive one. Re-serving
 * the SOURCE page's icon font onto a target has no product value at all: the
 * target's own icons are preserved by M4-3, and the source's icon glyphs are
 * mapped to codepoints the target does not use.
 */
function shouldDeclareFace(descriptor: FontDescriptor): boolean {
  return descriptor.transfer.kind === 'bytes' && !descriptor.isIconFont;
}

/**
 * Read each eligible face's bytes out of session storage and pair them with the
 * capture's own family/weight/style.
 *
 * The FORMAT comes from the stored asset, never from `FontDescriptor.format`.
 * The asset's format is what M3-2 SNIFFED from the actual bytes at storage
 * time; the descriptor's is what capture-time resolution recorded and can be
 * `null`. Using the descriptor's would let a `.woff` URL serving woff2 bytes
 * produce `data:font/woff;base64,<woff2>` plus `format("woff")` — a block
 * Chrome discards, giving a silent no-font. One sniffer, one answer, and this
 * is the consumer of it.
 *
 * A face whose bytes are simply absent (evicted under quota pressure, or a
 * browser restart since the capture) is SKIPPED, not an error. Session bytes are
 * cache — `readFontAsset`'s own contract says a `null` means "fall back down the
 * chain" — and the family name is still in every token's `stack`, so the target
 * renders SPEC §6.4 rung 4 rather than nothing.
 */
async function collectFaces(
  capture: Capture,
  context: ApplyContext,
): Promise<{ faces: ApplyFontFace[]; fontIds: string[] }> {
  const faces: ApplyFontFace[] = [];
  const fontIds: string[] = [];
  for (const descriptor of capture.fonts) {
    if (!shouldDeclareFace(descriptor)) continue;
    const asset = await context.fonts.read(descriptor.id);
    if (asset === null) continue;
    faces.push({
      family: descriptor.family,
      weight: descriptor.weight,
      style: descriptor.style,
      format: asset.format,
      base64: asset.base64,
    });
    fontIds.push(descriptor.id);
  }
  return { faces, fontIds };
}

// ---------------------------------------------------------------------------
// The apply itself
// ---------------------------------------------------------------------------

/**
 * Read a capture, compose the sheet against a live target, and inject it —
 * turning every outcome, including a thrown one, into an `apply/response`.
 *
 * The step order is the whole design and is argued in DECISION 2 of the file
 * header. In short: REMOVE any prior sheet, THEN scan the now-pristine page,
 * THEN compose, THEN insert, THEN persist the handle. Reordering any pair of
 * those is a silent defect rather than a loud one.
 */
export async function runApply(
  libraryEntryId: string,
  targetTabId: number,
  context: ApplyContext = defaultApplyContext,
): Promise<ApplyResponseMessage> {
  // SERIALISED PER TARGET TAB (M4-5, review C1). DECISION 2's replace-not-add
  // ordering is a READ-MODIFY-WRITE over a store with no compare-and-swap, and
  // review reproduced the consequence 3/3 in real Chromium with no artificial
  // delays: two `apply/request` messages for one tab both read `state: 'none'`
  // before either writes, so NEITHER removes a prior sheet, both `insertCSS`
  // the identical string — which stacks TWO sheets — and only one record is
  // persisted. The subsequent revert removes one sheet, reports success, and
  // deletes the record, leaving the page restyled and permanently unrevertable.
  // The gesture is a double-click on Apply.
  //
  // The lock wraps the WHOLE flow, scan included, rather than just the record
  // access: the scan must run against a page no other apply is midway through
  // restyling, which is the same reason DECISION 2 puts the removal before it.
  // See `apply/tab-lock.ts` for why an in-memory chain is the right scope.
  return withTabLock(targetTabId, async () => {
    try {
      const capture = await context.library.getCapture(libraryEntryId);
      if (capture === null) {
        // `invalid-message` rather than `invalid-capture`: nothing failed to
        // parse. The request named a library entry that does not exist, which is
        // a fact about the REQUEST. `path` points at the field that was wrong,
        // matching how every other failure on this protocol reports one.
        return failure(
          'invalid-message',
          'no capture is stored under that library entry id',
          'message.libraryEntryId',
        );
      }

      // --- Step 1: clear any prior apply on this tab -------------------------
      //
      // Before the scan, not just before the insert. See DECISION 2.
      const prior = await context.applied.get(targetTabId);
      if (prior.state === 'unreadable') {
        // A HANDLE EXISTS AND CANNOT BE READ, so this tab's state is unknown: a
        // sheet is probably on the page and its exact string — the only thing
        // `removeCSS` accepts — is lost. Refusing is the only honest answer.
        // Injecting would stack a second sheet on an unremovable first (P0-3 gone,
        // permanently, for that tab), and reporting `replacedPriorApply: false`
        // would additionally be a lie of exactly the shape P0-6 forbids.
        //
        // This is the branch review found fail-OPEN while every other decision on
        // this path aborts. It needs a corrupted handle today; it is what EVERY
        // live handle becomes the moment `AppliedCssHandle`'s shape changes.
        return failure(
          'internal-error',
          `this tab's previous apply cannot be read, so a new one would be impossible to revert (${prior.reason})`,
        );
      }
      const replacedPriorApply = prior.state === 'present';
      if (prior.state === 'present') {
        // NOT wrapped in a try/catch that continues. If we cannot remove the old
        // sheet we must not add a second one on top of it — that is the
        // cumulative behaviour this whole ordering exists to prevent, and it
        // would also be unrevertable, since only one string is persisted per tab.
        // A `removeCSS` for a sheet that is already gone (the tab navigated)
        // succeeds silently — measured — so the only way this throws is a real
        // loss of access to the tab, which would make the insert fail anyway.
        await context.target.removeCss(targetTabId, prior.handle.css);
        // The record is cleared SEPARATELY, and a failure here does NOT abort.
        // The sheet is already off the page at this point, so the worst case is a
        // handle naming a removed sheet: the next apply's `removeCSS` of it is a
        // measured no-op, a revert of it removes nothing from an already-pristine
        // page, and step 5's `put` overwrites it outright if this apply succeeds.
        // Aborting here would GUARANTEE that stale record persists, where
        // continuing has every chance of repairing it.
        await context.applied.remove(targetTabId).catch(() => {});
      }

      // --- Step 2: scan the now-pristine target ------------------------------
      const scan = await context.target.scan(targetTabId);
      if (!scan.ok) {
        // A refusal, not a partial apply. See DECISION 3.
        return failure(scan.error.code, scan.error.message, scan.error.path);
      }
      const iconRules: StyleRuleInput[] = scan.rules.map(iconRestorationRuleToStyleRule);

      // --- Step 3: compose ---------------------------------------------------
      const { faces, fontIds } = await collectFaces(capture, context);
      const composition = composeApplyStylesheet({
        tokens: capture.tokens.typography,
        scale: capture.scale,
        faces,
        googleStylesheets: context.googleStylesheets ?? [],
        preserveFamilies: context.preserveFamilies ?? [],
        iconRules,
      });

      if (composition.css.length === 0) {
        // `buildApplyRules` returns `[]` for a capture with no usable tokens, and
        // `insertCSS('')` would be a call with nothing in it whose handle
        // `parseAppliedCssHandle` would then reject on read-back (`css` is
        // required non-blank) — an apply that reported success and could never be
        // reverted. Refused instead.
        return failure(
          'invalid-capture',
          'this capture produced no style rules, so there is nothing to apply',
          'message.libraryEntryId',
        );
      }

      // --- Step 4: inject ----------------------------------------------------
      await context.target.insertCss(targetTabId, composition.css);

      // --- Step 5: persist the handle, with a compensating removal -----------
      //
      // The order matters and neither direction is free. Handle-first would leave
      // a stale handle after a failed insert, and the next apply would remove a
      // sheet that is not there (harmless — measured). Insert-first, as here,
      // risks a sheet with no handle, which is UNREVERTABLE and breaks P0-3. So
      // insert first and UNDO the insert if the handle cannot be written: the
      // page is left exactly as it was, and the failure is reported.
      const handle: AppliedCssHandle = {
        tabId: targetTabId,
        css: composition.css,
        appliedAt: context.now(),
      };
      try {
        await context.applied.put(handle);
      } catch (error) {
        await context.target.removeCss(targetTabId, composition.css).catch(() => {
          // The compensating removal failed too. Nothing left to try; the
          // original failure is the one worth reporting, and swallowing this one
          // is what keeps it from masking that.
        });
        return failure('internal-error', describeThrown(error));
      }

      // --- Step 6: reference the faces to this tab ---------------------------
      //
      // AFTER the insert, so that a failed apply does not extend the lifetime of
      // bytes nothing is rendering. `touchFontAssets` is what makes the faces a
      // tab is actually using the LAST ones evicted under quota pressure, and
      // what makes closing that tab release them (`registerFontAssetTabCleanup`).
      if (fontIds.length > 0) await context.fonts.touch(fontIds, targetTabId);

      const report: ApplyReport = {
        cssLength: composition.css.length,
        fontFaces: composition.fontFaceCount,
        droppedFaces: composition.droppedFaceCount,
        ladderLevels: composition.ladderLevelCount,
        iconRules: composition.iconRuleCount,
        iconElements: scan.iconElements,
        iconScanTruncated: scan.truncated,
        replacedPriorApply,
      };
      return { type: 'apply/response', ok: true, tabId: targetTabId, report };
    } catch (error) {
      // protocol.ts defines `internal-error` as "a handler throwing while
      // processing an otherwise well-formed message", which is precisely this.
      return failure('internal-error', describeThrown(error));
    }
  });
}

// ---------------------------------------------------------------------------
// The router handler
// ---------------------------------------------------------------------------

/**
 * Answer `apply/request`; delegate everything else to `next`.
 *
 * The WRAPPER shape, exactly as `entrypoints/background.ts`'s header requires:
 * `registerMessageRouter`'s listener claims EVERY message (it returns `true`
 * unconditionally) and Chrome delivers the first `sendResponse` to win, so a
 * second router in this worker would race the first. Apply composes onto the
 * one router alongside the storage broker.
 */
export function createApplyMessageHandler(
  next: InboundMessageHandler,
  context: ApplyContext = defaultApplyContext,
): InboundMessageHandler {
  return (message: TypeoverMessage, sender: chrome.runtime.MessageSender) => {
    if (message.type !== 'apply/request') return next(message, sender);
    // `targetTabId` comes off the MESSAGE, not off `sender.tab`, and that is
    // right here where it would be wrong in the font broker: apply is sent by
    // the POPUP, which has no tab of its own, about a DIFFERENT tab the user
    // picked. (The broker takes the sender's tab precisely because it is
    // deciding whose closing releases bytes, which is not a choice a message
    // may make for itself.) The id is a bare number either way, and
    // `chrome.scripting` enforces the actual access check against the
    // extension's host permissions for that tab — a number naming a tab we may
    // not touch produces a rejected promise, not an injection.
    return runApply(message.libraryEntryId, message.targetTabId, context);
  };
}
