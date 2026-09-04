// SPDX-License-Identifier: GPL-3.0-or-later
// The session storage broker (M3-4) — the component that turns "font bytes
// must never reach disk" from a claim into a mechanism, and the only thing
// in this codebase that is allowed to decide a face's bytes are worth
// keeping.
//
// It sits on top of `storage/session.ts`'s primitives rather than beside
// them: that module owns WHAT is stored in the session area and how it is
// re-validated on the way out; this one owns WHETHER, IN WHICH ORDER, and
// WHAT TO DROP when there is not enough room. Nothing here writes to any area
// that survives the browser closing, and `pnpm guard:storage` enforces that
// mechanically rather than by review (see that script's header, and the
// PROSE RULE in it before writing a comment in this file).
//
// ---------------------------------------------------------------------------
// The quota arithmetic, and the design-doc claim it corrects
// ---------------------------------------------------------------------------
//
// design doc §7.2 used to say the 2 MB/face and 8 MB/capture caps were "both
// an abuse guard and a practical necessity, since chrome.storage.session has
// a 10 MB quota". The second half was arithmetically false, and the fix is in
// that document as well as here:
//
//     raw cap          8388608 bytes   (8.00 MiB)
//     base64 encoded  11184812 bytes  (10.67 MiB)   ceil(n/3)*4
//     session quota   10485760 bytes  (10.00 MiB)
//     over quota by     699052 bytes   (0.67 MiB)
//
// A capture landing exactly on the documented 8 MiB cap does not fit in the
// area it was supposedly derived from, and it is not close. Base64 costs four
// bytes per three, and storing raw bytes instead is not an option: this API
// serialises through JSON, a `Uint8Array` does not round-trip through it, and
// a number array is several times worse than base64. The largest raw capture
// that fits the bare quota is 7864320 bytes (7.5 MiB), with ZERO headroom for
// the per-entry JSON envelope that also counts against it.
//
// The decision taken here, of the two the task offered:
//
//   `DEFAULT_MAX_CAPTURE_BYTES` (8 MiB, packages/core) STAYS as it is, as the
//   validation-stage abuse guard it already documents itself to be — a coarse
//   bound that stops a hostile page trying to hand over hundreds of megabytes
//   before anything is encoded. It is a constant, it knows nothing about how
//   much room a live session actually has, and pretending otherwise is what
//   made the old claim false.
//
//   The REAL cap is computed here, per capture, from the live quota, and
//   threaded into `createFontByteBudget` — so the budget every face is
//   measured against is honest end to end, and is always the SMALLER of the
//   abuse guard and what will actually fit. `validate.ts` takes its limits as
//   parameters precisely so this can happen; its own header names this module
//   as the one that must do it.
//
// A direct consequence, stated because it will look like a bug otherwise: the
// acceptance criterion "exceeding quota degrades gracefully" is reachable far
// earlier than the documented 8 MiB. With an empty session the ceiling is
// about 7.1 MiB of raw font bytes (see the constants below), and with a
// previous capture still held it is whatever is left. That is the honest
// number; the alternative is a cap that reports enforcement it is not
// performing.
//
// ---------------------------------------------------------------------------
// Why the caller has to be sequential, and why this file is that caller
// ---------------------------------------------------------------------------
//
// `validateFontBytes` enforces a per-capture total by threading an immutable
// budget. `await Promise.all(faces.map((f) => validateFontBytes(f.bytes,
// budget)))` hands every face the SAME budget, so every face sees the full
// remaining total and the per-capture cap silently ceases to exist. There is
// no defence against that inside an immutable value, so the defence is here:
// {@link storeCaptureFonts} validates in a `for` loop that reassigns `budget`
// each iteration, and `broker.test.ts` pins the invariant that falls out of
// it — `budget.usedBytes` equals the sum of the STORED faces' byte lengths.
//
// One deliberate deviation from `validate.ts`'s "assign `result.budget`
// unconditionally" guidance, called out because it reads as the exact mistake
// that guidance exists to prevent. A face can pass validation and still not be
// stored — the budget is a coarse per-capture cap in RAW bytes, while the
// quota is charged in ENCODED bytes plus a JSON envelope, and eviction may not
// free enough. In that case the budget is NOT advanced, because the bytes were
// not stored and therefore consumed no quota — which is the same rule
// `validate.ts` applies to its own rejections ("refused bytes consume no
// quota"), applied at the one step it cannot see.
//
// ---------------------------------------------------------------------------
// Role ordering: what gets offered first, and what gets dropped first
// ---------------------------------------------------------------------------
//
// The budget is consumed in the order faces are validated, so WHICH faces fit
// is decided by ordering — a 1.9 MiB display face validated first can starve
// the body font. `validate.ts` cannot fix this (`TypeRole` is not in scope
// there); this module can, and does, with ONE order used for both halves:
//
//     body > heading > ui > mono > display
//
// Most-important first when OFFERING faces to validation, least-important
// first when CHOOSING what to evict. Using one order for both is what makes
// the guarantee legible: the body font is the last thing offered up and the
// last thing dropped, and the display face is the first casualty in both
// directions. The ranking's top and bottom come from the product — a page is
// read in its body font, and losing that is far worse than losing a
// decorative display face, which costs flourish rather than legibility. The
// middle (ui/mono) is a judgement call: `ui` is present on nearly every page
// and affects ordinary controls, `mono` appears only where there is code and
// degrades to a system monospace that is usually fine. Reasonable people
// could swap those two; nobody should swap the ends.
//
// ---------------------------------------------------------------------------
// What "tabs.onRemoved cleanup" means here, precisely
// ---------------------------------------------------------------------------
//
// A ledger row records the tabs that reference a face. A row stored WITH at
// least one reference is deleted — bytes and all — when its last reference
// closes. A row stored with NO references (nothing owns it; e.g. a request
// that did not come from a tab) is held for the session and released only by
// quota pressure or by the browser closing.
//
// THE POLICY IS INVERTED, AND M4 INHERITS THAT. Read the two rules above
// together and the less accountable request gets the more persistent
// storage: a face stored with no holder — nobody asked for it, nothing owns
// it, nothing will ever release it — survives the whole browser session,
// while one a real tab asked for dies with that tab. That is backwards on its
// face, and it is left as-is here only because changing it is a product
// decision about how long a capture's bytes should live, not a storage
// detail. Whoever wires apply (M4) should decide deliberately; the two
// candidates are giving unowned faces a shorter life than owned ones (a TTL,
// or release at the end of the capture that created them), or keeping bytes
// alive for as long as a saved library entry references them and dropping the
// tab notion entirely.
//
// The consequence of the second rule is also worth being explicit about,
// because it is a product decision hiding in a storage module: bytes fetched
// by a source tab do NOT outlive that tab. Capture a site, close its tab, then apply —
// and the bytes are gone, so apply degrades down SPEC §6.4's fallback chain
// (Google Fonts, then a metric substitute) exactly as it does after a browser
// restart. That is the privacy-maximal reading of "held only in memory, only
// as long as needed", which is the right default for the module whose whole
// job is that guarantee, and it is a strictly weaker version of a degradation
// the design already accepts. If M4 decides bytes should instead survive for
// as long as a saved library entry references them, the hook is
// {@link touchFontAssets} (re-reference on apply) plus a library-aware check
// in {@link releaseTab} — noted rather than built, because the library wiring
// this file must not create does not exist yet.
import {
  createFontByteBudget,
  DEFAULT_MAX_CAPTURE_BYTES,
  DEFAULT_MAX_FACE_BYTES,
  describeFontRejection,
  encodeBase64,
  type FontByteBudget,
  type FontFormat,
  type FontRejection,
  type TypeRole,
  validateFontBytes,
} from '@typeover/core';
import type { InboundMessageHandler } from '../messaging/guards.js';
import type { FontStoreReport, TypeoverMessage } from '../messaging/protocol.js';
import {
  type FontAsset,
  type FontAssetLedger,
  type FontAssetLedgerEntry,
  fontAssetCostBytes,
  fontLedgerCostBytes,
  getFontAsset,
  listFontAssetIds,
  putFontAsset,
  readFontLedger,
  readSessionBytesInUse,
  removeFontAsset,
  SESSION_QUOTA_BYTES,
  writeFontLedger,
} from './session.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Quota held back from font bytes, for the things sharing this area that are
 * not font bytes: the per-tab applied-CSS handles (design doc §7.4), the
 * broker's own ledger row, and the difference between `String.length` and the
 * UTF-8 byte count for any non-ASCII CSS in those handles.
 *
 * 512 KiB is sized against the thing that actually grows here — applied-CSS
 * handles, one per tab that has an apply on it, each a generated stylesheet
 * of a few kilobytes. It covers dozens of simultaneously-applied tabs, which
 * is well past realistic use, and it costs about 5% of the quota.
 */
export const SESSION_QUOTA_RESERVE_BYTES = 512 * 1024;

/**
 * Extra room held back when the browser cannot tell us how much of the area
 * is in use (see `readSessionBytesInUse`). In that case usage is estimated
 * from the broker's own ledger, which by definition cannot see anything the
 * broker did not write, so the estimate is a LOWER bound and using it neat
 * would over-promise. This is the margin that makes a missing quota reading
 * degrade into "store less" rather than into "store without a limit".
 */
export const UNKNOWN_USAGE_RESERVE_BYTES = 1024 * 1024;

/**
 * Most important first. Drives both which faces are offered to validation
 * first and which are evicted last — see the file header for the reasoning
 * and for what is and is not a judgement call in this list.
 */
export const ROLE_PRIORITY: readonly TypeRole[] = ['body', 'heading', 'ui', 'mono', 'display'];

/**
 * Lower is more important. An unknown role (impossible through the type
 * system, reachable through a stale ledger row) sorts last, so a row the
 * current build does not understand is evicted before one it does.
 */
export function rolePriority(role: TypeRole): number {
  const index = ROLE_PRIORITY.indexOf(role);
  return index < 0 ? ROLE_PRIORITY.length : index;
}

/**
 * Raw bytes whose base64 encoding fits in `encodedBytes`. The inverse of
 * `ceil(n/3)*4`, rounded down to a whole 3-byte group so the result can never
 * encode to more than was asked for.
 */
export function rawBytesThatFit(encodedBytes: number): number {
  if (!Number.isFinite(encodedBytes) || encodedBytes <= 0) return 0;
  return Math.floor(encodedBytes / 4) * 3;
}

/**
 * What one stored face costs against the quota BEYOND its base64 payload —
 * the key, and the JSON scaffolding around the three `FontAsset` fields.
 * Counted exactly rather than guessed:
 *
 *   key   `typeover.session.font.` + id                        = 22 + id
 *   value `{"fontId":"<id>","format":"woff2","base64":"<b64>"}` = 42 + id + b64
 *
 * `woff2` is the longest of the four format names, so this is the largest the
 * envelope can be, which is the direction a budget wants to be wrong in.
 */
function estimateEnvelopeBytes(fontId: string): number {
  return 64 + 2 * fontId.length;
}

// ---------------------------------------------------------------------------
// Injected dependencies
// ---------------------------------------------------------------------------

/**
 * Everything this module reaches outside itself, as a structural type — the
 * same adapter shape `capture/execute.ts` uses, and for the same reason: a
 * test needs to make the quota reading fail, the clock stand still, or a
 * write throw, and none of that is reachable through a global that a module
 * grabbed for itself.
 *
 * The default wires straight to `storage/session.ts`, which is the only place
 * a storage area is addressed at all.
 */
export type BrokerContext = {
  now: () => number;
  assets: {
    put: (asset: FontAsset) => Promise<void>;
    get: (fontId: string) => Promise<FontAsset | null>;
    remove: (fontId: string) => Promise<void>;
    listIds: () => Promise<string[]>;
  };
  ledger: {
    read: () => Promise<FontAssetLedger>;
    write: (ledger: FontAssetLedger) => Promise<void>;
  };
  quota: {
    /** Bytes in use across the whole area, or `null` when unknowable. */
    bytesInUse: () => Promise<number | null>;
  };
};

export const defaultBrokerContext: BrokerContext = {
  now: () => Date.now(),
  assets: {
    put: putFontAsset,
    get: getFontAsset,
    remove: removeFontAsset,
    listIds: listFontAssetIds,
  },
  ledger: { read: readFontLedger, write: writeFontLedger },
  quota: { bytesInUse: readSessionBytesInUse },
};

// ---------------------------------------------------------------------------
// Request / result
// ---------------------------------------------------------------------------

/**
 * One fetched face offered for storage.
 *
 * Declared here rather than imported from the font-fetch module (M3-1, a
 * sibling task landing in `src/fonts/`) on purpose: this is the boundary
 * type, and a boundary that imports from the module on its other side is not
 * a boundary. `bytes` is deliberately the same union `validateFontBytes`
 * accepts, so nothing is copied or converted on the way in.
 */
export type FontStoreCandidate = {
  /** A `FontDescriptor.id` — the key these bytes are addressed by. */
  fontId: string;
  role: TypeRole;
  bytes: Uint8Array | ArrayBuffer;
};

export type FontStoreRequest = {
  faces: FontStoreCandidate[];
  /**
   * The tab whose lifetime holds these bytes, or `null` for a session-held
   * capture. See the file header on what each means for cleanup.
   */
  holderTabId: number | null;
};

export type StoredFontFace = {
  fontId: string;
  role: TypeRole;
  format: FontFormat;
  /** Raw, pre-encoding length — what the budget counted. */
  byteLength: number;
  /** What this face actually costs against the quota, envelope included. */
  encodedBytes: number;
};

/**
 * Why one face was not stored. A discriminated union, not a string, for the
 * reason `FontRejection` is one: the caller has to tell "that URL did not
 * serve a font" from "there was no room left", because those are different
 * things to tell a user (P0-6) and different things for the fallback chain to
 * do next. `reason` is the user-facing sentence for each.
 */
export type FontStoreSkip = {
  fontId: string;
  role: TypeRole;
  reason: string;
} & (
  | { kind: 'rejected'; rejection: FontRejection }
  | { kind: 'unsupported-format' }
  /**
   * The payload never decoded to bytes at all — a `font/store-request` face
   * whose base64 is not base64. Its own kind rather than a `rejected` with a
   * borrowed `FontRejection`, because nothing was ever measured or sniffed:
   * saying "the response did not start with a known font signature" about
   * bytes that were never obtained is the confident-and-wrong labelling P0-6
   * forbids.
   */
  | { kind: 'malformed-payload' }
  | {
      kind: 'quota-exhausted';
      requiredBytes: number;
      availableBytes: number;
      /**
       * The validator's own verdict when the shortfall was caught there (the
       * usual case — the per-capture cap IS the quota, see below), or `null`
       * when it was caught at the storage step after eviction fell short.
       */
      rejection: FontRejection | null;
    }
  | { kind: 'duplicate' }
);

/**
 * The user-facing sentence for "there was no room". One string for both
 * routes into that state, because from the user's side they are the same
 * event.
 */
const QUOTA_EXHAUSTED_REASON = "there was not enough room left in this session's font storage";

export type EvictedFontFace = {
  fontId: string;
  role: TypeRole;
  freedBytes: number;
};

export type FontStoreResult = {
  stored: StoredFontFace[];
  skipped: FontStoreSkip[];
  /** Faces dropped from a PREVIOUS capture to make room for this one. */
  evicted: EvictedFontFace[];
  /**
   * The one sentence a user is owed about this capture, or `null` when
   * everything was stored and nothing was dropped. Never silence: a face that
   * did not travel is a face the user will notice missing.
   */
  notice: string | null;
  /**
   * The final threaded budget. `usedBytes` is exactly the sum of
   * `stored[].byteLength` — the invariant that proves the faces were
   * validated in sequence rather than concurrently.
   */
  budget: FontByteBudget;
};

// ---------------------------------------------------------------------------
// Serialisation of broker operations
// ---------------------------------------------------------------------------

/**
 * Every public operation here is a read-modify-write over one ledger row plus
 * a set of asset rows, and `await` is a yield point: two captures in flight,
 * or a capture racing a `tabs.onRemoved`, would each read the same ledger and
 * the second write would erase the first — losing rows whose assets are still
 * stored, which is precisely how quota leaks and orphans are born.
 *
 * A worker-local promise chain is the whole fix. It is NOT a lock across
 * contexts — nothing prevents a second extension context from writing the
 * same rows, and MV3 gives no primitive that would. It does not need to be:
 * the broker runs in the background worker, which is the only trusted context
 * that can reach this area at all (the access level is left at its default
 * for exactly that reason), and there is one of those.
 */
let operationQueue: Promise<unknown> = Promise.resolve();

function serialise<T>(operation: () => Promise<T>): Promise<T> {
  const run = operationQueue.then(operation, operation);
  // Swallow on the CHAIN only: the caller still sees the rejection, but one
  // failed operation must not reject every operation queued behind it.
  operationQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

// ---------------------------------------------------------------------------
// Storing a capture's faces
// ---------------------------------------------------------------------------

function toBytes(input: Uint8Array | ArrayBuffer): Uint8Array {
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

/**
 * Drop ledger rows whose asset is gone, and assets no ledger row claims.
 *
 * The second half is the one that matters for quota: an orphaned asset — left
 * by a dropped stale-schema ledger row, or by a write that landed just before
 * the worker was evicted — costs quota forever and nothing else in the system
 * can even see it. This module is the sole owner of font asset rows in this
 * area, which is what makes "no row claims it" a safe thing to act on.
 */
async function reconcile(context: BrokerContext): Promise<FontAssetLedger> {
  const ledger = await context.ledger.read();
  const storedIds = new Set(await context.assets.listIds());

  const entries = ledger.entries.filter((entry) => storedIds.has(entry.fontId));
  const claimed = new Set(entries.map((entry) => entry.fontId));

  let changed = entries.length !== ledger.entries.length;
  for (const id of storedIds) {
    if (claimed.has(id)) continue;
    await context.assets.remove(id);
    changed = true;
  }

  const reconciled: FontAssetLedger = { entries };
  if (changed) await context.ledger.write(reconciled);
  return reconciled;
}

/**
 * How much of the area font bytes may occupy right now, in ENCODED bytes.
 *
 * Never returns `NaN` and never returns something unbounded. The quota
 * reading is `number | null`, never `undefined`, and the `null` branch
 * substitutes a deliberately pessimistic estimate rather than arithmetic on a
 * missing value — `quota - undefined` is the exact expression that mints a
 * budget whose caps silently vanish.
 */
async function availableEncodedBytes(
  context: BrokerContext,
  ledger: FontAssetLedger,
): Promise<number> {
  const measured = await context.quota.bytesInUse();
  const accounted =
    fontLedgerCostBytes(ledger) +
    ledger.entries.reduce((total, entry) => total + entry.encodedBytes, 0);
  const usage = measured ?? accounted + UNKNOWN_USAGE_RESERVE_BYTES;
  const available = SESSION_QUOTA_BYTES - SESSION_QUOTA_RESERVE_BYTES - usage;
  return Number.isFinite(available) ? Math.max(0, Math.floor(available)) : 0;
}

/**
 * The per-capture raw-byte cap for this attempt: the smaller of the
 * validation-stage abuse guard and what will actually fit once everything
 * evictable has been evicted. See the file header for why both exist.
 */
function planCaptureBudget(
  faces: FontStoreCandidate[],
  availableBytes: number,
  evictableBytes: number,
): FontByteBudget {
  const envelope = faces.reduce((total, face) => total + estimateEnvelopeBytes(face.fontId), 0);
  const room = rawBytesThatFit(Math.max(0, availableBytes + evictableBytes - envelope));
  const maxCaptureBytes = Math.max(0, Math.min(DEFAULT_MAX_CAPTURE_BYTES, room));
  return createFontByteBudget({ maxFaceBytes: DEFAULT_MAX_FACE_BYTES, maxCaptureBytes });
}

/**
 * Rows this capture may drop to make room for a face of `incomingRole`,
 * least-worth-keeping first.
 *
 * Two rules, both load-bearing. Nothing MORE important than the incoming face
 * is ever a candidate, so a display face can never displace a body font —
 * which also makes the ordering acyclic, since every eviction is paid for by
 * something at least as important. And nothing stored by THIS capture is a
 * candidate, so a capture cannot cannibalise itself into storing only its
 * last face.
 */
function evictionCandidates(
  ledger: FontAssetLedger,
  incomingRole: TypeRole,
  protectedIds: ReadonlySet<string>,
): FontAssetLedgerEntry[] {
  const incoming = rolePriority(incomingRole);
  return ledger.entries
    .filter((entry) => !protectedIds.has(entry.fontId) && rolePriority(entry.role) >= incoming)
    .sort((a, b) => {
      const byRole = rolePriority(b.role) - rolePriority(a.role);
      if (byRole !== 0) return byRole;
      if (a.lastUsedAt !== b.lastUsedAt) return a.lastUsedAt - b.lastUsedAt;
      if (a.storedAt !== b.storedAt) return a.storedAt - b.storedAt;
      return a.fontId < b.fontId ? -1 : 1;
    });
}

/**
 * Store a capture's fetched faces, keeping as much of the typography as the
 * session has room for.
 *
 * Never fails a capture for want of space, and that claim is now precise
 * rather than a blanket "never throws" — the earlier wording was false, and
 * false in the one direction that mattered. EVERY storage-full outcome is a
 * typed `quota-exhausted` skip with a user-facing reason, including the two
 * that used to escape as exceptions: a `put` the area refuses (Chrome rejects
 * with `QUOTA_BYTES quota exceeded`) and a ledger write that fails after
 * faces were already stored. Both are reachable, and both used to surface as
 * a protocol `internal-error`, which does not meet "exceeding quota degrades
 * gracefully with a user-visible explanation".
 *
 * What it does NOT swallow: a broken injected dependency — a ledger READ that
 * throws, for instance — propagates. That is our own bug, and hiding it would
 * leave a caller unable to tell "stored nothing because the session is full"
 * from "stored nothing because the broker is broken", which is the same
 * confident-and-wrong labelling P0-6 forbids one layer down.
 *
 * A caller that gets an empty `stored` still has a capture — it degrades down
 * SPEC §6.4's fallback chain, which is what that chain is for.
 */
export function storeCaptureFonts(
  request: FontStoreRequest,
  context: BrokerContext = defaultBrokerContext,
): Promise<FontStoreResult> {
  return serialise(() => runStoreCaptureFonts(request, context));
}

async function runStoreCaptureFonts(
  request: FontStoreRequest,
  context: BrokerContext,
): Promise<FontStoreResult> {
  const stored: StoredFontFace[] = [];
  const skipped: FontStoreSkip[] = [];
  const evicted: EvictedFontFace[] = [];

  // Deduplicate before ordering: the same `FontDescriptor.id` twice in one
  // request would otherwise be charged to the budget twice and stored once.
  const seen = new Set<string>();
  const faces: FontStoreCandidate[] = [];
  for (const face of request.faces) {
    if (seen.has(face.fontId)) {
      skipped.push({
        fontId: face.fontId,
        role: face.role,
        kind: 'duplicate',
        reason: 'this font was already included in the same capture',
      });
      continue;
    }
    seen.add(face.fontId);
    faces.push(face);
  }

  // The ordering decision. Stable within a role, so a capture's own face
  // order still decides ties.
  faces.sort((a, b) => rolePriority(a.role) - rolePriority(b.role));

  const ledger = await reconcile(context);
  let available = await availableEncodedBytes(context, ledger);
  const evictable = ledger.entries.reduce((total, entry) => total + entry.encodedBytes, 0);

  let budget: FontByteBudget;
  try {
    budget = planCaptureBudget(faces, available, evictable);
  } catch {
    // `createFontByteBudget` throws on a nonsensical limit. Reaching this is
    // a bug in the arithmetic above, not hostile input, but a storage broker
    // that throws takes the whole capture down — so it degrades to "store
    // nothing, say so" and the caller keeps its capture.
    budget = createFontByteBudget({ maxFaceBytes: DEFAULT_MAX_FACE_BYTES, maxCaptureBytes: 0 });
  }

  const entries = [...ledger.entries];
  const protectedIds = new Set<string>();
  const now = context.now();

  for (const face of faces) {
    const validation = validateFontBytes(face.bytes, budget);
    if (!validation.ok) {
      // Budget deliberately NOT advanced — refused bytes are never stored, so
      // they cost no quota. `validation.budget` is the input budget anyway.
      budget = validation.budget;
      const { rejection } = validation;
      if (rejection.kind === 'capture-budget-exhausted') {
        // This is the ORDINARY way a full session is discovered, not an edge
        // case: the per-capture cap handed to the validator is derived from
        // the live quota, so the validator is where the shortfall surfaces.
        // Reporting it as a generic rejection would tell the user their font
        // was refused without telling them why it could be retried after
        // closing some tabs — and would leave the "quota degrades gracefully
        // with a user-visible explanation" criterion satisfied by a sentence
        // about an internal budget.
        skipped.push({
          fontId: face.fontId,
          role: face.role,
          kind: 'quota-exhausted',
          requiredBytes: rejection.byteLength,
          availableBytes: rejection.remainingBytes,
          rejection,
          reason: QUOTA_EXHAUSTED_REASON,
        });
        continue;
      }
      skipped.push({
        fontId: face.fontId,
        role: face.role,
        kind: 'rejected',
        rejection,
        reason: describeFontRejection(rejection),
      });
      continue;
    }

    if (validation.format === null) {
      // A TrueType *collection* validates as a real font but has no
      // `FontFormat` to persist and no single face to apply. Skipping it here
      // rather than widening `FontAsset` keeps "what is stored" and "what can
      // be applied" the same set.
      skipped.push({
        fontId: face.fontId,
        role: face.role,
        kind: 'unsupported-format',
        reason: 'font collections (.ttc) cannot be carried; only single faces can',
      });
      continue;
    }

    const asset: FontAsset = {
      fontId: face.fontId,
      format: validation.format,
      // Re-encoded from the validated bytes rather than trusting any encoding
      // the caller may already have: what is stored is then exactly what was
      // measured and sniffed, with no room between the two.
      base64: encodeBase64(toBytes(face.bytes)),
    };
    const cost = fontAssetCostBytes(asset);

    if (cost > available) {
      const candidates = evictionCandidates({ entries }, face.role, protectedIds);
      const obtainable = candidates.reduce(
        (total, candidate) => total + candidate.encodedBytes,
        available,
      );
      // Check BEFORE dropping anything. Evicting greedily and only then
      // discovering the face still does not fit destroys a user's stored
      // fonts for nothing — the worst possible trade, since the face that
      // triggered it is skipped either way.
      if (cost <= obtainable) {
        for (const candidate of candidates) {
          if (cost <= available) break;
          await context.assets.remove(candidate.fontId);
          const index = entries.indexOf(candidate);
          if (index >= 0) entries.splice(index, 1);
          available += candidate.encodedBytes;
          evicted.push({
            fontId: candidate.fontId,
            role: candidate.role,
            freedBytes: candidate.encodedBytes,
          });
        }
      }
    }

    if (cost > available) {
      // Everything droppable has been dropped and it still does not fit. Not
      // an error: the capture survives without this face.
      skipped.push({
        fontId: face.fontId,
        role: face.role,
        kind: 'quota-exhausted',
        requiredBytes: cost,
        availableBytes: available,
        rejection: null,
        reason: QUOTA_EXHAUSTED_REASON,
      });
      continue;
    }

    try {
      await context.assets.put(asset);
    } catch {
      // The area refused the write — in practice `QUOTA_BYTES quota exceeded`,
      // which `chrome.storage.session.set` rejects with. This is reachable
      // despite the budgeting above: on the `readSessionBytesInUse() === null`
      // path the usage estimate cannot see any row the broker did not write,
      // so `estimate <= real` holds only while everything else in the area
      // stays inside the reserves. Letting this escape would send the capture
      // back as a protocol `internal-error` — which is exactly the criterion
      // this module exists to meet failing: exceeding quota must degrade with
      // a user-visible explanation, not a silent one. Whatever the cause, the
      // bytes did not land, so the face is reported as not carried and the
      // budget is not advanced.
      skipped.push({
        fontId: face.fontId,
        role: face.role,
        kind: 'quota-exhausted',
        requiredBytes: cost,
        availableBytes: available,
        rejection: null,
        reason: QUOTA_EXHAUSTED_REASON,
      });
      continue;
    }
    available -= cost;
    budget = validation.budget;
    protectedIds.add(face.fontId);

    const existing = entries.findIndex((entry) => entry.fontId === face.fontId);
    const entry: FontAssetLedgerEntry = {
      fontId: face.fontId,
      role: face.role,
      encodedBytes: cost,
      storedAt: now,
      lastUsedAt: now,
      tabIds: request.holderTabId === null ? [] : [request.holderTabId],
    };
    if (existing >= 0) entries.splice(existing, 1, entry);
    else entries.push(entry);

    stored.push({
      fontId: face.fontId,
      role: face.role,
      format: validation.format,
      byteLength: validation.byteLength,
      encodedBytes: cost,
    });
  }

  try {
    await context.ledger.write({ entries });
  } catch {
    // The assets are written but the ledger is not, so nothing knows they
    // exist: they would be reconciled away on the next capture anyway, and in
    // the meantime they hold quota invisibly. Compensating is therefore both
    // the honest and the cheap answer — remove what this run stored, report
    // those faces as not carried, and leave the ledger as it was. Best effort
    // by necessity: if the removes fail too, the next capture's
    // reconciliation is the backstop.
    for (const entry of stored) {
      try {
        await context.assets.remove(entry.fontId);
      } catch {
        // Nothing further to try here; reconcile() collects it later.
      }
    }
    for (const entry of stored) {
      skipped.push({
        fontId: entry.fontId,
        role: entry.role,
        kind: 'quota-exhausted',
        requiredBytes: entry.encodedBytes,
        availableBytes: available,
        rejection: null,
        reason: QUOTA_EXHAUSTED_REASON,
      });
    }
    const rolledBack: StoredFontFace[] = [];
    return {
      stored: rolledBack,
      skipped,
      evicted,
      notice: describeStoreResult(rolledBack, skipped, evicted),
      // Nothing was kept, so nothing was charged.
      budget: createFontByteBudget({
        maxFaceBytes: budget.maxFaceBytes,
        maxCaptureBytes: budget.maxCaptureBytes,
      }),
    };
  }

  return {
    stored,
    skipped,
    evicted,
    notice: describeStoreResult(stored, skipped, evicted),
    budget,
  };
}

// ---------------------------------------------------------------------------
// Telling the user (P0-6)
// ---------------------------------------------------------------------------

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

function listRoles(faces: { role: TypeRole }[]): string {
  const roles = [...new Set(faces.map((face) => face.role))];
  roles.sort((a, b) => rolePriority(a) - rolePriority(b));
  return roles.join(', ');
}

/**
 * The sentence the user gets. `null` when everything was stored and nothing
 * was dropped — which is the only case where silence is honest.
 *
 * Quota is reported separately from rejection, and first, because the two
 * have different answers: "this font would not fit" is about the capture's
 * size, "that URL did not serve a font" is about the page. Collapsing them
 * into "some fonts could not be copied" is the confident-and-wrong labelling
 * P0-6 exists to prevent.
 */
export function describeStoreResult(
  stored: StoredFontFace[],
  skipped: FontStoreSkip[],
  evicted: EvictedFontFace[],
): string | null {
  if (skipped.length === 0 && evicted.length === 0) return null;

  const sentences: string[] = [];
  const outOfRoom = skipped.filter((skip) => skip.kind === 'quota-exhausted');
  const rejected = skipped.filter((skip) => skip.kind !== 'quota-exhausted');

  if (outOfRoom.length > 0) {
    // The denominator counts the faces this sentence is ABOUT — the ones kept
    // plus the ones that did not fit. Counting every skip put duplicates and
    // non-fonts into a total the sentence then blamed on a full session.
    const considered = stored.length + outOfRoom.length;
    sentences.push(
      `${plural(outOfRoom.length, 'font')} (${listRoles(outOfRoom)}) could not be copied because this browser session's font storage is full; ${stored.length} of ${considered} ${stored.length === 1 ? 'was' : 'were'} kept, and the rest fall back to a close match.`,
    );
  }
  if (rejected.length > 0) {
    const reasons = [...new Set(rejected.map((skip) => skip.reason))];
    sentences.push(
      `${plural(rejected.length, 'font')} could not be copied: ${reasons.join('; ')}.`,
    );
  }
  if (evicted.length > 0) {
    sentences.push(
      `${plural(evicted.length, 'font')} from an earlier capture (${listRoles(evicted)}) ${evicted.length === 1 ? 'was' : 'were'} dropped to make room.`,
    );
  }
  return sentences.join(' ');
}

// ---------------------------------------------------------------------------
// Reading, referencing, releasing
// ---------------------------------------------------------------------------

/**
 * Read a stored face's bytes and mark it as recently used, so that reading a
 * face is what keeps it alive under quota pressure. Returns `null` (never
 * throws) when the face is not held — which a caller must treat as "fall back
 * down the chain", not as an error: session bytes are cache, and every one of
 * them is gone after a browser restart by design.
 */
export function readFontAsset(
  fontId: string,
  context: BrokerContext = defaultBrokerContext,
): Promise<FontAsset | null> {
  return serialise(async () => {
    const asset = await context.assets.get(fontId);
    if (asset === null) return null;
    await bumpUsage([fontId], null, context);
    return asset;
  });
}

/**
 * Mark faces as used, optionally adding `tabId` to their reference sets —
 * what an apply calls so the faces a tab is actually rendering are the last
 * ones evicted, and so closing that tab releases them.
 */
export function touchFontAssets(
  fontIds: string[],
  tabId: number | null,
  context: BrokerContext = defaultBrokerContext,
): Promise<void> {
  return serialise(() => bumpUsage(fontIds, tabId, context));
}

async function bumpUsage(
  fontIds: string[],
  tabId: number | null,
  context: BrokerContext,
): Promise<void> {
  const wanted = new Set(fontIds);
  if (wanted.size === 0) return;
  const ledger = await context.ledger.read();
  const now = context.now();
  let changed = false;
  for (const entry of ledger.entries) {
    if (!wanted.has(entry.fontId)) continue;
    entry.lastUsedAt = now;
    if (tabId !== null && !entry.tabIds.includes(tabId)) entry.tabIds.push(tabId);
    changed = true;
  }
  if (changed) await context.ledger.write(ledger);
}

/**
 * Release everything the closed tab was holding — the `tabs.onRemoved` half
 * of this task's scope.
 *
 * A row loses its reference to `tabId`; a row that HAD references and now has
 * none is deleted, bytes included. A row that never had any is left alone
 * (see the file header). Returns the ids actually dropped, which is what the
 * unit test asserts on.
 */
export function releaseTab(
  tabId: number,
  context: BrokerContext = defaultBrokerContext,
): Promise<string[]> {
  return serialise(async () => {
    const ledger = await context.ledger.read();
    const kept: FontAssetLedgerEntry[] = [];
    const dropped: string[] = [];
    // Tracked explicitly rather than inferred from `kept.length`: a tab that
    // was one of several references changes a row without removing it, and
    // comparing lengths silently threw that edit away — the closed tab kept
    // its reference and the face could never be released.
    let changed = false;

    for (const entry of ledger.entries) {
      if (!entry.tabIds.includes(tabId)) {
        kept.push(entry);
        continue;
      }
      changed = true;
      const tabIds = entry.tabIds.filter((id) => id !== tabId);
      if (tabIds.length === 0) {
        await context.assets.remove(entry.fontId);
        dropped.push(entry.fontId);
        continue;
      }
      kept.push({ ...entry, tabIds });
    }

    if (changed) await context.ledger.write({ entries: kept });
    return dropped;
  });
}

/**
 * Drop specific faces outright, whoever references them.
 *
 * This is the hook `storage/library.ts`'s `TODO(M4)` needs: evicting a
 * library entry orphans the faces it referenced.
 *
 * READ THIS BEFORE IMPORTING THIS MODULE ANYWHERE NEW. An earlier version of
 * this comment claimed the guard already stopped `library.ts` importing this
 * module "which re-exports those primitives". This module re-exports nothing,
 * and the guard's rule 2 named `session.ts` alone, so that import passed with
 * `pnpm guard:storage` green — and this module is worse than a re-export
 * anyway: {@link readFontAsset} returns a `FontAsset`, and `FontAsset.base64`
 * IS the font bytes. That makes this file exactly the bridge module the
 * guard's residual limit L1 warns about, one hop from the only file allowed
 * to address the area that survives a restart.
 *
 * Rule 2 has since been widened to deny `library.ts` every import from this
 * directory, so that specific route is closed mechanically. Still NOT closed:
 * a bridge module placed outside this directory that re-exports
 * {@link readFontAsset} or {@link getFontAsset} for `library.ts` to import.
 * Nothing mechanical sees that; review must.
 *
 * So the call belongs in whichever context owns both modules — the background
 * worker — and this is the function it calls. That TODO is no closer to fixed
 * than it was, but its cost is now bounded: orphaned faces are reconciled
 * away or evicted under pressure instead of holding quota until the browser
 * closes.
 */
export function releaseFontAssets(
  fontIds: string[],
  context: BrokerContext = defaultBrokerContext,
): Promise<string[]> {
  return serialise(async () => {
    const wanted = new Set(fontIds);
    if (wanted.size === 0) return [];
    const ledger = await context.ledger.read();
    const kept = ledger.entries.filter((entry) => !wanted.has(entry.fontId));

    // `remove` is issued for every id asked about, including ones with no
    // ledger row — an id in that state is an orphaned asset and removing it
    // is the point. But only the ids this broker was actually HOLDING are
    // REPORTED as dropped: M4 calls this from library eviction with a whole
    // capture's `fonts[].id`, most of which were never carried as bytes, and
    // echoing all of them back as "dropped" would tell a caller it had
    // released far more than it did.
    const held = new Set(
      ledger.entries.filter((entry) => wanted.has(entry.fontId)).map((entry) => entry.fontId),
    );
    for (const id of wanted) await context.assets.remove(id);

    if (kept.length !== ledger.entries.length) await context.ledger.write({ entries: kept });
    return [...held];
  });
}

// ---------------------------------------------------------------------------
// Tab lifetime wiring
// ---------------------------------------------------------------------------

/**
 * The narrow slice of `chrome.tabs` this module uses, as a structural type so
 * a test can supply one. Note `tabs.onRemoved` needs no `tabs` permission —
 * it reports an id and a `removeInfo`, never a URL — so wiring this does not
 * widen the permission set SPEC §6.6 is careful about.
 */
export type TabRemovalSource = {
  onRemoved: { addListener: (listener: (tabId: number) => void) => void };
};

export function registerFontAssetTabCleanup(
  tabs: TabRemovalSource,
  context: BrokerContext = defaultBrokerContext,
): void {
  tabs.onRemoved.addListener((tabId) => {
    // Fire and forget: a listener cannot await, and a failure here must not
    // reject into the worker's global handler. The next capture's
    // reconciliation collects whatever this missed.
    void releaseTab(tabId, context).catch(() => undefined);
  });
}

// ---------------------------------------------------------------------------
// The message endpoint
// ---------------------------------------------------------------------------

/**
 * Decode a base64 payload from the wire. `null` for anything that is not
 * base64 at all — the bytes are the source page's, so a malformed payload is
 * an expected input, not an exception.
 */
function decodeBase64(input: string): Uint8Array | null {
  try {
    const binary = atob(input);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) {
      bytes[index] = binary.charCodeAt(index) & 0xff;
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * The background worker's `font/store-request` handler.
 *
 * Bytes arrive base64-encoded because they have to: `chrome.runtime`
 * messaging serialises as JSON, where an `ArrayBuffer` arrives as `{}` and a
 * `Uint8Array` as an object of index keys. They are decoded HERE, in the
 * worker, and validated here — not in the content script that fetched them.
 * The content script shares a world with the page that chose those bytes, so
 * it is the last place that should be trusted to vouch for them, and the
 * worker is the first trusted context they reach. It is also the only context
 * that can write this area at all, since the access level is left at its
 * default.
 *
 * The response carries a summary and never the bytes: nothing that reads this
 * response needs them, and echoing them back into a less privileged context
 * would undo the access-level guarantee by hand.
 */
export function createFontStoreMessageHandler(
  context: BrokerContext = defaultBrokerContext,
): InboundMessageHandler {
  return async (message: TypeoverMessage, sender: chrome.runtime.MessageSender) => {
    if (message.type !== 'font/store-request') {
      return {
        type: 'error',
        error: {
          code: 'unknown-message-type',
          message: `the storage broker routes font/store-request only; it was sent ${message.type}`,
        },
      };
    }

    const faces: FontStoreCandidate[] = [];
    const undecodable: FontStoreSkip[] = [];
    for (const payload of message.faces) {
      const bytes = decodeBase64(payload.base64);
      if (bytes === null) {
        undecodable.push({
          fontId: payload.fontId,
          role: payload.role,
          kind: 'malformed-payload',
          reason: 'the font data did not arrive intact',
        });
        continue;
      }
      faces.push({ fontId: payload.fontId, role: payload.role, bytes });
    }

    // The SENDER's tab, never a tab id from the payload: a message can claim
    // any number, and this one decides whose closing releases the bytes.
    const holderTabId = sender.tab?.id ?? null;
    const result = await storeCaptureFonts({ faces, holderTabId }, context);

    // Folded in BEFORE the notice is composed, not appended to a finished
    // one: `describeStoreResult` runs inside `storeCaptureFonts`, so an
    // earlier version of this handler produced a notice that had never seen
    // these faces and then bolted a second sentence onto it — which meant a
    // request whose faces were ALL undecodable got no notice at all, because
    // the broker had nothing to report and the append happened only when
    // there was something to append to.
    const allSkips: FontStoreSkip[] = [...result.skipped, ...undecodable];
    // Annotated rather than inferred: `FontStoreReport.skipped[].kind` is
    // `protocol.ts`'s `FontStoreSkipKind`, so a member added to
    // {@link FontStoreSkip} without being added to the wire vocabulary is a
    // `pnpm typecheck` failure here rather than a report a validator on the
    // other end silently rejects.
    const report: FontStoreReport = {
      stored: result.stored.map((entry) => entry.fontId),
      skipped: allSkips.map((skip) => ({
        fontId: skip.fontId,
        kind: skip.kind,
        reason: skip.reason,
      })),
      evicted: result.evicted.map((entry) => entry.fontId),
      notice: describeStoreResult(result.stored, allSkips, result.evicted),
    };

    return { type: 'font/store-response', ok: true, report };
  };
}
