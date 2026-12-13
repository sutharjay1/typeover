// SPDX-License-Identifier: GPL-3.0-or-later
(() => {
  const current = document.querySelector('.rail-footer nav [aria-current="page"]');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const dot = document.createElement('span');
  dot.className = 'nav-dot';
  dot.setAttribute('aria-hidden', 'true');

  let focused;
  let timer;
  let flight;

  function moveTo(link) {
    clearTimeout(timer);
    if (dot.parentElement === link) return;

    // Start at the visible position, even if the previous flight is still in progress.
    const from = dot.getBoundingClientRect();
    flight?.cancel();
    if (!link) {
      dot.remove();
      return;
    }
    link.append(dot);
    if (!from.width || reduced.matches) return;

    const to = dot.getBoundingClientRect();
    const dx = from.x - to.x;
    const dy = from.y - to.y;
    // Bow outward around the labels.
    const frames = Array.from({ length: 21 }, (_, i) => {
      const t = i / 20;
      const bend = t * (1 - t);
      const x = dx * (1 - t) + Math.min(Math.abs(dy), 240) * bend;
      const y = dy * (1 - t) - Math.sign(dy) * dx * bend;
      return { transform: `translate(${x}px, ${y}px)` };
    });
    flight = dot.animate(frames, { duration: 380, easing: 'cubic-bezier(.26, .02, .18, 1)' });
  }

  function follow(link) {
    clearTimeout(timer);
    if (reduced.matches) moveTo(link);
    else timer = setTimeout(() => moveTo(link), 200);
  }

  for (const link of document.querySelectorAll('.rail-footer nav a')) {
    link.addEventListener('pointerenter', (event) => {
      if (event.pointerType !== 'touch') follow(link);
    });
    link.addEventListener('pointerleave', (event) => {
      if (event.pointerType !== 'touch') follow(focused ?? current);
    });
    link.addEventListener('focus', () => {
      if (!link.matches(':focus-visible')) return;
      focused = link;
      moveTo(link);
    });
    link.addEventListener('blur', () => {
      focused = null;
      follow(current);
    });
  }

  moveTo(current);
})();
