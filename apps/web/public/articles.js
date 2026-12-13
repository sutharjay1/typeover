// SPDX-License-Identifier: GPL-3.0-or-later
(() => {
  const filters = document.querySelector('.filters');
  if (filters) {
    const query = filters.querySelector('input');
    const topic = filters.querySelector('select');
    const results = document.querySelector('.results');
    const groups = [...document.querySelectorAll('[data-topic]')].map((section) => ({
      section,
      count: section.querySelector('h2 span'),
      rows: [...section.querySelectorAll('li')].map((element) => ({
        element,
        text: `${section.dataset.topic} ${element.textContent}`.toLowerCase(),
      })),
    }));
    function update() {
      const terms = query.value.trim().toLowerCase().split(/\s+/);
      let total = 0;
      for (const { section, count, rows } of groups) {
        const include = !topic.value || topic.value === section.dataset.topic;
        let found = 0;
        for (const { element, text } of rows) {
          element.hidden = !include || !terms.every((term) => text.includes(term));
          if (!element.hidden) found++;
        }
        count.textContent = found;
        section.hidden = !found;
        total += found;
      }
      results.hidden = !query.value && !topic.value;
      results.querySelector('span').textContent = total
        ? `${total} article${total === 1 ? '' : 's'}`
        : 'No articles found';
    }
    query.addEventListener('input', update);
    topic.addEventListener('change', update);
    results.querySelector('button').addEventListener('click', () => {
      query.value = '';
      topic.value = '';
      update();
      query.focus();
    });
    // Load only the typefaces that are about to scroll into view.
    const previews = new IntersectionObserver(
      (entries) => {
        for (const { target, isIntersecting } of entries) {
          if (!isIntersecting) continue;
          previews.unobserve(target);
          const font = target.dataset.font;
          const face = new FontFace(`preview-${font}`, `url("../specimens/${font}.woff2")`);
          face
            .load()
            .then(() => {
              document.fonts.add(face);
              target.style.fontFamily = face.family;
              target.textContent = 'Aa';
            })
            .catch(() => target.remove());
        }
      },
      { rootMargin: '100px' },
    );
    for (const label of document.querySelectorAll('[data-font]')) previews.observe(label);
    filters.hidden = false;
    window.addEventListener('pageshow', update);
    update();
  }

  const controls = document.querySelector('.try-type');
  if (controls) {
    const input = controls.querySelector('input');
    const reset = controls.querySelector('button');
    const samples = document.querySelectorAll('.sample div');
    const original = samples[0].textContent;
    function render() {
      for (const sample of samples) sample.textContent = input.value || original;
      reset.disabled = !input.value;
    }
    controls.hidden = false;
    input.addEventListener('input', render);
    reset.addEventListener('click', () => {
      input.value = '';
      render();
      input.focus();
    });
    if (navigator.clipboard) {
      const button = document.querySelector('.recipe button');
      button.hidden = false;
      let timer;
      button.addEventListener('click', async () => {
        clearTimeout(timer);
        try {
          await navigator.clipboard.writeText(document.querySelector('.recipe code').textContent);
          button.textContent = 'Copied';
        } catch {
          button.textContent = 'Select the code to copy';
        }
        timer = setTimeout(() => {
          button.textContent = 'Copy CSS';
        }, 2200);
      });
    }
  }
})();
