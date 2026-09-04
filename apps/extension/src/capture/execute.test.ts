// @vitest-environment happy-dom
// SPDX-License-Identifier: GPL-3.0-or-later
// Tests for the M2-7 capture executor.
//
// This is the one file in `apps/extension` that needs a DOM, so it opts into
// happy-dom with the docblock above rather than switching vitest.config.ts's
// default away from `node` — every other module here is `chrome.*` boundary
// code that a DOM would only slow down.
//
// happy-dom runs no cascade and no layout, so the style and rect readers are
// injected exactly as packages/core's own capture tests inject them (see
// sample.ts's note on `BoundingRectReader`). That is not a workaround being
// papered over: the readers are injected in production too — the difference
// between this file and a real page is only WHICH reader is passed, which is
// precisely the seam M2-7 is implementing. The real `getComputedStyle` end of
// it is covered by tests/e2e/capture.spec.ts in a real Chromium.
import type { CaptureDependencies, ElementRect } from '@typeover/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { handleInboundMessage, parseTypeoverMessage } from '../messaging/guards.js';
import type { TypeoverMessage } from '../messaging/protocol.js';
import {
  type CaptureBrowserContext,
  captureDependencies,
  createCaptureMessageHandler,
  runCapture,
} from './execute.js';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

type Style = ReturnType<CaptureDependencies['readStyle']>;

const BASE_STYLE: Style = {
  display: 'block',
  visibility: 'visible',
  opacity: '1',
  overflow: 'visible',
  fontFamily: 'Inter, sans-serif',
  fontWeight: '400',
  fontSize: '16px',
  lineHeight: '1.5',
  letterSpacing: 'normal',
  fontStyle: 'normal',
  content: 'normal',
};

/** Three distinct sizes, so the derived scale clears P0-1's three-step baseline. */
const STYLE_BY_TAG: Record<string, Partial<Style>> = {
  h1: { fontSize: '32px', fontWeight: '700' },
  h2: { fontSize: '24px', fontWeight: '600' },
  p: { fontSize: '16px' },
};

const VISIBLE_RECT: ElementRect = {
  top: 0,
  left: 0,
  right: 300,
  bottom: 40,
  width: 300,
  height: 40,
};

const PAGE_HTML = `
  <h1>Typeover heading</h1>
  <h2>A subheading with enough text to sample</h2>
  <p>Body copy long enough that the sampler treats it as real running text.</p>
`;

function readStyle(element: Element): Style {
  return { ...BASE_STYLE, ...(STYLE_BY_TAG[element.tagName.toLowerCase()] ?? {}) };
}

/**
 * A clock that advances 1ms per call. Monotonic and finite, so `withinBudget`
 * is decided by the budget and never by an `unusable-clock` warning — the two
 * meanings of `withinBudget === false` the executor must not collapse.
 */
function tickingClock(): () => number {
  let ms = 0;
  return () => {
    ms += 1;
    return ms;
  };
}

function makeDependencies(overrides: Partial<CaptureDependencies> = {}): CaptureDependencies {
  return {
    document,
    readStyle,
    now: tickingClock(),
    capturedAt: 1_710_000_000_000,
    getBoundingRect: () => VISIBLE_RECT,
    documentBaseUrl: 'https://example.com/page',
    origin: 'https://example.com',
    ...overrides,
  };
}

beforeEach(() => {
  document.body.innerHTML = PAGE_HTML;
  document.title = 'Executor fixture';
});

// ---------------------------------------------------------------------------
// The happy path
// ---------------------------------------------------------------------------

describe('runCapture — success', () => {
  it('returns ok: true with a validated capture and the engine report', () => {
    const { response, report } = runCapture(() => makeDependencies());

    expect(response.type).toBe('capture/response');
    if (!response.ok) throw new Error(`expected ok, got ${JSON.stringify(response.error)}`);

    expect(response.capture.source.origin).toBe('https://example.com');
    expect(response.capture.source.capturedAt).toBe(1_710_000_000_000);
    expect(response.capture.tokens.typography.length).toBeGreaterThan(0);
    expect(response.capture.scale.length).toBeGreaterThanOrEqual(3);
    // `Capture.assets` is typed `Record<string, never>`; the engine fetches no
    // bytes, and nothing on this path may add any (P0-5).
    expect(response.capture.assets).toEqual({});

    expect(report?.meetsP0Baseline).toBe(true);
    expect(report?.withinBudget).toBe(true);
    expect(report?.warnings.map((warning) => warning.code)).not.toContain('unusable-clock');
  });

  it('survives the protocol boundary it will be sent across', async () => {
    const handler = createCaptureMessageHandler(() => makeDependencies());
    const message = await handleInboundMessage({ type: 'capture/request' }, {}, handler);

    // Re-parsing is the point: `handleInboundMessage` does not validate what a
    // handler RETURNS, so a response this executor builds could be rejected at
    // the receiver and nobody here would know.
    const reparsed = parseTypeoverMessage(message);
    expect(reparsed.ok).toBe(true);
    expect(message.type).toBe('capture/response');
  });

  it('stamps a fresh capturedAt per request rather than per injection', () => {
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValueOnce(1_000).mockReturnValueOnce(2_000);
    const context = makeBrowserContext();

    expect(captureDependencies(context).capturedAt).toBe(1_000);
    expect(captureDependencies(context).capturedAt).toBe(2_000);
    now.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Failure paths
// ---------------------------------------------------------------------------

describe('runCapture — failures', () => {
  it('turns an engine throw into a typed failure instead of propagating it', () => {
    const boom = new Error('injected reader exploded');
    const run = () =>
      runCapture(() =>
        makeDependencies({
          readStyle: () => {
            throw boom;
          },
        }),
      );

    expect(run).not.toThrow();
    const { response, report } = run();
    if (response.ok) throw new Error('expected a failure response');
    expect(response.error.code).toBe('internal-error');
    expect(response.error.message).toBe('injected reader exploded');
    // Nothing ran to completion, so there is no honest report to publish.
    expect(report).toBeNull();
  });

  it('catches a throw from building the dependencies, not just from the engine', () => {
    const { response } = runCapture(() => {
      throw new Error('document detached');
    });
    if (response.ok) throw new Error('expected a failure response');
    expect(response.error.code).toBe('internal-error');
    expect(response.error.message).toBe('document detached');
  });

  it('describes a thrown non-Error, which a hostile page can produce', () => {
    // A content script shares its world with the page. Nothing here throws a
    // bare value today, but `catch` binds `unknown` for a reason and
    // `err.message` on a string is `undefined`, which is a blank message by
    // another route.
    const { response } = runCapture(() => {
      throw 'not an Error at all';
    });
    if (response.ok) throw new Error('expected a failure response');
    expect(response.error.message).toBe('not an Error at all');
    expect(parseTypeoverMessage(response).ok).toBe(true);
  });

  it('never emits a blank error message, which the receiver would reject', () => {
    const { response } = runCapture(() => {
      throw new Error('');
    });
    if (response.ok) throw new Error('expected a failure response');
    expect(response.error.message.trim().length).toBeGreaterThan(0);
    expect(parseTypeoverMessage(response).ok).toBe(true);
  });

  it.each<[string, () => never]>([
    [
      'a null-prototype object, which String() throws on',
      () => {
        throw Object.create(null);
      },
    ],
    [
      'an Error whose message getter throws',
      () => {
        throw Object.defineProperty(new Error('unused'), 'message', {
          get(): string {
            throw new TypeError('message getter exploded');
          },
        });
      },
    ],
  ])('still answers when describing the throw itself throws — %s', (_label, thrower) => {
    // If this escaped, `handleInboundMessage` would not save it either: its
    // own `.catch` does the same `String(err)`, so its promise would reject,
    // `registerMessageRouter` has no `.catch`, and `sendResponse` would never
    // fire — the sender hangs forever rather than seeing an error.
    const run = () => runCapture(thrower);
    expect(run).not.toThrow();
    const { response } = run();
    if (response.ok) throw new Error('expected a failure response');
    expect(response.error.code).toBe('internal-error');
    expect(parseTypeoverMessage(response).ok).toBe(true);
  });

  it('surfaces a capture that fails parseCapture as invalid-capture, with the path', () => {
    // A non-finite `capturedAt` is the realistic version of this: it is what a
    // clock adapter that handed over `performance.now()`-style garbage, or a
    // `Date.now()` that returned NaN, would produce. The engine assembles the
    // capture happily and `parseCapture` is the thing that rejects it.
    const { response, report } = runCapture(() => makeDependencies({ capturedAt: Number.NaN }));

    if (response.ok) throw new Error('expected a failure response');
    expect(response.error.code).toBe('invalid-capture');
    expect(response.error.path).toBe('capture.source.capturedAt');
    // The run itself completed, so its report is real and is kept.
    expect(report).not.toBeNull();
    expect(parseTypeoverMessage(response).ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Routing
// ---------------------------------------------------------------------------

describe('createCaptureMessageHandler', () => {
  it.each<TypeoverMessage>([
    { type: 'apply/request', libraryEntryId: 'abc', targetTabId: 3 },
    { type: 'revert/request', tabId: 3 },
    { type: 'capture/response', ok: false, error: { code: 'internal-error', message: 'x' } },
  ])('does not handle $type', (message) => {
    const resolve = vi.fn(() => makeDependencies());
    const result = createCaptureMessageHandler(resolve)(message, {});

    expect(result).toEqual({
      type: 'error',
      error: { code: 'unknown-message-type', message: expect.any(String) },
    });
    // The engine must not have been touched at all — a route that "handles"
    // a message by running a capture and discarding it would still cost the
    // page a full DOM walk.
    expect(resolve).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The globals adapter
// ---------------------------------------------------------------------------

function makeBrowserContext(overrides: Partial<CaptureBrowserContext> = {}): CaptureBrowserContext {
  return {
    document,
    location: { origin: 'https://example.com' },
    performance: { now: () => 12.5 },
    getComputedStyle: (element) => readStyle(element),
    ...overrides,
  };
}

describe('captureDependencies', () => {
  it('keeps the monotonic clock and the wall clock apart', () => {
    const dependencies = captureDependencies(makeBrowserContext());

    expect(dependencies.now()).toBe(12.5);
    // The trap M2-6 split these two fields to close: `performance.now()`
    // validates as a finite number and would date the capture to 1970.
    expect(dependencies.capturedAt).toBeGreaterThan(1_600_000_000_000);
  });

  it('forwards the pseudo-element argument through to getComputedStyle', () => {
    // The engine hands this one reader both a `null` pseudo (sample.ts) and a
    // `'::before'`/`'::after'` one (icon-fonts.ts); dropping the second
    // argument would silently make every icon-detection read return the
    // element's own style, and the icon exclusion would quietly stop working.
    const seen: (string | null | undefined)[] = [];
    const dependencies = captureDependencies(
      makeBrowserContext({
        getComputedStyle: (element, pseudoElement) => {
          seen.push(pseudoElement);
          return readStyle(element);
        },
      }),
    );
    const heading = document.querySelector('h1');
    if (heading === null) throw new Error('fixture is missing its h1');

    expect(dependencies.readStyle(heading, null).fontSize).toBe('32px');
    dependencies.readStyle(heading, '::before');
    expect(seen).toEqual([null, '::before']);
  });

  it('takes origin from location and the font-face base from document.baseURI', () => {
    const dependencies = captureDependencies(makeBrowserContext());
    expect(dependencies.origin).toBe('https://example.com');
    expect(dependencies.documentBaseUrl).toBe(document.baseURI);
  });

  it.each(['null', '', '   '])('withholds the unusable origin %j', (origin) => {
    // An opaque origin serialises as the string "null". Passing it through
    // would name the capture's source site "null"; withholding it lets the
    // engine fall back to the document's own URL.
    const dependencies = captureDependencies(makeBrowserContext({ location: { origin } }));
    expect(dependencies.origin).toBeUndefined();
  });

  it('omits the availability checker when the environment has no FontFaceSet', () => {
    // happy-dom implements no `document.fonts`. Absence must reach the engine
    // as an absent checker ("nobody could ask"), never as one answering false
    // ("we asked, and it did not render").
    expect(document.fonts).toBeUndefined();
    expect(captureDependencies(makeBrowserContext()).checkFontAvailability).toBeUndefined();
  });

  it('calls document.fonts.check with its own receiver', () => {
    // The hazard this pins: `const check = document.fonts.check` detaches the
    // method from its `FontFaceSet` and throws "Illegal invocation" in a real
    // browser. A closure keeps the receiver.
    const fontSet = {
      selfCheck(this: { selfCheck: unknown }, shorthand: string): boolean {
        if (this?.selfCheck === undefined) throw new TypeError('Illegal invocation');
        return shorthand.includes('Inter');
      },
    };
    const check = (shorthand: string) => fontSet.selfCheck(shorthand);
    const fonts = { check } as unknown as FontFaceSet;
    const scoped = Object.create(document, { fonts: { value: fonts } }) as Document;

    const dependencies = captureDependencies(makeBrowserContext({ document: scoped }));
    expect(dependencies.checkFontAvailability?.('400 16px "Inter"')).toBe(true);
    expect(dependencies.checkFontAvailability?.('400 16px "Georgia"')).toBe(false);
  });
});
