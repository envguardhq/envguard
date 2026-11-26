import { describe, expect, it } from 'vitest';
import { loadSchema, validateValue, validateValueCode, type VarSpec } from '../src/index.js';

const ok = (spec: VarSpec, values: string[]) => values.forEach((v) => expect(validateValue(spec, v), v).toBeNull());
const bad = (spec: VarSpec, values: string[], message: string) =>
  values.forEach((v) => expect(validateValue(spec, v), v).toBe(message));

describe('validateValue by kind', () => {
  it('secret and string accept anything non-empty, honour pattern and length', () => {
    ok({ kind: 'secret' }, ['x', 'q3J0eXBl==']);
    ok({ kind: 'string', pattern: '^sk_(live|test)_' }, ['sk_live_123']);
    bad({ kind: 'string', pattern: '^sk_(live|test)_' }, ['pk_live_1'], 'Does not match the required pattern');
    bad({ kind: 'string', min: 3 }, ['ab'], 'Must be at least 3 characters');
    bad({ kind: 'secret', max: 3 }, ['abcd'], 'Must be at most 3 characters');
  });

  it('select', () => {
    ok({ kind: 'select', options: ['smtp', 'ses'] }, ['smtp', 'ses']);
    bad({ kind: 'select', options: ['smtp', 'ses'] }, ['SMTP', 'log'], 'Must be one of: smtp, ses');
  });

  it('url', () => {
    ok({ kind: 'url' }, ['https://shop.sk', 'postgres://u:p@db:5432/shop', 'redis://redis:6379/0']);
    bad({ kind: 'url' }, ['shop.sk', 'http//x', 'not a url'], 'Invalid URL');
  });

  it('email', () => {
    ok({ kind: 'email' }, ['a@b.sk', 'first.last+tag@mail.example.com']);
    bad({ kind: 'email' }, ['a@b', 'a b@c.sk', '@c.sk'], 'Invalid e-mail address');
  });

  it('number with min/max', () => {
    ok({ kind: 'number', min: 300 }, ['300', '7200', '1.5e3']);
    bad({ kind: 'number' }, ['12a', 'NaN', '0x10'], 'Must be a number');
    bad({ kind: 'number', min: 300 }, ['299'], 'Must be at least 300');
    bad({ kind: 'number', max: 10 }, ['11'], 'Must be at most 10');
  });

  it('port', () => {
    ok({ kind: 'port' }, ['1', '587', '65535']);
    bad({ kind: 'port' }, ['0', '65536', '58.7', 'abc', '-1'], 'Must be a port number (1-65535)');
  });

  it('boolean', () => {
    ok({ kind: 'boolean' }, ['true', 'false', '1', '0', 'yes', 'no', 'on', 'off', 'TRUE']);
    bad({ kind: 'boolean' }, ['maybe', '2'], 'Must be true or false');
  });

  it('empty values: error when required, fine when optional', () => {
    bad({ kind: 'url' }, [''], 'Must not be empty');
    ok({ kind: 'url', required: false }, ['']);
  });

  it('never repeats the value in the message', () => {
    for (const kind of ['url', 'email', 'number', 'port', 'boolean', 'select'] as const) {
      const msg = validateValue({ kind, options: ['a'], pattern: 'x' }, 'sentinel-value') ?? '';
      expect(msg).not.toContain('sentinel');
    }
  });
});

describe('validateValueCode', () => {
  it('gives the code + params validateValue builds its English reason from', () => {
    const cases: [VarSpec, string, ReturnType<typeof validateValueCode>, string][] = [
      [{ kind: 'url' }, '', { code: 'empty' }, 'Must not be empty'],
      [{ kind: 'select', options: ['a', 'b'] }, 'c', { code: 'option', params: { options: 'a, b' } }, 'Must be one of: a, b'],
      [{ kind: 'url' }, 'nope', { code: 'url' }, 'Invalid URL'],
      [{ kind: 'email' }, 'nope', { code: 'email' }, 'Invalid e-mail address'],
      [{ kind: 'number' }, 'x', { code: 'number' }, 'Must be a number'],
      [{ kind: 'number', min: 2 }, '1', { code: 'min', params: { min: 2 } }, 'Must be at least 2'],
      [{ kind: 'number', max: 2 }, '3', { code: 'max', params: { max: 2 } }, 'Must be at most 2'],
      [{ kind: 'port' }, '0', { code: 'port' }, 'Must be a port number (1-65535)'],
      [{ kind: 'port', min: 1024 }, '80', { code: 'min', params: { min: 1024 } }, 'Must be at least 1024'],
      [{ kind: 'boolean' }, 'maybe', { code: 'boolean' }, 'Must be true or false'],
      [{ kind: 'secret', min: 4 }, 'abc', { code: 'min_length', params: { min: 4 } }, 'Must be at least 4 characters'],
      [{ kind: 'string', max: 2 }, 'abc', { code: 'max_length', params: { max: 2 } }, 'Must be at most 2 characters'],
      [{ kind: 'string', pattern: '^x' }, 'abc', { code: 'pattern' }, 'Does not match the required pattern'],
      [{ kind: 'string' }, 'abc', null, ''],
    ];
    for (const [spec, value, code, text] of cases) {
      expect(validateValueCode(spec, value), JSON.stringify(spec)).toEqual(code);
      expect(validateValue(spec, value) ?? '', JSON.stringify(spec)).toBe(text);
    }
  });
});

describe('defaults are checked against their kind', () => {
  it('reports an invalid default with its line', () => {
    expect(loadSchema('P:\n  kind: port\n  default: 70000\n').errors).toEqual([
      { line: 3, col: 12, path: 'P.default', message: 'Invalid default: Must be a port number (1-65535)' },
    ]);
    expect(loadSchema('B:\n  kind: boolean\n  default: false\n').errors).toEqual([]);
  });
});
