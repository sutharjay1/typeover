// SPDX-License-Identifier: GPL-3.0-or-later
import {
  fail,
  field,
  requireBoolean,
  requireEnum,
  requireNonBlankString,
  requireObject,
} from '../shared/validate.js';

export const WORKFLOW_ACTIONS = new Set(['state', 'copy', 'apply', 'revert'] as const);

const NOTICE_SEVERITIES = new Set(['success', 'info', 'error'] as const);

export type WorkflowAction = 'state' | 'copy' | 'apply' | 'revert';

export type PopupRole = {
  label: string;
  family: string;
  size: string;
  weight: string;
};

export type PopupState = {
  currentHost: string | null;
  capture: { sourceHost: string; roles: PopupRole[] } | null;
  applied: boolean;
  message?: string;
  severity?: 'success' | 'info' | 'error';
  fontNotice?: string;
};

export function parsePopupState(value: unknown, path: string): PopupState {
  const object = requireObject(value, path);
  const currentHost = field(object, 'currentHost');
  const capture = field(object, 'capture');
  const message = field(object, 'message');
  const severity = field(object, 'severity');
  const fontNotice = field(object, 'fontNotice');

  return {
    currentHost:
      currentHost === null ? null : requireNonBlankString(currentHost, `${path}.currentHost`),
    capture: capture === null ? null : parsePopupCapture(capture, `${path}.capture`),
    applied: requireBoolean(field(object, 'applied'), `${path}.applied`),
    ...(message === undefined
      ? {}
      : { message: requireNonBlankString(message, `${path}.message`) }),
    ...(severity === undefined
      ? {}
      : { severity: requireEnum(severity, NOTICE_SEVERITIES, `${path}.severity`) }),
    ...(fontNotice === undefined
      ? {}
      : { fontNotice: requireNonBlankString(fontNotice, `${path}.fontNotice`) }),
  };
}

function parsePopupCapture(value: unknown, path: string): NonNullable<PopupState['capture']> {
  const object = requireObject(value, path);
  const roles = field(object, 'roles');
  if (!Array.isArray(roles) || roles.length > 5)
    fail(`${path}.roles`, 'must contain at most five roles');
  return {
    sourceHost: requireNonBlankString(field(object, 'sourceHost'), `${path}.sourceHost`),
    roles: roles.map((entry, index) => {
      const rolePath = `${path}.roles[${index}]`;
      const role = requireObject(entry, rolePath);
      return {
        label: requireNonBlankString(field(role, 'label'), `${rolePath}.label`),
        family: requireNonBlankString(field(role, 'family'), `${rolePath}.family`),
        size: requireNonBlankString(field(role, 'size'), `${rolePath}.size`),
        weight: requireNonBlankString(field(role, 'weight'), `${rolePath}.weight`),
      };
    }),
  };
}
