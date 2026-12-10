// SPDX-License-Identifier: GPL-3.0-or-later
import {
  applyTypography,
  copyTypography,
  getPopupState,
  type PopupState,
  revertTypography,
} from '../../src/workflow/client.js';

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.querySelector<T>(`#${id}`);
  if (!node) throw new Error(`Missing popup element: ${id}`);
  return node;
}

const app = element('app');
const currentHost = element('current-host');
const tabState = element('tab-state');
const sourceHost = element('source-host');
const specimenGlyph = element('specimen-glyph');
const specimenTitle = element('specimen-title');
const specimenDetails = element('specimen-details');
const roleList = element('role-list');
const feedback = element('feedback');
const message = element('message');
const fontNotice = element('font-notice');

const copy = element<HTMLButtonElement>('copy');
const apply = element<HTMLButtonElement>('apply');
const revert = element<HTMLButtonElement>('revert');

type CapturedRole = NonNullable<PopupState['capture']>['roles'][number];

let state: PopupState = { currentHost: null, capture: null, applied: false };
let pending = 'Checking the current page…';

function roleRow(role: CapturedRole): HTMLElement {
  const row = document.createElement('div');
  row.className = 'role';
  const label = document.createElement('dt');
  label.textContent = role.label;
  const value = document.createElement('dd');
  const family = document.createElement('span');
  family.className = 'role-family';
  family.textContent = role.family;
  family.title = role.family;
  const metrics = document.createElement('span');
  metrics.className = 'metrics';
  metrics.textContent = [role.size, role.weight].filter(Boolean).join(' / ');
  value.append(family, metrics);
  row.append(label, value);
  return row;
}

function renderCapture(capture: PopupState['capture']): void {
  sourceHost.hidden = !capture;
  sourceHost.textContent = capture?.sourceHost ?? '';
  sourceHost.title = capture?.sourceHost ?? '';

  const firstRole = capture?.roles[0];
  specimenTitle.textContent = firstRole?.family ?? 'Start with a page you like';
  specimenTitle.title = firstRole?.family ?? '';
  specimenDetails.textContent = capture
    ? 'Open another tab to try this type system.'
    : 'Copy its typography, then apply it on another tab.';

  // The specimen reflects captured weight using the bundled interface font.
  // Font transfer and outcome verification happen on the destination page.
  const weight = Number(firstRole?.weight);
  specimenGlyph.style.fontWeight =
    Number.isFinite(weight) && weight >= 100 && weight <= 900 ? String(weight) : '';
  specimenGlyph.setAttribute('data-captured', String(Boolean(capture)));
  roleList.replaceChildren(...(capture?.roles ?? []).map(roleRow));
  roleList.hidden = !capture?.roles.length;
}

function render(): void {
  app.setAttribute('aria-busy', String(Boolean(pending)));
  currentHost.textContent = state.currentHost ?? (pending ? 'Checking…' : 'Unavailable');
  currentHost.title = state.currentHost ?? '';
  const status = state.applied ? 'Preview active' : '';
  tabState.hidden = !status;
  tabState.textContent = status;

  renderCapture(state.capture);
  const note = pending || state.message || '';
  const font = pending ? '' : (state.fontNotice ?? '');
  message.textContent = note;
  message.hidden = !note;
  fontNotice.textContent = font;
  fontNotice.hidden = !font;
  feedback.hidden = !note && !font;
  feedback.setAttribute('data-severity', pending ? 'info' : (state.severity ?? 'info'));

  const unavailable = Boolean(pending || !state.currentHost);
  const canApply = Boolean(state.capture);
  copy.disabled = unavailable;
  apply.disabled = unavailable || !canApply;
  revert.disabled = unavailable || !state.applied;
  revert.hidden = !state.applied;
  apply.hidden = state.applied;
  copy.setAttribute('data-variant', canApply || state.applied ? 'secondary' : 'primary');
  apply.setAttribute('data-variant', canApply ? 'primary' : 'secondary');
}

async function run(action: () => Promise<PopupState>, busyText: string): Promise<void> {
  const previousFocus = document.activeElement;
  pending = busyText;
  render();
  try {
    state = await action();
  } catch {
    state = {
      ...state,
      severity: 'error',
      message: 'Typeover could not reach this tab. Reopen the popup and try again.',
      fontNotice: '',
    };
  } finally {
    pending = '';
    render();
    if (previousFocus instanceof HTMLButtonElement) {
      const focusTarget = [previousFocus, revert, apply, copy].find(
        (button) => !button.disabled && !button.hidden,
      );
      focusTarget?.focus();
    }
  }
}

copy.addEventListener('click', () => void run(copyTypography, 'Copying typography…'));
apply.addEventListener('click', () => void run(applyTypography, 'Applying typography…'));
revert.addEventListener('click', () => void run(revertTypography, 'Restoring the page…'));

void run(getPopupState, pending);
