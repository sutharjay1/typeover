// SPDX-License-Identifier: GPL-3.0-or-later
(() => {
  const sections = [...document.querySelectorAll('.rail nav a[href*="#"]')];
  const resource = document.querySelector('.layout [aria-current="page"]');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const dot = document.createElement('span');
  dot.className = 'nav-dot';
  dot.setAttribute('aria-hidden', 'true');

  let current;
  let focused;
  let timer;
  let flight;

  function moveTo(link) {
    clearTimeout(timer);
    if (dot.parentElement === link) return;

    // Start at the visible position, even if the previous flight is still in progress.
    const from = dot.getBoundingClientRect();
    flight?.cancel();
    link.append(dot);
    if (!from.width || reduced.matches) return;

    const to = dot.getBoundingClientRect();
    const dx = from.x - to.x;
    const dy = from.y - to.y;
    // Bow outward around the labels. Limit the arc on jumps to the footer.
    const frames = Array.from({ length: 21 }, (_, i) => {
      const t = i / 20;
      const bend = t * (1 - t);
      const x = dx * (1 - t) + Math.min(Math.abs(dy), 240) * bend;
      const y = dy * (1 - t) - Math.sign(dy) * dx * bend;
      return { transform: `translate(${x}px, ${y}px)` };
    });
    flight = dot.animate(frames, { duration: 380, easing: 'cubic-bezier(.26, .02, .18, 1)' });
  }

  function selectCurrent() {
    if (!resource) {
      current?.removeAttribute('aria-current');
      current = sections.find((link) => link.hash === location.hash) ?? sections[0];
      current.setAttribute('aria-current', 'location');
    } else {
      current = resource;
    }
    moveTo(current);
  }

  function follow(link) {
    clearTimeout(timer);
    if (reduced.matches) moveTo(link);
    else timer = setTimeout(() => moveTo(link), 200);
  }

  for (const link of document.querySelectorAll('.rail nav a, .github, .rail-footer nav a')) {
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

  selectCurrent();
  window.addEventListener('hashchange', selectCurrent);
})();
