import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { COMPARE, PLANS, ROADMAP, type Cell } from '../src/data/editions.ts';

const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
const editions = readme.slice(readme.indexOf('## Editions'));

const plain = (s: string) => s.replaceAll('`', '').replaceAll('**', '').trim();
const cell = (s: string): Cell => (s === '✓' ? true : s === '' ? false : s);

// README "## Editions" table: rows between the `| --- |` separator and the first blank line.
function readmeRows() {
  const lines = editions.split('\n');
  const start = lines.findIndex((l) => l.startsWith('| ---')) + 1;
  const rows = lines.slice(start, lines.indexOf('', start));
  return rows.map((r) => {
    const [feature, community, enterprise] = r.split('|').slice(1, -1).map(plain);
    return { feature, community: cell(community), enterprise: cell(enterprise) };
  });
}

test('COMPARE starts with the Deployment row', () => {
  assert.deepEqual(COMPARE[0], { feature: 'Deployment', community: 'Self-hosted', enterprise: 'Self-hosted or managed cloud' });
});

test('COMPARE keeps the README Editions table, row by row and in order', () => {
  const rows = readmeRows();
  assert.equal(rows.length, 11);
  assert.deepEqual(COMPARE.slice(1), rows);
});

test('ROADMAP lists the README "On the Enterprise roadmap" items', () => {
  const sentence = /\*\*On the Enterprise roadmap:\*\*\s*(.+?)\.\n/.exec(editions)?.[1];
  assert.ok(sentence);
  assert.equal(ROADMAP.length, 9);
  assert.equal(ROADMAP.join(', '), sentence);
});

test('PLANS carry the confirmed edition wording', () => {
  const [ce, ee] = PLANS;
  assert.equal(ce.id, 'community');
  assert.equal(ce.price, 'Free');
  for (const p of ['AGPL-3.0', 'Self-hosted']) assert.ok(ce.points.includes(p), p);
  assert.equal(ee.id, 'enterprise');
  assert.equal(ee.price, 'Contact us');
  for (const p of ['Self-hosted, or managed cloud on request', 'Free for development and testing', 'Trial licence on request']) {
    assert.ok(ee.points.includes(p), p);
  }
  assert.equal(ee.cta.href, 'https://github.com/envguardhq/envguard/issues/new?title=Enterprise%20inquiry');
});
