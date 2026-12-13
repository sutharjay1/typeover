// SPDX-License-Identifier: GPL-3.0-or-later
// Coordinates are in a 96-unit type square. A third value rounds the vertex.
function block(weight, radius, join) {
  const l = 48 - weight / 2;
  const r = 48 + weight / 2;
  return [
    [0, 0, radius],
    [96, 0, radius],
    [96, weight, radius],
    [r, weight, join],
    [r, 96, radius],
    [l, 96, radius],
    [l, weight, join],
    [0, weight, radius],
  ];
}

const designs = [
  { name: 'Block', depth: 24, outlines: [block(32, 6, 4)] },
  { name: 'Capsule', depth: 18, outlines: [block(30, 15, 8)] },
  {
    name: 'Slab',
    depth: 16,
    outlines: [
      [
        [0, 0, 4],
        [96, 0, 4],
        [96, 35, 3],
        [77, 35, 3],
        [77, 19, 2],
        [61, 19, 2],
        [61, 77, 3],
        [77, 77, 3],
        [77, 96, 3],
        [19, 96, 3],
        [19, 77, 3],
        [35, 77, 3],
        [35, 19, 2],
        [19, 19, 2],
        [19, 35, 3],
        [0, 35, 3],
      ],
    ],
  },
  {
    name: 'Shift',
    depth: 20,
    outlines: [
      [
        [12, 0, 2],
        [106, 0, 2],
        [99, 27, 2],
        [67, 27, 2],
        [48, 96, 2],
        [19, 96, 2],
        [38, 27, 2],
        [5, 27, 2],
      ],
      [
        [72, 34, 2],
        [83, 34, 2],
        [66, 96, 2],
        [55, 96, 2],
      ],
    ],
  },
  {
    name: 'Flare',
    depth: 14,
    outlines: [
      [
        [2, 0, 3],
        [94, 0, 3],
        [96, 32, 2],
        [91, 32, 2],
        [86, 7, 16],
        [59, 7, 5],
        [59, 90, 15],
        [77, 90, 2],
        [77, 96, 2],
        [19, 96, 2],
        [19, 90, 2],
        [37, 90, 15],
        [37, 7, 5],
        [10, 7, 16],
        [5, 32, 2],
        [0, 32, 2],
      ],
    ],
  },
  {
    name: 'Split',
    depth: 12,
    outlines: [
      [
        [53, 0, 3],
        [96, 0, 4],
        [96, 26, 4],
        [68, 26, 8],
        [68, 96, 4],
        [53, 96, 3],
      ],
      [
        [0, 0, 4],
        [43, 0, 3],
        [43, 96, 3],
        [28, 96, 4],
        [28, 26, 8],
        [0, 26, 4],
      ],
    ],
  },
  {
    name: 'Pixel',
    depth: 24,
    outlines: [
      [
        [0, 0],
        [96, 0],
        [96, 24],
        [72, 24],
        [72, 36],
        [60, 36],
        [60, 96],
        [36, 96],
        [36, 36],
        [24, 36],
        [24, 24],
        [0, 24],
      ],
    ],
  },
  {
    name: 'Canopy',
    depth: 21,
    outlines: [
      [
        [0, 0, 5],
        [96, 0, 5],
        [96, 18, 5],
        [61, 18, 30],
        [61, 96, 13],
        [35, 96, 13],
        [35, 18, 30],
        [0, 18, 5],
      ],
    ],
  },
  {
    name: 'Outline',
    depth: 11,
    outlines: [
      block(36, 8, 4),
      [
        [10, 10, 2],
        [10, 26, 2],
        [40, 26, 4],
        [40, 86, 2],
        [56, 86, 2],
        [56, 26, 4],
        [86, 26, 2],
        [86, 10, 2],
      ],
    ],
  },
  typeoverMark.blink,
];

const grid = document.querySelector('.specimens');
const compare = document.querySelector('.compare');

function specimen(design, index) {
  const id = index + 1;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'specimen';
  button.setAttribute('aria-pressed', 'false');

  const container = document.createElement('span');
  container.className = 'specimen-mark';
  button.innerHTML = `<span class="label"><span class="number">${String(id).padStart(2, '0')}</span>${design.name}</span>`;
  button.prepend(container);
  grid.append(button);
  const update = typeoverMark.mount(button, container, design, id);
  button.addEventListener('click', () => {
    button.ariaPressed = String(button.ariaPressed !== 'true');
    update();
    syncCompare();
  });

  return { button, update };
}

const specimens = designs.map(specimen);
function syncCompare() {
  const all = specimens.every(({ button }) => button.ariaPressed === 'true');
  compare.ariaPressed = String(all);
  compare.querySelector('span').textContent = all ? 'Show all flat' : 'Show all in 3D';
}
compare.addEventListener('click', () => {
  const pressed = compare.ariaPressed !== 'true';
  for (const { button, update } of specimens) {
    button.ariaPressed = String(pressed);
    update();
  }
  syncCompare();
});
