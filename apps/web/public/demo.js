// SPDX-License-Identifier: GPL-3.0-or-later

const demo = document.querySelector('.playground');
const pages = demo.querySelector('fieldset');
const controls = [...pages.querySelectorAll('input')];
const action = demo.querySelector('button');
const face = demo.querySelector('.face');
const status = demo.querySelector('[data-status]');

function render(view, stage) {
  demo.dataset.view = view;
  demo.dataset.stage = stage;
  for (const input of controls) input.checked = input.value === view;
  face.textContent = view === 'source' || stage === 'applied' ? 'Instrument Serif' : 'DM Sans';
  if (view === 'source') {
    action.textContent = 'Copy type';
  } else if (stage === 'applied') {
    action.textContent = 'Reset demo';
  } else {
    action.textContent = stage === 'ready' ? 'Go to source' : 'Apply type';
  }
}

pages.addEventListener('change', (event) => {
  render(event.target.value, demo.dataset.stage);
  status.textContent = pages.querySelector(':checked + span').textContent;
});

action.addEventListener('click', () => {
  const { view, stage } = demo.dataset;
  if (view === 'source') {
    render('target', stage === 'applied' ? 'applied' : 'copied');
    status.textContent = 'Instrument Serif copied. Your tab is open.';
  } else if (stage === 'copied') {
    render('target', 'applied');
    status.textContent = 'Instrument Serif applied to your tab.';
  } else {
    render('source', 'ready');
    status.textContent = 'Source tab is open.';
  }
});

pages.hidden = false;
action.hidden = false;
