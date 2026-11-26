import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { encodeValue, getValue, parse, serialize, set, UnsafeEditError } from '../src/index.js';

/** FC_RUNS=200000 pnpm vitest run packages/core/test/dotenv-property.test.ts for a soak run */
const RUNS = Number(process.env.FC_RUNS ?? 2000);
const key = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,8}$/);
const eol = fc.constantFrom('\n', '\r\n', '');
const anyText = fc.string({ unit: 'binary', maxLength: 40 });
const tricky = fc.string({ unit: fc.constantFrom('a', ' ', '\t', '#', '"', "'", '\\', '=', '$', '`', '(', '{', '}', '\n', '\r', 'n', 'é'), maxLength: 20 });

/** Lines that look like real .env content, glued with random line endings. */
const envLine = fc.oneof(
  fc.tuple(key, tricky).map(([k, v]) => `${k}=${v}`),
  fc.tuple(key, tricky).map(([k, v]) => `export ${k} = "${v}"`),
  fc.tuple(key, tricky).map(([k, v]) => `${k}='${v}' # c`),
  tricky.map((t) => `# ${t}`),
  fc.constant(''),
  tricky,
);
const envFile = fc
  .tuple(fc.boolean(), fc.array(fc.tuple(envLine, eol), { maxLength: 12 }))
  .map(([bom, lines]) => (bom ? '﻿' : '') + lines.map(([l, e]) => l + e).join(''));

describe('property: parser', () => {
  it('serialize(parse(s)) === s for arbitrary text', () => {
    fc.assert(fc.property(anyText, (s) => serialize(parse(s)) === s), { numRuns: RUNS });
  });

  it('serialize(parse(s)) === s for .env-like files', () => {
    fc.assert(fc.property(envFile, (s) => serialize(parse(s)) === s), { numRuns: RUNS });
  });

  it('set() stores any value so that parsing returns it again, or refuses', () => {
    fc.assert(
      fc.property(envFile, key, fc.oneof(anyText, tricky), (file, k, v) => {
        let doc;
        try {
          doc = set(parse(file), k, v);
        } catch (e) {
          // allowed only when an unterminated quote would swallow the new line
          expect(e).toBeInstanceOf(UnsafeEditError);
          expect(parse(file).nodes.some((n) => n.type === 'invalid')).toBe(true);
          return;
        }
        expect(getValue(parse(serialize(doc)), k)).toBe(v);
      }),
      { numRuns: RUNS },
    );
  });

  it('encodeValue never leaves an unescaped $ or backtick for a shell to expand (SEC-19)', () => {
    fc.assert(
      fc.property(fc.oneof(anyText, tricky), (v) => {
        const out = encodeValue(v);
        if (out.startsWith('"')) expect(out.slice(1, -1)).not.toMatch(/(^|[^\\])(\\\\)*[$`]/);
        else if (!out.startsWith("'")) expect(out).not.toMatch(/[$`]/);
      }),
      { numRuns: RUNS },
    );
  });

  it('set() leaves every other node untouched', () => {
    fc.assert(
      fc.property(envFile, key, tricky, (file, k, v) => {
        const before = parse(file);
        let after;
        try {
          after = set(before, k, v);
        } catch (e) {
          expect(e).toBeInstanceOf(UnsafeEditError);
          return;
        }
        const untouched = (d: typeof before) => d.nodes.filter((n) => !(n.type === 'entry' && n.key === k)).map((n) => n.raw);
        const a = untouched(after);
        const b = untouched(before);
        expect(a.length).toBe(b.length);
        // identical, except that an unterminated last line may get a line ending appended
        a.forEach((raw, i) => expect([b[i], `${b[i]}\n`, `${b[i]}\r\n`]).toContain(raw));
      }),
      { numRuns: RUNS },
    );
  });
});
