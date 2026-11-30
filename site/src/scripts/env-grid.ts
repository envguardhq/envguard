// Hero background: a huge, dim `.env`. Variables near the light point get "checked": they light up in their
// diff colour and fade out behind it. The light follows the mouse, or scans slowly on its own (touch, no
// mouse yet, mouse over the copy – the scrim there would hide it). Reduced motion draws one static frame;
// off-screen or in a hidden tab no frame is scheduled.
import { VARS, hash, stateFor, glyph, falloff, decay, tint, type CellState } from '../lib/grid.ts';

type Mode = 'pointer' | 'auto' | 'static' | 'paused';

interface Cell {
  x: number;
  x2: number;
  y: number;
  name: string;
  state: CellState;
  level: number;
}

const FONT_PX = 13;
const ROW_PX = 28;
const GAP_CH = 3; // space between names; the glyph sits in it
const BASE_ALPHA = 0.05; // every name, at rest
const OK_ALPHA = 0.34; // "ok" names only brighten
const LIT_ALPHA = 0.8; // names with a diff state, at full light
const TAU_POINTER_MS = 45; // how closely the light follows the mouse
const TAU_AUTO_MS = 900; // how softly it glides back to the scan path

export function mountEnvGrid(
  canvas: HTMLCanvasElement,
  opts: { radius?: number; copy?: Element | null } = {},
): () => void {
  const radius = opts.radius ?? 160;
  const hero = canvas.parentElement ?? canvas;
  const ctx = canvas.getContext('2d');
  if (!ctx) return () => {};

  // Colours come from the design tokens. The diff colours are made for light backgrounds, so on navy the
  // grid uses lighter tints of the same hues.
  const css = getComputedStyle(canvas);
  const token = (name: string) => css.getPropertyValue(name).trim();
  const ink = css.color;
  const colour: Record<CellState, string> = {
    ok: ink,
    add: tint(token('--eg-add'), 60),
    chg: tint(token('--eg-chg'), 62),
    ren: tint(token('--eg-ren'), 76),
    rem: tint(token('--eg-rem'), 66),
    sec: tint(token('--eg-sec'), 78),
  };
  const font = `${FONT_PX}px ${token('--eg-font-mono')}`;

  const base = document.createElement('canvas'); // the dim grid, drawn once per resize
  let cells: Cell[] = [];
  let w = 0;
  let h = 0;
  let dpr = 1;
  let ch = 8;

  function layout() {
    w = hero.clientWidth;
    h = hero.clientHeight;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = base.width = Math.round(w * dpr);
    canvas.height = base.height = Math.round(h * dpr);
    ctx!.font = font;
    ch = ctx!.measureText('M').width;

    cells = [];
    let i = 0;
    for (let row = 0, y = ROW_PX * 0.75; y < h + ROW_PX; row++, y += ROW_PX) {
      let x = -hash(row + 7919) * 16 * ch; // stagger the rows so no columns line up
      while (x < w) {
        const name = VARS[Math.floor(hash(i + 104729) * VARS.length)];
        const x2 = x + name.length * ch;
        cells.push({ x, x2, y, name, state: stateFor(i), level: 0 });
        x = x2 + GAP_CH * ch;
        i++;
      }
    }

    const b = base.getContext('2d')!;
    b.setTransform(dpr, 0, 0, dpr, 0, 0);
    b.font = font;
    b.fillStyle = ink;
    b.globalAlpha = BASE_ALPHA;
    for (const c of cells) b.fillText(c.name, c.x, c.y);
  }

  // The light point and where it is heading.
  let lx = 0;
  let ly = 0;
  let px = 0;
  let py = 0;
  const scan = (t: number): [number, number] => [
    w * (0.5 + 0.42 * Math.sin(t / 4100)),
    h * (0.5 + 0.36 * Math.sin(t / 2900 + 1.3)),
  ];

  function draw(dt: number, lit: boolean) {
    ctx!.setTransform(1, 0, 0, 1, 0, 0);
    ctx!.globalAlpha = 1;
    ctx!.clearRect(0, 0, canvas.width, canvas.height);
    ctx!.drawImage(base, 0, 0);
    ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx!.font = font;
    const cy = FONT_PX * 0.35; // from the baseline to the middle of the text
    for (const c of cells) {
      let target = 0;
      const dy = c.y - cy - ly;
      if (lit && Math.abs(dy) < radius) {
        const dx = Math.max(c.x - lx, 0, lx - c.x2); // distance to the name, not to its centre
        target = falloff(Math.hypot(dx, dy), radius);
      }
      c.level = Math.max(decay(c.level, dt), target);
      if (c.level < 0.01) {
        c.level = 0;
        continue;
      }
      ctx!.fillStyle = colour[c.state];
      if (c.state === 'ok') {
        ctx!.globalAlpha = BASE_ALPHA + c.level * (OK_ALPHA - BASE_ALPHA);
        ctx!.fillText(c.name, c.x, c.y);
        continue;
      }
      ctx!.globalAlpha = BASE_ALPHA + c.level * (LIT_ALPHA - BASE_ALPHA);
      ctx!.fillText(c.name, c.x, c.y);
      ctx!.fillText(glyph(c.state), c.x - 1.9 * ch, c.y);
      if (c.state === 'rem') ctx!.fillRect(c.x, c.y - cy, c.x2 - c.x, 1);
    }
  }

  // Mode ---------------------------------------------------------------------------------------------------
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let pointerIn = false;
  let onScreen = true;
  let raf = 0;
  let last = 0;

  const mode = (): Mode =>
    reduced.matches ? 'static' : !onScreen || document.hidden ? 'paused' : pointerIn ? 'pointer' : 'auto';

  function frame(t: number) {
    const dt = last ? Math.min(t - last, 50) : 16; // no jump after a pause
    last = t;
    const [tx, ty] = pointerIn ? [px, py] : scan(t);
    const k = 1 - Math.exp(-dt / (pointerIn ? TAU_POINTER_MS : TAU_AUTO_MS));
    lx += (tx - lx) * k;
    ly += (ty - ly) * k;
    draw(dt, true);
    raf = requestAnimationFrame(frame);
  }

  function update() {
    const m = mode();
    canvas.dataset.anim = m;
    if (m === 'static' || m === 'paused') {
      cancelAnimationFrame(raf);
      raf = 0;
      if (m === 'static') draw(Infinity, false); // fades every lit name out at once
    } else if (!raf) {
      last = 0;
      raf = requestAnimationFrame(frame);
    }
  }

  function resize() {
    layout();
    if (!raf) draw(0, false); // a resize clears the canvas; static and paused need one redraw
  }

  // Events -------------------------------------------------------------------------------------------------
  // The box around the copy's children (not the full-width container), so the gaps between lines count too.
  const overCopy = (x: number, y: number) => {
    let [l, t, r, b] = [Infinity, Infinity, -Infinity, -Infinity];
    for (const el of opts.copy?.children ?? []) {
      const k = el.getBoundingClientRect();
      if (!k.width) continue; // a <script> among them sits at 0,0 and would stretch the box to the corner
      [l, t, r, b] = [Math.min(l, k.left), Math.min(t, k.top), Math.max(r, k.right), Math.max(b, k.bottom)];
    }
    return x >= l && x <= r && y >= t && y <= b;
  };
  const onMove = (e: PointerEvent) => {
    if (e.pointerType === 'touch') return; // touch keeps the automatic scan
    const inCopy = overCopy(e.clientX, e.clientY);
    if (!inCopy) {
      const r = canvas.getBoundingClientRect();
      px = e.clientX - r.left;
      py = e.clientY - r.top;
    }
    if (pointerIn === inCopy) {
      pointerIn = !inCopy;
      update();
    }
  };
  const onLeave = () => {
    pointerIn = false;
    update();
  };
  const ro = new ResizeObserver(resize);
  const io = new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting;
    update();
  });

  layout();
  [lx, ly] = scan(performance.now());
  update();
  if (!raf) draw(0, false);
  ro.observe(hero);
  io.observe(hero);
  hero.addEventListener('pointermove', onMove);
  hero.addEventListener('pointerleave', onLeave);
  document.addEventListener('visibilitychange', update);
  reduced.addEventListener('change', update);
  // Canvas text does not trigger a web font load; measure and draw again once JetBrains Mono is in.
  document.fonts?.load(font).then(resize, () => {});

  return () => {
    cancelAnimationFrame(raf);
    raf = 0;
    ro.disconnect();
    io.disconnect();
    hero.removeEventListener('pointermove', onMove);
    hero.removeEventListener('pointerleave', onLeave);
    document.removeEventListener('visibilitychange', update);
    reduced.removeEventListener('change', update);
  };
}
