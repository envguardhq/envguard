import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VARS, stateFor, glyph, falloff, decay, tint, type CellState } from '../src/lib/grid.ts';

test('stateFor is deterministic and roughly matches the target distribution', () => {
  const counts = new Map<CellState, number>();
  for (let i = 0; i < 10000; i++) {
    const s = stateFor(i);
    assert.equal(stateFor(i), s);
    counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  for (const s of ['ok', 'add', 'chg', 'ren', 'rem', 'sec'] as const) assert.ok(counts.get(s), `missing ${s}`);
  const ok = counts.get('ok')! / 10000;
  assert.ok(ok > 0.45 && ok < 0.65, `ok share ${ok}`);
});

test('glyph maps each state to its diff marker', () => {
  assert.deepEqual(
    (['ok', 'add', 'chg', 'ren', 'rem', 'sec'] as const).map(glyph),
    ['', '+', '~', '→', '−', '●'],
  );
});

test('falloff is 1 at the centre, 0 at and beyond the radius, smooth and decreasing between', () => {
  assert.equal(falloff(0, 160), 1);
  assert.equal(falloff(160, 160), 0);
  assert.equal(falloff(200, 160), 0);
  const mid = falloff(80, 160);
  assert.ok(mid > 0 && mid < 1);
  for (let d = 1; d <= 160; d++) assert.ok(falloff(d, 160) < falloff(d - 1, 160), `not decreasing at ${d}`);
});

test('decay halves the level every half-life', () => {
  assert.ok(Math.abs(decay(1, 350) - 0.5) <= 0.01);
  assert.equal(decay(1, 0), 1);
  assert.equal(decay(0, 100), 0);
});

test('VARS are distinct, realistic env names', () => {
  assert.ok(VARS.length >= 30);
  for (const v of VARS) assert.match(v, /^[A-Z][A-Z0-9_]*$/);
  assert.equal(new Set(VARS).size, VARS.length);
});

test('tint keeps the hue and sets the lightness', () => {
  assert.equal(tint('#067647', 70), 'hsl(155 90% 70%)');
  assert.equal(tint(' #b54708', 65), 'hsl(22 92% 65%)');
  assert.equal(tint('#ffffff', 50), 'hsl(0 0% 50%)');
});
