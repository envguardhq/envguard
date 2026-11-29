// A soft indigo light that follows the cursor across `el` (final CTA, pricing). The gradient is set here so
// every caller gets the same effect; `background-image` keeps the element's own background colour.
export function mountSpotlight(el: HTMLElement): void {
  el.style.setProperty('--x', '50%');
  el.style.setProperty('--y', '0%');
  el.style.backgroundImage = 'radial-gradient(400px at var(--x) var(--y), rgb(99 102 241 / .12), transparent)';
  let x = 0;
  let y = 0;
  let raf = 0;
  el.addEventListener('pointermove', (e) => {
    x = e.clientX;
    y = e.clientY;
    raf ||= requestAnimationFrame(() => {
      raf = 0;
      const r = el.getBoundingClientRect();
      el.style.setProperty('--x', `${x - r.left}px`);
      el.style.setProperty('--y', `${y - r.top}px`);
    });
  });
}
