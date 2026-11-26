import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { getValue, parse, serialize, set, warnings } from '../src/index.js';

const dir = join(import.meta.dirname, 'fixtures');
const read = (name: string) => readFileSync(join(dir, name), 'utf8');
const fixtures = readdirSync(dir).filter((f) => f.endsWith('.env'));

describe('real-world .env fixtures', () => {
  it('has fixtures', () => {
    expect(fixtures.length).toBeGreaterThanOrEqual(6);
  });

  it.each(fixtures)('%s round-trips byte for byte, also after an edit', (name) => {
    const text = read(name);
    expect(serialize(parse(text))).toBe(text);
    const edited = serialize(set(parse(text), 'ENVGUARD_PROBE', 'x'));
    expect(edited.startsWith(text)).toBe(true);
  });

  it('laravel: interpolation, quotes and empty values', () => {
    const doc = parse(read('laravel.env'));
    expect(getValue(doc, 'APP_NAME')).toBe('Shop Backend');
    expect(getValue(doc, 'MAIL_FROM_NAME')).toBe('${APP_NAME}');
    expect(getValue(doc, 'DB_PASSWORD')).toBe('');
    expect(warnings(doc)).toEqual([]);
  });

  it('wordpress: single quotes keep #, $ and "', () => {
    const doc = parse(read('wordpress.env'));
    expect(getValue(doc, 'DB_PASSWORD')).toBe('p@ss w0rd#1');
    expect(getValue(doc, 'SECURE_AUTH_KEY')).toBe('x$y#z"q');
    expect(warnings(doc)).toEqual([]);
  });

  it('node-docker: export, spaces, inline comment, JSON', () => {
    const doc = parse(read('node-docker.env'));
    expect(getValue(doc, 'NODE_ENV')).toBe('production');
    expect(getValue(doc, 'PORT')).toBe('3000');
    expect(getValue(doc, 'REDIS_URL')).toBe('redis://redis:6379/0');
    expect(getValue(doc, 'JWT_SECRET')).toBe('a\nb');
    expect(getValue(doc, 'FEATURE_FLAGS')).toBe('{"newCheckout":true,"beta":false}');
  });

  it('pem: literal and escaped multi-line keys', () => {
    const doc = parse(read('pem.env'));
    expect(getValue(doc, 'PRIVATE_KEY')?.split('\n')).toHaveLength(4);
    expect(getValue(doc, 'ESCAPED_KEY')?.split('\n')).toHaveLength(4);
    expect(getValue(doc, 'AFTER')).toBe('2');
    expect(warnings(doc)).toEqual([]);
  });

  it('windows: BOM, CRLF and no final newline', () => {
    const doc = parse(read('windows.env'));
    expect(doc.bom).toBe(true);
    expect(getValue(doc, 'APP_URL')).toBe('http://localhost:8000');
    expect(getValue(doc, 'DB_PASSWORD')).toBe('x y');
  });

  it('messy: warnings for garbage and duplicates, values still readable', () => {
    const doc = parse(read('messy.env'));
    expect(warnings(doc).map((w) => [w.code, w.line])).toEqual([
      ['invalid-line', 4],
      ['duplicate-key', 5],
      ['invalid-line', 6],
      ['invalid-line', 9],
    ]);
    expect(getValue(doc, 'A')).toBe('2');
    expect(getValue(doc, 'B')).toBe('two words');
    expect(getValue(doc, 'D')).toBe('4');
    expect(getValue(doc, 'E')).toBe('val#nocomment');
    expect(getValue(doc, 'F')).toBe('single # not comment');
  });
});
