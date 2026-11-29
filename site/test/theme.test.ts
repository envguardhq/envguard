import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readChoice, resolve, nextChoice } from '../src/scripts/theme.ts';

const storage = (value: string | null) => ({ getItem: () => value });

test('readChoice accepts light and dark, anything else is auto', () => {
  assert.equal(readChoice(storage('dark')), 'dark');
  assert.equal(readChoice(storage('light')), 'light');
  assert.equal(readChoice(storage(null)), '');
  assert.equal(readChoice(storage('blue')), '');
});

test('readChoice treats unreadable storage as auto', () => {
  assert.equal(readChoice({ getItem: () => { throw new Error('SecurityError'); } }), '');
});

test('resolve follows the system only for auto', () => {
  assert.equal(resolve('', true), 'dark');
  assert.equal(resolve('', false), 'light');
  assert.equal(resolve('light', true), 'light');
  assert.equal(resolve('dark', false), 'dark');
});

test('nextChoice cycles auto → light → dark → auto', () => {
  assert.equal(nextChoice(''), 'light');
  assert.equal(nextChoice('light'), 'dark');
  assert.equal(nextChoice('dark'), '');
});
