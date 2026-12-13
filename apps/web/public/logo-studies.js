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
  {
    name: 'Blink',
    depth: 20,
    outlines: [
      [
        [33, 43, 4],
        [63, 43, 4],
        [63, 96, 15],
        [33, 96, 15],
      ],
      [
        [0, 0, 13],
        [96, 0, 13],
        [96, 36, 13],
        [0, 36, 13],
      ],
    ],
  },
];

const grid = document.querySelector('.specimens');
const compare = document.querySelector('.compare');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
const mix = (a, b, t) => a.map((value, i) => value + (b[i] - value) * t);

function corner([x, y, radius = 0], [u, v]) {
  const length = Math.hypot(u - x, v - y);
  return mix([x, y], [u, v], Math.min(radius / length, 1));
}

// Each quadratic and straight edge sweeps out a wall as the T gains depth.
// The back face recedes along (1, -1), so x+y increases on visible edges.
function contour(points) {
  const edges = [];
  const n = points.length;
  for (const [i, vertex] of points.entries()) {
    const next = points[(i + 1) % n];
    const a = corner(vertex, points[(i + n - 1) % n]);
    const b = corner(vertex, next);
    if (vertex[2]) edges.push([a, vertex.slice(0, 2), b]);
    edges.push([b, corner(next, vertex)]);
  }
  return edges;
}

function segment(edge) {
  return edge.length === 2 ? `L${edge[1]}` : `Q${edge[1]} ${edge[2]}`;
}

function wall(edge) {
  const a = edge[0];
  const b = edge.at(-1);
  const control = edge.length === 3 ? edge[1] : mix(a, b, 0.5);
  const start = control[0] + control[1] - a[0] - a[1];
  const end = b[0] + b[1] - control[0] - control[1];
  if (start <= 0 && end <= 0) return null;
  // Clip a rounded corner at its silhouette tangent.
  if (start * end < 0) {
    const t = start / (start - end);
    const left = mix(a, control, t);
    const right = mix(control, b, t);
    const tip = mix(left, right, t);
    edge = start > 0 ? [a, left, tip] : [tip, right, b];
  }
  const top = b[0] - a[0] > b[1] - a[1];
  return {
    edge,
    top,
    rounded: edge.length === 3 && start > 0 && end > 0,
    start: edge[0][0] + edge[0][1],
    end: edge.at(-1)[0] + edge.at(-1)[1],
    reverse: edge.toReversed(),
  };
}

// Along a shared projection ray (constant x+y), the wall with the
// smaller x sits behind. Paint it first, including inside a counter.
function behind(a, b) {
  const start = Math.max(a.start, b.start);
  const end = Math.min(a.end, b.end);
  if (start >= end) return false;
  const x = ({ edge, start: lo, end: hi }) =>
    edge[0][0] + ((edge.at(-1)[0] - edge[0][0]) * ((start + end) / 2 - lo)) / (hi - lo);
  return x(a) < x(b);
}

function createMark({ name, outlines }, id) {
  const contours = outlines.map(contour);
  const face = contours.map((edges) => `M${edges[0][0]}${edges.map(segment).join('')}Z`).join('');
  const remaining = contours.flat().map(wall).filter(Boolean);
  const walls = [];
  while (remaining.length) {
    const index = remaining.findIndex((b) => !remaining.some((a) => behind(a, b)));
    walls.push(...remaining.splice(index, 1));
  }
  const stops = (colors) =>
    colors
      .map((color, i) => `<stop offset="${i / (colors.length - 1)}" stop-color="${color}"/>`)
      .join('');
  // Blend light around a curved shoulder, perpendicular to the extrusion.
  const lighting = walls.map(({ edge, top, rounded }, i) => {
    if (!rounded) return { paint: `${top ? 'top' : 'side'}${id}`, definition: '' };
    const [a, control, b] = edge;
    const start = (a[0] + a[1]) / 2;
    const end = (b[0] + b[1]) / 2;
    const colors = ['#c6f9d0', '#9be6a9', '#52a963', '#348046'];
    if (control[1] > a[1]) colors.reverse();
    const paint = `curve${id}-${i}`;
    return {
      paint,
      definition: `<linearGradient id="${paint}" gradientUnits="userSpaceOnUse" x1="${start}" y1="${start}" x2="${end}" y2="${end}">${stops(colors)}</linearGradient>`,
    };
  });
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'specimen';
  button.setAttribute('aria-pressed', 'false');
  button.innerHTML = `
    <svg viewBox="-32 -32 160 160" aria-hidden="true">
      <defs>
        ${lighting.map(({ definition }) => definition).join('')}
        <linearGradient id="front${id}" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="-32" y2="100">
          ${stops(['var(--ink)', '#a4eab0', 'var(--color-beacon-accent)', 'var(--color-beacon-primary)', '#21863b'])}
        </linearGradient>
        <linearGradient id="side${id}" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="-24" y2="96">
          ${stops(['#4aaa61', 'var(--color-beacon-secondary)', '#133d23'])}
        </linearGradient>
        <linearGradient id="top${id}" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="-24" y2="76">
          ${stops(['#d5ffda', '#8bd69b', '#69b379'])}
        </linearGradient>
      </defs>
      <g stroke-linejoin="round">
        ${lighting.map(({ paint }) => `<path fill="url(#${paint})" stroke="url(#${paint})"/>`).join('')}
        <path fill="url(#front${id})" fill-rule="evenodd" d="${face}"/>
        ${name === 'Blink' ? '<g fill="var(--canvas)"><rect x="35" y="10" width="7" height="16" rx="3.5"/><rect x="54" y="10" width="7" height="16" rx="3.5"/></g>' : ''}
      </g>
    </svg>
    <span class="label"><span class="number">${String(id).padStart(2, '0')}</span>${name}</span>`;
  grid.append(button);
  const group = button.querySelector('g');
  const eyes = group.querySelector('g');
  const gradient = button.querySelector('linearGradient');
  const surfaces = walls.map((part, index) => ({ ...part, path: group.children[index] }));

  return { button, group, eyes, gradient, surfaces };
}

function render(mark, p, depth, gaze) {
  const { group, eyes, gradient, surfaces } = mark;
  const yaw = (p * Math.PI) / 4;
  const pitch = Math.atan(Math.sin(yaw));
  const a = Math.cos(yaw);
  const b = Math.sin(yaw) * Math.sin(pitch);
  const d = Math.cos(pitch);
  const z = p * depth;
  const x = 48 - a * (48 + z / 2);
  const y = 48 - b * (48 + z / 2) - d * (48 - z / 2) + 8 * p;
  group.setAttribute('transform', `matrix(${a} ${b} 0 ${d} ${x} ${y})`);
  group.setAttribute('stroke-width', Math.max(0, p * 1.2));
  gradient.setAttribute('gradientTransform', `translate(0 ${135 * (1 - p)})`);
  for (const { edge, reverse, path } of surfaces) {
    const back = reverse.map(([u, v]) => [u + z, v - z]);
    path.setAttribute('d', `M${edge[0]}${segment(edge)}L${back[0]}${segment(back)}Z`);
  }
  if (eyes) {
    const open = Math.max(0, Math.min(1, (p - 0.56) * 3));
    eyes.setAttribute(
      'transform',
      `translate(${gaze[0]} ${18 + gaze[1]}) scale(1 ${open}) translate(0 -18)`,
    );
  }
}

function specimen(design, index) {
  const mark = createMark(design, index + 1);
  const { button } = mark;
  let hovered = false;
  let target = 0;
  let position = 0;
  let velocity = 0;
  let frame;
  let previous;
  let gaze = [0, 0];
  let aim = gaze;

  // Keep the same spring when the pointer reverses direction.
  function tick(now) {
    const dt = Math.max(0, Math.min((now - previous) / 1000, 1 / 20));
    previous = now;
    // Small integration steps keep the same feel on 60 and 120 Hz screens.
    const steps = Math.max(1, Math.ceil(dt * 240));
    const step = dt / steps;
    for (let i = 0; i < steps; i++) {
      velocity +=
        ((target - position) * (target ? 245 : 340) - velocity * (target ? 23 : 34)) * step;
      position += velocity * step;
    }
    gaze = mix(gaze, aim, 1 - Math.exp(-18 * dt));
    const settled = Math.abs(target - position) < 0.001 && Math.abs(velocity) < 0.01;
    if (reduced.matches || (settled && Math.hypot(gaze[0] - aim[0], gaze[1] - aim[1]) < 0.01)) {
      position = target;
      velocity = 0;
      gaze = aim;
      frame = null;
    } else {
      frame = requestAnimationFrame(tick);
    }
    render(mark, position, design.depth, gaze);
  }

  function update() {
    target = Number(hovered || button.matches(':focus-visible') || button.ariaPressed === 'true');
    button.toggleAttribute('data-active', Boolean(target));
    if (!frame) {
      previous = performance.now();
      frame = requestAnimationFrame(tick);
    }
  }
  button.addEventListener('pointerenter', (event) => {
    if (event.pointerType === 'touch') return;
    hovered = true;
    update();
  });
  if (mark.eyes) {
    button.addEventListener('pointermove', (event) => {
      if (!hovered || reduced.matches) return;
      const box = button.getBoundingClientRect();
      aim = [
        10 * ((event.clientX - box.x) / box.width - 0.5),
        6 * ((event.clientY - box.y) / box.height - 0.5),
      ];
      update();
    });
  }
  button.addEventListener('pointerleave', () => {
    hovered = false;
    aim = [0, 0];
    update();
  });
  button.addEventListener('focus', update);
  button.addEventListener('blur', update);
  button.addEventListener('click', () => {
    button.ariaPressed = String(button.ariaPressed !== 'true');
    update();
    syncCompare();
  });
  render(mark, 0, design.depth, gaze);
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
