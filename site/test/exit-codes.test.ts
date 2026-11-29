import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EXIT_CODES } from '../src/data/exit-codes.ts';

// README "CLI exit codes" table is the source of the wording: | `0` | OK | `5` | warnings only … |
function readmeExitCodes(): Map<number, string> {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8');
  const codes = new Map<number, string>();
  for (const m of readme.matchAll(/\|\s*`(\d)`\s*\|\s*([^|]+?)\s*(?=\|)/g)) {
    codes.set(Number(m[1]), m[2].replaceAll('`', ''));
  }
  return codes;
}

test('EXIT_CODES lists codes 0–9 in order', () => {
  assert.deepEqual(EXIT_CODES.map((e) => e.code), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('EXIT_CODES wording matches the README table', () => {
  const readme = readmeExitCodes();
  assert.equal(readme.size, 10);
  for (const { code, meaning } of EXIT_CODES) assert.equal(meaning, readme.get(code), `code ${code}`);
});
