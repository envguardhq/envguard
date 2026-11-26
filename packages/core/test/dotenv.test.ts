import { describe, expect, it } from 'vitest';
import { getValue, parse, serialize, warnings } from '../src/index.js';

const samples: Record<string, string> = {
  empty: '',
  simple: 'APP_ENV=production\nLOG_LEVEL=warn\n',
  noTrailingNewline: 'APP_ENV=production\nLOG_LEVEL=warn',
  crlf: 'APP_ENV=production\r\n# comment\r\n\r\nLOG_LEVEL=warn\r\n',
  bom: '﻿APP_ENV=production\n',
  commentsAndBlanks: '# Database\n\nDATABASE_URL=postgres://u:p@db:5432/shop\n\n# Mail\nSMTP_PORT=587 # submission\n',
  exportAndQuotes: 'export APP_KEY="q3J0eXBl"\nNAME=\'Shop Backend\'\nEMPTY=\n',
  invalidLines: 'this is not valid\nAPP_ENV=production\nBROKEN="unterminated\n',
  interpolation: 'BASE=https://shop.sk\nCALLBACK=${BASE}/auth/callback\n',
};

describe('dotenv CST parser', () => {
  it.each(Object.entries(samples))('round-trips %s byte for byte', (_name, text) => {
    expect(serialize(parse(text))).toBe(text);
  });

  it('reads plain, quoted and exported values', () => {
    const doc = parse(samples.exportAndQuotes as string);
    expect(getValue(doc, 'APP_KEY')).toBe('q3J0eXBl');
    expect(getValue(doc, 'NAME')).toBe('Shop Backend');
    expect(getValue(doc, 'EMPTY')).toBe('');
    const appKey = doc.nodes.find((n) => n.type === 'entry' && n.key === 'APP_KEY');
    expect(appKey).toMatchObject({ exported: true, quote: 'double' });
  });

  it('splits inline comments from unquoted values', () => {
    const doc = parse(samples.commentsAndBlanks as string);
    const port = doc.nodes.find((n) => n.type === 'entry' && n.key === 'SMTP_PORT');
    expect(port).toMatchObject({ value: '587', inlineComment: 'submission' });
  });

  it('keeps interpolation text as-is', () => {
    expect(getValue(parse(samples.interpolation as string), 'CALLBACK')).toBe('${BASE}/auth/callback');
  });

  it('marks unknown lines as invalid with their line number and never drops them', () => {
    const doc = parse(samples.invalidLines as string);
    const invalid = doc.nodes.filter((n) => n.type === 'invalid');
    expect(invalid.map((n) => n.line)).toEqual([1, 3]);
    expect(getValue(doc, 'APP_ENV')).toBe('production');
  });

  it('uses the last occurrence of a duplicated key', () => {
    expect(getValue(parse('A=1\nA=2\n'), 'A')).toBe('2');
  });
});

const entry = (text: string, key: string) =>
  parse(text).nodes.find((n) => n.type === 'entry' && n.key === key);

describe('quotes and escapes', () => {
  it('decodes \\n, \\t, \\" and \\\\ inside double quotes', () => {
    expect(getValue(parse('K="a\\nb"\n'), 'K')).toBe('a\nb');
    expect(getValue(parse('K="tab\\there"\n'), 'K')).toBe('tab\there');
    expect(getValue(parse('K="say \\"hi\\""\n'), 'K')).toBe('say "hi"');
    expect(getValue(parse('K="back\\\\slash"\n'), 'K')).toBe('back\\slash');
  });

  it('keeps unknown escapes literally', () => {
    expect(getValue(parse('K="a\\qb"\n'), 'K')).toBe('a\\qb');
  });

  it('keeps single-quoted values literal', () => {
    expect(getValue(parse("K='a\\nb \"x\"'\n"), 'K')).toBe('a\\nb "x"');
  });

  it('does not treat # inside quotes as a comment', () => {
    expect(entry('K="a # b"\n', 'K')).toMatchObject({ value: 'a # b', quote: 'double' });
    expect(entry('K="a # b"\n', 'K')).not.toHaveProperty('inlineComment');
    expect(entry("K='a # b'\n", 'K')).toMatchObject({ value: 'a # b', quote: 'single' });
  });

  it('allows a comment after the closing quote', () => {
    expect(entry('K="v" # note\n', 'K')).toMatchObject({ value: 'v', inlineComment: 'note' });
  });

  it('marks text after the closing quote as invalid', () => {
    expect(parse('K="v" junk\n').nodes[0]).toMatchObject({ type: 'invalid', line: 1 });
  });

  it('handles an escaped quote right before the closing quote', () => {
    expect(getValue(parse('K="end\\""\n'), 'K')).toBe('end"');
  });

  it.each(['K="a\\nb"\n', 'K="say \\"hi\\"" # c\n', "K='x'\n", 'K="end\\\\"\n'])('round-trips %j', (text) => {
    expect(serialize(parse(text))).toBe(text);
  });
});

describe('multi-line double-quoted values', () => {
  const pem = 'A=1\nKEY="-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----"\nNEXT=2\n';

  it('reads a PEM key spanning several lines as one entry', () => {
    const doc = parse(pem);
    expect(getValue(doc, 'KEY')).toBe('-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----');
    expect(entry(pem, 'KEY')).toMatchObject({ line: 2, quote: 'double' });
    expect(entry(pem, 'NEXT')).toMatchObject({ line: 5, value: '2' });
    expect(doc.nodes).toHaveLength(3);
  });

  it('round-trips multi-line values with LF and CRLF', () => {
    expect(serialize(parse(pem))).toBe(pem);
    const crlf = pem.replace(/\n/g, '\r\n');
    expect(serialize(parse(crlf))).toBe(crlf);
    expect(getValue(parse(crlf), 'KEY')).toBe('-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----');
  });

  it('allows a comment after a multi-line value', () => {
    expect(entry('K="a\nb" # pem\n', 'K')).toMatchObject({ value: 'a\nb', inlineComment: 'pem' });
  });

  it('marks only the opening line invalid when the quote never closes', () => {
    const doc = parse('BROKEN="x\nA=1\nB=2\n');
    expect(doc.nodes[0]).toMatchObject({ type: 'invalid', line: 1 });
    expect(entry('BROKEN="x\nA=1\nB=2\n', 'A')).toMatchObject({ line: 2 });
    expect(doc.nodes).toHaveLength(3);
  });
});

describe('inline comments', () => {
  it.each([
    ['K=a#b\n', 'a#b', undefined],
    ['K=https://shop.sk/#top\n', 'https://shop.sk/#top', undefined],
    ['K=a #b\n', 'a', 'b'],
    ['K=a\t# b\n', 'a', 'b'],
    ['K=#x\n', '#x', undefined],
    ['K= # only a comment\n', '', 'only a comment'],
    ['K=a b  # c\n', 'a b', 'c'],
  ])('%j → value %j, comment %j', (text, value, comment) => {
    const node = entry(text, 'K');
    expect(node).toMatchObject({ value, quote: 'none' });
    expect(node && 'inlineComment' in node ? node.inlineComment : undefined).toBe(comment);
    expect(serialize(parse(text))).toBe(text);
  });
});

describe('export, spacing and empty values', () => {
  it.each([
    ['export K=v\n', 'v', true],
    ['export   K=v\n', 'v', true],
    ['  K = v\n', 'v', false],
    ['K\t=\tv\n', 'v', false],
    ['K = "spaced"\n', 'spaced', false],
    ["K =  'x y' \n", 'x y', false],
    ['K=\n', '', false],
    ['K=""\n', '', false],
    ["K=''\n", '', false],
    ['K=   \n', '', false],
    ['export K=\n', '', true],
  ])('%j → %j (exported %s)', (text, value, exported) => {
    expect(entry(text, 'K')).toMatchObject({ value, exported });
    expect(serialize(parse(text))).toBe(text);
  });

  it('does not treat a key named export as the keyword', () => {
    expect(entry('export=1\n', 'export')).toMatchObject({ value: '1', exported: false });
  });

  it('rejects keys that start with a digit or contain spaces', () => {
    expect(parse('1K=v\n').nodes[0]).toMatchObject({ type: 'invalid' });
    expect(parse('MY KEY=v\n').nodes[0]).toMatchObject({ type: 'invalid' });
  });
});

describe('interpolation is kept verbatim', () => {
  it.each([
    ['K=${BASE}/x\n', '${BASE}/x'],
    ['K="${BASE}/x"\n', '${BASE}/x'],
    ["K='${BASE}'\n", '${BASE}'],
    ['K=$BASE\n', '$BASE'],
    ['K="${A:-fallback} and $B"\n', '${A:-fallback} and $B'],
    ['K="\\${NOT}"\n', '${NOT}'], // `\$` is an escape (as in sh/compose), which encodeValue writes – SEC-19
    ["K='\\${NOT}'\n", '\\${NOT}'],
  ])('%j → %j', (text, value) => {
    const doc = parse('BASE=https://shop.sk\n' + text);
    expect(getValue(doc, 'K')).toBe(value);
    expect(getValue(doc, 'BASE')).toBe('https://shop.sk');
  });
});

describe('duplicate keys', () => {
  const text = 'A=1\nB=x\nA=2\n# c\nA=3\n';

  it('uses the last occurrence', () => {
    expect(getValue(parse(text), 'A')).toBe('3');
  });

  it('warns about every repeated occurrence with line numbers', () => {
    expect(warnings(parse(text))).toEqual([
      { code: 'duplicate-key', key: 'A', line: 3, message: 'Duplicate key A on line 3 (first defined on line 1); the last occurrence wins' },
      { code: 'duplicate-key', key: 'A', line: 5, message: 'Duplicate key A on line 5 (first defined on line 1); the last occurrence wins' },
    ]);
  });

  it('never puts values into warning messages', () => {
    const w = warnings(parse('SECRET=hunter2-sentinel\nSECRET=other-sentinel\n'));
    expect(JSON.stringify(w)).not.toMatch(/sentinel/);
  });

  it('returns no warnings for a clean file', () => {
    expect(warnings(parse('A=1\nB=2\n'))).toEqual([]);
  });
});

describe('line endings and BOM', () => {
  it.each([
    ['mixed', 'A=1\r\nB=2\nC=3\r\n'],
    ['bom+crlf', '﻿A=1\r\n# c\r\n'],
    ['only bom', '﻿'],
    ['comment without newline', 'A=1\n# last'],
    ['quoted without newline', 'A="x"'],
    ['blank lines only', '\n\r\n\n'],
    ['lone CR', 'A=1\rB=2\n'],
  ])('round-trips %s byte for byte', (_name, text) => {
    expect(serialize(parse(text))).toBe(text);
  });

  it('never leaks \\r into values', () => {
    const doc = parse('A=1\r\nB="2"\r\nC=3 # c\r\n');
    expect([getValue(doc, 'A'), getValue(doc, 'B'), getValue(doc, 'C')]).toEqual(['1', '2', '3']);
  });

  it('records the BOM separately from the first node', () => {
    const doc = parse('﻿A=1\n');
    expect(doc.bom).toBe(true);
    expect(doc.nodes[0]).toMatchObject({ key: 'A', raw: 'A=1\n' });
  });

  it('counts lines correctly in CRLF files', () => {
    expect(entry('A=1\r\n\r\nB=2\r\n', 'B')).toMatchObject({ line: 3 });
  });
});

describe('invalid lines', () => {
  const text = 'A=1\nnot a pair\nB="open\nC=3\n';

  it('keeps invalid lines untouched', () => {
    const doc = parse(text);
    expect(doc.nodes.filter((n) => n.type === 'invalid').map((n) => n.raw)).toEqual(['not a pair\n', 'B="open\n']);
    expect(serialize(doc)).toBe(text);
  });

  it('reports them with their line number and without their content', () => {
    const w = warnings(parse(text)).filter((x) => x.code === 'invalid-line');
    expect(w).toEqual([
      { code: 'invalid-line', line: 2, message: 'Line 2 is not a valid KEY=value entry; it will be kept unchanged' },
      { code: 'invalid-line', line: 3, message: 'Line 3 is not a valid KEY=value entry; it will be kept unchanged' },
    ]);
    expect(JSON.stringify(w)).not.toContain('open');
  });

  it('orders warnings by line', () => {
    const w = warnings(parse('A=1\nbad\nA=2\n'));
    expect(w.map((x) => [x.code, x.line])).toEqual([['invalid-line', 2], ['duplicate-key', 3]]);
  });
});
