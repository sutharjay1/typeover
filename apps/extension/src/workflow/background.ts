// SPDX-License-Identifier: GPL-3.0-or-later
import { type Capture, parseCapture, type TypeRole } from '@typeover/core';
import {
  defaultApplyContext,
  insertApplyCss,
  removeApplyCss,
  runApply,
  runRevert,
} from '../apply/index.js';
import { type InboundMessageHandler, parseTypeoverMessage } from '../messaging/guards.js';
import type { TypeoverMessage, WorkflowRequestMessage } from '../messaging/protocol.js';
import { field, isPlainObject } from '../shared/validate.js';
import { createFontStoreMessageHandler, releaseFontAssets } from '../storage/broker.js';
import { documentPreviewStorage, removeTabDocumentPreviews } from '../storage/session.js';
import {
  describePreviewFonts,
  MAX_IMPORTED_FACES,
  type PreparedCapture,
  prepareCapture,
  requestGoogleStylesheet,
} from './fonts.js';
import type { PopupState } from './state.js';

const CAPTURE_KEY = 'typeover.workflow.capture';
const CONTENT_FILE = '/capture-content.js';
const UNSAFE_ICONS =
  'Typeover skipped the preview because some icons on this page could not be protected.';
const RESTRICTED_PAGE = 'Open a website or a localhost page to use Typeover.';
const storeFontBytes = createFontStoreMessageHandler();
const ROLE_LABELS: Record<TypeRole, string> = {
  display: 'Display',
  heading: 'Heading',
  body: 'Body',
  mono: 'Mono',
  ui: 'UI',
};

type Target = { id: number; url: URL };

// Older Firefox versions omit the scripting document ID. The isolated world
// keeps a private token through same-document navigation and browser Back.
function previewDocumentToken(): string {
  const world = globalThis as typeof globalThis & { typeoverPreviewDocument?: string };
  world.typeoverPreviewDocument ??= crypto.getRandomValues(new Uint32Array(4)).join('-');
  return world.typeoverPreviewDocument;
}

async function readPreviewDocument(tabId: number) {
  const [frame] = await chrome.scripting.executeScript({
    target: { tabId },
    func: previewDocumentToken,
  });
  const id = frame?.documentId ?? frame?.result;
  if (typeof id !== 'string' || id.length === 0) throw new Error('The document is unavailable.');
  return { id, browserId: frame?.documentId, storage: documentPreviewStorage(tabId, id) };
}

async function requirePreviewDocument(
  tabId: number,
  document: Awaited<ReturnType<typeof readPreviewDocument>>,
): Promise<void> {
  if (!document.browserId && (await readPreviewDocument(tabId)).id !== document.id) {
    throw new Error('The active document changed.');
  }
}

function removePreviewCss(document: Awaited<ReturnType<typeof readPreviewDocument>>) {
  return async (tabId: number, css: string) => {
    await requirePreviewDocument(tabId, document);
    await removeApplyCss(tabId, css, document.browserId);
  };
}

export function supportedUrl(raw: string | undefined): URL | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (
    url.hostname === 'chromewebstore.google.com' ||
    url.hostname === 'addons.mozilla.org' ||
    (url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore')) ||
    url.pathname.toLowerCase().endsWith('.pdf')
  ) {
    return null;
  }
  return url;
}

async function getTarget(tabId: number | null): Promise<Target | null> {
  if (tabId === null) return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = tab.active ? supportedUrl(tab.url) : null;
    return url && !tab.discarded ? { id: tabId, url } : null;
  } catch {
    return null;
  }
}

async function requireCurrentTarget(target: Target): Promise<void> {
  const current = await getTarget(target.id);
  if (current?.url.href !== target.url.href) throw new Error('The active page changed.');
}

async function readCapture(): Promise<PreparedCapture | null> {
  const result = await chrome.storage.session.get(CAPTURE_KEY);
  const row: unknown = result[CAPTURE_KEY];
  if (!isPlainObject(row)) return null;
  const capture = parseCapture(field(row, 'capture'));
  if (!capture.ok) return null;

  const stylesheets = field(row, 'stylesheets');
  const faces = field(row, 'faces');
  if (
    !Array.isArray(stylesheets) ||
    stylesheets.length > MAX_IMPORTED_FACES ||
    !stylesheets.every((sheet) => typeof sheet === 'string') ||
    !Array.isArray(faces) ||
    faces.length > 5 ||
    !faces.every((plan) => {
      if (!isPlainObject(plan)) return false;
      const face = field(plan, 'face');
      return (
        typeof field(plan, 'role') === 'string' &&
        typeof field(plan, 'sourceFamily') === 'string' &&
        typeof field(plan, 'substitute') === 'boolean' &&
        typeof field(plan, 'fallback') === 'boolean' &&
        (field(plan, 'fromCatalogue') === undefined ||
          typeof field(plan, 'fromCatalogue') === 'boolean') &&
        (face === null ||
          (isPlainObject(face) &&
            typeof field(face, 'family') === 'string' &&
            typeof field(face, 'weight') === 'number' &&
            (field(face, 'style') === 'normal' || field(face, 'style') === 'italic')))
      );
    })
  ) {
    return null;
  }
  return { capture: capture.value, stylesheets, faces };
}

function captureSummary(capture: Capture | undefined): PopupState['capture'] {
  if (!capture) return null;
  const url = supportedUrl(capture.source.origin);
  if (!url) return null;
  return {
    sourceHost: url.host,
    roles: capture.tokens.typography.map((token) => ({
      label: ROLE_LABELS[token.role],
      family: token.family.slice(0, 110),
      size: `${Number(token.size.toFixed(1))}px`,
      weight: String(token.weight),
    })),
  };
}

type Status = Pick<PopupState, 'message' | 'severity'>;

async function describeState(
  target: Target | null,
  prepared: PreparedCapture | null,
  status?: Status,
): Promise<PopupState> {
  const capture = captureSummary(prepared?.capture);
  if (!target) {
    return {
      currentHost: null,
      capture,
      applied: false,
      message: RESTRICTED_PAGE,
      severity: 'info',
    };
  }

  const document = await readPreviewDocument(target.id).catch(() => null);
  const record = await document?.storage.get();
  const row = record?.state === 'present' ? await document?.storage.readNotice() : undefined;
  const storedNotice = isPlainObject(row) ? field(row, 'message') : undefined;
  const fontNotice =
    record?.state === 'present' &&
    isPlainObject(row) &&
    field(row, 'appliedAt') === record.handle.appliedAt &&
    typeof storedNotice === 'string'
      ? storedNotice
      : undefined;

  return {
    currentHost: target.url.host,
    capture,
    applied: record !== undefined && record.state !== 'none',
    ...status,
    ...(fontNotice ? { fontNotice } : {}),
  };
}

async function injectCaptureRuntime(tabId: number): Promise<void> {
  // The entrypoint is idempotent and runs only after the user invoked the popup.
  await chrome.scripting.executeScript({
    target: { tabId },
    files: [CONTENT_FILE],
  });
}

async function captureTarget(target: Target): Promise<PreparedCapture | null> {
  const raw: unknown = await chrome.tabs.sendMessage(
    target.id,
    { type: 'capture/request' },
    { frameId: 0 },
  );
  const response = parseTypeoverMessage(raw);
  if (
    !response.ok ||
    response.value.type !== 'capture/response' ||
    !response.value.ok ||
    response.value.capture.source.origin !== target.url.origin ||
    response.value.capture.tokens.typography.length === 0
  ) {
    return null;
  }
  return prepareCapture(
    response.value.capture,
    (face, originalUrl) => requestGoogleStylesheet(target.id, face, originalUrl),
    async (fontId, role, base64) => {
      try {
        const stored = await storeFontBytes(
          { type: 'font/store-request', faces: [{ fontId, role, base64 }] },
          {},
        );
        return (
          stored.type === 'font/store-response' &&
          stored.ok &&
          stored.report.stored.includes(fontId)
        );
      } catch {
        return false;
      }
    },
  );
}

async function forgetCaptureAssets(prepared: PreparedCapture | null): Promise<void> {
  const ids =
    prepared?.capture.fonts
      .filter((font) => font.transfer.kind === 'bytes')
      .map((font) => font.id) ?? [];
  if (ids.length > 0) await releaseFontAssets(ids).catch(() => {});
}

async function performAction(request: WorkflowRequestMessage): Promise<PopupState> {
  const target = await getTarget(request.tabId);
  let latest = await readCapture();
  if (!target) return describeState(null, latest);

  try {
    switch (request.action) {
      case 'state':
        return describeState(target, latest);
      case 'copy': {
        await injectCaptureRuntime(target.id);
        await requireCurrentTarget(target);
        const next = await captureTarget(target);
        if (!next) {
          return describeState(target, latest, {
            message: 'There is no readable typography on this page yet.',
            severity: 'info',
          });
        }
        try {
          await chrome.storage.session.set({ [CAPTURE_KEY]: next });
        } catch (error) {
          await forgetCaptureAssets(next);
          throw error;
        }
        await forgetCaptureAssets(latest);
        latest = next;
        return describeState(target, latest, {
          message: 'Copied. Open another tab to preview this typography.',
          severity: 'success',
        });
      }
      case 'apply': {
        if (!latest) {
          return describeState(target, latest, {
            message: 'Copy the typography from a reference page first.',
            severity: 'info',
          });
        }
        const prepared = latest;
        const document = await readPreviewDocument(target.id);
        await injectCaptureRuntime(target.id);
        await requireCurrentTarget(target);
        const preserveFamilies = prepared.faces.flatMap((face) =>
          face.fallback ? [face.role] : [],
        );
        const apply = (roles: TypeRole[]) =>
          runApply(CAPTURE_KEY, target.id, {
            ...defaultApplyContext,
            applied: document.storage,
            library: { getCapture: async () => prepared.capture },
            // These fonts belong to the latest session capture, so closing a
            // preview tab must not evict them before a future Apply.
            fonts: { ...defaultApplyContext.fonts, touch: async () => {} },
            googleStylesheets: prepared.stylesheets,
            preserveFamilies: roles,
            target: {
              ...defaultApplyContext.target,
              scan: async (tabId) => {
                const scan = await defaultApplyContext.target.scan(tabId);
                if (scan.ok && (scan.truncated || scan.iconElements > scan.preservedElements)) {
                  return {
                    type: 'apply/scan-response',
                    ok: false,
                    error: { code: 'invalid-message', message: UNSAFE_ICONS },
                  };
                }
                return scan;
              },
              insertCss: async (tabId, css) => {
                await requireCurrentTarget(target);
                await requirePreviewDocument(tabId, document);
                await insertApplyCss(tabId, css, document.browserId);
              },
              removeCss: removePreviewCss(document),
            },
          });
        let response = await apply(preserveFamilies);
        let notice: string | undefined;
        if (response.ok) {
          const verified = await describePreviewFonts(target.id, prepared.faces);
          notice = verified.notice;
          if (verified.unavailable.length > 0) {
            response = await apply([...preserveFamilies, ...verified.unavailable]);
          }
        }

        if (!response.ok) {
          return describeState(target, latest, {
            message:
              response.error.message === UNSAFE_ICONS
                ? UNSAFE_ICONS
                : 'Typeover could not preview this page. Reload it and try again.',
            severity: 'error',
          });
        }
        const record = await document.storage.get();
        if (record.state === 'present' && notice) {
          await document.storage.writeNotice(record.handle.appliedAt, notice).catch(() => {});
        }
        return describeState(target, latest, {
          message: 'Preview applied to this tab.',
          severity: 'success',
        });
      }
      case 'revert': {
        const document = await readPreviewDocument(target.id);
        const response = await runRevert(target.id, {
          applied: document.storage,
          target: { removeCss: removePreviewCss(document) },
        });
        if (!response.ok) {
          return describeState(target, latest, {
            message: 'Typeover could not restore this tab. Retry Revert or reload the page.',
            severity: 'error',
          });
        }
        await document.storage.removeNotice().catch(() => {});
        return describeState(target, latest, {
          message: 'Original typography restored.',
          severity: 'success',
        });
      }
    }
  } catch {
    return describeState(target, latest, {
      message: 'Typeover could not access this page. Reload it or open another tab.',
      severity: 'error',
    });
  }
}

let workflowTail: Promise<unknown> = Promise.resolve();

export function registerWorkflowCleanup(): void {
  chrome.tabs.onRemoved.addListener((tabId) => {
    workflowTail = workflowTail.then(() => removeTabDocumentPreviews(tabId)).catch(() => {});
  });
}

export function createWorkflowMessageHandler(next: InboundMessageHandler): InboundMessageHandler {
  return (message, sender) => {
    if (message.type !== 'workflow/request') return next(message, sender);
    if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('popup.html')) {
      return {
        type: 'error',
        error: {
          code: 'invalid-message',
          message: 'This action must come from the Typeover popup.',
        },
      };
    }

    // The latest capture and popup notices share session state across windows.
    // Serialize a burst of commands in the order the background receives them.
    const action = workflowTail.then(
      async (): Promise<TypeoverMessage> => ({
        type: 'workflow/response',
        state: await performAction(message),
      }),
    );
    workflowTail = action.catch(() => {});
    return action;
  };
}
