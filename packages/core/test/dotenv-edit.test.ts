import { describe, expect, it } from 'vitest';
import { appendBlock, commentOut, getValue, isDefaultMarked, parse, remove, serialize, set, UnsafeEditError } from '../src/index.js';

const edit = (text: string, fn: (d: ReturnType<typeof parse>) => ReturnType<typeof parse>) => serialize(fn(parse(text)));

describe('set', () => {
  it('replaces the value and keeps everything else byte for byte', () => {
    const text = '# top\r\nexport  A = old # note\r\nB=2\r\n';
    expect(edit(text, (d) => set(d, 'A', 'new'))).toBe('# top\r\nexport  A =new # note\r\nB=2\r\n');
  });

  it('changes only the last occurrence of a duplicated key', () => {
    expect(edit('A=1\nA=2\n', (d) => set(d, 'A', '3'))).toBe('A=1\nA=3\n');
  });

  it('appends a missing key, adding a newline to an unterminated last line', () => {
    expect(edit('A=1', (d) => set(d, 'B', '2'))).toBe('A=1\nB=2\n');
    expect(edit('A=1\r\n', (d) => set(d, 'B', '2'))).toBe('A=1\r\nB=2\r\n');
    expect(edit('', (d) => set(d, 'B', '2'))).toBe('B=2\n');
  });

  it('keeps the line ending of an edited last line without newline', () => {
    expect(edit('A=1', (d) => set(d, 'A', '2'))).toBe('A=2');
  });

  it('replaces a multi-line value with a single line', () => {
    expect(edit('K="a\nb"\nN=1\n', (d) => set(d, 'K', 'x'))).toBe('K=x\nN=1\n');
  });

  it.each([
    ['plain', 'abc-1.2_x/y:z@w', 'K=abc-1.2_x/y:z@w\n'],
    ['empty', '', 'K=\n'],
    ['spaces', 'a b', "K='a b'\n"],
    ['hash', 'a #b', "K='a #b'\n"],
    ['dollar', '${X}', "K='${X}'\n"],
    ['single quote', "it's", 'K="it\'s"\n'],
    ['newline', 'l1\nl2', 'K="l1\\nl2"\n'],
    ['newline and quotes', 'a"b\\c\nd', 'K="a\\"b\\\\c\\nd"\n'],
  ])('quotes %s safely', (_name, value, expected) => {
    const out = edit('', (d) => set(d, 'K', value));
    expect(out).toBe(expected);
    expect(getValue(parse(out), 'K')).toBe(value);
  });

  it('cannot inject another line', () => {
    const out = edit('A=1\n', (d) => set(d, 'A', 'x\nEVIL=1'));
    expect(getValue(parse(out), 'EVIL')).toBeUndefined();
    expect(getValue(parse(out), 'A')).toBe('x\nEVIL=1');
  });

  it('adds or removes the default marker on request', () => {
    const marked = edit('A=1\n', (d) => set(d, 'A', '2', { markDefault: true }));
    expect(marked).toBe('# envguard:default\nA=2\n');
    expect(isDefaultMarked(parse(marked), 'A')).toBe(true);
    expect(edit(marked, (d) => set(d, 'A', '9', { markDefault: true }))).toBe('# envguard:default\nA=9\n');
    expect(edit(marked, (d) => set(d, 'A', '3', { markDefault: false }))).toBe('A=3\n');
    expect(edit(marked, (d) => set(d, 'A', '4'))).toBe('# envguard:default\nA=4\n');
  });

  it('keeps line numbers consistent after edits', () => {
    const doc = set(parse('A=1\nB=2\n'), 'A', 'x\ny', { markDefault: true });
    expect(doc.nodes.filter((n) => n.type === 'entry').map((n) => n.line)).toEqual([2, 3]);
  });
});

describe('remove', () => {
  it('removes every occurrence and its default marker', () => {
    expect(edit('A=1\n# envguard:default\nB=2\nA=3\nC=4\n', (d) => remove(remove(d, 'A'), 'B'))).toBe('C=4\n');
  });

  it('is a no-op for a missing key', () => {
    expect(edit('A=1\n', (d) => remove(d, 'Z'))).toBe('A=1\n');
  });
});

describe('commentOut', () => {
  it('comments the entry out with a note, keeping the line ending', () => {
    expect(edit('A=1\r\nLEGACY_CACHE=memcached://10.0.0.5\r\n', (d) => commentOut(d, 'LEGACY_CACHE', 'deprecated since 1.30.0: Replaced by Redis'))).toBe(
      'A=1\r\n# [envguard] deprecated since 1.30.0: Replaced by Redis\r\n# LEGACY_CACHE=memcached://10.0.0.5\r\n',
    );
  });

  it('comments out every line of a multi-line value', () => {
    const out = edit('K="a\nb"\n', (d) => commentOut(d, 'K', 'removed'));
    expect(out).toBe('# [envguard] removed\n# K="a\n# b"\n');
    expect(getValue(parse(out), 'K')).toBeUndefined();
  });
});

describe('appendBlock', () => {
  it('adds new variables in a marked block at the end', () => {
    const out = edit('A=1\n', (d) =>
      appendBlock(d, {
        version: '1.30.0',
        date: '2026-11-25',
        entries: [
          { key: 'MAILER', value: 'smtp', comment: 'How e-mails are sent', markDefault: true },
          { key: 'APP_KEY', value: 'q3J0+eXBl/=', note: 'generated' },
        ],
      }),
    );
    expect(out).toBe(
      'A=1\n\n# --- added by envguard 1.30.0 (2026-11-25) ---\n# How e-mails are sent\n# envguard:default\nMAILER=smtp\nAPP_KEY=q3J0+eXBl/= # generated\n',
    );
    const doc = parse(out);
    expect(getValue(doc, 'APP_KEY')).toBe('q3J0+eXBl/=');
    expect(isDefaultMarked(doc, 'MAILER')).toBe(true);
    expect(isDefaultMarked(doc, 'APP_KEY')).toBe(false);
  });

  it('does nothing without entries and uses CRLF in CRLF files', () => {
    expect(edit('A=1\n', (d) => appendBlock(d, { version: '1', date: 'd', entries: [] }))).toBe('A=1\n');
    expect(edit('A=1\r\n', (d) => appendBlock(d, { version: '1', date: 'd', entries: [{ key: 'B', value: '2' }] }))).toBe(
      'A=1\r\n\r\n# --- added by envguard 1 (d) ---\r\nB=2\r\n',
    );
  });
});

describe('input hardening', () => {
  it('rejects invalid keys instead of writing them', () => {
    expect(() => set(parse(''), 'A=1\nEVIL', 'x')).toThrow(/Invalid variable name/);
    expect(() => appendBlock(parse(''), { version: '1', date: 'd', entries: [{ key: 'bad key', value: '' }] })).toThrow();
  });

  it('keeps comments and notes on one line', () => {
    const out = edit('', (d) => appendBlock(d, { version: '1', date: 'd', entries: [{ key: 'A', value: '1', comment: 'x\nEVIL=1', note: 'y\nEVIL2=1' }] }));
    expect(getValue(parse(out), 'EVIL')).toBeUndefined();
    expect(getValue(parse(out), 'EVIL2')).toBeUndefined();
  });
});

describe('unsafe edits', () => {
  it('refuses to append a line that an unterminated quote above would swallow', () => {
    const doc = parse('BROKEN="secret-sentinel\nA=1\n');
    expect(() => set(doc, 'B', "#'")).toThrow(UnsafeEditError);
    try {
      set(doc, 'B', "#'");
    } catch (e) {
      expect((e as Error).message).toMatch(/line 1/);
      expect((e as Error).message).not.toContain('sentinel');
    }
  });

  it('still allows safe edits in such a file', () => {
    expect(serialize(set(parse('BROKEN="x\nA=1\n'), 'A', '2'))).toBe('BROKEN="x\nA=2\n');
  });
});

describe('fast-check regressions', () => {
  it('a kept inline comment with a lone CR does not break the rewritten line', () => {
    const doc = parse('export _ = "\n"#_=\ra\n');
    const out = serialize(set(doc, '_', ''));
    expect(getValue(parse(out), '_')).toBe('');
  });
});
