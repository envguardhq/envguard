import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withBase } from '../src/config.ts';

test('withBase prefixes the base path', () => {
  assert.equal(withBase('/docs/'), '/envguard/docs/');
});

test('withBase accepts a path without leading slash', () => {
  assert.equal(withBase('docs/'), '/envguard/docs/');
});

test('withBase never produces a double slash', () => {
  assert.equal(withBase('//docs/'), '/envguard/docs/');
});
