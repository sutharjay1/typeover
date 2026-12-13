// SPDX-License-Identifier: GPL-3.0-or-later
const demo = document.querySelector('.playground');
const frame = demo.querySelector('.window');
const pages = demo.querySelector('.tabs');
const previous = demo.querySelector('#previous');
const next = demo.querySelector('#next');
const address = demo.querySelector('.address span');
const tabs = [...pages.querySelectorAll('input')];
const action = demo.querySelector('.toolbar button');
const face = demo.querySelector('.face');
const status = demo.querySelector('[data-status]');
const hint = demo.querySelector('.hint');
const reset = demo.querySelector('#reset');
const cursor = demo.querySelector('.pointer');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const hover = matchMedia('(hover: hover)');
const sourceTitle = demo.querySelector('.source .title');
const commands = {
  copy: ['Copy styles', 'From Field Notes'],
  copied: ['Copied', 'Switch to your tab'],
  apply: ['Apply styles', 'Try Barlow Condensed'],
  revert: ['Revert', 'Preview on Trail Journal'],
  source: ['Source tab', 'Copy styles first'],
  target: ['Your tab', 'Source styles copied'],
};
let visible = false;
let timer;
let movement;

function render(view, stage) {
  demo.dataset.view = view;
  demo.dataset.stage = stage;
  for (const tab of tabs) tab.checked = tab.value === view;
  previous.disabled = view === 'source';
  next.disabled = view === 'target';
  address.textContent = view === 'source' ? 'fieldnotes.example' : 'trailjournal.example';
  face.textContent = view === 'source' || stage === 'applied' ? 'Barlow Condensed' : 'DM Sans';
  let command;
  if (view === 'source') {
    command = stage === 'ready' ? 'copy' : 'target';
    if (demo.dataset.playing === 'true' && stage === 'copied') command = 'copied';
  } else {
    command = { ready: 'source', copied: 'apply', applied: 'revert' }[stage];
  }
  action.dataset.action = command;
  const [label, description] = commands[command];
  action.querySelector('span').textContent = label;
  hint.textContent = description;
}

// Measure the live control and move the fingertip along a shallow arc.
function pointAt(target, duration, x = 0.58, y = 0.5) {
  const origin = frame.getBoundingClientRect();
  const rect = target.getBoundingClientRect();
  const left = rect.left - origin.left + rect.width * x;
  const top = rect.top - origin.top + rect.height * y;
  const from = new DOMMatrix(getComputedStyle(cursor).transform);
  movement?.cancel();
  cursor.style.transform = `translate(${left}px,${top}px)`;
  if (!duration || reduced.matches) return;
  const midX = (from.e + left) / 2 + (top - from.f) * 0.08;
  const midY = (from.f + top) / 2 - (left - from.e) * 0.08;
  movement = cursor.animate(
    [
      { transform: from.toString() },
      { transform: `translate(${midX}px,${midY}px)` },
      { transform: cursor.style.transform },
    ],
    { duration, easing: 'cubic-bezier(.42,0,.18,1)' },
  );
}

function press() {
  cursor.classList.add('down');
  action.classList.add('pressed');
}
function release() {
  cursor.classList.remove('down');
  action.classList.remove('pressed');
}
function switchTab(view, stage) {
  release();
  frame.classList.remove('selecting');
  render(view, stage);
}
function copy() {
  release();
  render('source', 'copied');
  frame.classList.add('selecting');
}
function apply() {
  release();
  render('target', 'applied');
  frame.classList.add('selecting');
}
const pointAtAction = () => pointAt(action, 740, 0.85, 0.62);
const pressTab = () => cursor.classList.add('down');
const rest = () => pointAt(sourceTitle, 650, 0.93, 0.83);

// Match the recording's ten-second rhythm. Leave the original face visible
// on the destination before applying and again after reverting.
const cues = [
  [0, () => frame.classList.add('selecting')],
  [650, pointAtAction],
  [1500, press],
  [1640, copy],
  [2190, () => pointAt(tabs[1].labels[0], 740, 0.8)],
  [3020, pressTab],
  [3150, () => switchTab('target', 'copied')],
  [3750, pointAtAction],
  [4660, press],
  [4800, apply],
  [5030, () => pointAt(demo.querySelector('.sheet img'), 680, 0.26, 0.62)],
  [5580, () => frame.classList.remove('selecting')],
  [6910, pointAtAction],
  [7760, press],
  [7900, () => switchTab('target', 'copied')],
  [8330, () => pointAt(tabs[0].labels[0], 720, 0.82)],
  [9140, pressTab],
  [9270, () => switchTab('source', 'ready')],
  [9340, rest],
];

function advance(index) {
  const [time, run] = cues[index];
  run();
  const next = (index + 1) % cues.length;
  timer = setTimeout(() => advance(next), (next ? cues[next][0] : 10000) - time);
}

function syncPlayback() {
  clearTimeout(timer);
  movement?.cancel();
  const active = visible && !document.hidden && !reduced.matches;
  demo.dataset.playing = String(active);
  if (!active) {
    switchTab(demo.dataset.view, demo.dataset.stage);
    return;
  }
  status.textContent = '';
  switchTab('source', 'ready');
  pointAt(sourceTitle, 0, 0.93, 0.83);
  timer = setTimeout(() => advance(0), 320);
}

// Let visitors finish a manual comparison before the next loop.
function takeOver() {
  if (demo.dataset.playing === 'true') {
    movement?.cancel();
    demo.dataset.playing = 'false';
    switchTab(demo.dataset.view, demo.dataset.stage);
  }
  resumeWhenIdle();
}

function resumeWhenIdle() {
  if (demo.dataset.playing === 'true' || reduced.matches) return;
  clearTimeout(timer);
  timer = setTimeout(() => {
    if (frame.querySelector(':focus-visible')) return;
    if (hover.matches && frame.querySelector('button:enabled:hover, label:hover')) return;
    syncPlayback();
  }, 5000);
}

for (const control of frame.querySelectorAll('button, label')) {
  control.addEventListener('pointerenter', (event) => {
    if (event.pointerType === 'mouse' && !control.disabled) takeOver();
  });
  control.addEventListener('pointerleave', resumeWhenIdle);
}
frame.addEventListener('pointerdown', (event) => {
  if (event.target.closest('button, label')) takeOver();
});
frame.addEventListener('focusin', takeOver);
frame.addEventListener('focusout', resumeWhenIdle);
previous.addEventListener('click', () => tabs[0].click());
next.addEventListener('click', () => tabs[1].click());
pages.addEventListener('change', (event) => {
  takeOver();
  render(event.target.value, demo.dataset.stage);
  status.textContent = event.target.labels[0].textContent.trim();
});
action.addEventListener('click', () => {
  takeOver();
  const { view, stage } = demo.dataset;
  if (view === 'source') {
    render('target', stage === 'ready' ? 'copied' : stage);
    status.textContent =
      stage === 'ready' ? 'Barlow Condensed copied. Your tab is open.' : 'Your tab is open.';
  } else if (stage === 'ready') {
    render('source', 'ready');
    status.textContent = 'Source tab is open.';
  } else if (stage === 'copied') {
    render('target', 'applied');
    status.textContent = 'Barlow Condensed applied to your tab.';
  } else {
    render('target', 'copied');
    status.textContent = 'DM Sans restored.';
  }
});
reset.addEventListener('click', () => {
  takeOver();
  render('source', 'ready');
  status.textContent = 'Playground reset. Source tab is open.';
});
reduced.addEventListener('change', syncPlayback);
document.addEventListener('visibilitychange', syncPlayback);
new IntersectionObserver(([entry]) => {
  visible = entry.isIntersecting;
  syncPlayback();
}).observe(frame);
for (const control of [pages, action, previous, next, reset]) control.hidden = false;
syncPlayback();
