// SPDX-License-Identifier: GPL-3.0-or-later
import { parseTypeoverMessage } from '../messaging/guards.js';
import { sendTypeoverMessage } from '../messaging/protocol.js';
import type { PopupState, WorkflowAction } from './state.js';

export type { PopupState } from './state.js';

async function request(action: WorkflowAction): Promise<PopupState> {
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  const raw: unknown = await sendTypeoverMessage('workflow/request', {
    action,
    tabId: active?.id ?? null,
  });
  const parsed = parseTypeoverMessage(raw);
  if (!parsed.ok || parsed.value.type !== 'workflow/response') {
    throw new Error('Typeover could not reach the extension. Reopen this popup and try again.');
  }
  return parsed.value.state;
}

export const getPopupState = (): Promise<PopupState> => request('state');
export const copyTypography = (): Promise<PopupState> => request('copy');
export const applyTypography = (): Promise<PopupState> => request('apply');
export const revertTypography = (): Promise<PopupState> => request('revert');
